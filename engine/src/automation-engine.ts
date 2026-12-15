import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { ExecutionPolicy, Mode, PolicyError, ResponseDepth } from './types.js';

export type AutomationTrigger =
  | { kind: 'cron'; expression: string }
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'manual' };

export interface AutomationSpec {
  id: string;
  name: string;
  description: string;
  mode: Mode;
  enabled: boolean;
  trigger: AutomationTrigger;
  prompt: string;
  depth: ResponseDepth;
  executionPolicy: 'ask' | 'flow'; // JAMAIS 'auto' (aucune écriture Tier 2 silencieuse en background)
  folderId?: string | null;
  skills?: string[];
  saveToMemory?: boolean;
  allowReadOnlyWebSearch?: boolean;
  reuseSession?: boolean;
  maxDailyRuns: number;
  source: 'yaml_template' | 'custom';
  createdAt?: string;
  updatedAt?: string;
}

export interface AutomationRunRecord {
  runId: string;
  automationId: string;
  mode: Mode;
  triggerSource: 'schedule' | 'manual';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: 'ok' | 'error' | 'skipped_quota';
  sessionId?: string;
  replyPreview?: string;
  error?: string;
}

export interface AutomationView extends AutomationSpec {
  running: boolean;
  runsToday: number;
  lastRun?: AutomationRunRecord;
}

interface PersistedAutomationsState {
  version: 1;
  custom: AutomationSpec[];
  templateOverrides: Record<
    string,
    Partial<
      Pick<
        AutomationSpec,
        | 'enabled'
        | 'trigger'
        | 'prompt'
        | 'depth'
        | 'saveToMemory'
        | 'allowReadOnlyWebSearch'
        | 'reuseSession'
        | 'folderId'
        | 'maxDailyRuns'
      >
    >
  >;
  recentRuns: AutomationRunRecord[];
}

export interface AutomationRunnerCallbacks {
  executeAutomationTurn: (spec: AutomationSpec) => Promise<{
    sessionId: string;
    reply: string;
  }>;
  onActivity?: (ev: {
    automationId: string;
    name: string;
    mode: Mode;
    status: 'running' | 'done' | 'error';
    detail: string;
  }) => void;
}

/**
 * Parse un champ cron standard (ex: "*", "* /15", "1-5", "0,30", "1-5/2").
 */
function matchesCronField(field: string, value: number, min: number, max: number): boolean {
  const trimmed = field.trim();
  if (!trimmed || trimmed === '*') return true;
  const parts = trimmed.split(',');
  for (const part of parts) {
    const p = part.trim();
    if (!p) continue;
    const [rangePart, stepPart] = p.split('/');
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) return false;

    if (rangePart === '*') {
      if ((value - min) % step === 0) return true;
      continue;
    }
    if (rangePart.includes('-')) {
      const [aStr, bStr] = rangePart.split('-');
      const a = Number(aStr);
      const b = Number(bStr);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
        return false;
      }
      if (value >= a && value <= b && (value - a) % step === 0) return true;
      continue;
    }
    const exact = Number(rangePart);
    if (!Number.isInteger(exact) || exact < min || exact > max) return false;
    if (exact === value) return true;
  }
  return false;
}

/**
 * Valide une expression cron 5 champs standard : `min hour dom month dow`.
 * dow: 0 ou 7 = dimanche, 1 = lundi … 6 = samedi.
 */
export function isValidCronExpression(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const bounds: Array<[number, number]> = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  for (let i = 0; i < 5; i += 1) {
    const [min, max] = bounds[i];
    const parts = fields[i].split(',');
    for (const part of parts) {
      const trimmedPart = part.trim();
      if (!trimmedPart) return false;
      const slashParts = trimmedPart.split('/');
      if (slashParts.length > 2) return false;
      const [rangePart, stepPart] = slashParts;
      if (!rangePart) return false;
      if (stepPart !== undefined) {
        if (!stepPart || !/^\d+$/.test(stepPart)) return false;
        const step = Number(stepPart);
        if (!Number.isInteger(step) || step <= 0) return false;
      }
      if (rangePart === '*') continue;
      if (rangePart.includes('-')) {
        const rangeSegs = rangePart.split('-');
        if (rangeSegs.length !== 2) return false;
        const [aStr, bStr] = rangeSegs;
        if (!/^\d+$/.test(aStr) || !/^\d+$/.test(bStr)) return false;
        const a = Number(aStr);
        const b = Number(bStr);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
          return false;
        }
      } else {
        if (!/^\d+$/.test(rangePart)) return false;
        const exact = Number(rangePart);
        if (!Number.isInteger(exact) || exact < min || exact > max) return false;
      }
    }
  }
  return true;
}

