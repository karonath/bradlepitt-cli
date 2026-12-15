import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { Mode, ProviderId, TokenUsage } from './types.js';

export type UsageSource = 'direct' | 'team_subagent' | 'team_consolidation';
export type UsageRoutingTier = 'fast' | 'standard' | 'deep' | 'vision' | 'manual';

export interface UsageEvent {
  timestamp: string;
  sessionId: string;
  sessionTitle?: string;
  mode: Mode;
  provider: ProviderId;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheSavedUsd?: number;
  localSavedUsd?: number;
  costUsd: number;
  source: UsageSource;
  routingTier?: UsageRoutingTier;
}

export interface UsageBudgetConfig {
  monthlyBudgetUsd: number | null;
  dailyTokenLimit: number | null;
  showTopbarPill: boolean;
  softStopEnabled: boolean;
}

export interface BudgetGateResult {
  status: 'ok' | 'warning_80' | 'soft_stop';
  reason: string | null;
  monthPct: number | null;
  todayPct: number | null;
}

export class BudgetSoftStopError extends Error {
  readonly code = 'BUDGET_SOFT_STOP' as const;
  readonly details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'BudgetSoftStopError';
    this.details = details;
  }
}

export interface UsageBucket {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface DailyUsagePoint {
  date: string;
  label: string;
  calls: number;
  totalTokens: number;
  costUsd: number;
}

export interface SessionUsageRank {
  sessionId: string;
  title: string;
  mode: Mode;
  calls: number;
  totalTokens: number;
  costUsd: number;
  lastActiveAt: string;
}

export interface UsageEfficiencyMetrics {
  monthCacheHitRatePct: number;
  monthCacheReadTokens: number;
  monthCacheCreationTokens: number;
  monthCacheSavedUsd: number;
  monthLocalCallsPct: number;
  monthLocalTokens: number;
  monthLocalSavedUsd: number;
  monthTotalSavedUsd: number;
}

export interface UsageSummary {
  today: UsageBucket;
  last7Days: UsageBucket;
  month: UsageBucket;
  allTime: UsageBucket;
  session: UsageBucket | null;
  byMode: Record<Mode, UsageBucket>;
  byProvider: Record<string, UsageBucket>;
  byTier: Record<string, UsageBucket>;
  dailySeries: DailyUsagePoint[];
  topSessions: SessionUsageRank[];
  efficiency: UsageEfficiencyMetrics;
  insights: string[];
  budget: UsageBudgetConfig & {
    monthRemainingUsd: number | null;
    monthPct: number | null;
    todayRemainingTokens: number | null;
    todayPct: number | null;
  };
  note: string;
}

interface PersistedUsageFile {
  budget: UsageBudgetConfig;
  events: UsageEvent[];
}

function getModelRatesPerMillion(
  provider: ProviderId,
  model: string,
): { inPerM: number; outPerM: number } {
  if (provider === 'ollama') return { inPerM: 0, outPerM: 0 };
  const m = model.toLowerCase();
  if (m.includes('haiku')) return { inPerM: 0.8, outPerM: 4.0 };
  if (m.includes('opus')) return { inPerM: 15.0, outPerM: 75.0 };
  if (m.includes('flash')) return { inPerM: 0.15, outPerM: 0.6 };
  if (provider === 'gemini') return { inPerM: 1.25, outPerM: 10.0 };
  return { inPerM: 3.0, outPerM: 15.0 };
}

export function estimateCostUsd(
  provider: ProviderId,
  model: string,
  usage: TokenUsage,
): number {
  if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd)) {
    return Number(usage.costUsd.toFixed(6));
  }
  if (provider === 'ollama') {
    return 0;
  }

  const { inPerM, outPerM } = getModelRatesPerMillion(provider, model);
  const cacheRead = Math.max(0, usage.cacheReadInputTokens ?? 0);
  const cacheCreation = Math.max(0, usage.cacheCreationInputTokens ?? 0);
  const cost =
    (usage.inputTokens / 1_000_000) * inPerM +
    (cacheRead / 1_000_000) * (inPerM * 0.1) +
    (cacheCreation / 1_000_000) * (inPerM * 1.25) +
    (usage.outputTokens / 1_000_000) * outPerM;
  return Number(cost.toFixed(6));
}

