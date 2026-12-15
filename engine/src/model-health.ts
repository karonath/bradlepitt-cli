import os from 'node:os';
import { PolicyGate } from './policy-gate.js';
import { LlmProviderAdapter, Mode, ModelTarget, ProviderId } from './types.js';

export interface OllamaModelCapability {
  name: string;
  capabilities: string[];
  isEmbedding: boolean;
  isVision: boolean;
  isCode: boolean;
  isThinking?: boolean;
  supportsTools?: boolean;
  estimatedBillions: number | null;
  contextLength?: number | null;
  quantization?: string | null;
  family?: string | null;
  sizeGb?: number | null;
  fitsRam?: boolean;
}

export interface OllamaShowMetadata {
  capabilities: string[];
  contextLength: number | null;
  parameterSize: string | null;
  quantization: string | null;
  family: string | null;
  sizeGb?: number | null;
}

export function isEmbeddingModelName(name: string): boolean {
  return /embed|nomic|bge|mxbai|snowflake-arctic-embed/i.test(name);
}

export interface AdaptiveCapabilityMatrix {
  mode: Mode;
  version: number;
  computedAt: string;
  local: {
    ollamaRunning: boolean;
    embeddingModel: string | null;
    reasoningModel: string | null;
    fastModel: string | null;
    codeModel: string | null;
    visionModel: string | null;
    models: OllamaModelCapability[];
  };
  cloud: {
    primaryTarget: ModelTarget | null;
    standardTarget: ModelTarget | null;
    fastTarget: ModelTarget | null;
    visionTarget: ModelTarget | null;
  };
  recommendedByRole: {
    memory: string | null;
    fast: ModelTarget | null;
    standard: ModelTarget | null;
    deep: ModelTarget | null;
    code: ModelTarget | null;
    vision: ModelTarget | null;
    subagentFast: ModelTarget | null;
    subagentPrimary: ModelTarget | null;
  };
  signature: string;
  summaryLine: string;
}

