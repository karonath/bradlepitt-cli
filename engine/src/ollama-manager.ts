import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { discoverOllamaModels } from './auto-discovery.js';

export type HardwareTier = 'compact' | 'balanced' | 'pro' | 'workstation';

export interface HardwareProfile {
  cpuModel: string;
  platform: string;
  arch: string;
  isAppleSilicon: boolean;
  totalRamGb: number;
  recommendedVramGb: number;
  freeDiskGb: number;
  tier: HardwareTier;
  tierLabel: string;
  summary: string;
  advice: string;
  essentialPack: {
    models: string[];
    totalSizeGb: number;
    label: string;
    reason: string;
  };
}

export interface CuratedOllamaModel {
  name: string;
  label: string;
  sizeGb: number;
  purpose: string;
  usageTitle: string;
  bradRole: 'memory' | 'fallback' | 'vision' | 'code' | 'quips';
  roleBadge: string;
  minRamGb: number;
  recommendedRamGb: number;
  recommended?: boolean;
  isEssential?: boolean;
  fit?: 'recommended' | 'compatible' | 'too_heavy';
  fitNote?: string;
}

export interface InstalledModelBradAnalysis {
  fit: 'recommended' | 'compatible' | 'too_heavy';
  fitLabel: string;
  roleBadge: string;
  recommendedRole: string;
  capabilities: string[];
  contextLength: number | null;
  quantization: string | null;
  summary: string;
  chatReady: boolean;
}

export interface RunningOllamaModel {
  name: string;
  sizeBytes: number;
  sizeGb: number;
  vramBytes: number;
  vramGb: number;
  expiresAt?: string;
  contextLength?: number;
}

export interface OllamaDiskUsage {
  modelsTotalGb: number;
  partialBlobsCount: number;
  partialBlobsGb: number;
  modelsDir: string;
}

export interface OllamaDeleteProof {
  deleted: boolean;
  model: string;
  unloadedRam: boolean;
  verifiedAbsentFromTags: boolean;
  diskBeforeGb: number;
  diskAfterGb: number;
  freedGb: number;
  remainingModelsCount: number;
  note: string;
}

export interface OllamaBenchmarkRecord {
  model: string;
  testedAt: string;
  ok: boolean;
  latencyMs: number;
  tokensPerSec?: number;
  jsonDisciplineOk: boolean;
  sampleReply?: string;
  error?: string;
  hardwareRamGb: number;
}

export interface OllamaModelPrefs {
  excludedFromAuto: string[];
  pinnedLocalModel: string | null;
}

export interface InstalledOllamaModel {
  name: string;
  sizeBytes: number;
  sizeGb: number;
  modifiedAt?: string;
  parameterSize?: string;
  quantization?: string;
  family?: string;
  runner?: string;
  isEmbedding: boolean;
  runningInRam?: boolean;
  vramGb?: number;
  excludedFromAuto?: boolean;
  isPinnedLocal?: boolean;
  lastBenchmark?: OllamaBenchmarkRecord;
  bradAnalysis?: InstalledModelBradAnalysis;
}

export interface OllamaModelTestResult {
  ok: boolean;
  model: string;
  latencyMs: number;
  tokensPerSec?: number;
  sampleReply?: string;
  error?: string;
}

export interface OnlineCatalogTagOption {
  tag: string;
  paramLabel: string;
  estimatedSizeGb: number;
  fit: 'recommended' | 'compatible' | 'too_heavy';
  fitNote: string;
}

export interface OnlineCatalogModel {
  slug: string;
  label: string;
  description: string;
  usageTitle?: string;
  isEssential?: boolean;
  capabilities: string[];
  bradRole: 'memory' | 'fallback' | 'vision' | 'code' | 'quips';
  roleBadge: string;
  updatedLabel?: string;
  bestTag: string;
  estimatedSizeGb: number;
  fit: 'recommended' | 'compatible' | 'too_heavy';
  fitNote: string;
  tagOptions: OnlineCatalogTagOption[];
  source: 'brad_advisor' | 'online' | 'offline_fallback';
}

export interface OllamaUpdateCheckResult {
  checkedAt: string;
  runtime: {
    localVersion: string | null;
    latestVersion: string | null;
    updateAvailable: boolean;
    releaseUrl: string;
    checkError?: string;
  };
  installedModelsCount: number;
}

export interface LocalModelJob {
  id: string;
  kind:
    | 'ollama_install'
    | 'ollama_pull'
    | 'ollama_delete'
    | 'ollama_essential_pack'
    | 'ollama_update_runtime'
    | 'ollama_update_models';
  target: string;
  status: 'running' | 'completed' | 'failed';
  pct: number;
  detail: string;
  startedAt: string;
  finishedAt?: string;
}

export interface OllamaManagerStatus {
  installed: boolean;
  running: boolean;
  headlessMode: true;
  runtimeSource: 'brad_private' | 'cli' | 'app_embedded' | 'none';
  localVersion: string | null;
  binaryPath: string | null;
  appPath: string | null;
  baseUrl: string;
  freeDiskGb: number;
  hardware: HardwareProfile;
  installedModels: string[];
  installedModelsDetail: InstalledOllamaModel[];
  runningModels: RunningOllamaModel[];
  diskUsage: OllamaDiskUsage;
  benchmarks: Record<string, OllamaBenchmarkRecord>;
  modelPrefs: OllamaModelPrefs;
  curatedModels: CuratedOllamaModel[];
  activeJob: LocalModelJob | null;
}

export const CURATED_OLLAMA_MODELS: CuratedOllamaModel[] = [
  {
    name: 'nomic-embed-text',
    label: 'Nomic Embed Text',
    sizeGb: 0.3,
    bradRole: 'memory',
    usageTitle: 'Mémoire Hybride 0 $ (indispensable)',
    roleBadge: '🧠 Mémoire RAG',
    minRamGb: 8,
    recommendedRamGb: 8,
    purpose: 'Active la recherche vectorielle sémantique 100 % locale sur tes dossiers & souvenirs PRO/PERSO (0 $).',
    recommended: true,
  },
  {
    name: 'qwen3:8b',
    label: 'Qwen 3 · 8B',
    sizeGb: 5.2,
    bradRole: 'fallback',
    usageTitle: 'Chat local, Fallback PRO/PERSO & Sous-agents',
    roleBadge: '⚡ Chat & Fallback',
    minRamGb: 16,
    recommendedRamGb: 16,
    purpose: 'Cœur polyvalent ultra-fluide, discipliné en JSON/outils avec contexte 32k sans faire swaper macOS.',
    recommended: true,
  },
  {
    name: 'qwen3:14b',
    label: 'Qwen 3 · 14B',
    sizeGb: 9.3,
    bradRole: 'fallback',
    usageTitle: 'Raisonnement profond & Synthèse locale',
    roleBadge: '⚡ Raisonnement 14B',
    minRamGb: 24,
    recommendedRamGb: 24,
    purpose: 'Plus profond en analyse, stratégie et code complexe : excellent équilibre sur 24 Go+ de RAM.',
  },
  {
    name: 'gemma3:12b',
    label: 'Gemma 3 · 12B',
    sizeGb: 8.1,
    bradRole: 'vision',
    usageTitle: 'Vision locale & Français naturel',
    roleBadge: '👁️ Vision locale',
    minRamGb: 24,
    recommendedRamGb: 24,
    purpose: 'Analyse de captures d’écran, schémas et PDF en 100 % hors-ligne + excellent français.',
  },
  {
    name: 'gemma3:4b',
    label: 'Gemma 3 · 4B',
    sizeGb: 3.3,
    bradRole: 'vision',
    usageTitle: 'Vision locale légère (Mac 8–16 Go)',
    roleBadge: '👁️ Vision légère',
    minRamGb: 8,
    recommendedRamGb: 16,
    purpose: 'Lecture de captures d’écran et images hors-ligne sur machine compacte (≤ 16 Go RAM).',
  },
  {
    name: 'qwen2.5-coder:14b',
    label: 'Qwen 2.5 Coder · 14B',
    sizeGb: 9.0,
    bradRole: 'code',
    usageTitle: 'Code & Architecture 100 % local (24 Go+)',
    roleBadge: '💻 Code local',
    minRamGb: 24,
    recommendedRamGb: 24,
    purpose: 'Spécialisé revue, refactoring et génération de code hors-ligne avec très faible taux d’erreur.',
  },
  {
    name: 'qwen2.5-coder:7b',
    label: 'Qwen 2.5 Coder · 7B',
    sizeGb: 4.7,
    bradRole: 'code',
    usageTitle: 'Code local rapide (16 Go+)',
    roleBadge: '💻 Code rapide',
    minRamGb: 16,
    recommendedRamGb: 16,
    purpose: 'Assistant code local très réactif, idéal pour tests, scripts et petits refactorings.',
  },
  {
    name: 'llama3.2:3b',
    label: 'Llama 3.2 · 3B',
    sizeGb: 2.0,
    bradRole: 'quips',
    usageTitle: 'Bulles BD & tâches instantanées (< 0,4 s)',
    roleBadge: '💬 Ultra-rapide',
    minRamGb: 8,
    recommendedRamGb: 8,
    purpose: 'Instantané (< 0,4 s) : idéal pour les réactions vivantes de Brad ou comme modèle principal sur Mac 8 Go.',
  },
  {
    name: 'qwen3:30b-a3b',
    label: 'Qwen 3 · 30B MoE',
    sizeGb: 18.6,
    bradRole: 'fallback',
    usageTitle: 'Puissance maximale locale (32 Go+ requis)',
    roleBadge: '🚀 Puissance 32 Go+',
    minRamGb: 32,
    recommendedRamGb: 32,
    purpose: 'Architecture MoE très puissante sur Apple Silicon 32 Go+ RAM (risque de swap sous 32 Go).',
  },
];

function formatCtxK(ctx: number | null): string | null {
  if (!ctx || ctx <= 0) return null;
  if (ctx >= 1024) return `${Math.round(ctx / 1024)}k`;
  return String(ctx);
}

/**
 * Produit une analyse structurée Brad pour N'IMPORTE QUEL modèle Ollama installé localement
 * (y compris les modèles tout juste sortis comme Qwen 4 / Gemma 4 ou des imports GGUF),
 * croisée avec la RAM disponible sur cette machine et les capacités réelles `/api/show`.
 */