export function estimateCacheSavedUsd(
  provider: ProviderId,
  model: string,
  usage: TokenUsage,
): number {
  if (provider === 'ollama') return 0;
  const cacheRead = Math.max(0, usage.cacheReadInputTokens ?? 0);
  if (cacheRead === 0) return 0;
  const { inPerM } = getModelRatesPerMillion(provider, model);
  // 90 % d'économie sur chaque token servi depuis le Prompt Cache (0.1x vs 1.0x)
  return Number(((cacheRead / 1_000_000) * inPerM * 0.9).toFixed(6));
}

export function estimateLocalSavedUsd(provider: ProviderId, usage: TokenUsage): number {
  if (provider !== 'ollama') return 0;
  // Coût équivalent évité par rapport à un appel cloud standard (Sonnet 3 $/M in, 15 $/M out)
  const saved = (usage.inputTokens / 1_000_000) * 3.0 + (usage.outputTokens / 1_000_000) * 15.0;
  return Number(saved.toFixed(6));
}

function emptyBucket(): UsageBucket {
  return { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };
}

function addToBucket(bucket: UsageBucket, ev: UsageEvent): void {
  bucket.calls += 1;
  bucket.inputTokens += ev.inputTokens;
  bucket.outputTokens += ev.outputTokens;
  bucket.totalTokens += ev.inputTokens + ev.outputTokens;
  bucket.costUsd = Number((bucket.costUsd + ev.costUsd).toFixed(6));
}

function toDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const DAY_LABELS = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];

export class UsageTracker {
  private readonly filePath?: string;
  private budget: UsageBudgetConfig = {
    monthlyBudgetUsd: null,
    dailyTokenLimit: null,
    showTopbarPill: true,
    softStopEnabled: false,
  };
  private events: UsageEvent[] = [];

  constructor(stateDir?: string) {
    if (stateDir) {
      this.filePath = path.join(path.resolve(stateDir), 'usage.json');
      this.load();
    }
  }

  record(input: {
    sessionId: string;
    sessionTitle?: string;
    mode: Mode;
    provider: ProviderId;
    model: string;
    usage: TokenUsage;
    source: UsageSource;
    routingTier?: UsageRoutingTier;
    timestamp?: string;
  }): UsageEvent {
    const cacheRead = Math.max(0, input.usage.cacheReadInputTokens ?? 0);
    const cacheCreation = Math.max(0, input.usage.cacheCreationInputTokens ?? 0);
    const cacheSavedUsd = estimateCacheSavedUsd(input.provider, input.model, input.usage);
    const localSavedUsd = estimateLocalSavedUsd(input.provider, input.usage);
    const ev: UsageEvent = {
      timestamp: input.timestamp ?? new Date().toISOString(),
      sessionId: input.sessionId,
      sessionTitle: input.sessionTitle,
      mode: input.mode,
      provider: input.provider,
      model: input.model,
      inputTokens: input.usage.inputTokens,
      outputTokens: input.usage.outputTokens,
      ...(cacheRead > 0 ? { cacheReadInputTokens: cacheRead } : {}),
      ...(cacheCreation > 0 ? { cacheCreationInputTokens: cacheCreation } : {}),
      ...(cacheSavedUsd > 0 ? { cacheSavedUsd } : {}),
      ...(localSavedUsd > 0 ? { localSavedUsd } : {}),
      costUsd: estimateCostUsd(input.provider, input.model, input.usage),
      source: input.source,
      routingTier: input.routingTier ?? 'standard',
    };
    this.events.push(ev);
    if (this.events.length > 5000) {
      this.events = this.events.slice(-5000);
    }
    this.persist();
    return ev;
  }