export function matchesCronExpression(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const minute = date.getMinutes();
  const hour = date.getHours();
  const dom = date.getDate();
  const month = date.getMonth() + 1;
  const dow = date.getDay(); // 0 = dimanche .. 6 = samedi
  const dowMatches =
    matchesCronField(fields[4], dow, 0, 7) ||
    (dow === 0 && matchesCronField(fields[4], 7, 0, 7));

  return (
    matchesCronField(fields[0], minute, 0, 59) &&
    matchesCronField(fields[1], hour, 0, 23) &&
    matchesCronField(fields[2], dom, 1, 31) &&
    matchesCronField(fields[3], month, 1, 12) &&
    dowMatches
  );
}

function slugifyAutomationId(raw: string): string {
  return (
    raw
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || `auto-${Date.now().toString(36)}`
  );
}

function minuteKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}T${date.getHours()}:${date.getMinutes()}`;
}

function dayKey(isoOrDate: string | Date): string {
  const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function sanitizeTrigger(raw: unknown): AutomationTrigger {
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (obj.kind === 'cron' && typeof obj.expression === 'string') {
      const expr = obj.expression.trim();
      if (!isValidCronExpression(expr)) {
        throw new Error(`Expression cron invalide (5 champs attendus) : "${expr}"`);
      }
      return { kind: 'cron', expression: expr };
    }
    if (obj.kind === 'interval') {
      const mins = Math.max(5, Math.min(1440, Math.floor(Number(obj.everyMinutes) || 60)));
      return { kind: 'interval', everyMinutes: mins };
    }
  }
  return { kind: 'manual' };
}

function sanitizeExecutionPolicy(raw: unknown): 'ask' | 'flow' {
  // Garde-fou dur : les automations en arrière-plan ne peuvent JAMAIS passer en 'auto' (zéro écriture Tier 2 silencieuse)
  return raw === 'ask' ? 'ask' : 'flow';
}

export class AutomationEngine {
  private readonly brainAutomationsDir: string;
  private readonly stateFilePath: string | null;
  private readonly callbacks: AutomationRunnerCallbacks;
  private templates = new Map<string, AutomationSpec>();
  private state: PersistedAutomationsState = {
    version: 1,
    custom: [],
    templateOverrides: {},
    recentRuns: [],
  };
  private readonly runningIds = new Set<string>();
  private readonly lastTriggeredMinuteById = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(options: {
    brainRoot: string;
    stateDir?: string;
    callbacks: AutomationRunnerCallbacks;
  }) {
    this.brainAutomationsDir = path.join(path.resolve(options.brainRoot), 'automations');
    this.stateFilePath = options.stateDir
      ? path.join(path.resolve(options.stateDir), 'automations.json')
      : null;
    this.callbacks = options.callbacks;
    this.reload();
  }

  reload(): void {
    this.templates.clear();
    if (fs.existsSync(this.brainAutomationsDir)) {
      const files = fs
        .readdirSync(this.brainAutomationsDir)
        .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
        .sort();
      for (const file of files) {
        try {
          const raw = fs.readFileSync(path.join(this.brainAutomationsDir, file), 'utf8');
          const parsed = YAML.parse(raw) as Record<string, unknown>;
          if (!parsed || typeof parsed !== 'object') continue;
          const mode = parsed.mode === 'pro' || parsed.mode === 'perso' ? parsed.mode : null;
          const prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : '';
          if (!mode || !prompt) continue;
          const id = slugifyAutomationId(
            typeof parsed.id === 'string' ? parsed.id : path.basename(file, path.extname(file)),
          );
          const spec: AutomationSpec = {
            id,
            name:
              typeof parsed.name === 'string' && parsed.name.trim()
                ? parsed.name.trim().slice(0, 120)
                : id,
            description:
              typeof parsed.description === 'string' ? parsed.description.trim().slice(0, 320) : '',
            mode,
            enabled: Boolean(parsed.enabled ?? false),
            trigger: sanitizeTrigger(parsed.trigger),
            prompt: prompt.slice(0, 4000),
            depth:
              parsed.depth === 'express' || parsed.depth === 'deep' ? parsed.depth : 'balanced',
            executionPolicy: sanitizeExecutionPolicy(parsed.executionPolicy),
            folderId: typeof parsed.folderId === 'string' ? parsed.folderId : null,
            skills: Array.isArray(parsed.skills) ? parsed.skills.map(String).slice(0, 6) : [],
            saveToMemory: Boolean(parsed.saveToMemory ?? false),
            allowReadOnlyWebSearch: Boolean(parsed.allowReadOnlyWebSearch ?? false),
            reuseSession: parsed.reuseSession !== false,
            maxDailyRuns: Math.max(1, Math.min(24, Math.floor(Number(parsed.maxDailyRuns) || 6))),
            source: 'yaml_template',
          };
          this.templates.set(id, spec);
        } catch {
          // Ignore YAML malformé sans faire planter le moteur
        }
      }
    }

    if (this.stateFilePath && fs.existsSync(this.stateFilePath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(this.stateFilePath, 'utf8'),
        ) as Partial<PersistedAutomationsState>;
        this.state = {
          version: 1,
          custom: Array.isArray(parsed.custom) ? parsed.custom : [],
          templateOverrides:
            parsed.templateOverrides && typeof parsed.templateOverrides === 'object'
              ? parsed.templateOverrides
              : {},
          recentRuns: Array.isArray(parsed.recentRuns) ? parsed.recentRuns.slice(0, 60) : [],
        };
      } catch {
        this.state = { version: 1, custom: [], templateOverrides: {}, recentRuns: [] };
      }
    }
  }

  private persist(): void {
    if (!this.stateFilePath) return;
    atomicWriteJsonSync(this.stateFilePath, this.state);
  }

  private resolveAllSpecs(): AutomationSpec[] {
    const out: AutomationSpec[] = [];
    for (const tpl of this.templates.values()) {
      const ov = this.state.templateOverrides[tpl.id];
      out.push(
        ov
          ? {
              ...tpl,
              ...ov,
              mode: tpl.mode, // Le mode d'un template est verrouillé
              executionPolicy: sanitizeExecutionPolicy(tpl.executionPolicy),
              source: 'yaml_template',
            }
          : tpl,
      );
    }
    for (const c of this.state.custom) {
      out.push({
        ...c,
        executionPolicy: sanitizeExecutionPolicy(c.executionPolicy),
        source: 'custom',
      });
    }
    return out;
  }

  private countRunsToday(automationId: string, now = new Date()): number {
    const today = dayKey(now);
    return this.state.recentRuns.filter(
      (r) =>
        r.automationId === automationId &&
        r.status !== 'skipped_quota' &&
        dayKey(r.startedAt) === today,
    ).length;
  }

  list(mode?: Mode): AutomationView[] {
    const now = new Date();
    return this.resolveAllSpecs()
      .filter((s) => !mode || s.mode === mode)
      .map((spec) => {
        const lastRun = this.state.recentRuns.find((r) => r.automationId === spec.id);
        return {
          ...spec,
          running: this.runningIds.has(spec.id),
          runsToday: this.countRunsToday(spec.id, now),
          ...(lastRun ? { lastRun } : {}),
        };
      });
  }

  get(id: string, mode?: Mode): AutomationView | undefined {
    const found = this.list(mode).find((a) => a.id === id);
    return found;
  }

  listRecentRuns(mode?: Mode, limit = 25): AutomationRunRecord[] {
    return this.state.recentRuns
      .filter((r) => !mode || r.mode === mode)
      .slice(0, limit);
  }

  upsert(input: {
    id?: string;
    name: string;
    description?: string;
    mode: Mode;
    enabled?: boolean;
    trigger: AutomationTrigger;
    prompt: string;
    depth?: ResponseDepth;
    executionPolicy?: ExecutionPolicy;
    folderId?: string | null;
    skills?: string[];
    saveToMemory?: boolean;
    allowReadOnlyWebSearch?: boolean;
    reuseSession?: boolean;
    maxDailyRuns?: number;
  }): AutomationView {
    const name = (input.name ?? '').trim().slice(0, 120);
    const prompt = (input.prompt ?? '').trim().slice(0, 4000);
    if (!name || !prompt) {
      throw new Error('Nom et prompt requis pour créer une automation.');
    }
    const trigger = sanitizeTrigger(input.trigger);
    const nowIso = new Date().toISOString();

    const id = slugifyAutomationId(input.id || name);
    if (this.templates.has(id)) {
      const tpl = this.templates.get(id)!;
      if (tpl.mode !== input.mode) {
        throw new PolicyError(
          'POLICY_DENIED_SCOPE',
          `Impossible de modifier une automation ${tpl.mode.toUpperCase()} depuis le mode ${input.mode.toUpperCase()}.`,
          { id, expectedMode: tpl.mode, actualMode: input.mode },
        );
      }
      this.state.templateOverrides[id] = {
        enabled: input.enabled ?? tpl.enabled,
        trigger,
        prompt,
        depth: input.depth ?? tpl.depth,
        saveToMemory: input.saveToMemory ?? tpl.saveToMemory,
        allowReadOnlyWebSearch:
          input.allowReadOnlyWebSearch !== undefined
            ? Boolean(input.allowReadOnlyWebSearch)
            : tpl.allowReadOnlyWebSearch,
        reuseSession:
          input.reuseSession !== undefined ? Boolean(input.reuseSession) : tpl.reuseSession,
        folderId: input.folderId !== undefined ? input.folderId : tpl.folderId,
        maxDailyRuns: input.maxDailyRuns
          ? Math.max(1, Math.min(24, Math.floor(input.maxDailyRuns)))
          : tpl.maxDailyRuns,
      };
      this.persist();
      return this.get(id)!;
    }

    const existingIdx = this.state.custom.findIndex((c) => c.id === id);
    if (existingIdx >= 0 && this.state.custom[existingIdx].mode !== input.mode) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Étanchéité PRO/PERSO : impossible de modifier une automation ${this.state.custom[existingIdx].mode.toUpperCase()} depuis ${input.mode.toUpperCase()}.`,
        { id },
      );
    }

    const spec: AutomationSpec = {
      id,
      name,
      description: (input.description ?? '').trim().slice(0, 320),
      mode: input.mode,
      enabled: Boolean(input.enabled ?? true),
      trigger,
      prompt,
      depth: input.depth === 'express' || input.depth === 'deep' ? input.depth : 'balanced',
      executionPolicy: sanitizeExecutionPolicy(input.executionPolicy),
      folderId: input.folderId ?? null,
      skills: Array.isArray(input.skills) ? input.skills.map(String).slice(0, 6) : [],
      saveToMemory: Boolean(input.saveToMemory ?? false),
      allowReadOnlyWebSearch: Boolean(input.allowReadOnlyWebSearch ?? false),
      reuseSession: input.reuseSession !== false,
      maxDailyRuns: Math.max(1, Math.min(24, Math.floor(Number(input.maxDailyRuns) || 6))),
      source: 'custom',
      createdAt: existingIdx >= 0 ? this.state.custom[existingIdx].createdAt : nowIso,
      updatedAt: nowIso,
    };

    if (existingIdx >= 0) this.state.custom[existingIdx] = spec;
    else this.state.custom.push(spec);
    this.persist();
    return this.get(id)!;
  }

  patch(
    id: string,
    mode: Mode,
    patch: {
      enabled?: boolean;
      name?: string;
      description?: string;
      trigger?: AutomationTrigger;
      prompt?: string;
      depth?: ResponseDepth;
      saveToMemory?: boolean;
      allowReadOnlyWebSearch?: boolean;
      reuseSession?: boolean;
      folderId?: string | null;
      maxDailyRuns?: number;
    },
  ): AutomationView {
    const existing = this.resolveAllSpecs().find((a) => a.id === id);
    if (!existing) {
      throw new Error(`Automation introuvable : "${id}".`);
    }
    if (existing.mode !== mode) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Étanchéité PRO/PERSO : automation ${existing.mode.toUpperCase()} inaccessible en mode ${mode.toUpperCase()}.`,
        { id, expectedMode: existing.mode, actualMode: mode },
      );
    }
    return this.upsert({
      id: existing.id,
      name: patch.name ?? existing.name,
      description: patch.description ?? existing.description,
      mode: existing.mode,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
      trigger: patch.trigger ?? existing.trigger,
      prompt: patch.prompt ?? existing.prompt,
      depth: patch.depth ?? existing.depth,
      executionPolicy: existing.executionPolicy,
      folderId: patch.folderId !== undefined ? patch.folderId : existing.folderId,
      skills: existing.skills,
      saveToMemory:
        patch.saveToMemory !== undefined ? Boolean(patch.saveToMemory) : existing.saveToMemory,
      allowReadOnlyWebSearch:
        patch.allowReadOnlyWebSearch !== undefined
          ? Boolean(patch.allowReadOnlyWebSearch)
          : existing.allowReadOnlyWebSearch,
      reuseSession:
        patch.reuseSession !== undefined ? Boolean(patch.reuseSession) : existing.reuseSession,
      maxDailyRuns: patch.maxDailyRuns ?? existing.maxDailyRuns,
    });
  }

  delete(id: string, mode: Mode): { deleted: boolean } {
    if (this.templates.has(id)) {
      throw new Error(
        'Les modèles YAML intégrés ne peuvent pas être supprimés (désactive-les simplement).',
      );
    }
    const idx = this.state.custom.findIndex((c) => c.id === id);
    if (idx < 0) return { deleted: false };
    if (this.state.custom[idx].mode !== mode) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Étanchéité PRO/PERSO : suppression refusée hors du mode ${this.state.custom[idx].mode.toUpperCase()}.`,
        { id },
      );
    }
    this.state.custom.splice(idx, 1);
    this.persist();
    return { deleted: true };
  }

  async runNow(
    id: string,
    mode?: Mode,
    triggerSource: 'schedule' | 'manual' = 'manual',
  ): Promise<AutomationRunRecord> {
    const spec = this.resolveAllSpecs().find((a) => a.id === id);
    if (!spec) {
      throw new Error(`Automation introuvable : "${id}".`);
    }
    if (mode && spec.mode !== mode) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Étanchéité PRO/PERSO : impossible d’exécuter une automation ${spec.mode.toUpperCase()} depuis ${mode.toUpperCase()}.`,
        { id, expectedMode: spec.mode, actualMode: mode },
      );
    }
    if (this.runningIds.has(spec.id)) {
      throw new Error(`L’automation "${spec.name}" est déjà en cours d’exécution.`);
    }

    const now = new Date();
    const runsToday = this.countRunsToday(spec.id, now);
    if (triggerSource === 'schedule' && runsToday >= spec.maxDailyRuns) {
      const skipped: AutomationRunRecord = {
        runId: `autorun_${Date.now().toString(36)}`,
        automationId: spec.id,
        mode: spec.mode,
        triggerSource,
        startedAt: now.toISOString(),
        finishedAt: now.toISOString(),
        durationMs: 0,
        status: 'skipped_quota',
        error: `Plafond quotidien atteint (${runsToday}/${spec.maxDailyRuns}).`,
      };
      // Évite que des skipped_quota répétitifs n'évincent les vrais runs (ok/error) et ne contournent maxDailyRuns
      const todayPrefix = now.toISOString().slice(0, 10);
      const alreadyLoggedSkippedToday = this.state.recentRuns.some(
        (r) =>
          r.automationId === spec.id &&
          r.status === 'skipped_quota' &&
          r.startedAt.startsWith(todayPrefix),
      );
      if (!alreadyLoggedSkippedToday) {
        const realRuns = this.state.recentRuns.filter((r) => r.status !== 'skipped_quota').slice(0, 60);
        const skippedRuns = [
          skipped,
          ...this.state.recentRuns.filter((r) => r.status === 'skipped_quota'),
        ].slice(0, 15);
        this.state.recentRuns = [...realRuns, ...skippedRuns].sort((a, b) =>
          b.startedAt.localeCompare(a.startedAt),
        );
        this.persist();
      }
      return skipped;
    }

    this.runningIds.add(spec.id);
    const t0 = Date.now();
    const startedAt = new Date(t0).toISOString();
    this.callbacks.onActivity?.({
      automationId: spec.id,
      name: spec.name,
      mode: spec.mode,
      status: 'running',
      detail: `Exécution ${triggerSource === 'schedule' ? 'planifiée' : 'manuelle'} (${spec.mode.toUpperCase()})…`,
    });

    try {
      const out = await this.callbacks.executeAutomationTurn(spec);
      const record: AutomationRunRecord = {
        runId: `autorun_${Date.now().toString(36)}`,
        automationId: spec.id,
        mode: spec.mode,
        triggerSource,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - t0,
        status: 'ok',
        sessionId: out.sessionId,
        replyPreview: out.reply.replace(/\s+/g, ' ').trim().slice(0, 400),
      };
      this.state.recentRuns.unshift(record);
      this.state.recentRuns = this.state.recentRuns.slice(0, 60);
      this.persist();
      this.callbacks.onActivity?.({
        automationId: spec.id,
        name: spec.name,
        mode: spec.mode,
        status: 'done',
        detail: record.replyPreview?.slice(0, 120) || 'Terminé',
      });
      return record;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const record: AutomationRunRecord = {
        runId: `autorun_${Date.now().toString(36)}`,
        automationId: spec.id,
        mode: spec.mode,
        triggerSource,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - t0,
        status: 'error',
        error: msg.slice(0, 300),
      };
      this.state.recentRuns.unshift(record);
      this.state.recentRuns = this.state.recentRuns.slice(0, 60);
      this.persist();
      this.callbacks.onActivity?.({
        automationId: spec.id,
        name: spec.name,
        mode: spec.mode,
        status: 'error',
        detail: msg.slice(0, 140),
      });
      return record;
    } finally {
      this.runningIds.delete(spec.id);
    }
  }

  private tickInFlight = false;

  /**
   * Évalue toutes les automations actives à l'instant `now` et lance celles dont
   * le trigger cron ou intervalle est échu (anti-doublon par minute + plafond quotidien).
   */
  async tick(now = new Date()): Promise<AutomationRunRecord[]> {
    if (this.tickInFlight) return [];
    this.tickInFlight = true;
    try {
      const mKey = minuteKey(now);
      const specs = this.resolveAllSpecs().filter((s) => s.enabled);
      const due: AutomationSpec[] = [];

      for (const spec of specs) {
        if (this.runningIds.has(spec.id)) continue;
        if (this.lastTriggeredMinuteById.get(spec.id) === mKey) continue;

        if (spec.trigger.kind === 'cron') {
          if (matchesCronExpression(spec.trigger.expression, now)) {
            this.lastTriggeredMinuteById.set(spec.id, mKey);
            due.push(spec);
          }
        } else if (spec.trigger.kind === 'interval') {
          const lastRun = this.state.recentRuns.find(
            (r) => r.automationId === spec.id && r.status !== 'skipped_quota',
          );
          const elapsedMin = lastRun
            ? (now.getTime() - new Date(lastRun.startedAt).getTime()) / 60_000
            : Infinity;
          if (elapsedMin >= spec.trigger.everyMinutes) {
            this.lastTriggeredMinuteById.set(spec.id, mKey);
            due.push(spec);
          }
        }
      }

      const settled = await Promise.allSettled(
        due.map((spec) => this.runNow(spec.id, spec.mode, 'schedule')),
      );
      const results: AutomationRunRecord[] = [];
      for (const item of settled) {
        if (item.status === 'fulfilled') results.push(item.value);
      }
      return results;
    } finally {
      this.tickInFlight = false;
    }
  }

  start(pollIntervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(() => {
        // Non bloquant
      });
    }, pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