export function analyzeInstalledOllamaModel(
  model: Omit<InstalledOllamaModel, 'bradAnalysis'>,
  hardware: HardwareProfile,
  showMeta?: {
    capabilities?: string[];
    contextLength?: number | null;
    quantization?: string | null;
    parameterSize?: string | null;
    family?: string | null;
  },
): InstalledModelBradAnalysis {
  const low = model.name.toLowerCase();
  const caps = Array.isArray(showMeta?.capabilities)
    ? Array.from(new Set(showMeta.capabilities.map((c) => c.toLowerCase())))
    : [];
  const isEmbedding =
    model.isEmbedding ||
    caps.includes('embedding') ||
    /embed|nomic|bge|mxbai|snowflake-arctic-embed/i.test(low);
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

  const contextLength = showMeta?.contextLength ?? null;
  const quantization = showMeta?.quantization ?? model.quantization ?? null;
  const paramStr = showMeta?.parameterSize ?? model.parameterSize ?? '';
  const sizeGb = model.sizeGb || 0;
  const maxSafeGb = Math.max(4, hardware.recommendedVramGb);

  if (isEmbedding) {
    return {
      fit: 'recommended',
      fitLabel: `✅ Optimal · Mémoire 0 $`,
      roleBadge: '🧠 Mémoire RAG',
      recommendedRole: 'Vectorisation locale (Mémoire Hybride PRO/PERSO)',
      capabilities: caps.length > 0 ? caps : ['embedding'],
      contextLength,
      quantization,
      chatReady: false,
      summary: `Modèle d’embeddings utilisé automatiquement par Brad pour la recherche sémantique locale 0 $ (non destiné au chat direct).`,
    };
  }

  let fit: 'recommended' | 'compatible' | 'too_heavy';
  let fitLabel: string;
  let ramSentence: string;
  if (sizeGb === 0 || sizeGb <= maxSafeGb * 0.65) {
    fit = 'recommended';
    fitLabel = `✅ Optimal (${hardware.totalRamGb} Go RAM)`;
    ramSentence =
      sizeGb > 0
        ? `Tient très confortablement dans tes ${hardware.totalRamGb} Go RAM (${sizeGb} Go sur disque, marge confortable pour le contexte).`
        : `Adapté à tes ${hardware.totalRamGb} Go RAM.`;
  } else if (sizeGb <= maxSafeGb * 1.05) {
    fit = 'compatible';
    fitLabel = `🟡 Compatible (${sizeGb} Go / ${hardware.totalRamGb} Go)`;
    ramSentence = `Tourne sur tes ${hardware.totalRamGb} Go RAM (${sizeGb} Go), mais surveille la mémoire si d’autres apps lourdes tournent.`;
  } else {
    fit = 'too_heavy';
    fitLabel = `⚠️ Lourd pour ${hardware.totalRamGb} Go RAM`;
    ramSentence = `Dépasse la RAM vidéo conseillée (${sizeGb} Go vs ~${maxSafeGb} Go utiles sur ${hardware.totalRamGb} Go) : risque de swap macOS — Brad le garde hors routage Auto par défaut, mais tu peux le tester ou le choisir manuellement dans le chat.`;
  }

  let roleBadge = '⚡ Chat & Fallback';
  let recommendedRole = 'Chat local souverain (PRO/PERSO · 0 $) & Fallback';
  if (isCode) {
    roleBadge = '💻 Code local';
    recommendedRole = 'Revue, refactoring & génération de code hors-ligne';
  } else if (isVision && !isThinking) {
    roleBadge = '👁️ Vision & Chat';
    recommendedRole = 'Analyse d’images/captures hors-ligne & chat local';
  } else if (isThinking) {
    roleBadge = '🧠 Raisonnement';
    recommendedRole = 'Raisonnement complexe, synthèse & chat local 0 $';
  } else if (sizeGb > 0 && sizeGb <= 3.5) {
    roleBadge = '💬 Ultra-rapide';
    recommendedRole = 'Tâches rapides, résumés courts & sous-agents rapides';
  }

  const traits: string[] = [];
  if (paramStr) traits.push(paramStr);
  if (quantization) traits.push(quantization);
  if (model.runner && model.runner.toLowerCase() === 'mlx') traits.push('moteur natif Apple MLX');
  const ctxK = formatCtxK(contextLength);
  if (ctxK) traits.push(`contexte ${ctxK}`);
  if (isThinking) traits.push('raisonnement thinking');
  if (supportsTools) traits.push('appels d’outils natifs');
  if (isVision) traits.push('vision multimodale');

  const toolAdvice = supportsTools
    ? 'Compatible avec les outils Brad en autonomie (lecture fichiers, terminal Tier 0, mémoire).'
    : 'Idéal pour rédaction/synthèse ; utilise un modèle avec outils (ex. Qwen/Claude) pour les tâches agentiques.';

  const summary = [
    traits.length > 0 ? `Profil détecté : ${traits.join(' · ')}.` : null,
    ramSentence,
    toolAdvice,
  ]
    .filter(Boolean)
    .join(' ');

  const effectiveCaps = Array.from(
    new Set([
      ...caps,
      ...(isThinking ? ['thinking'] : []),
      ...(supportsTools ? ['tools'] : []),
      ...(isVision ? ['vision'] : []),
      ...(isCode ? ['code'] : []),
    ]),
  );

  return {
    fit,
    fitLabel,
    roleBadge,
    recommendedRole,
    capabilities: effectiveCaps,
    contextLength,
    quantization,
    summary,
    chatReady: true,
  };
}

export function detectHardwareProfile(override?: {
  cpuModel?: string;
  platform?: string;
  arch?: string;
  totalRamGb?: number;
  freeDiskGb?: number;
}): HardwareProfile {
  const platform = override?.platform ?? os.platform();
  const arch = override?.arch ?? os.arch();
  const isAppleSilicon = platform === 'darwin' && arch === 'arm64';
  const cpuModel = (
    override?.cpuModel ??
    os.cpus()?.[0]?.model ??
    `${platform} ${arch}`
  ).trim();
  const totalRamGb =
    override?.totalRamGb ?? Math.max(4, Math.round(os.totalmem() / 1024 ** 3));
  const freeDiskGb = override?.freeDiskGb ?? getFreeDiskGb();
  const recommendedVramGb = Math.max(
    4,
    Math.round(totalRamGb * (isAppleSilicon ? 0.7 : 0.55)),
  );

  let tier: HardwareTier;
  let tierLabel: string;
  let essentialModels: string[];
  let packReason: string;
  let advice: string;

  if (totalRamGb >= 48) {
    tier = 'workstation';
    tierLabel = 'Workstation (48 Go+)';
    essentialModels = ['nomic-embed-text', 'qwen3:30b-a3b'];
    packReason = 'Mémoire vectorielle locale + modèle 30B MoE très puissant sans swap.';
    advice = `Ton ${cpuModel} (${totalRamGb} Go RAM, ~${recommendedVramGb} Go dispo IA) encaisse sans effort les modèles 30B–32B MoE + Mémoire Hybride et Vision en parallèle.`;
  } else if (totalRamGb >= 32) {
    tier = 'pro';
    tierLabel = 'Pro (32 Go)';
    essentialModels = ['nomic-embed-text', 'qwen3:14b'];
    packReason = 'Mémoire vectorielle locale + Qwen 3 14B rapide et costaud (30B MoE aussi compatible).';
    advice = `Ton ${cpuModel} (${totalRamGb} Go RAM, ~${recommendedVramGb} Go dispo IA) est idéal pour la Mémoire Hybride + un modèle 14B ultra-fluide (ou 30B MoE ponctuel).`;
  } else if (totalRamGb >= 24) {
    tier = 'balanced';
    tierLabel = `Équilibré (${totalRamGb} Go)`;
    essentialModels = ['nomic-embed-text', 'qwen3:8b'];
    packReason =
      'Mémoire vectorielle locale + Qwen 3 8B ultra-fluide avec contexte 32k sans faire swaper macOS.';
    advice = `Ton ${cpuModel} (${totalRamGb} Go unifiés, ~${recommendedVramGb} Go dispo IA) est parfait pour combiner Mémoire Hybride (nomic-embed-text) + un modèle 8B à 14B (Qwen3 8B/14B, Gemma3 12B Vision, Qwen2.5 Coder 14B) sans swap. Évite les modèles > 15 Go (30B+).`;
  } else if (totalRamGb >= 16) {
    tier = 'balanced';
    tierLabel = 'Équilibré (16 Go)';
    essentialModels = ['nomic-embed-text', 'qwen3:8b'];
    packReason =
      'Mémoire vectorielle locale + Qwen 3 8B ultra-fluide avec contexte 32k sans faire swaper macOS.';
    advice = `Ton ${cpuModel} (${totalRamGb} Go RAM, ~${recommendedVramGb} Go dispo IA) tourne au mieux avec la Mémoire Hybride + des modèles 4B à 8B (~3–6 Go). Évite les 14B+ qui feraient swaper macOS.`;
  } else {
    tier = 'compact';
    tierLabel = `Compact (${totalRamGb} Go)`;
    essentialModels = ['nomic-embed-text', 'llama3.2:3b'];
    packReason = 'Duo ultra-léger (2,3 Go) calibré pour rester fluide sous 16 Go de RAM.';
    advice = `Avec ${totalRamGb} Go RAM (~${recommendedVramGb} Go dispo IA), privilégie les modèles compacts ≤ 4B (nomic-embed-text + Llama 3.2 3B ou Gemma 3 4B) pour garder macOS parfaitement fluide.`;
  }

  const totalSizeGb = Number(
    essentialModels
      .reduce((sum, name) => {
        const found = CURATED_OLLAMA_MODELS.find((m) => m.name === name);
        return sum + (found?.sizeGb ?? 0);
      }, 0)
      .toFixed(1),
  );

  return {
    cpuModel,
    platform,
    arch,
    isAppleSilicon,
    totalRamGb,
    recommendedVramGb,
    freeDiskGb,
    tier,
    tierLabel,
    summary: `${cpuModel} · ${totalRamGb} Go RAM (${isAppleSilicon ? 'unifiée, ' : ''}~${recommendedVramGb} Go dispo IA) · ${freeDiskGb} Go disque libre`,
    advice,
    essentialPack: {
      models: essentialModels,
      totalSizeGb,
      label: `Pack Essentiel Brad (${essentialModels.join(' + ')})`,
      reason: packReason,
    },
  };
}