  updateBudget(patch: Partial<UsageBudgetConfig>): UsageBudgetConfig {
    if ('monthlyBudgetUsd' in patch) {
      const val = patch.monthlyBudgetUsd;
      this.budget.monthlyBudgetUsd =
        val !== null && val !== undefined && Number.isFinite(Number(val)) && Number(val) > 0
          ? Number(val)
          : null;
    }
    if ('dailyTokenLimit' in patch) {
      const val = patch.dailyTokenLimit;
      this.budget.dailyTokenLimit =
        val !== null && val !== undefined && Number.isFinite(Number(val)) && Number(val) > 0
          ? Math.round(Number(val))
          : null;
    }
    if (typeof patch.showTopbarPill === 'boolean') {
      this.budget.showTopbarPill = patch.showTopbarPill;
    }
    if (typeof patch.softStopEnabled === 'boolean') {
      this.budget.softStopEnabled = patch.softStopEnabled;
    }
    this.persist();
    return { ...this.budget };
  }

  checkBudgetGate(now: Date = new Date()): BudgetGateResult {
    const summary = this.getSummary(undefined, now);
    const { monthPct, todayPct, monthlyBudgetUsd, dailyTokenLimit } = summary.budget;

    const monthHit = monthPct !== null && monthPct >= 100;
    const dayHit = todayPct !== null && todayPct >= 100;

    if ((monthHit || dayHit) && this.budget.softStopEnabled) {
      const reasons: string[] = [];
      if (monthHit && monthlyBudgetUsd !== null) {
        reasons.push(`budget mensuel atteint (${monthPct}% de $${monthlyBudgetUsd})`);
      }
      if (dayHit && dailyTokenLimit !== null) {
        reasons.push(`plafond journalier atteint (${todayPct}% de ${dailyTokenLimit.toLocaleString('fr-FR')} tok)`);
      }
      return {
        status: 'soft_stop',
        reason: `Soft-Stop activé : ${reasons.join(' et ')}. Tu peux forcer ce tour ou basculer en Ollama local (0 $).`,
        monthPct,
        todayPct,
      };
    }

    const maxPct = Math.max(monthPct ?? 0, todayPct ?? 0);
    if (maxPct >= 80) {
      return {
        status: 'warning_80',
        reason: `Attention : tu as atteint ${maxPct}% de ton plafond configuré.`,
        monthPct,
        todayPct,
      };
    }

    return { status: 'ok', reason: null, monthPct, todayPct };
  }

  reset(): void {
    this.events = [];
    this.persist();
  }