function inferBillionsFromName(name: string): number | null {
  const m = name.toLowerCase().match(/(\d+(?:\.\d+)?)b\b/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function classifyOllamaModelCapability(
  name: string,
  rawCapabilities?: string[],
  meta?: OllamaShowMetadata,
): OllamaModelCapability {
  const low = name.toLowerCase();
  const caps = Array.isArray(rawCapabilities)
    ? Array.from(new Set(rawCapabilities.map((c) => c.toLowerCase())))
    : [];
  const isEmbedding = caps.includes('embedding') || isEmbeddingModelName(low);
  const isVision =
    !isEmbedding &&
    (caps.includes('vision') ||
      /\bgemma[34]\b|-vl\b|vl:|llava|minicpm-v|pixtral|moondream|vision|bakllava|qwen[234].*vl/i.test(low));
  const isCode =
    !isEmbedding &&
    /\bcoder\b|codegemma|codellama|starcoder|devstral|deepseek-coder|qwen.*coder/i.test(low);
  const isThinking =
    !isEmbedding &&
    (caps.includes('thinking') || /\bqwen[34]\b|deepseek-r1|qwq|\bthinking\b/i.test(low));
  const supportsTools =
    !isEmbedding &&
    (caps.includes('tools') || /\bqwen[234]|llama[34]|mistral|devstral|gemma4/i.test(low));
  const parsedParamBillions = meta?.parameterSize
    ? inferBillionsFromName(meta.parameterSize)
    : null;
  const inferredFromDisk =
    meta?.sizeGb && meta.sizeGb >= 1 ? Math.round(meta.sizeGb / 0.65) : null;
  return {
    name,
    capabilities: caps,
    isEmbedding,
    isVision,
    isCode,
    isThinking,
    supportsTools,
    estimatedBillions: inferBillionsFromName(name) ?? parsedParamBillions ?? inferredFromDisk,
    contextLength: meta?.contextLength ?? null,
    quantization: meta?.quantization ?? null,
    family: meta?.family ?? null,
    sizeGb: meta?.sizeGb ?? null,
  };
}

export interface ProviderHealthEntry {
  id: ProviderId;
  isLocal: boolean;
  configured: boolean;
  ok: boolean;
  status: 'ok' | 'degraded' | 'offline' | 'unconfigured' | 'blocked_by_mode' | 'unverified';
  detail: string;
  models: string[];
  latencyMs?: number;
  checkedAt?: string;
  lastError?: string;
  lastCallOkAt?: string;
  lastCallErrorAt?: string;
}

export interface ModelRuntimeStat {
  provider: ProviderId;
  model: string;
  ok: boolean;
  calls: number;
  errors: number;
  lastLatencyMs?: number;
  lastError?: string;
  lastUpdatedAt: string;
}

/**
 * Registre vivant de la santé réelle de tous les providers et modèles (locaux + cloud).
 * Combine :
 *  1. Les sondes actives à 0 token facturé (`healthCheck()` sur les 5 providers)
 *  2. La télémétrie en temps réel de chaque appel LLM (succès, latence, quota, auth expirée)
 * Permet à Brad d'être réellement omniscient sur quels modèles fonctionnent maintenant.
 */
export class ModelHealthRegistry {
  private readonly providerHealth = new Map<ProviderId, ProviderHealthEntry>();
  private readonly modelStats = new Map<string, ModelRuntimeStat>();
  private readonly ollamaCapsCache = new Map<string, string[]>();
  private readonly ollamaMetaCache = new Map<string, OllamaShowMetadata>();
  private matrixVersion = 1;

  bumpVersion(): number {
    this.matrixVersion += 1;
    return this.matrixVersion;
  }

  getOllamaMetadata(modelName: string): OllamaShowMetadata | undefined {
    return this.ollamaMetaCache.get(modelName);
  }

  invalidateOllamaCapsCache(modelName?: string): void {
    if (modelName) {
      this.ollamaCapsCache.delete(modelName);
      this.ollamaMetaCache.delete(modelName);
    } else {
      this.ollamaCapsCache.clear();
      this.ollamaMetaCache.clear();
    }
  }

  removeModelStats(provider: ProviderId, modelName: string): void {
    this.modelStats.delete(`${provider}::${modelName}`);
    const entry = this.providerHealth.get(provider);
    if (entry && entry.models.includes(modelName)) {
      const remaining = entry.models.filter((m) => m !== modelName);
      this.providerHealth.set(provider, {
        ...entry,
        models: remaining,
        ok: provider === 'ollama' ? remaining.length > 0 : entry.ok,
        status: provider === 'ollama' && remaining.length === 0 ? 'offline' : entry.status,
      });
    }
  }

  /**
   * Met à jour uniquement l'entrée Ollama dans le registre de santé à partir de `/api/tags`,
   * sans re-sonder ni écraser le statut des providers cloud (latence < 1 ms).
   */
  updateOllamaLiveModels(models: string[], detail?: string): void {
    const now = new Date().toISOString();
    const ok = models.length > 0;
    const prev = this.providerHealth.get('ollama');
    this.providerHealth.set('ollama', {
      id: 'ollama',
      isLocal: true,
      configured: true,
      ok,
      status: ok ? 'ok' : 'offline',
      detail:
        detail ??
        (ok
          ? `Actif en local (${models.length} modèle(s) : ${models.slice(0, 8).join(', ')}).`
          : 'Ollama local arrêté ou aucun modèle téléchargé.'),
      models: [...models],
      latencyMs: prev?.latencyMs,
      checkedAt: now,
      lastCallOkAt: ok ? (prev?.lastCallOkAt ?? now) : prev?.lastCallOkAt,
    });
  }

  /**
   * Interroge `/api/show` d'Ollama (mis en cache par nom de modèle, timeout court 1.5s)
   * pour récupérer les vraies capacités déclarées (vision, tools, embedding, thinking),
   * la fenêtre de contexte et la quantification, même pour des modèles tout juste sortis (ex. Qwen 4).
   */
  async inspectOllamaCapabilities(
    baseUrl: string,
    modelNames: string[],
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const cleanBase = baseUrl.replace(/\/$/, '');
    const missing = modelNames
      .filter((n) => n && !this.ollamaCapsCache.has(n))
      .slice(0, 24);
    if (missing.length === 0) return;

    // Lit aussi `/api/tags` (1 appel) pour récupérer size, capabilities et context_length sur modèles MLX/safetensors
    const tagsByName = new Map<
      string,
      { capabilities: string[]; sizeGb: number | null; contextLength: number | null; parameterSize: string | null; quantization: string | null; family: string | null }
    >();
    try {
      const tagRes = await fetchImpl(`${cleanBase}/api/tags`, {
        signal: AbortSignal.timeout(1500),
      });
      if (tagRes.ok) {
        const tagJson = (await tagRes.json()) as {
          models?: Array<{
            name?: string;
            size?: number;
            capabilities?: unknown;
            details?: {
              parameter_size?: string;
              quantization_level?: string;
              family?: string;
              context_length?: number;
            };
          }>;
        };
        for (const m of tagJson.models ?? []) {
          if (!m.name) continue;
          tagsByName.set(m.name, {
            capabilities: Array.isArray(m.capabilities)
              ? m.capabilities.filter((c): c is string => typeof c === 'string')
              : [],
            sizeGb: typeof m.size === 'number' && m.size > 0 ? Number((m.size / 1024 ** 3).toFixed(2)) : null,
            contextLength:
              typeof m.details?.context_length === 'number' && Number.isFinite(m.details.context_length)
                ? m.details.context_length
                : null,
            parameterSize: m.details?.parameter_size || null,
            quantization: m.details?.quantization_level || null,
            family: m.details?.family || null,
          });
        }
      }
    } catch {
      // Non bloquant
    }

    await Promise.all(
      missing.map(async (name) => {
        const tagMeta = tagsByName.get(name);
        try {
          const res = await fetchImpl(`${cleanBase}/api/show`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name }),
            signal: AbortSignal.timeout(1500),
          });
          if (!res.ok) {
            if (tagMeta) {
              this.ollamaCapsCache.set(name, tagMeta.capabilities);
              this.ollamaMetaCache.set(name, tagMeta);
            }
            return;
          }
          const data = (await res.json()) as {
            capabilities?: unknown;
            details?: {
              parameter_size?: string;
              quantization_level?: string;
              family?: string;
            };
            model_info?: Record<string, unknown>;
          };
          const showCaps = Array.isArray(data.capabilities)
            ? data.capabilities.filter((c): c is string => typeof c === 'string')
            : [];
          const caps = Array.from(new Set([...(tagMeta?.capabilities ?? []), ...showCaps]));
          let contextLength: number | null = tagMeta?.contextLength ?? null;
          if (data.model_info && typeof data.model_info === 'object') {
            for (const [k, v] of Object.entries(data.model_info)) {
              if (/\.context_length$/i.test(k) && typeof v === 'number' && Number.isFinite(v)) {
                contextLength = v;
                break;
              }
            }
          }
          this.ollamaCapsCache.set(name, caps);
          this.ollamaMetaCache.set(name, {
            capabilities: caps,
            contextLength,
            parameterSize: data.details?.parameter_size || tagMeta?.parameterSize || null,
            quantization: data.details?.quantization_level || tagMeta?.quantization || null,
            family: data.details?.family || tagMeta?.family || null,
            sizeGb: tagMeta?.sizeGb ?? null,
          });
        } catch {
          if (tagMeta) {
            this.ollamaCapsCache.set(name, tagMeta.capabilities);
            this.ollamaMetaCache.set(name, tagMeta);
          }
        }
      }),
    );
  }

  /**
   * Indique si un provider vient d'échouer récemment (cooldown circuit-breaker)
   * afin que MultiLlmRouter le relègue en fin de chaîne plutôt que de perdre des secondes dessus.
   */
  isInCooldown(provider: ProviderId, ttlMs = 60_000): boolean {
    const entry = this.providerHealth.get(provider);
    if (!entry || entry.ok) return false;
    if (entry.status !== 'offline' && entry.status !== 'degraded') return false;
    const refTs = entry.lastCallErrorAt ?? entry.checkedAt;
    if (!refTs) return false;
    const ageMs = Date.now() - new Date(refTs).getTime();
    return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < ttlMs;
  }

  isProviderHealthy(provider: ProviderId): boolean {
    const entry = this.providerHealth.get(provider);
    return Boolean(entry && entry.ok && entry.status === 'ok');
  }

  recordCallSuccess(provider: ProviderId, model: string, latencyMs?: number): void {
    const now = new Date().toISOString();
    const key = `${provider}::${model}`;
    const prev = this.modelStats.get(key);
    this.modelStats.set(key, {
      provider,
      model,
      ok: true,
      calls: (prev?.calls ?? 0) + 1,
      errors: prev?.errors ?? 0,
      lastLatencyMs: latencyMs,
      lastUpdatedAt: now,
    });

    const pPrev = this.providerHealth.get(provider);
    if (pPrev) {
      const models = pPrev.models.includes(model)
        ? pPrev.models
        : [...pPrev.models, model].slice(0, 12);
      this.providerHealth.set(provider, {
        ...pPrev,
        ok: true,
        configured: true,
        status: 'ok',
        models,
        latencyMs: latencyMs ?? pPrev.latencyMs,
        lastCallOkAt: now,
        lastError: undefined,
      });
    } else {
      this.providerHealth.set(provider, {
        id: provider,
        isLocal: provider === 'ollama',
        configured: true,
        ok: true,
        status: 'ok',
        detail: `Appel réussi (${model}${latencyMs ? ` · ${latencyMs} ms` : ''}).`,
        models: [model],
        latencyMs,
        checkedAt: now,
        lastCallOkAt: now,
      });
    }
  }

  recordCallError(provider: ProviderId, model: string, errorMessage: string, latencyMs?: number): void {
    const now = new Date().toISOString();
    const cleanErr = errorMessage.replace(/\s+/g, ' ').trim().slice(0, 220);
    const key = `${provider}::${model}`;
    const prev = this.modelStats.get(key);
    this.modelStats.set(key, {
      provider,
      model,
      ok: false,
      calls: (prev?.calls ?? 0) + 1,
      errors: (prev?.errors ?? 0) + 1,
      lastLatencyMs: latencyMs,
      lastError: cleanErr,
      lastUpdatedAt: now,
    });

    const isAuthOrQuota =
      /401|403|402|429|expired|unauthoriz|invalid.*key|sso|credit|quota|billing|not logged/i.test(
        cleanErr,
      );
    const isOllamaDaemonDown =
      provider === 'ollama' && /ECONNREFUSED|fetch failed|ENOTFOUND|connect/i.test(cleanErr);
    const pPrev = this.providerHealth.get(provider);
    // Pour Ollama, une erreur sur un seul modèle (OOM / tag manquant) ne doit pas marquer tout le démon hors-ligne
    if (provider === 'ollama' && !isOllamaDaemonDown && pPrev && pPrev.ok && pPrev.models.length > 1) {
      this.providerHealth.set(provider, {
        ...pPrev,
        lastError: `${model}: ${cleanErr}`,
        lastCallErrorAt: now,
      });
      return;
    }
    this.providerHealth.set(provider, {
      id: provider,
      isLocal: pPrev?.isLocal ?? provider === 'ollama',
      configured: pPrev?.configured ?? true,
      ok: false,
      status: isAuthOrQuota ? 'degraded' : 'offline',
      detail: `Dernier appel ${model} en échec : ${cleanErr}`,
      models: pPrev?.models ?? [],
      latencyMs: latencyMs ?? pPrev?.latencyMs,
      checkedAt: pPrev?.checkedAt ?? now,
      lastError: cleanErr,
      lastCallOkAt: pPrev?.lastCallOkAt,
      lastCallErrorAt: now,
    });
  }

  async probeAll(
    providers: Record<ProviderId, LlmProviderAdapter>,
    options: { skipProviders?: ProviderId[] } = {},
  ): Promise<ProviderHealthEntry[]> {
    const skip = new Set<ProviderId>(options.skipProviders ?? []);
    const ids = Object.keys(providers) as ProviderId[];
    const now = new Date().toISOString();

    const results = await Promise.all(
      ids.map(async (id): Promise<ProviderHealthEntry> => {
        const adapter = providers[id];
        if (skip.has(id)) {
          return {
            id,
            isLocal: adapter.isLocal,
            configured: adapter.isConfigured(),
            ok: false,
            status: 'blocked_by_mode',
            detail: 'Bloqué par la politique du mode actif.',
            models: [],
            checkedAt: now,
          };
        }

        const configured = adapter.isConfigured();
        const started = Date.now();
        if (adapter.healthCheck) {
          try {
            const probe = await adapter.healthCheck();
            const latencyMs = probe.latencyMs ?? Date.now() - started;
            const prev = this.providerHealth.get(id);
            // Préserve un statut 'degraded' récent (< 5 min) dû à un quota/billing 402/429
            // même si GET /v1/models renvoie 200 OK.
            const recentQuotaDegraded =
              probe.ok &&
              prev?.status === 'degraded' &&
              prev.lastCallErrorAt &&
              /402|429|quota|credit|billing/i.test(prev.lastError ?? '') &&
              Date.now() - new Date(prev.lastCallErrorAt).getTime() < 5 * 60_000;
            const entry: ProviderHealthEntry = {
              id,
              isLocal: adapter.isLocal,
              configured: id === 'ollama' ? probe.ok || configured : configured,
              ok: recentQuotaDegraded ? false : probe.ok,
              status: recentQuotaDegraded
                ? 'degraded'
                : probe.ok
                  ? 'ok'
                  : configured
                    ? 'offline'
                    : 'unconfigured',
              detail: recentQuotaDegraded
                ? `Quota/crédit récemment épuisé (${prev.lastError?.slice(0, 120)}) — clé valide.`
                : probe.detail,
              models: Array.isArray(probe.models) ? probe.models : [],
              latencyMs,
              checkedAt: now,
              lastCallOkAt: prev?.lastCallOkAt,
              lastCallErrorAt: prev?.lastCallErrorAt,
              lastError: recentQuotaDegraded ? prev?.lastError : probe.ok ? undefined : probe.detail,
            };
            this.providerHealth.set(id, entry);
            return entry;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const entry: ProviderHealthEntry = {
              id,
              isLocal: adapter.isLocal,
              configured,
              ok: false,
              status: configured ? 'offline' : 'unconfigured',
              detail: `Sonde en échec : ${msg.slice(0, 180)}`,
              models: [],
              latencyMs: Date.now() - started,
              checkedAt: now,
              lastError: msg.slice(0, 180),
            };
            this.providerHealth.set(id, entry);
            return entry;
          }
        }

        const entry: ProviderHealthEntry = {
          id,
          isLocal: adapter.isLocal,
          configured,
          ok: configured,
          status: configured ? 'unverified' : 'unconfigured',
          detail: configured
            ? 'Configuré (sonde non disponible sur cet adaptateur).'
            : 'Non configuré.',
          models: [],
          checkedAt: now,
        };
        this.providerHealth.set(id, entry);
        return entry;
      }),
    );

    return results;
  }

  getCachedSnapshot(
    providers: Record<ProviderId, LlmProviderAdapter>,
    mode: Mode,
    policyGate: PolicyGate,
  ): {
    providers: ProviderHealthEntry[];
    modelStats: ModelRuntimeStat[];
  } {
    const ids = Object.keys(providers) as ProviderId[];
    const list: ProviderHealthEntry[] = ids.map((id) => {
      const adapter = providers[id];
      const allowed = policyGate.isProviderAllowed(mode, id);
      if (!allowed) {
        return {
          id,
          isLocal: adapter.isLocal,
          configured: adapter.isConfigured(),
          ok: false,
          status: 'blocked_by_mode',
          detail: `Interdit en mode ${mode.toUpperCase()} par PolicyGate.`,
          models: [],
        };
      }
      const cached = this.providerHealth.get(id);
      if (cached) return cached;
      const configured = adapter.isConfigured();
      return {
        id,
        isLocal: adapter.isLocal,
        configured,
        ok: false,
        status: configured ? 'unverified' : 'unconfigured',
        detail: configured
          ? id === 'ollama'
            ? 'Non sondé (lance system_inspect scope:"models" pour vérifier si le démon local tourne).'
            : 'Configuré (non encore sondé).'
          : 'Non configuré.',
        models: [],
      };
    });

    const stats = Array.from(this.modelStats.values()).filter((s) =>
      policyGate.isProviderAllowed(mode, s.provider),
    );
    return { providers: list, modelStats: stats };
  }

  /**
   * Calcule dynamiquement la Matrice de Capacités Réelles pour le mode actif (PRO ou PERSO)
   * à partir de tout ce qui est réellement branché et installé maintenant (zéro nom fantôme codé en dur).
   */
  computeCapabilityMatrix(
    providers: Record<ProviderId, LlmProviderAdapter>,
    mode: Mode,
    policyGate: PolicyGate,
    options: {
      totalRamGbOverride?: number;
      excludedLocalModels?: string[];
      pinnedLocalModel?: string | null;
    } = {},
  ): AdaptiveCapabilityMatrix {
    const snap = this.getCachedSnapshot(providers, mode, policyGate);
    const byId = new Map(snap.providers.map((p) => [p.id, p]));
    const isUsable = (id: ProviderId): boolean => {
      const entry = byId.get(id);
      if (!entry || entry.status === 'blocked_by_mode') return false;
      if (entry.status === 'offline' || entry.status === 'degraded' || entry.status === 'unconfigured') {
        return false;
      }
      return entry.ok || entry.configured;
    };

    const totalRamGb =
      options.totalRamGbOverride ?? Math.max(4, Math.round(os.totalmem() / 1024 ** 3));
    const isAppleSilicon = process.platform === 'darwin' && process.arch === 'arm64';
    const maxAutoRamGb = Math.max(4, Math.round(totalRamGb * (isAppleSilicon ? 0.78 : 0.6)));
    const excludedSet = new Set(options.excludedLocalModels ?? []);
    const pinnedModel = options.pinnedLocalModel?.trim() || null;

    const ollamaEntry = byId.get('ollama');
    const ollamaRunning = Boolean(
      ollamaEntry && ollamaEntry.status === 'ok' && ollamaEntry.models.length > 0,
    );
    const localModels: OllamaModelCapability[] = ollamaRunning
      ? ollamaEntry!.models.map((name) => {
          const cap = classifyOllamaModelCapability(
            name,
            this.ollamaCapsCache.get(name),
            this.ollamaMetaCache.get(name),
          );
          const fitsRam = !cap.sizeGb || cap.sizeGb <= maxAutoRamGb;
          return { ...cap, fitsRam };
        })
      : [];

    const embeddingModel = localModels.find((m) => m.isEmbedding)?.name ?? null;
    const chatModels = localModels.filter((m) => !m.isEmbedding);
    const nonExcludedChatModels = chatModels.filter((m) => !excludedSet.has(m.name));
    const eligibleChatModels =
      nonExcludedChatModels.length > 0 ? nonExcludedChatModels : chatModels;
    // Garde-fou anti-swap macOS : si au moins un modèle tient en RAM, le routage Auto
    // ne promeut JAMAIS un modèle surdimensionné (ex. 33 Go sur Mac 24 Go) par défaut.
    // Le modèle lourd reste 100 % sélectionnable manuellement dans le chat.
    const fittingChatModels = eligibleChatModels.filter((m) => m.fitsRam !== false);
    const autoChatPool = fittingChatModels.length > 0 ? fittingChatModels : eligibleChatModels;
    const visionModels = autoChatPool.filter((m) => m.isVision);
    const codeModels = autoChatPool.filter((m) => m.isCode);

    // Raisonnement local : pondère les capacités réelles /api/show (thinking/tools) + génération + taille,
    // en évitant qu'un modèle purement vision (ex. llava) passe devant un vrai LLM de raisonnement.
    const scorePower = (m: OllamaModelCapability): number => {
      let s = m.estimatedBillions ?? 8;
      if (m.fitsRam === false) s -= 100;
      if (pinnedModel && m.name === pinnedModel && m.fitsRam !== false) s += 80;
      if (/^qwen4|^gemma4|^llama4/i.test(m.name)) s += 5;
      else if (/^qwen3\.5|^qwen3|^gemma3/i.test(m.name)) s += 2;
      if (m.capabilities.includes('thinking') || m.isThinking) s += 4;
      if (m.capabilities.includes('tools') || m.supportsTools) s += 3;
      if (!m.isCode) s += 2; // Privilégie un LLM généraliste sur un coder spécialisé pour le raisonnement général
      if (m.isVision && !m.capabilities.includes('tools') && /llava|moondream|bakllava/i.test(m.name)) {
        s -= 8;
      }
      return s;
    };
    const sortedByPower = autoChatPool.slice().sort((a, b) => {
      const diff = scorePower(b) - scorePower(a);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });
    const sortedBySpeed = autoChatPool.slice().sort((a, b) => {
      const bA = a.estimatedBillions ?? 8;
      const bB = b.estimatedBillions ?? 8;
      if (bA !== bB) return bA - bB;
      return a.name.localeCompare(b.name);
    });

    const reasoningModel = sortedByPower[0]?.name ?? null;
    const fastModel = sortedBySpeed[0]?.name ?? reasoningModel;
    const codeModel =
      codeModels.slice().sort((a, b) => (b.estimatedBillions ?? 8) - (a.estimatedBillions ?? 8))[0]
        ?.name ?? reasoningModel;
    const visionModel =
      visionModels.slice().sort((a, b) => (b.estimatedBillions ?? 8) - (a.estimatedBillions ?? 8))[0]
        ?.name ?? null;

    const pickFirstCloud = (cands: ModelTarget[]): ModelTarget | null => {
      for (const c of cands) {
        if (policyGate.isProviderAllowed(mode, c.provider) && isUsable(c.provider)) {
          return c;
        }
      }
      return null;
    };

    const primaryTarget = pickFirstCloud([
      { provider: 'claude-code', model: 'opus' },
      { provider: 'anthropic', model: 'claude-opus-4-1-20250805' },
      { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
      { provider: 'claude-code', model: 'sonnet' },
      ...(mode === 'perso' ? [{ provider: 'gemini' as const, model: 'gemini-2.5-pro' }] : []),
    ]);

    const standardTarget = pickFirstCloud([
      { provider: 'claude-code', model: 'sonnet' },
      { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
      { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
      ...(mode === 'perso' ? [{ provider: 'gemini' as const, model: 'gemini-2.5-pro' }] : []),
      { provider: 'claude-code', model: 'opus' },
    ]);

    const fastTarget = pickFirstCloud([
      ...(mode === 'perso' ? [{ provider: 'gemini' as const, model: 'gemini-2.5-flash' }] : []),
      { provider: 'claude-code', model: 'haiku' },
      { provider: 'bedrock', model: 'anthropic.claude-haiku-4-5-20251001-v1:0' },
      { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
      { provider: 'claude-code', model: 'sonnet' },
    ]);

    const visionTarget = pickFirstCloud([
      ...(mode === 'perso' ? [{ provider: 'gemini' as const, model: 'gemini-2.5-pro' }] : []),
      { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
      { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
    ]);

    const localFastTarget: ModelTarget | null = fastModel
      ? { provider: 'ollama', model: fastModel }
      : null;
    const localReasonTarget: ModelTarget | null = reasoningModel
      ? { provider: 'ollama', model: reasoningModel }
      : null;
    const localCodeTarget: ModelTarget | null = codeModel
      ? { provider: 'ollama', model: codeModel }
      : null;
    const localVisionTarget: ModelTarget | null = visionModel
      ? { provider: 'ollama', model: visionModel }
      : null;

    const recommendedByRole = {
      memory: embeddingModel,
      fast: fastTarget ?? localFastTarget,
      standard: standardTarget ?? localReasonTarget,
      deep: primaryTarget ?? standardTarget ?? localReasonTarget,
      code: localCodeTarget ?? standardTarget ?? primaryTarget,
      vision: visionTarget ?? localVisionTarget,
      subagentFast: localFastTarget ?? fastTarget ?? standardTarget,
      subagentPrimary: primaryTarget ?? standardTarget ?? localReasonTarget,
    };

    const fmtT = (t: ModelTarget | null) => (t ? `${t.provider}/${t.model}` : 'aucun');
    const summaryParts = [
      `Mémoire: ${embeddingModel ?? 'BM25 seul'}`,
      `Raisonnement: ${fmtT(recommendedByRole.deep)}`,
      `Équilibré: ${fmtT(recommendedByRole.standard)}`,
      `Local 0$: ${reasoningModel ? `${reasoningModel}${codeModel && codeModel !== reasoningModel ? ` · code=${codeModel}` : ''}${visionModel ? ` · vision=${visionModel}` : ''}` : 'inactif'}`,
      `Vision: ${fmtT(recommendedByRole.vision)}`,
    ];
    const summaryLine = summaryParts.join(' | ');
    const signature = JSON.stringify({
      mode,
      emb: embeddingModel,
      pin: pinnedModel,
      excl: Array.from(excludedSet).sort(),
      loc: localModels
        .map((m) => `${m.name}:${m.capabilities.slice().sort().join(',')}`)
        .sort(),
      c: [primaryTarget?.provider, standardTarget?.provider, fastTarget?.provider, visionTarget?.provider],
    });

    return {
      mode,
      version: this.matrixVersion,
      computedAt: new Date().toISOString(),
      local: {
        ollamaRunning,
        embeddingModel,
        reasoningModel,
        fastModel,
        codeModel,
        visionModel,
        models: localModels,
      },
      cloud: {
        primaryTarget,
        standardTarget,
        fastTarget,
        visionTarget,
      },
      recommendedByRole,
      signature,
      summaryLine,
    };
  }

  /**
   * Résumé concis et factuel injecté dans le prompt système de Brad
   * (zéro mensonge : distingue OK vérifié, hors-ligne/expiré, non sondé et bloqué par mode).
   */
  formatCompactPromptSummary(
    providers: Record<ProviderId, LlmProviderAdapter>,
    mode: Mode,
    policyGate: PolicyGate,
  ): string {
    const snap = this.getCachedSnapshot(providers, mode, policyGate);
    const matrix = this.computeCapabilityMatrix(providers, mode, policyGate);
    const localCapByName = new Map(matrix.local.models.map((m) => [m.name, m]));
    const parts = snap.providers.map((p) => {
      if (p.status === 'blocked_by_mode') return `${p.id}: BLOQUÉ (${mode.toUpperCase()})`;
      if (p.status === 'ok') {
        if (p.id === 'ollama' && p.models.length > 0) {
          const formatted = p.models.slice(0, 10).map((name) => {
            const cap = localCapByName.get(name);
            const sizeTag = cap?.sizeGb ? `${cap.sizeGb} Go` : '';
            const warnTag = cap?.fitsRam === false ? '⚠️>RAM' : '';
            const suffix = [sizeTag, warnTag].filter(Boolean).join(' ');
            return suffix ? `${name} (${suffix})` : name;
          });
          return `ollama: OK [${formatted.join(', ')}]`;
        }
        const mList = p.models.length > 0 ? ` [${p.models.slice(0, 6).join(', ')}]` : '';
        return `${p.id}: OK${mList}`;
      }
      if (p.status === 'degraded') return `${p.id}: ERREUR (${p.lastError?.slice(0, 60) ?? 'auth/quota'})`;
      if (p.status === 'offline') return `${p.id}: HORS-LIGNE`;
      if (p.status === 'unverified') return `${p.id}: configuré (non sondé)`;
      return `${p.id}: non configuré`;
    });
    return `${parts.join(' · ')}\n- **Matrice adaptative active (v${matrix.version}) :** ${matrix.summaryLine}`;
  }
}