export function buildHardwareAdaptedCatalog(hw: HardwareProfile): CuratedOllamaModel[] {
  const packSet = new Set(hw.essentialPack.models);
  return CURATED_OLLAMA_MODELS.map((m) => {
    let fit: 'recommended' | 'compatible' | 'too_heavy';
    let fitNote: string;
    const isEssential = packSet.has(m.name);

    if (hw.totalRamGb < m.minRamGb || m.sizeGb + 2.5 > hw.recommendedVramGb) {
      fit = 'too_heavy';
      fitNote = `Nécessite ~${m.minRamGb} Go RAM (~${m.sizeGb} Go + contexte : risque de swap sur ${hw.totalRamGb} Go)`;
    } else if (
      isEssential ||
      (hw.totalRamGb >= 24 &&
        (m.name === 'gemma3:12b' || m.name === 'qwen3:14b' || m.name === 'qwen2.5-coder:14b')) ||
      (hw.totalRamGb >= 16 && hw.totalRamGb < 24 && (m.name === 'gemma3:4b' || m.name === 'qwen2.5-coder:7b')) ||
      (hw.totalRamGb < 16 && m.name === 'gemma3:4b') ||
      (hw.totalRamGb >= 32 && m.name === 'qwen3:30b-a3b')
    ) {
      fit = 'recommended';
      fitNote = isEssential
        ? `Inclus dans le Pack Essentiel pour ton ${hw.cpuModel} (${hw.totalRamGb} Go)`
        : `Recommandé pour cet usage sur ton ${hw.cpuModel} (${hw.totalRamGb} Go)`;
    } else {
      fit = 'compatible';
      fitNote = `Compatible (${m.sizeGb} Go sur ${hw.totalRamGb} Go RAM)`;
    }

    return {
      ...m,
      isEssential,
      recommended: fit === 'recommended',
      fit,
      fitNote,
    };
  });
}

function parseParamBillions(sizeTag: string): number | null {
  const m = sizeTag.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([bm])$/);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return null;
  // Ignore les badges de fenêtre de contexte (ex. "1m", "2m" = 1M/2M tokens, pas 1M paramètres)
  if (m[2] === 'm') {
    if (val < 10) return null;
    return val / 1000;
  }
  return val;
}

function estimateGbFromParams(billions: number | null, isEmbedding = false): number {
  if (isEmbedding) return 0.4;
  if (billions === null) return 5.0;
  if (billions <= 0.5) return 0.5;
  // Quantification Q4_K_M moyenne ~0.62 Go par milliard de paramètres
  return Number(Math.max(0.4, billions * 0.63).toFixed(1));
}

function scoreTagForHardware(
  slug: string,
  paramLabel: string,
  hw: HardwareProfile,
  isEmbedding: boolean,
): OnlineCatalogTagOption {
  const billions = parseParamBillions(paramLabel);
  const estimatedSizeGb = estimateGbFromParams(billions, isEmbedding);
  const tag = paramLabel ? `${slug}:${paramLabel}` : slug;
  const requiredVram = estimatedSizeGb + (isEmbedding ? 0.4 : 2.5);

  let fit: 'recommended' | 'compatible' | 'too_heavy';
  let fitNote: string;
  if (requiredVram > hw.recommendedVramGb) {
    fit = 'too_heavy';
    fitNote = `~${estimatedSizeGb} Go (+ contexte) · trop lourd pour ${hw.totalRamGb} Go RAM`;
  } else if (
    isEmbedding ||
    (hw.totalRamGb <= 16 && estimatedSizeGb <= 5.5) ||
    (hw.totalRamGb >= 24 && hw.totalRamGb < 32 && estimatedSizeGb >= 3.0 && estimatedSizeGb <= 11.5) ||
    (hw.totalRamGb >= 32 && estimatedSizeGb >= 5.0)
  ) {
    fit = 'recommended';
    fitNote = `~${estimatedSizeGb} Go · adapté à ton ${hw.cpuModel} (${hw.totalRamGb} Go)`;
  } else {
    fit = 'compatible';
    fitNote = `~${estimatedSizeGb} Go · compatible (${hw.totalRamGb} Go RAM)`;
  }

  return { tag, paramLabel: paramLabel || 'latest', estimatedSizeGb, fit, fitNote };
}

function decodeHtmlText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function isNewerSemver(latest: string | null, current: string | null): boolean {
  if (!latest || !current) return false;
  const parse = (v: string) =>
    v
      .replace(/^v/i, '')
      .split('.')
      .slice(0, 3)
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(latest);
  const b = parse(current);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) > (b[i] ?? 0)) return true;
    if ((a[i] ?? 0) < (b[i] ?? 0)) return false;
  }
  return false;
}

export function parseOllamaSearchHtml(
  html: string,
  hw: HardwareProfile,
): OnlineCatalogModel[] {
  const results: OnlineCatalogModel[] = [];
  const seen = new Set<string>();
  const liRegex = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;

  for (const m of html.matchAll(liRegex)) {
    const block = m[1] ?? '';
    const linkMatch = block.match(/href="\/library\/([a-z0-9._-]+)"/i);
    if (!linkMatch) continue;
    const slug = linkMatch[1].toLowerCase();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const descMatch = block.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
    const description = descMatch ? decodeHtmlText(descMatch[1]).slice(0, 220) : slug;

    const capabilities: string[] = [];
    for (const cap of ['vision', 'tools', 'thinking', 'embedding', 'cloud']) {
      if (new RegExp(`>\\s*${cap}\\s*<`, 'i').test(block)) {
        capabilities.push(cap);
      }
    }
    // Exclut les modèles marqués exclusivement cloud
    if (capabilities.includes('cloud') && capabilities.length === 1) continue;

    const updatedMatch = block.match(/title="Updated ([^"]+)"/i);
    const updatedLabel = updatedMatch ? updatedMatch[1].trim() : undefined;

    const rawSizes = Array.from(
      new Set(
        Array.from(block.matchAll(/>\s*(\d+(?:\.\d+)?[bm]|e\d+b)\s*</gi))
          .map((sm) => sm[1].toLowerCase().replace(/^e/, ''))
          .filter((s) => parseParamBillions(s) !== null),
      ),
    );

    const isEmbedding =
      capabilities.includes('embedding') || /embed|nomic|bge|mxbai/i.test(slug);
    const tagOptions: OnlineCatalogTagOption[] =
      rawSizes.length > 0
        ? rawSizes.map((sz) => scoreTagForHardware(slug, sz, hw, isEmbedding))
        : [scoreTagForHardware(slug, '', hw, isEmbedding)];

    // Choisit automatiquement la meilleure variante pour le matériel (recommandée la + musclée, sinon compatible, sinon la + légère)
    const recOpts = tagOptions
      .filter((o) => o.fit === 'recommended')
      .sort((a, b) => b.estimatedSizeGb - a.estimatedSizeGb);
    const compOpts = tagOptions
      .filter((o) => o.fit === 'compatible')
      .sort((a, b) => b.estimatedSizeGb - a.estimatedSizeGb);
    const lightest = tagOptions.slice().sort((a, b) => a.estimatedSizeGb - b.estimatedSizeGb);
    const best = recOpts[0] ?? compOpts[0] ?? lightest[0];

    let bradRole: OnlineCatalogModel['bradRole'] = 'fallback';
    let roleBadge = '⚡ Chat & Fallback';
    if (isEmbedding) {
      bradRole = 'memory';
      roleBadge = '🧠 Mémoire RAG';
    } else if (capabilities.includes('vision') || /-vl\b|llava|vision/i.test(slug)) {
      bradRole = 'vision';
      roleBadge = '👁️ Vision locale';
    } else if (/coder|code|devstral|starcoder/i.test(slug)) {
      bradRole = 'code';
      roleBadge = '💻 Code local';
    } else if (best.estimatedSizeGb <= 2.6) {
      bradRole = 'quips';
      roleBadge = '💬 Rapide & Bulles';
    }

    results.push({
      slug,
      label: slug,
      description,
      capabilities: capabilities.filter((c) => c !== 'cloud'),
      bradRole,
      roleBadge,
      updatedLabel,
      bestTag: best.tag,
      estimatedSizeGb: best.estimatedSizeGb,
      fit: best.fit,
      fitNote: best.fitNote,
      tagOptions,
      source: 'online',
    });
    if (results.length >= 24) break;
  }
  return results;
}

const SAFE_MODEL_TAG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,79}$/;

export function getFreeDiskGb(): number {
  try {
    const stat = fs.statfsSync('/');
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    return Math.round((freeBytes / (1024 ** 3)) * 10) / 10;
  } catch {
    return 0;
  }
}

export function findOllamaBinary(stateDir?: string): {
  binaryPath: string | null;
  appPath: string | null;
  runtimeSource: 'brad_private' | 'cli' | 'app_embedded' | 'none';
} {
  const isExecutableFile = (p: string): boolean => {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        fs.accessSync(p, fs.constants.X_OK);
        return true;
      }
    } catch {
      // Ignore
    }
    return false;
  };

  // 1) Runtime privé headless embarqué dans Brad (<stateDir>/runtime/ollama/ollama)
  if (stateDir) {
    const privateBin = path.join(path.resolve(stateDir), 'runtime', 'ollama', 'ollama');
    if (isExecutableFile(privateBin)) {
      return { binaryPath: privateBin, appPath: null, runtimeSource: 'brad_private' };
    }
  }

  // 2) Binaire CLI pur (Homebrew / ~/.local/bin)
  const cliCandidates = [
    '/opt/homebrew/bin/ollama',
    '/usr/local/bin/ollama',
    path.join(os.homedir(), '.local/bin/ollama'),
  ];
  for (const bin of cliCandidates) {
    if (isExecutableFile(bin)) {
      return { binaryPath: bin, appPath: null, runtimeSource: 'cli' };
    }
  }

  // 3) Binaire CLI headless embarqué dans une Ollama.app existante (utilisé SANS jamais ouvrir la GUI)
  const appCandidates = [
    '/Applications/Ollama.app',
    path.join(os.homedir(), 'Applications/Ollama.app'),
  ];
  for (const app of appCandidates) {
    if (fs.existsSync(app)) {
      const embeddedBin = path.join(app, 'Contents', 'Resources', 'ollama');
      if (isExecutableFile(embeddedBin)) {
        return { binaryPath: embeddedBin, appPath: app, runtimeSource: 'app_embedded' };
      }
    }
  }

  return { binaryPath: null, appPath: null, runtimeSource: 'none' };
}

export class OllamaManager {
  private readonly getBaseUrl: () => string;
  private readonly stateDir?: string;
  private readonly onModelsReady?: (models: string[]) => void;
  private activeJob: LocalModelJob | null = null;
  private activeAbortCtrl: AbortController | null = null;
  private managedDaemonPid: number | null = null;
  private readonly listeners = new Set<(job: LocalModelJob) => void>();

  private readonly benchmarks = new Map<string, OllamaBenchmarkRecord>();
  private modelPrefs: OllamaModelPrefs = { excludedFromAuto: [], pinnedLocalModel: null };

  constructor(
    getBaseUrl?: () => string,
    stateDir?: string,
    onModelsReady?: (models: string[]) => void,
  ) {
    this.getBaseUrl =
      getBaseUrl ??
      (() => (process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, ''));
    this.stateDir = stateDir;
    this.onModelsReady = onModelsReady;
    this.loadBenchmarks();
    this.loadModelPrefs();
  }

  private getBenchmarksFilePath(): string | null {
    return this.stateDir ? path.join(path.resolve(this.stateDir), 'model-benchmarks.json') : null;
  }

  private getModelPrefsFilePath(): string | null {
    return this.stateDir ? path.join(path.resolve(this.stateDir), 'ollama-model-prefs.json') : null;
  }