  getSummary(sessionId?: string, now: Date = new Date()): UsageSummary {
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const sevenDaysAgo = now.getTime() - 7 * 24 * 60 * 60 * 1000;
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

    const today = emptyBucket();
    const last7Days = emptyBucket();
    const month = emptyBucket();
    const allTime = emptyBucket();
    const session = sessionId ? emptyBucket() : null;
    const byMode: Record<Mode, UsageBucket> = {
      pro: emptyBucket(),
      perso: emptyBucket(),
    };
    const byProvider: Record<string, UsageBucket> = {};
    const byTier: Record<string, UsageBucket> = {};

    // Prépare les 7 derniers jours pour la courbe d'évolution
    const dailyMap = new Map<string, DailyUsagePoint>();
    for (let offset = 6; offset >= 0; offset--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
      const key = toDayKey(d);
      dailyMap.set(key, {
        date: key,
        label: DAY_LABELS[d.getDay()],
        calls: 0,
        totalTokens: 0,
        costUsd: 0,
      });
    }

    // Agrégation multi-sessions conservée d'une session à l'autre
    const sessionMap = new Map<string, SessionUsageRank>();
    let monthCacheReadTokens = 0;
    let monthCacheCreationTokens = 0;
    let monthCacheSavedUsd = 0;
    let monthCloudInputBase = 0;
    let monthLocalTokens = 0;
    let monthLocalSavedUsd = 0;
    let monthLocalCalls = 0;

    for (const ev of this.events) {
      const evDate = new Date(ev.timestamp);
      const ts = evDate.getTime();
      addToBucket(allTime, ev);
      if (ts >= startOfDay) addToBucket(today, ev);
      if (ts >= sevenDaysAgo) addToBucket(last7Days, ev);
      if (ts >= startOfMonth) {
        addToBucket(month, ev);
        addToBucket(byMode[ev.mode], ev);
        if (!byProvider[ev.provider]) byProvider[ev.provider] = emptyBucket();
        addToBucket(byProvider[ev.provider], ev);
        const tierKey = ev.routingTier ?? 'standard';
        if (!byTier[tierKey]) byTier[tierKey] = emptyBucket();
        addToBucket(byTier[tierKey], ev);

        if (ev.provider === 'ollama') {
          monthLocalCalls += 1;
          monthLocalTokens += ev.inputTokens + ev.outputTokens;
          const savedLocal =
            typeof ev.localSavedUsd === 'number'
              ? ev.localSavedUsd
              : estimateLocalSavedUsd('ollama', {
                  inputTokens: ev.inputTokens,
                  outputTokens: ev.outputTokens,
                });
          monthLocalSavedUsd += savedLocal;
        } else {
          const cr = Math.max(0, ev.cacheReadInputTokens ?? 0);
          const cc = Math.max(0, ev.cacheCreationInputTokens ?? 0);
          monthCacheReadTokens += cr;
          monthCacheCreationTokens += cc;
          monthCloudInputBase += ev.inputTokens + cr + cc;
          const savedCache =
            typeof ev.cacheSavedUsd === 'number'
              ? ev.cacheSavedUsd
              : estimateCacheSavedUsd(ev.provider, ev.model, {
                  inputTokens: ev.inputTokens,
                  outputTokens: ev.outputTokens,
                  cacheReadInputTokens: cr,
                });
          monthCacheSavedUsd += savedCache;
        }
      }
      if (session && ev.sessionId === sessionId) {
        addToBucket(session, ev);
      }

      const dayPoint = dailyMap.get(toDayKey(evDate));
      if (dayPoint) {
        dayPoint.calls += 1;
        dayPoint.totalTokens += ev.inputTokens + ev.outputTokens;
        dayPoint.costUsd = Number((dayPoint.costUsd + ev.costUsd).toFixed(6));
      }

      const existingSess = sessionMap.get(ev.sessionId);
      const tokens = ev.inputTokens + ev.outputTokens;
      if (existingSess) {
        existingSess.calls += 1;
        existingSess.totalTokens += tokens;
        existingSess.costUsd = Number((existingSess.costUsd + ev.costUsd).toFixed(6));
        if (ev.timestamp > existingSess.lastActiveAt) {
          existingSess.lastActiveAt = ev.timestamp;
        }
        if (ev.sessionTitle && existingSess.title.startsWith('Session ')) {
          existingSess.title = ev.sessionTitle;
        }
      } else {
        sessionMap.set(ev.sessionId, {
          sessionId: ev.sessionId,
          title: ev.sessionTitle || `Session ${ev.mode.toUpperCase()} (${ev.sessionId.slice(0, 8)})`,
          mode: ev.mode,
          calls: 1,
          totalTokens: tokens,
          costUsd: ev.costUsd,
          lastActiveAt: ev.timestamp,
        });
      }
    }

    const dailySeries = Array.from(dailyMap.values());
    const topSessions = Array.from(sessionMap.values())
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 6);

    const efficiency: UsageEfficiencyMetrics = {
      monthCacheHitRatePct:
        monthCloudInputBase > 0
          ? Math.min(100, Math.round((monthCacheReadTokens / monthCloudInputBase) * 100))
          : 0,
      monthCacheReadTokens,
      monthCacheCreationTokens,
      monthCacheSavedUsd: Number(monthCacheSavedUsd.toFixed(4)),
      monthLocalCallsPct:
        month.calls > 0 ? Math.min(100, Math.round((monthLocalCalls / month.calls) * 100)) : 0,
      monthLocalTokens,
      monthLocalSavedUsd: Number(monthLocalSavedUsd.toFixed(4)),
      monthTotalSavedUsd: Number((monthCacheSavedUsd + monthLocalSavedUsd).toFixed(4)),
    };

    const insights = this.buildInsights(month, topSessions, byProvider, byTier, efficiency);

    const monthRemainingUsd =
      this.budget.monthlyBudgetUsd !== null
        ? Number(Math.max(0, this.budget.monthlyBudgetUsd - month.costUsd).toFixed(4))
        : null;
    const monthPct =
      this.budget.monthlyBudgetUsd !== null
        ? Math.min(100, Math.round((month.costUsd / this.budget.monthlyBudgetUsd) * 100))
        : null;