  private loadBenchmarks(): void {
    const fp = this.getBenchmarksFilePath();
    if (!fp || !fs.existsSync(fp)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8')) as Record<string, OllamaBenchmarkRecord>;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v.model === 'string') {
            this.benchmarks.set(k, v);
          }
        }
      }
    } catch {
      // Ignore fichier corrompu
    }
  }

  private saveBenchmarks(): void {
    const fp = this.getBenchmarksFilePath();
    if (!fp) return;
    const obj: Record<string, OllamaBenchmarkRecord> = {};
    for (const [k, v] of this.benchmarks.entries()) obj[k] = v;
    atomicWriteJsonSync(fp, obj);
  }

  private loadModelPrefs(): void {
    const fp = this.getModelPrefsFilePath();
    if (!fp || !fs.existsSync(fp)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8')) as Partial<OllamaModelPrefs>;
      if (parsed && typeof parsed === 'object') {
        this.modelPrefs = {
          excludedFromAuto: Array.isArray(parsed.excludedFromAuto)
            ? Array.from(new Set(parsed.excludedFromAuto.filter((x): x is string => typeof x === 'string' && x.length > 0)))
            : [],
          pinnedLocalModel:
            typeof parsed.pinnedLocalModel === 'string' && parsed.pinnedLocalModel.trim()
              ? parsed.pinnedLocalModel.trim()
              : null,
        };
      }
    } catch {
      // Ignore
    }
  }

  private saveModelPrefs(): void {
    const fp = this.getModelPrefsFilePath();
    if (!fp) return;
    atomicWriteJsonSync(fp, this.modelPrefs);
  }

  listBenchmarks(): Record<string, OllamaBenchmarkRecord> {
    const obj: Record<string, OllamaBenchmarkRecord> = {};
    for (const [k, v] of this.benchmarks.entries()) obj[k] = v;
    return obj;
  }

  getModelPrefs(): OllamaModelPrefs {
    return {
      excludedFromAuto: [...this.modelPrefs.excludedFromAuto],
      pinnedLocalModel: this.modelPrefs.pinnedLocalModel,
    };
  }

  setModelExcludedFromAuto(modelName: string, excluded: boolean): OllamaModelPrefs {
    const clean = modelName.trim();
    if (!clean) return this.getModelPrefs();
    const set = new Set(this.modelPrefs.excludedFromAuto);
    if (excluded) {
      set.add(clean);
      if (this.modelPrefs.pinnedLocalModel === clean) {
        this.modelPrefs.pinnedLocalModel = null;
      }
    } else {
      set.delete(clean);
    }
    this.modelPrefs.excludedFromAuto = Array.from(set);
    this.saveModelPrefs();
    return this.getModelPrefs();
  }

  setPinnedLocalModel(modelName: string | null): OllamaModelPrefs {
    const clean = modelName ? modelName.trim() : null;
    this.modelPrefs.pinnedLocalModel = clean || null;
    if (clean) {
      this.modelPrefs.excludedFromAuto = this.modelPrefs.excludedFromAuto.filter((m) => m !== clean);
    }
    this.saveModelPrefs();
    return this.getModelPrefs();
  }

  /**
   * Interroge `GET /api/ps` pour lister les modèles actuellement chargés en RAM / VRAM.
   */
  async getRunningModels(): Promise<RunningOllamaModel[]> {
    const baseUrl = this.getBaseUrl();
    try {
      const res = await fetch(`${baseUrl}/api/ps`, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        models?: Array<{
          name?: string;
          model?: string;
          size?: number;
          size_vram?: number;
          expires_at?: string;
          context_length?: number;
        }>;
      };
      return (data.models ?? [])
        .map((m) => {
          const name = (m.name || m.model || '').trim();
          const sizeBytes = Number(m.size ?? 0) || 0;
          const vramBytes = Number(m.size_vram ?? sizeBytes) || 0;
          return {
            name,
            sizeBytes,
            sizeGb: Number((sizeBytes / 1024 ** 3).toFixed(2)),
            vramBytes,
            vramGb: Number((vramBytes / 1024 ** 3).toFixed(2)),
            expiresAt: m.expires_at,
            contextLength: m.context_length,
          };
        })
        .filter((m) => m.name.length > 0);
    } catch {
      return [];
    }
  }

  /**
   * Décharge immédiatement un modèle de la RAM / VRAM (`keep_alive: 0`) sans le supprimer du disque,
   * puis vérifie son absence dans `/api/ps`.
   */
  async unloadModel(modelName: string): Promise<{
    unloaded: boolean;
    model: string;
    stillRunning: boolean;
  }> {
    const clean = modelName.trim();
    if (!SAFE_MODEL_TAG_REGEX.test(clean)) {
      throw new Error(`Nom de modèle Ollama invalide : "${modelName}".`);
    }
    const baseUrl = this.getBaseUrl();
    try {
      await fetch(`${baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ model: clean, keep_alive: 0, prompt: '' }),
      });
    } catch {
      // Tente aussi /api/chat en repli
      try {
        await fetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ model: clean, keep_alive: 0, messages: [] }),
        });
      } catch {
        // Non bloquant
      }
    }
    const runningAfter = await this.getRunningModels();
    const stillRunning = runningAfter.some((r) => r.name === clean);
    return { unloaded: !stillRunning, model: clean, stillRunning };
  }

  private resolveModelsDir(override?: string): string {
    if (override) return path.resolve(override);
    if (process.env.OLLAMA_MODELS && process.env.OLLAMA_MODELS.trim()) {
      return path.resolve(process.env.OLLAMA_MODELS.trim());
    }
    return path.join(os.homedir(), '.ollama', 'models');
  }

  /**
   * Calcule l'empreinte disque réelle des modèles installés et repère les blobs partiels
   * (`*-partial`) laissés par des téléchargements interrompus.
   */
  inspectDiskUsage(
    installedDetails: Array<{ sizeGb: number }>,
    modelsDirOverride?: string,
  ): OllamaDiskUsage {
    const modelsDir = this.resolveModelsDir(modelsDirOverride);
    const modelsTotalGb = Number(
      installedDetails.reduce((sum, m) => sum + (m.sizeGb || 0), 0).toFixed(2),
    );
    let partialBlobsCount = 0;
    let partialBytes = 0;
    const blobsDir = path.join(modelsDir, 'blobs');
    if (fs.existsSync(blobsDir)) {
      try {
        for (const entry of fs.readdirSync(blobsDir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          if (entry.name.endsWith('-partial') || entry.name.includes('-partial-')) {
            try {
              const st = fs.statSync(path.join(blobsDir, entry.name));
              partialBlobsCount += 1;
              partialBytes += st.size;
            } catch {
              // Ignore
            }
          }
        }
      } catch {
        // Ignore permissions
      }
    }
    return {
      modelsTotalGb,
      partialBlobsCount,
      partialBlobsGb: Number((partialBytes / 1024 ** 3).toFixed(2)),
      modelsDir,
    };
  }

  /**
   * Supprime uniquement les fichiers `*-partial` (téléchargements interrompus) dans `blobs/`
   * lorsqu'aucun pull n'est en cours. Ne touche jamais aux modèles actifs.
   */
  cleanupPartialBlobs(modelsDirOverride?: string): {
    removedCount: number;
    freedGb: number;
    modelsDir: string;
  } {
    if (this.activeJob?.status === 'running') {
      throw new Error(
        `Nettoyage impossible pendant un téléchargement en cours (${this.activeJob.target}).`,
      );
    }
    const modelsDir = this.resolveModelsDir(modelsDirOverride);
    const blobsDir = path.join(modelsDir, 'blobs');
    let removedCount = 0;
    let freedBytes = 0;
    if (fs.existsSync(blobsDir)) {
      for (const entry of fs.readdirSync(blobsDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (entry.name.endsWith('-partial') || entry.name.includes('-partial-')) {
          const full = path.join(blobsDir, entry.name);
          try {
            const st = fs.statSync(full);
            fs.unlinkSync(full);
            removedCount += 1;
            freedBytes += st.size;
          } catch {
            // Ignore
          }
        }
      }
    }
    return {
      removedCount,
      freedGb: Number((freedBytes / 1024 ** 3).toFixed(2)),
      modelsDir,
    };
  }

  private getPrivateRuntimeDir(): string {
    const base = this.stateDir
      ? path.resolve(this.stateDir)
      : path.join(os.homedir(), '.bradlepitt');
    return path.join(base, 'runtime', 'ollama');
  }

  subscribe(listener: (job: LocalModelJob) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitJob(job: LocalModelJob): void {
    this.activeJob = job;
    for (const fn of this.listeners) {
      try {
        fn(job);
      } catch {
        // Ignore subscriber error
      }
    }
  }

  getActiveJob(): LocalModelJob | null {
    return this.activeJob;
  }

  abortActiveJob(): boolean {
    if (!this.activeJob || this.activeJob.status !== 'running') return false;
    if (this.activeAbortCtrl) {
      try {
        this.activeAbortCtrl.abort();
      } catch {
        // Ignore
      }
      this.activeAbortCtrl = null;
    }
    this.emitJob({
      ...this.activeJob,
      status: 'failed',
      detail: 'Opération Ollama interrompue par l’utilisateur.',
      finishedAt: new Date().toISOString(),
    });
    return true;
  }

  private async readLocalBinaryVersion(binaryPath: string | null): Promise<string | null> {
    if (!binaryPath) return null;
    return new Promise<string | null>((resolve) => {
      const child = spawn(binaryPath, ['--version'], {
        cwd: path.dirname(binaryPath),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
        resolve(null);
      }, 2000);
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString('utf8');
      });
      child.stderr.on('data', (c: Buffer) => {
        out += c.toString('utf8');
      });
      child.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
      child.on('close', () => {
        clearTimeout(timer);
        const m = out.match(/version\s+is\s+([0-9]+\.[0-9]+\.[0-9]+)/i) ?? out.match(/([0-9]+\.[0-9]+\.[0-9]+)/);
        resolve(m ? m[1] : null);
      });
    });
  }

  private readonly showMetaCache = new Map<
    string,
    {
      modifiedAt?: string;
      capabilities: string[];
      contextLength: number | null;
      quantization: string | null;
      parameterSize: string | null;
      family: string | null;
    }
  >();

  private async fetchModelShowMeta(
    baseUrl: string,
    name: string,
    modifiedAt?: string,
  ): Promise<{
    capabilities: string[];
    contextLength: number | null;
    quantization: string | null;
    parameterSize: string | null;
    family: string | null;
  } | null> {
    const cached = this.showMetaCache.get(name);
    if (cached && cached.modifiedAt === modifiedAt) {
      return cached;
    }
    try {
      const res = await fetch(`${baseUrl}/api/show`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        capabilities?: unknown;
        details?: {
          parameter_size?: string;
          quantization_level?: string;
          family?: string;
        };
        model_info?: Record<string, unknown>;
      };
      const capabilities = Array.isArray(data.capabilities)
        ? data.capabilities.filter((c): c is string => typeof c === 'string')
        : [];
      let contextLength: number | null = null;
      if (data.model_info && typeof data.model_info === 'object') {
        for (const [k, v] of Object.entries(data.model_info)) {
          if (/\.context_length$/i.test(k) && typeof v === 'number' && Number.isFinite(v)) {
            contextLength = v;
            break;
          }
        }
      }
      const entry = {
        modifiedAt,
        capabilities,
        contextLength,
        quantization: data.details?.quantization_level ?? null,
        parameterSize: data.details?.parameter_size ?? null,
        family: data.details?.family ?? null,
      };
      this.showMetaCache.set(name, entry);
      return entry;
    } catch {
      return null;
    }
  }

  private async fetchInstalledModelsDetail(
    baseUrl: string,
    hardware: HardwareProfile,
  ): Promise<InstalledOllamaModel[]> {
    try {
      const res = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        models?: Array<{
          name?: string;
          size?: number;
          modified_at?: string;
          capabilities?: unknown;
          details?: {
            parameter_size?: string;
            quantization_level?: string;
            family?: string;
            context_length?: number;
            runner?: string;
          };
        }>;
      };
      const baseList = (data.models ?? [])
        .filter((m) => typeof m.name === 'string' && m.name.trim().length > 0)
        .map((m) => {
          const name = m.name!.trim();
          const sizeBytes = Number(m.size ?? 0) || 0;
          const sizeGb = Number((sizeBytes / 1024 ** 3).toFixed(2));
          const tagCaps = Array.isArray(m.capabilities)
            ? m.capabilities.filter((c): c is string => typeof c === 'string')
            : [];
          return {
            name,
            sizeBytes,
            sizeGb,
            modifiedAt: m.modified_at,
            parameterSize: m.details?.parameter_size || undefined,
            quantization: m.details?.quantization_level || undefined,
            family: m.details?.family || undefined,
            runner: m.details?.runner || undefined,
            tagCaps,
            tagContextLength:
              typeof m.details?.context_length === 'number' && Number.isFinite(m.details.context_length)
                ? m.details.context_length
                : null,
            isEmbedding:
              tagCaps.includes('embedding') ||
              /embed|nomic|bge|mxbai|snowflake-arctic-embed/i.test(name),
          };
        });

      const enriched = await Promise.all(
        baseList.map(async (item) => {
          const { tagCaps, tagContextLength, ...cleanItem } = item;
          const meta = await this.fetchModelShowMeta(baseUrl, cleanItem.name, cleanItem.modifiedAt);
          const mergedCaps = Array.from(new Set([...tagCaps, ...(meta?.capabilities ?? [])]));
          const mergedMeta = {
            capabilities: mergedCaps,
            contextLength: meta?.contextLength ?? tagContextLength,
            quantization: meta?.quantization ?? cleanItem.quantization ?? null,
            parameterSize: meta?.parameterSize ?? cleanItem.parameterSize ?? null,
            family: meta?.family ?? cleanItem.family ?? null,
          };
          const bradAnalysis = analyzeInstalledOllamaModel(cleanItem, hardware, mergedMeta);
          return {
            ...cleanItem,
            isEmbedding: !bradAnalysis.chatReady && cleanItem.isEmbedding
              ? true
              : bradAnalysis.capabilities.includes('embedding'),
            quantization: cleanItem.quantization ?? meta?.quantization ?? undefined,
            parameterSize: cleanItem.parameterSize ?? meta?.parameterSize ?? undefined,
            family: cleanItem.family ?? meta?.family ?? undefined,
            bradAnalysis,
          };
        }),
      );
      return enriched;
    } catch {
      return [];
    }
  }

  /**
   * Teste en direct un modèle Ollama local (0 $, prompt court sans polluer aucune session)
   * et renvoie latence réelle, débit estimé (tok/s) et aperçu de réponse.
   */
  async testInstalledModel(modelName: string): Promise<OllamaModelTestResult> {
    const clean = modelName.trim();
    if (!clean) {
      return { ok: false, model: '', latencyMs: 0, error: 'Nom de modèle requis.' };
    }
    if (/embed|nomic|bge|mxbai|snowflake-arctic-embed/i.test(clean)) {
      return {
        ok: true,
        model: clean,
        latencyMs: 0,
        sampleReply: 'Modèle d’embeddings (utilisé automatiquement par la Mémoire Hybride RAG, pas en chat direct).',
      };
    }
    const baseUrl = this.getBaseUrl();
    const started = Date.now();
    try {
      const buildTestPayload = (includeThinkFalse: boolean) =>
        JSON.stringify({
          model: clean,
          stream: false,
          ...(includeThinkFalse ? { think: false } : {}),
          messages: [
            {
              role: 'user',
              content: 'Réponds en une seule courte phrase en français pour confirmer que tu es prêt.',
            },
          ],
          options: {
            num_ctx: 4096,
            num_predict: 96,
            temperature: 0.2,
          },
        });
      let res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(45_000),
        body: buildTestPayload(true),
      });
      if (!res.ok && res.status === 400) {
        const errText = await res.text().catch(() => '');
        if (/think/i.test(errText)) {
          res = await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            signal: AbortSignal.timeout(45_000),
            body: buildTestPayload(false),
          });
        } else {
          return {
            ok: false,
            model: clean,
            latencyMs: Date.now() - started,
            error: `Ollama HTTP ${res.status}: ${errText.slice(0, 200)}`,
          };
        }
      }
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return {
          ok: false,
          model: clean,
          latencyMs,
          error: `Ollama HTTP ${res.status}: ${errText.slice(0, 200)}`,
        };
      }
      const data = (await res.json()) as {
        message?: { content?: string; thinking?: string };
        eval_count?: number;
        eval_duration?: number;
      };
      const reply = (data.message?.content ?? '').trim() || (data.message?.thinking ?? '').trim();
      const tokensPerSec =
        data.eval_count && data.eval_duration && data.eval_duration > 0
          ? Number((data.eval_count / (data.eval_duration / 1e9)).toFixed(1))
          : undefined;
      return {
        ok: true,
        model: clean,
        latencyMs,
        ...(tokensPerSec ? { tokensPerSec } : {}),
        sampleReply: reply.slice(0, 220) || 'OK (réponse reçue)',
      };
    } catch (err) {
      return {
        ok: false,
        model: clean,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Benchmark 0 $ structuré et persisté dans `state/model-benchmarks.json` :
   * mesure la latence réelle, le débit (tok/s) et la discipline JSON stricte (crucial pour les outils Brad).
   */
  async benchmarkModel(modelName: string): Promise<OllamaBenchmarkRecord> {
    const clean = modelName.trim();
    const hw = detectHardwareProfile();
    const testedAt = new Date().toISOString();
    if (!clean) {
      return {
        model: '',
        testedAt,
        ok: false,
        latencyMs: 0,
        jsonDisciplineOk: false,
        error: 'Nom de modèle requis.',
        hardwareRamGb: hw.totalRamGb,
      };
    }
    if (/embed|nomic|bge|mxbai|snowflake-arctic-embed/i.test(clean)) {
      const rec: OllamaBenchmarkRecord = {
        model: clean,
        testedAt,
        ok: true,
        latencyMs: 0,
        jsonDisciplineOk: true,
        sampleReply: 'Modèle d’embeddings RAG 0 $ (non destiné au chat direct).',
        hardwareRamGb: hw.totalRamGb,
      };
      this.benchmarks.set(clean, rec);
      this.saveBenchmarks();
      return rec;
    }

    const baseUrl = this.getBaseUrl();
    const started = Date.now();
    try {
      const buildBody = (includeThinkFalse: boolean) =>
        JSON.stringify({
          model: clean,
          stream: false,
          ...(includeThinkFalse ? { think: false } : {}),
          messages: [
            {
              role: 'user',
              content:
                'Réponds UNIQUEMENT par un objet JSON minifié valide sans markdown : {"status":"ok","lang":"fr","note":"prêt"}',
            },
          ],
          options: {
            num_ctx: 4096,
            num_predict: 96,
            temperature: 0.1,
          },
        });
      let res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(45_000),
        body: buildBody(true),
      });
      if (!res.ok && res.status === 400) {
        const errText = await res.text().catch(() => '');
        if (/think/i.test(errText)) {
          res = await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            signal: AbortSignal.timeout(45_000),
            body: buildBody(false),
          });
        } else {
          const failRec: OllamaBenchmarkRecord = {
            model: clean,
            testedAt,
            ok: false,
            latencyMs: Date.now() - started,
            jsonDisciplineOk: false,
            error: `Ollama HTTP ${res.status}: ${errText.slice(0, 200)}`,
            hardwareRamGb: hw.totalRamGb,
          };
          this.benchmarks.set(clean, failRec);
          this.saveBenchmarks();
          return failRec;
        }
      }
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const failRec: OllamaBenchmarkRecord = {
          model: clean,
          testedAt,
          ok: false,
          latencyMs,
          jsonDisciplineOk: false,
          error: `Ollama HTTP ${res.status}: ${errText.slice(0, 200)}`,
          hardwareRamGb: hw.totalRamGb,
        };
        this.benchmarks.set(clean, failRec);
        this.saveBenchmarks();
        return failRec;
      }
      const data = (await res.json()) as {
        message?: { content?: string; thinking?: string };
        eval_count?: number;
        eval_duration?: number;
      };
      const reply = (data.message?.content ?? '').trim() || (data.message?.thinking ?? '').trim();
      const tokensPerSec =
        data.eval_count && data.eval_duration && data.eval_duration > 0
          ? Number((data.eval_count / (data.eval_duration / 1e9)).toFixed(1))
          : undefined;
      let jsonDisciplineOk = false;
      const jsonMatch = reply.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
          jsonDisciplineOk = Boolean(parsed && typeof parsed === 'object' && parsed.status);
        } catch {
          jsonDisciplineOk = false;
        }
      }
      const rec: OllamaBenchmarkRecord = {
        model: clean,
        testedAt,
        ok: true,
        latencyMs,
        ...(tokensPerSec ? { tokensPerSec } : {}),
        jsonDisciplineOk,
        sampleReply: reply.slice(0, 220) || 'OK',
        hardwareRamGb: hw.totalRamGb,
      };
      this.benchmarks.set(clean, rec);
      this.saveBenchmarks();
      return rec;
    } catch (err) {
      const failRec: OllamaBenchmarkRecord = {
        model: clean,
        testedAt,
        ok: false,
        latencyMs: Date.now() - started,
        jsonDisciplineOk: false,
        error: err instanceof Error ? err.message : String(err),
        hardwareRamGb: hw.totalRamGb,
      };
      this.benchmarks.set(clean, failRec);
      this.saveBenchmarks();
      return failRec;
    }
  }

  async getStatus(): Promise<OllamaManagerStatus> {
    const baseUrl = this.getBaseUrl();
    const { binaryPath, appPath, runtimeSource } = findOllamaBinary(this.stateDir);
    const freeDiskGb = getFreeDiskGb();
    const hardware = detectHardwareProfile({ freeDiskGb });
    const [disc, localVersion, rawInstalledDetails, runningModels] = await Promise.all([
      discoverOllamaModels(baseUrl),
      this.readLocalBinaryVersion(binaryPath),
      this.fetchInstalledModelsDetail(baseUrl, hardware),
      this.getRunningModels(),
    ]);
    const runningByName = new Map(runningModels.map((r) => [r.name, r]));
    const excludedSet = new Set(this.modelPrefs.excludedFromAuto);
    const installedModelsDetail = rawInstalledDetails.map((m) => {
      const run = runningByName.get(m.name);
      const bench = this.benchmarks.get(m.name);
      return {
        ...m,
        runningInRam: Boolean(run),
        ...(run ? { vramGb: run.vramGb } : {}),
        excludedFromAuto: excludedSet.has(m.name),
        isPinnedLocal: this.modelPrefs.pinnedLocalModel === m.name,
        ...(bench ? { lastBenchmark: bench } : {}),
      };
    });
    const diskUsage = this.inspectDiskUsage(installedModelsDetail);
    return {
      installed: Boolean(binaryPath || disc.reachable),
      running: disc.reachable,
      headlessMode: true,
      runtimeSource,
      localVersion,
      binaryPath,
      appPath,
      baseUrl,
      freeDiskGb,
      hardware,
      installedModels: disc.models,
      installedModelsDetail,
      runningModels,
      diskUsage,
      benchmarks: this.listBenchmarks(),
      modelPrefs: this.getModelPrefs(),
      curatedModels: buildHardwareAdaptedCatalog(hardware),
      activeJob: this.activeJob,
    };
  }

  /**
   * Analyse le matériel réel de la machine pour recommander les modèles par usage Brad
   * (`sourceMode: 'advisor'`), ou interroge en direct le catalogue ollama.com (`sourceMode: 'online'`)
   * en scorant chaque variante face au matériel détecté.
   */
  async searchOnlineCatalog(options: {
    query?: string;
    role?: string;
    sourceMode?: 'advisor' | 'online';
    fetchImpl?: typeof fetch;
  } = {}): Promise<{
    hardware: HardwareProfile;
    models: OnlineCatalogModel[];
    source: 'brad_advisor' | 'online' | 'offline_fallback';
    query: string;
  }> {
    const hw = detectHardwareProfile();
    const query = (options.query ?? '').trim().slice(0, 80);
    const roleFilter = (options.role ?? 'all').trim().toLowerCase();
    const doFetch = options.fetchImpl ?? fetch;
    const effectiveMode: 'advisor' | 'online' =
      query.length > 0
        ? 'online'
        : options.sourceMode ?? (roleFilter === 'recommended' ? 'advisor' : 'online');

    const mapCuratedToCatalog = (
      src: 'brad_advisor' | 'offline_fallback',
    ): OnlineCatalogModel[] =>
      buildHardwareAdaptedCatalog(hw)
        .filter(
          (m) =>
            !query ||
            m.name.toLowerCase().includes(query.toLowerCase()) ||
            m.label.toLowerCase().includes(query.toLowerCase()) ||
            m.usageTitle.toLowerCase().includes(query.toLowerCase()) ||
            m.purpose.toLowerCase().includes(query.toLowerCase()),
        )
        .map((m) => ({
          slug: m.name.replace(/[:/]/g, '_'),
          label: m.label,
          description: m.purpose,
          usageTitle: m.usageTitle,
          isEssential: Boolean(m.isEssential),
          capabilities:
            m.bradRole === 'vision'
              ? ['vision']
              : m.bradRole === 'memory'
                ? ['embedding']
                : m.bradRole === 'code'
                  ? ['code', 'tools']
                  : ['tools'],
          bradRole: m.bradRole,
          roleBadge: m.roleBadge,
          bestTag: m.name,
          estimatedSizeGb: m.sizeGb,
          fit: m.fit ?? 'compatible',
          fitNote: m.fitNote ?? '',
          tagOptions: [
            {
              tag: m.name,
              paramLabel: m.name.includes(':') ? m.name.split(':')[1] : 'latest',
              estimatedSizeGb: m.sizeGb,
              fit: m.fit ?? 'compatible',
              fitNote: m.fitNote ?? '',
            },
          ],
          source: src,
        }));

    let models: OnlineCatalogModel[] = [];
    let source: 'brad_advisor' | 'online' | 'offline_fallback' =
      effectiveMode === 'advisor' ? 'brad_advisor' : 'online';

    if (effectiveMode === 'advisor') {
      models = mapCuratedToCatalog('brad_advisor');
    } else {
      try {
        const searchUrl = query
          ? `https://ollama.com/search?q=${encodeURIComponent(query)}&o=popular`
          : 'https://ollama.com/search?o=popular';
        const res = await doFetch(searchUrl, {
          headers: { 'user-agent': 'BradLePiTt/1.0 (local-catalog)' },
          signal: AbortSignal.timeout(6000),
        });
        if (res.ok) {
          const html = await res.text();
          models = parseOllamaSearchHtml(html, hw);
        }
      } catch {
        // Fallback hors-ligne ci-dessous
      }

      if (models.length === 0) {
        source = 'offline_fallback';
        models = mapCuratedToCatalog('offline_fallback');
      }
    }

    const filtered =
      roleFilter === 'recommended'
        ? models.filter((m) => m.fit === 'recommended')
        : roleFilter && roleFilter !== 'all'
          ? models.filter((m) => m.bradRole === roleFilter)
          : models;

    // Trie : Pack Essentiel d'abord, puis Recommandés, puis Compatibles, puis Trop lourds
    const rank = { recommended: 0, compatible: 1, too_heavy: 2 };
    filtered.sort((a, b) => {
      const essDiff = Number(Boolean(b.isEssential)) - Number(Boolean(a.isEssential));
      if (essDiff !== 0) return essDiff;
      return rank[a.fit] - rank[b.fit];
    });

    return { hardware: hw, models: filtered, source, query };
  }

  /**
   * Vérifie si une nouvelle version du runtime Ollama headless est disponible sur GitHub Releases.
   */
  async checkUpdates(fetchImpl?: typeof fetch): Promise<OllamaUpdateCheckResult> {
    const { binaryPath } = findOllamaBinary(this.stateDir);
    const localVersion = await this.readLocalBinaryVersion(binaryPath);
    const disc = await discoverOllamaModels(this.getBaseUrl());
    const doFetch = fetchImpl ?? fetch;

    let latestVersion: string | null = null;
    let releaseUrl = 'https://github.com/ollama/ollama/releases/latest';
    let checkError: string | undefined;

    try {
      const res = await doFetch('https://api.github.com/repos/ollama/ollama/releases/latest', {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'BradLePiTt/1.0',
        },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        checkError = `GitHub HTTP ${res.status}`;
      } else {
        const data = (await res.json()) as { tag_name?: string; html_url?: string };
        if (typeof data.tag_name === 'string') {
          latestVersion = data.tag_name.replace(/^v/i, '').trim();
        }
        if (typeof data.html_url === 'string') {
          releaseUrl = data.html_url;
        }
      }
    } catch (err) {
      checkError = err instanceof Error ? err.message : 'Vérification hors-ligne impossible';
    }

    return {
      checkedAt: new Date().toISOString(),
      runtime: {
        localVersion,
        latestVersion,
        updateAvailable: isNewerSemver(latestVersion, localVersion),
        releaseUrl,
        ...(checkError ? { checkError } : {}),
      },
      installedModelsCount: disc.models.length,
    };
  }

  /**
   * Met à jour proprement le runtime headless privé (state/runtime/ollama/) sans toucher aux modèles ~/.ollama.
   */
  startUpdateRuntime(): LocalModelJob {
    if (this.activeJob?.status === 'running') {
      throw new Error(`Une opération est déjà en cours : ${this.activeJob.target}`);
    }
    const ctrl = new AbortController();
    this.activeAbortCtrl = ctrl;
    const job: LocalModelJob = {
      id: `job_${crypto.randomBytes(4).toString('hex')}`,
      kind: 'ollama_update_runtime',
      target: 'Mise à jour moteur local headless',
      status: 'running',
      pct: 5,
      detail: 'Arrêt propre du démon et téléchargement de la dernière version…',
      startedAt: new Date().toISOString(),
    };
    this.emitJob(job);

    void (async () => {
      try {
        await this.stopDaemon();
        await this.installPrivateHeadlessRuntime(ctrl.signal, (pct, detail) => {
          this.emitJob({ ...job, pct: Math.min(82, pct * 3), detail });
        });
        this.emitJob({
          ...job,
          pct: 88,
          detail: 'Redémarrage du démon headless mis à jour…',
        });
        const up = await this.ensureRunning();
        const { binaryPath } = findOllamaBinary(this.stateDir);
        const nextVer = await this.readLocalBinaryVersion(binaryPath);
        this.emitJob({
          ...job,
          status: 'completed',
          pct: 100,
          detail: up
            ? `Moteur headless mis à jour${nextVer ? ` (v${nextVer})` : ''} et actif sur 127.0.0.1:11434.`
            : `Moteur mis à jour${nextVer ? ` (v${nextVer})` : ''} — clique sur Démarrer.`,
          finishedAt: new Date().toISOString(),
        });
      } catch (err) {
        if (this.activeJob?.id === job.id && this.activeJob.status === 'running') {
          this.emitJob({
            ...job,
            status: 'failed',
            detail: err instanceof Error ? err.message : String(err),
            finishedAt: new Date().toISOString(),
          });
        }
      } finally {
        if (this.activeAbortCtrl === ctrl) this.activeAbortCtrl = null;
      }
    })();

    return job;
  }

  /**
   * Met à jour 1 ou plusieurs modèles installés (pull delta non destructif : instantané si déjà à jour).
   */
  startUpdateModels(models?: string[]): LocalModelJob {
    if (this.activeJob?.status === 'running') {
      throw new Error(`Une opération est déjà en cours : ${this.activeJob.target}`);
    }
    const ctrl = new AbortController();
    this.activeAbortCtrl = ctrl;
    const requested = Array.isArray(models)
      ? models.map((m) => m.trim()).filter((m) => SAFE_MODEL_TAG_REGEX.test(m))
      : [];
    const job: LocalModelJob = {
      id: `job_${crypto.randomBytes(4).toString('hex')}`,
      kind: 'ollama_update_models',
      target:
        requested.length === 1
          ? `Mise à jour ${requested[0]}`
          : 'Mise à jour des modèles installés',
      status: 'running',
      pct: 2,
      detail: 'Vérification des mises à jour de modèles…',
      startedAt: new Date().toISOString(),
    };
    this.emitJob(job);

    void (async () => {
      try {
        const up = await this.ensureRunning();
        if (!up) throw new Error('Le moteur headless Ollama n’est pas démarré.');
        const targetList =
          requested.length > 0
            ? requested
            : (await discoverOllamaModels(this.getBaseUrl())).models;
        if (targetList.length === 0) {
          this.emitJob({
            ...job,
            status: 'completed',
            pct: 100,
            detail: 'Aucun modèle installé à mettre à jour.',
            finishedAt: new Date().toISOString(),
          });
          return;
        }
        const span = Math.floor(96 / targetList.length);
        for (let i = 0; i < targetList.length; i += 1) {
          const m = targetList[i];
          const base = 2 + i * span;
          this.emitJob({
            ...job,
            pct: base,
            detail: `Vérification / mise à jour (${i + 1}/${targetList.length}) : ${m}…`,
          });
          await this.pullModelStreaming(m, ctrl.signal, (subPct, detail) => {
            this.emitJob({
              ...job,
              pct: Math.min(99, base + Math.round((subPct / 100) * span)),
              detail: `(${i + 1}/${targetList.length}) ${detail}`,
            });
          });
        }
        this.emitJob({
          ...job,
          status: 'completed',
          pct: 100,
          detail: `${targetList.length} modèle(s) vérifié(s) et à jour.`,
          finishedAt: new Date().toISOString(),
        });
        this.onModelsReady?.(targetList);
      } catch (err) {
        if (this.activeJob?.id === job.id && this.activeJob.status === 'running') {
          this.emitJob({
            ...job,
            status: 'failed',
            detail: err instanceof Error ? err.message : String(err),
            finishedAt: new Date().toISOString(),
          });
        }
      } finally {
        if (this.activeAbortCtrl === ctrl) this.activeAbortCtrl = null;
      }
    })();

    return job;
  }

  /**
   * Extrait UNIQUEMENT le runtime CLI/Metal/MLX headless dans `<stateDir>/runtime/ollama/`
   * sans JAMAIS installer d'application GUI Ollama.app dans Applications.
   */
  private async installPrivateHeadlessRuntime(
    signal: AbortSignal,
    onProgress: (pct: number, detail: string) => void,
  ): Promise<string> {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-ollama-headless-'));
    const tmpZip = path.join(tmpRoot, 'Ollama-darwin.zip');
    const extractDir = path.join(tmpRoot, 'extracted');
    const runtimeDir = this.getPrivateRuntimeDir();

    try {
      onProgress(8, 'Téléchargement du runtime Ollama/MLX headless (sans app GUI)…');
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          'curl',
          ['-fSL', '-o', tmpZip, 'https://ollama.com/download/Ollama-darwin.zip'],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
        let errBuf = '';
        child.stderr.on('data', (c: Buffer) => {
          errBuf += c.toString('utf8');
        });
        const onAbort = () => child.kill('SIGTERM');
        signal.addEventListener('abort', onAbort, { once: true });
        child.on('error', reject);
        child.on('close', (code) => {
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) {
            const e = new Error('Installation interrompue par l’utilisateur.');
            e.name = 'AbortError';
            reject(e);
          } else if (code !== 0) {
            reject(new Error(`Téléchargement échoué (curl ${code}): ${errBuf.slice(-180)}`));
          } else {
            resolve();
          }
        });
      });

      onProgress(22, 'Extraction du binaire headless + librairies Metal/MLX…');
      fs.mkdirSync(extractDir, { recursive: true });
      await new Promise<void>((resolve, reject) => {
        const child = spawn('ditto', ['-xk', tmpZip, extractDir], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let errBuf = '';
        child.stderr.on('data', (c: Buffer) => {
          errBuf += c.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0
            ? resolve()
            : reject(new Error(`Extraction ditto échouée (${code}): ${errBuf.slice(-180)}`)),
        );
      });

      const resourcesSrc = path.join(extractDir, 'Ollama.app', 'Contents', 'Resources');
      const binSrc = path.join(resourcesSrc, 'ollama');
      if (!fs.existsSync(binSrc)) {
        throw new Error('Binaire headless "ollama" introuvable dans l’archive officielle.');
      }

      fs.rmSync(runtimeDir, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(runtimeDir), { recursive: true });
      fs.cpSync(resourcesSrc, runtimeDir, { recursive: true });
      const binDst = path.join(runtimeDir, 'ollama');
      fs.chmodSync(binDst, 0o755);
      // Nettoie la quarantaine macOS sur le binaire privé headless si présente
      await new Promise<void>((resolve) => {
        const x = spawn('xattr', ['-dr', 'com.apple.quarantine', runtimeDir], { stdio: 'ignore' });
        x.on('close', () => resolve());
        x.on('error', () => resolve());
      });
      return binDst;
    } finally {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        // Ignore
      }
    }
  }

  private async pullModelStreaming(
    modelName: string,
    signal: AbortSignal,
    onProgress: (pct: number, detail: string) => void,
  ): Promise<void> {
    const baseUrl = this.getBaseUrl();
    const res = await fetch(`${baseUrl}/api/pull`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: modelName, stream: true }),
    });
    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Ollama pull HTTP ${res.status}: ${txt.slice(0, 220)}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      if (signal.aborted) {
        const e = new Error('Téléchargement interrompu.');
        e.name = 'AbortError';
        throw e;
      }
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as {
            status?: string;
            completed?: number;
            total?: number;
            error?: string;
          };
          if (parsed.error) throw new Error(parsed.error);
          const pct =
            parsed.total && parsed.total > 0 && typeof parsed.completed === 'number'
              ? Math.min(99, Math.max(2, Math.round((parsed.completed / parsed.total) * 100)))
              : 15;
          onProgress(pct, `${modelName} · ${parsed.status ?? 'téléchargement…'}`);
        } catch (parseErr) {
          if (parseErr instanceof Error && !parseErr.message.includes('JSON')) {
            throw parseErr;
          }
        }
      }
    }
  }

  /**
   * Installe en 1 clic le Pack Essentiel Brad calibré pour la machine courante
   * (installe Ollama s'il manque, puis télécharge uniquement les modèles manquants du pack).
   */
  startInstallEssentialPack(customModels?: string[]): LocalModelJob {
    if (this.activeJob?.status === 'running') {
      throw new Error(`Une opération est déjà en cours : ${this.activeJob.target}`);
    }
    const hw = detectHardwareProfile();
    const models = (
      Array.isArray(customModels) && customModels.length > 0
        ? customModels
        : hw.essentialPack.models
    )
      .map((m) => m.trim())
      .filter((m) => SAFE_MODEL_TAG_REGEX.test(m))
      .slice(0, 4);
    if (models.length === 0) {
      throw new Error('Aucun modèle valide sélectionné pour le Pack Essentiel.');
    }

    const ctrl = new AbortController();
    this.activeAbortCtrl = ctrl;
    const job: LocalModelJob = {
      id: `job_${crypto.randomBytes(4).toString('hex')}`,
      kind: 'ollama_essential_pack',
      target: `Pack Essentiel (${models.join(' + ')})`,
      status: 'running',
      pct: 2,
      detail: `Analyse matérielle (${hw.totalRamGb} Go RAM) · préparation du pack…`,
      startedAt: new Date().toISOString(),
    };
    this.emitJob(job);

    void (async () => {
      try {
        const { binaryPath } = findOllamaBinary(this.stateDir);
        const baseUrl = this.getBaseUrl();
        let disc = await discoverOllamaModels(baseUrl);

        if (!binaryPath && !disc.reachable) {
          await this.installPrivateHeadlessRuntime(ctrl.signal, (pct, detail) => {
            this.emitJob({ ...job, pct, detail });
          });
        }

        this.emitJob({
          ...job,
          pct: 26,
          detail: 'Démarrage du moteur local headless (127.0.0.1 · Flash Attention + KV q8_0)…',
        });
        const up = await this.ensureRunning();
        if (!up) {
          throw new Error(
            'Impossible de démarrer le moteur headless Ollama sur 127.0.0.1:11434.',
          );
        }

        disc = await discoverOllamaModels(baseUrl);
        const installedSet = new Set(disc.models);
        const toPull = models.filter(
          (m) =>
            !installedSet.has(m) &&
            !disc.models.some((x) => x.startsWith(`${m}:`) || x === `${m}:latest`),
        );

        const basePct = 30;
        const stepSpan = toPull.length > 0 ? Math.floor((98 - basePct) / toPull.length) : 68;
        for (let i = 0; i < toPull.length; i += 1) {
          const m = toPull[i];
          const startPct = basePct + i * stepSpan;
          this.emitJob({
            ...job,
            pct: startPct,
            detail: `Téléchargement (${i + 1}/${toPull.length}) : ${m}…`,
          });
          await this.pullModelStreaming(m, ctrl.signal, (subPct, detail) => {
            const globalPct = Math.min(99, startPct + Math.round((subPct / 100) * stepSpan));
            this.emitJob({
              ...job,
              pct: globalPct,
              detail: `(${i + 1}/${toPull.length}) ${detail}`,
            });
          });
        }

        this.emitJob({
          ...job,
          status: 'completed',
          pct: 100,
          detail:
            toPull.length > 0
              ? `Pack Essentiel prêt (headless) : ${models.join(' + ')} installés (0 $).`
              : `Pack Essentiel déjà installé (${models.join(' + ')}).`,
          finishedAt: new Date().toISOString(),
        });
        this.onModelsReady?.(models);
      } catch (err) {
        if (this.activeJob?.id === job.id && this.activeJob.status === 'running') {
          this.emitJob({
            ...job,
            status: 'failed',
            detail: err instanceof Error ? err.message : String(err),
            finishedAt: new Date().toISOString(),
          });
        }
      } finally {
        if (this.activeAbortCtrl === ctrl) {
          this.activeAbortCtrl = null;
        }
      }
    })();

    return job;
  }

  /**
   * Démarre EXCLUSIVEMENT le démon CLI headless `ollama serve` en arrière-plan (zéro fenêtre GUI,
   * zéro icône Dock/menubar) avec réglages optimisés Apple Silicon (Flash Attention, KV Cache q8_0,
   * Keep-Alive 5 min pour libérer la RAM, loopback strict 127.0.0.1).
   */
  async ensureRunning(): Promise<boolean> {
    const baseUrl = this.getBaseUrl();
    const first = await discoverOllamaModels(baseUrl);
    if (first.reachable) return true;

    const { binaryPath } = findOllamaBinary(this.stateDir);
    if (!binaryPath) return false;

    let hostPort = '127.0.0.1:11434';
    try {
      const parsed = new URL(baseUrl);
      hostPort = `${parsed.hostname}:${parsed.port || '11434'}`;
    } catch {
      // Garde le loopback par défaut
    }

    const binDir = path.dirname(binaryPath);
    const child = spawn(binaryPath, ['serve'], {
      cwd: binDir,
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        OLLAMA_HOST: hostPort,
        OLLAMA_FLASH_ATTENTION: '1',
        OLLAMA_KV_CACHE_TYPE: 'q8_0',
        OLLAMA_KEEP_ALIVE: '5m',
        OLLAMA_NOHISTORY: '1',
      },
    });
    this.managedDaemonPid = child.pid ?? null;
    child.unref();

    for (let i = 0; i < 18; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      const probe = await discoverOllamaModels(baseUrl);
      if (probe.reachable) return true;
    }
    return false;
  }

  /**
   * Arrête proprement le démon headless `ollama serve` (libère immédiatement toute la RAM).
   */
  async stopDaemon(): Promise<{ stopped: boolean }> {
    if (this.managedDaemonPid) {
      try {
        process.kill(this.managedDaemonPid, 'SIGTERM');
      } catch {
        // Process déjà terminé
      }
      this.managedDaemonPid = null;
    }
    await new Promise<void>((resolve) => {
      const child = spawn('pkill', ['-f', 'ollama serve'], { stdio: 'ignore' });
      child.on('close', () => resolve());
      child.on('error', () => resolve());
    });
    await new Promise((r) => setTimeout(r, 400));
    const probe = await discoverOllamaModels(this.getBaseUrl());
    return { stopped: !probe.reachable };
  }

  /**
   * Installe le runtime headless privé de Brad dans `<stateDir>/runtime/ollama/` (zéro app GUI)
   * puis démarre le démon local sur 127.0.0.1:11434.
   */
  startInstallOllama(): LocalModelJob {
    if (this.activeJob?.status === 'running') {
      throw new Error(`Une opération est déjà en cours : ${this.activeJob.target}`);
    }
    const ctrl = new AbortController();
    this.activeAbortCtrl = ctrl;
    const job: LocalModelJob = {
      id: `job_${crypto.randomBytes(4).toString('hex')}`,
      kind: 'ollama_install',
      target: 'Moteur local Ollama/MLX (headless)',
      status: 'running',
      pct: 5,
      detail: 'Préparation du runtime headless privé (sans application GUI)…',
      startedAt: new Date().toISOString(),
    };
    this.emitJob(job);

    void (async () => {
      try {
        await this.installPrivateHeadlessRuntime(ctrl.signal, (pct, detail) => {
          this.emitJob({ ...job, pct: Math.min(80, pct * 3), detail });
        });

        this.emitJob({
          ...job,
          pct: 85,
          detail: 'Démarrage du démon headless (127.0.0.1:11434 · Flash Attention + KV q8_0)…',
        });

        const up = await this.ensureRunning();
        this.emitJob({
          ...job,
          status: 'completed',
          pct: 100,
          detail: up
            ? 'Moteur local headless actif sur 127.0.0.1:11434 (zéro app GUI).'
            : 'Runtime headless installé dans Brad — clique sur Démarrer.',
          finishedAt: new Date().toISOString(),
        });
      } catch (err) {
        if (this.activeJob?.id === job.id && this.activeJob.status === 'running') {
          this.emitJob({
            ...job,
            status: 'failed',
            detail: err instanceof Error ? err.message : String(err),
            finishedAt: new Date().toISOString(),
          });
        }
      } finally {
        if (this.activeAbortCtrl === ctrl) {
          this.activeAbortCtrl = null;
        }
      }
    })();

    return job;
  }

  /**
   * Télécharge un modèle local via l'API HTTP streaming officielle d'Ollama (`POST /api/pull`).
   */
  startPullModel(modelName: string): LocalModelJob {
    const clean = modelName.trim();
    if (!SAFE_MODEL_TAG_REGEX.test(clean)) {
      throw new Error(`Nom de modèle Ollama invalide : "${modelName}".`);
    }
    if (this.activeJob?.status === 'running') {
      throw new Error(`Une opération est déjà en cours : ${this.activeJob.target}`);
    }

    const ctrl = new AbortController();
    this.activeAbortCtrl = ctrl;
    const job: LocalModelJob = {
      id: `job_${crypto.randomBytes(4).toString('hex')}`,
      kind: 'ollama_pull',
      target: clean,
      status: 'running',
      pct: 1,
      detail: `Démarrage headless et téléchargement de ${clean}…`,
      startedAt: new Date().toISOString(),
    };
    this.emitJob(job);

    void (async () => {
      try {
        const up = await this.ensureRunning();
        if (!up) {
          throw new Error(
            'Le moteur local headless n’est pas démarré sur 127.0.0.1:11434. Installe ou démarre-le d’abord.',
          );
        }
        await this.pullModelStreaming(clean, ctrl.signal, (pct, detail) => {
          this.emitJob({ ...job, pct, detail });
        });

        this.emitJob({
          ...job,
          status: 'completed',
          pct: 100,
          detail: `Modèle ${clean} installé et prêt en 100 % local.`,
          finishedAt: new Date().toISOString(),
        });
        this.onModelsReady?.([clean]);
      } catch (err) {
        if (this.activeJob?.id === job.id && this.activeJob.status === 'running') {
          this.emitJob({
            ...job,
            status: 'failed',
            detail: err instanceof Error ? err.message : String(err),
            finishedAt: new Date().toISOString(),
          });
        }
      } finally {
        if (this.activeAbortCtrl === ctrl) {
          this.activeAbortCtrl = null;
        }
      }
    })();

    return job;
  }

  /**
   * Suppression vérifiée avec preuve :
   * 1. Décharge d'abord le modèle de la RAM (keep_alive: 0) s'il est actif dans /api/ps
   * 2. Appelle DELETE /api/delete sur Ollama
   * 3. Purge showMetaCache, benchmark persisté et préférences locales
   * 4. Re-vérifie /api/tags pour prouver l'absence réelle du modèle
   * 5. Mesure l'espace disque libre avant/après
   */
  async deleteModel(modelName: string): Promise<OllamaDeleteProof> {
    const clean = modelName.trim();
    if (!SAFE_MODEL_TAG_REGEX.test(clean)) {
      throw new Error(`Nom de modèle Ollama invalide : "${modelName}".`);
    }
    const baseUrl = this.getBaseUrl();
    const diskBeforeGb = getFreeDiskGb();

    // 1. Décharge d'abord la RAM si le modèle est chargé dans /api/ps
    let unloadedRam = false;
    const runningBefore = await this.getRunningModels();
    if (runningBefore.some((r) => r.name === clean)) {
      const u = await this.unloadModel(clean);
      unloadedRam = u.unloaded;
    }

    // 2. Suppression sur Ollama
    const res = await fetch(`${baseUrl}/api/delete`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: clean }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Ollama delete HTTP ${res.status}: ${txt.slice(0, 220)}`);
    }

    // 3. Purge des caches et préférences locales liées à ce modèle
    this.showMetaCache.delete(clean);
    if (this.benchmarks.delete(clean)) {
      this.saveBenchmarks();
    }
    let prefsDirty = false;
    if (this.modelPrefs.excludedFromAuto.includes(clean)) {
      this.modelPrefs.excludedFromAuto = this.modelPrefs.excludedFromAuto.filter((m) => m !== clean);
      prefsDirty = true;
    }
    if (this.modelPrefs.pinnedLocalModel === clean) {
      this.modelPrefs.pinnedLocalModel = null;
      prefsDirty = true;
    }
    if (prefsDirty) {
      this.saveModelPrefs();
    }

    // 4. Preuve post-suppression sur /api/tags + espace disque libéré
    const afterDisc = await discoverOllamaModels(baseUrl);
    const verifiedAbsentFromTags = !afterDisc.models.some((m) => m === clean);
    const diskAfterGb = getFreeDiskGb();
    const freedGb = Math.max(0, Number((diskAfterGb - diskBeforeGb).toFixed(2)));

    if (!verifiedAbsentFromTags) {
      return {
        deleted: false,
        model: clean,
        unloadedRam,
        verifiedAbsentFromTags: false,
        diskBeforeGb,
        diskAfterGb,
        freedGb,
        remainingModelsCount: afterDisc.models.length,
        note: `⚠️ Le modèle "${clean}" apparaît encore dans /api/tags après DELETE : réessaie ou vérifie Ollama.`,
      };
    }

    const freedStr = freedGb > 0 ? ` · +${freedGb} Go libérés sur le SSD` : '';
    const ramStr = unloadedRam ? ' · déchargé de la RAM' : '';
    return {
      deleted: true,
      model: clean,
      unloadedRam,
      verifiedAbsentFromTags: true,
      diskBeforeGb,
      diskAfterGb,
      freedGb,
      remainingModelsCount: afterDisc.models.length,
      note: `Supprimé et vérifié absent d’Ollama${ramStr}${freedStr}.`,
    };
  }

  /**
   * Désinstalle proprement Ollama (arrête le processus, supprime ~/Applications/Ollama.app
   * et optionnellement les poids ~/.ollama/models pour libérer tout l'espace disque).
   */
  async uninstallOllama(options: { removeModels?: boolean } = {}): Promise<{
    removedApp: boolean;
    removedModelsDir: boolean;
    note: string;
  }> {
    if (this.activeJob?.status === 'running') {
      throw new Error(`Attends la fin de l’opération en cours (${this.activeJob.target}) avant de désinstaller.`);
    }

    await this.stopDaemon();

    let removedApp = false;
    const privateRuntime = this.getPrivateRuntimeDir();
    if (fs.existsSync(privateRuntime)) {
      fs.rmSync(privateRuntime, { recursive: true, force: true });
      removedApp = true;
    }
    const userApp = path.join(os.homedir(), 'Applications/Ollama.app');
    if (fs.existsSync(userApp)) {
      fs.rmSync(userApp, { recursive: true, force: true });
      removedApp = true;
    }

    let removedModelsDir = false;
    if (options.removeModels) {
      const modelsDir = path.join(os.homedir(), '.ollama');
      if (fs.existsSync(modelsDir)) {
        fs.rmSync(modelsDir, { recursive: true, force: true });
        removedModelsDir = true;
      }
    }

    const globalApp = '/Applications/Ollama.app';
    const note = removedApp
      ? `Runtime local headless supprimé proprement${removedModelsDir ? ' (+ modèles ~/.ollama purgés)' : ''}.`
      : fs.existsSync(globalApp)
        ? 'Une app système /Applications/Ollama.app existe : tu peux la glisser dans la Corbeille si tu n’en veux plus (Brad utilise uniquement un démon headless).'
        : 'Aucun runtime local privé trouvé.';

    return { removedApp, removedModelsDir, note };
  }
}