    const todayRemainingTokens =
      this.budget.dailyTokenLimit !== null
        ? Math.max(0, this.budget.dailyTokenLimit - today.totalTokens)
        : null;
    const todayPct =
      this.budget.dailyTokenLimit !== null
        ? Math.min(100, Math.round((today.totalTokens / this.budget.dailyTokenLimit) * 100))
        : null;

    return {
      today,
      last7Days,
      month,
      allTime,
      session,
      byMode,
      byProvider,
      byTier,
      dailySeries,
      topSessions,
      efficiency,
      insights,
      budget: {
        ...this.budget,
        monthRemainingUsd,
        monthPct,
        todayRemainingTokens,
        todayPct,
      },
      note:
        'Historique conservé entre sessions dans state/usage.json (0600). Tokens mesurés localement, coûts estimés (Ollama = 0 $).',
    };
  }

  private buildInsights(
    month: UsageBucket,
    topSessions: SessionUsageRank[],
    byProvider: Record<string, UsageBucket>,
    byTier: Record<string, UsageBucket>,
    efficiency: UsageEfficiencyMetrics,
  ): string[] {
    if (month.calls === 0) {
      return ['Aucune donnée ce mois-ci — commence à discuter avec Brad pour activer l’analyse.'];
    }

    const insights: string[] = [];
    const avgTokens = Math.round(month.totalTokens / month.calls);
    const avgCost = month.costUsd / month.calls;
    insights.push(
      `Moyenne ce mois : ${avgTokens.toLocaleString('fr-FR')} tokens/appel (~$${avgCost.toFixed(4)}/appel sur ${month.calls} appels).`,
    );

    if (efficiency.monthCacheReadTokens > 0) {
      insights.push(
        `Prompt Caching actif : ${efficiency.monthCacheHitRatePct} % des tokens d’entrée Cloud servis depuis le cache (${efficiency.monthCacheReadTokens.toLocaleString('fr-FR')} tok · ~$${efficiency.monthCacheSavedUsd.toFixed(3)} économisés).`,
      );
    }

    if (efficiency.monthLocalTokens > 0) {
      insights.push(
        `Ollama local (0 $) : ${efficiency.monthLocalCallsPct} % des appels (${efficiency.monthLocalTokens.toLocaleString('fr-FR')} tok · ~$${efficiency.monthLocalSavedUsd.toFixed(3)} économisés vs cloud).`,
      );
    }

    const fastCalls = (byTier.fast?.calls ?? 0) + (byProvider.ollama?.calls ?? 0);
    if (fastCalls > 0) {
      const pct = Math.min(100, Math.round((fastCalls / month.calls) * 100));
      insights.push(
        `Routage économe (modèles rapides / Ollama local) : ${pct} % des appels ce mois-ci.`,
      );
    }

    if (topSessions.length >= 2 && month.totalTokens > 0) {
      const top = topSessions[0];
      const share = Math.round((top.totalTokens / month.totalTokens) * 100);
      if (share >= 55) {
        insights.push(
          `Concentration : « ${top.title} » pèse ${share} % de ta conso — ouvrir un nouveau chat par sujet limite le contexte renvoyé.`,
        );
      }
    }

    if (month.inputTokens > month.outputTokens * 8 && month.calls >= 3) {
      insights.push(
        `Ratio entrée/sortie élevé (${Math.round(month.inputTokens / Math.max(1, month.outputTokens))}:1) : privilégie des conversations courtes et les Skills uniquement quand nécessaires.`,
      );
    }

    return insights;
  }

  reload(): void {
    this.events = [];
    this.load();
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedUsageFile>;
      if (parsed.budget) {
        this.budget = { ...this.budget, ...parsed.budget };
      }
      if (Array.isArray(parsed.events)) {
        this.events = parsed.events;
      }
    } catch {
      // Repart proprement
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const payload: PersistedUsageFile = {
      budget: this.budget,
      events: this.events,
    };
    atomicWriteJsonSync(this.filePath, payload);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Ignoré hors POSIX
    }
  }
}
