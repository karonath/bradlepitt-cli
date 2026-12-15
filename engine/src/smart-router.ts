import { AdaptiveCapabilityMatrix } from './model-health.js';
import { PolicyGate } from './policy-gate.js';
import {
  LlmProviderAdapter,
  Mode,
  ModelTarget,
  ProviderId,
  ResponseDepth,
} from './types.js';

export type TaskComplexityTier = 'fast' | 'standard' | 'deep' | 'vision';

export interface SmartRoutingDecision {
  strategy: 'auto' | 'manual';
  tier: TaskComplexityTier | 'manual';
  reason: string;
}

export interface EscalationTarget {
  target: ModelTarget;
  label: string;
  shortName: string;
}

export interface SelectableModel {
  id: string; // "provider::model"
  provider: ProviderId;
  model: string;
  label: string;
  tier: TaskComplexityTier;
  available: boolean;
  isLocal: boolean;
}

export type AutoRoutingProfile = 'opus_first' | 'balanced' | 'local_first';

export interface DynamicAutoOption {
  id: 'auto' | 'auto_balanced' | 'auto_local';
  profile: AutoRoutingProfile;
  label: string;
  description: string;
}

function shortModelLabel(target: ModelTarget | null): string | null {
  if (!target) return null;
  const m = target.model.toLowerCase();
  if (target.provider === 'ollama') return target.model.replace(/:latest$/i, '');
  if (m.includes('opus')) return 'Opus';
  if (m.includes('sonnet')) return 'Sonnet';
  if (m.includes('haiku')) return 'Haiku';
  if (m.includes('gemini') && m.includes('pro')) return 'Gemini Pro';
  if (m.includes('gemini') && m.includes('flash')) return 'Gemini Flash';
  return target.model;
}

/**
 * Génère dynamiquement les options "Auto" de la barre de chat et leur infobulle
 * à partir de ce qui est réellement branché et installé dans le mode actif (PRO ou PERSO).
 * Zéro promesse fantôme : si Ollama est coupé, pas d'option locale ; si hors-ligne, pas d'Opus.
 */
export function buildDynamicAutoOptions(
  mode: Mode,
  matrix: AdaptiveCapabilityMatrix,
): {
  options: DynamicAutoOption[];
  tooltip: string;
  defaultAutoId: 'auto' | 'auto_balanced' | 'auto_local';
} {
  const hasCloud = Boolean(
    matrix.cloud.primaryTarget || matrix.cloud.standardTarget || matrix.cloud.fastTarget,
  );
  const localMain = matrix.local.ollamaRunning
    ? (matrix.local.reasoningModel ?? matrix.local.fastModel)
    : null;
  const localShort = localMain ? localMain.replace(/:latest$/i, '') : null;
  const primaryShort = shortModelLabel(matrix.cloud.primaryTarget);
  const standardShort = shortModelLabel(matrix.cloud.standardTarget);
  const fastShort = shortModelLabel(matrix.cloud.fastTarget);

  const options: DynamicAutoOption[] = [];

  if (hasCloud && localShort) {
    const cloudChain = Array.from(
      new Set([fastShort, standardShort, primaryShort].filter(Boolean)),
    ).join('/');
    options.push({
      id: 'auto_balanced',
      profile: 'balanced',
      label: `✦ Auto · Adaptatif (${cloudChain || 'Cloud'} + ${localShort})`,
      description: 'Choisit automatiquement le meilleur modèle selon la tâche et les sous-agents.',
    });
    options.push({
      id: 'auto',
      profile: 'opus_first',
      label:
        primaryShort === 'Opus'
          ? `✦ Auto · Opus prioritaire (→ ${localShort})`
          : `✦ Auto · ${primaryShort ?? 'Cloud'} prioritaire (→ ${localShort})`,
      description: 'Qualité maximale en priorité avec filet local 0 $.',
    });
    options.push({
      id: 'auto_local',
      profile: 'local_first',
      label: `✦ Auto · Local prioritaire (${localShort} · 0 $)`,
      description: 'Exécute d’abord en 100 % local à 0 $, cloud uniquement si nécessaire.',
    });
  } else if (hasCloud) {
    const cloudChain = Array.from(
      new Set([fastShort, standardShort, primaryShort].filter(Boolean)),
    ).join('/');
    options.push({
      id: 'auto_balanced',
      profile: 'balanced',
      label: `✦ Auto · Adaptatif (${cloudChain || 'Cloud'})`,
      description: 'Adapte automatiquement le moteur cloud selon la complexité.',
    });
    options.push({
      id: 'auto',
      profile: 'opus_first',
      label:
        primaryShort === 'Opus'
          ? '✦ Auto · Opus prioritaire'
          : `✦ Auto · ${primaryShort ?? 'Cloud'} prioritaire`,
      description: 'Privilégie le modèle cloud le plus puissant disponible.',
    });
  } else if (localShort) {
    options.push({
      id: 'auto_local',
      profile: 'local_first',
      label: `✦ Auto · Hors-ligne local (${localShort} · 0 $)`,
      description: '100 % local sur ton Mac (aucun moteur cloud actif).',
    });
  } else {
    options.push(
      {
        id: 'auto_balanced',
        profile: 'balanced',
        label: '✦ Auto · Adaptatif',
        description: 'Sélection automatique dès qu’un moteur est connecté.',
      },
      {
        id: 'auto',
        profile: 'opus_first',
        label: '✦ Auto · Opus prioritaire',
        description: 'Privilégie Opus dès qu’il est connecté.',
      },
    );
  }

  const fmt = (t: ModelTarget | null) => (t ? `${t.provider}/${t.model}` : 'aucun');
  const r = matrix.recommendedByRole;
  const tooltip = [
    `Routage Auto évolutif (${mode.toUpperCase()} · v${matrix.version}) :`,
    `• Rapide : ${fmt(r.fast)}`,
    `• Quotidien : ${fmt(r.standard)}`,
    `• Archi / Deep : ${fmt(r.deep)}`,
    `• Local 0 $ : ${localMain ?? 'inactif'}`,
    `• Code & Sous-agents : ${fmt(r.code)} / ${fmt(r.subagentFast)}`,
    `• Mémoire : ${r.memory ?? 'BM25 seul'}`,
    `• Vision : ${fmt(r.vision)}`,
  ].join('\n');

  const defaultAutoId = options[0]?.id ?? 'auto_balanced';
  return { options, tooltip, defaultAutoId };
}

const DEEP_PATTERNS = [
  /\b(architecture|archit|ai-dlc|inception|rfp|appel d['’]offre|offre commerciale|proposition commerciale|cahier des charges|strat[eé]gi|audit|s[eé]curit[eé]|rgpd|nda|migration|refactor|conception|benchmark|roadmap|roi|conduite du changement|challenge|critique|contrat|arbitrage|comparatif|trade-?off|[eé]quipe d['’]agents?|multi-?agents?|avant-vente)\b/i,
];

const FAST_PATTERNS = [
  /^(traduis|reformule|corrige|r[eé]sume en \d|qu['’]est-ce que|c['’]est quoi|commande bash|commande git|donne[- ]moi un|syntaxe|salut|bonjour|merci|hello|ok|test)\b/i,
];

/**
 * Analyse le sujet / contexte / degré demandé pour choisir automatiquement le palier adapté :
 * - vision   : capture d'écran / image jointe -> modèle multimodal requis
 * - deep     : profondeur "deep", architecture, stratégie, RFP, AI-DLC, audit, message long -> Opus / Sonnet
 * - fast     : profondeur "express" ou demande courte simple -> Haiku / Flash / local
 * - standard : conseil quotidien, code courant, marketing -> Sonnet / Pro
 */
export function classifyTaskTier(input: {
  message: string;
  hasImages?: boolean;
  activateSkills?: string[];
  crisisMode?: boolean;
  depth?: ResponseDepth;
}): { tier: TaskComplexityTier; reason: string } {
  if (input.hasImages) {
    return {
      tier: 'vision',
      reason: 'Capture jointe → sélection d’un moteur Vision compatible',
    };
  }

  const text = input.message.trim();
  const skills = input.activateSkills ?? [];

  if (input.depth === 'deep') {
    return {
      tier: 'deep',
      reason: 'Degré Approfondi sélectionné → modèle raisonnement avancé',
    };
  }

  if (
    input.depth === 'express' &&
    !input.crisisMode &&
    !skills.includes('ai-dlc') &&
    !skills.includes('skill-forge')
  ) {
    return {
      tier: 'fast',
      reason: 'Degré Express sélectionné → modèle rapide et économe en tokens',
    };
  }

  if (
    skills.includes('ai-dlc') ||
    skills.includes('skill-forge') ||
    input.crisisMode ||
    text.length >= 550 ||
    DEEP_PATTERNS.some((re) => re.test(text))
  ) {
    return {
      tier: 'deep',
      reason: 'Sujet complexe / stratégique / archi → modèle raisonnement avancé',
    };
  }

  if (
    text.length <= 140 &&
    skills.length === 0 &&
    (FAST_PATTERNS.some((re) => re.test(text)) || text.split(/\s+/).length <= 12)
  ) {
    return {
      tier: 'fast',
      reason: 'Demande courte / rapide → modèle léger et économe en tokens',
    };
  }

  return {
    tier: 'standard',
    reason: 'Sujet quotidien / conseil / code → modèle équilibré',
  };
}

/**
 * Trouve le modèle supérieur disponible et autorisé par PolicyGate pour une escalade 1-clic
 * (ex. Haiku/Local -> Sonnet/Opus, Sonnet -> Opus). Jamais Gemini en mode PRO.
 */
export function findEscalationTarget(
  mode: Mode,
  currentProvider: ProviderId,
  currentModel: string,
  policyGate: PolicyGate,
  providers: Record<ProviderId, LlmProviderAdapter>,
): EscalationTarget | null {
  const m = currentModel.toLowerCase();
  if (m.includes('opus')) {
    return null; // Déjà au plafond de raisonnement
  }

  const isStandardAlready = m.includes('sonnet') || m.includes('2.5-pro');
  const candidates: Array<{ target: ModelTarget; label: string; shortName: string }> =
    isStandardAlready
      ? [
          {
            target: { provider: 'claude-code', model: 'opus' },
            label: 'Claude Code · Opus',
            shortName: 'Opus',
          },
          {
            target: { provider: 'anthropic', model: 'claude-opus-4-1-20250805' },
            label: 'Anthropic · Claude Opus',
            shortName: 'Opus',
          },
        ]
      : [
          {
            target: { provider: 'claude-code', model: 'opus' },
            label: 'Claude Code · Opus',
            shortName: 'Opus',
          },
          {
            target: { provider: 'claude-code', model: 'sonnet' },
            label: 'Claude Code · Sonnet',
            shortName: 'Sonnet',
          },
          {
            target: { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
            label: 'Bedrock · Claude Sonnet',
            shortName: 'Sonnet',
          },
          {
            target: { provider: 'anthropic', model: 'claude-opus-4-1-20250805' },
            label: 'Anthropic · Claude Opus',
            shortName: 'Opus',
          },
          {
            target: { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
            label: 'Anthropic · Claude Sonnet',
            shortName: 'Sonnet',
          },
          ...(mode === 'perso'
            ? [
                {
                  target: { provider: 'gemini' as const, model: 'gemini-2.5-pro' },
                  label: 'Gemini 2.5 Pro',
                  shortName: 'Gemini Pro',
                },
              ]
            : []),
        ];

  const { allowed } = policyGate.filterChainForMode(
    mode,
    candidates.map((c) => c.target),
  );
  const allowedKeys = new Set(allowed.map((t) => `${t.provider}::${t.model}`));

  for (const cand of candidates) {
    const key = `${cand.target.provider}::${cand.target.model}`;
    if (!allowedKeys.has(key)) continue;
    if (cand.target.provider === currentProvider && cand.target.model === currentModel) {
      continue;
    }
    if (providers[cand.target.provider]?.isConfigured()) {
      return cand;
    }
  }
  return null;
}

/**
 * Construit le catalogue des modèles sélectionnables pour un mode donné (PRO ou PERSO),
 * strictement filtré par PolicyGate (Gemini n'apparaît JAMAIS en mode PRO).
 */
export function listSelectableModels(
  mode: Mode,
  policyGate: PolicyGate,
  providers: Record<ProviderId, LlmProviderAdapter>,
  ollamaModels: string[] = [],
): SelectableModel[] {
  const modePolicy = policyGate.getPolicy().modes[mode];
  const allowed = new Set(modePolicy.llm.allowedProviders);
  const denied = new Set(modePolicy.llm.deniedProviders);
  const isAllowed = (p: ProviderId) => allowed.has(p) && !denied.has(p);

  const chatOllamaModels = ollamaModels.filter(
    (m) => !/embed|nomic|bge|mxbai|snowflake-arctic-embed/i.test(m),
  );
  const localModels =
    chatOllamaModels.length > 0
      ? chatOllamaModels.slice(0, 24)
      : ollamaModels.length > 0
        ? []
        : ['qwen3:30b-a3b', 'gemma3:12b'];

  const catalog: Array<Omit<SelectableModel, 'id' | 'available'>> = [
    // Claude Code CLI (zéro clé API)
    { provider: 'claude-code', model: 'haiku', label: 'Claude Code · Haiku (rapide)', tier: 'fast', isLocal: false },
    { provider: 'claude-code', model: 'sonnet', label: 'Claude Code · Sonnet (équilibré)', tier: 'standard', isLocal: false },
    { provider: 'claude-code', model: 'opus', label: 'Claude Code · Opus (raisonnement max)', tier: 'deep', isLocal: false },
    // AWS Bedrock
    { provider: 'bedrock', model: 'anthropic.claude-haiku-4-5-20251001-v1:0', label: 'Bedrock · Claude Haiku', tier: 'fast', isLocal: false },
    { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0', label: 'Bedrock · Claude Sonnet (Vision)', tier: 'standard', isLocal: false },
    // Anthropic direct
    { provider: 'anthropic', model: 'claude-haiku-4-5-20251001', label: 'Anthropic · Claude Haiku', tier: 'fast', isLocal: false },
    { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929', label: 'Anthropic · Claude Sonnet (Vision)', tier: 'standard', isLocal: false },
    { provider: 'anthropic', model: 'claude-opus-4-1-20250805', label: 'Anthropic · Claude Opus (Vision)', tier: 'deep', isLocal: false },
    // Gemini (PERSO uniquement — filtré automatiquement hors PRO)
    { provider: 'gemini', model: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (rapide · PERSO)', tier: 'fast', isLocal: false },
    { provider: 'gemini', model: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro (Vision · PERSO)', tier: 'standard', isLocal: false },
    // Ollama local
    ...localModels.map((m) => ({
      provider: 'ollama' as const,
      model: m,
      label: `Ollama Local · ${m} (0 $)`,
      tier: 'fast' as const,
      isLocal: true,
    })),
  ];

  return catalog
    .filter((item) => isAllowed(item.provider))
    .map((item) => ({
      ...item,
      id: `${item.provider}::${item.model}`,
      available:
        item.provider === 'ollama'
          ? chatOllamaModels.length > 0
          : Boolean(providers[item.provider]?.isConfigured()),
    }));
}

/**
 * Construit la chaîne ordonnée optimale pour le routage Auto selon le palier détecté
 * ET ce qui est réellement branché / installé (AdaptiveCapabilityMatrix),
 * en respectant strictement la politique PRO/PERSO.
 */
export function buildSmartChain(
  mode: Mode,
  tier: TaskComplexityTier,
  policyGate: PolicyGate,
  providers: Record<ProviderId, LlmProviderAdapter>,
  autoProfile: AutoRoutingProfile = 'balanced',
  capabilityMatrix?: AdaptiveCapabilityMatrix,
): ModelTarget[] {
  // Modèles locaux dynamiques : utilise les VRAIS modèles installés détectés (zéro nom fantôme)
  const localFastModel =
    capabilityMatrix?.local.fastModel ??
    capabilityMatrix?.local.reasoningModel ??
    (capabilityMatrix ? null : 'qwen3:8b');
  const localReasonModel =
    capabilityMatrix?.local.reasoningModel ?? (capabilityMatrix ? null : 'qwen3:8b');
  const localVisionModel =
    capabilityMatrix?.local.visionModel ?? (capabilityMatrix ? null : 'gemma3:12b');

  const localFastEntry: ModelTarget[] = localFastModel
    ? [{ provider: 'ollama', model: localFastModel }]
    : [];
  const localReasonEntry: ModelTarget[] = localReasonModel
    ? [{ provider: 'ollama', model: localReasonModel }]
    : [];
  const localVisionEntry: ModelTarget[] = localVisionModel
    ? [{ provider: 'ollama', model: localVisionModel }]
    : [];

  const standardPro: ModelTarget[] =
    autoProfile === 'local_first'
      ? [
          ...localReasonEntry,
          { provider: 'claude-code', model: 'sonnet' },
          { provider: 'claude-code', model: 'opus' },
          { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
          { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
        ]
      : autoProfile === 'opus_first'
        ? [
            { provider: 'claude-code', model: 'opus' },
            { provider: 'claude-code', model: 'sonnet' },
            { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
            { provider: 'anthropic', model: 'claude-opus-4-1-20250805' },
            { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
            ...localReasonEntry,
          ]
        : [
            { provider: 'claude-code', model: 'sonnet' },
            { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
            { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
            ...localReasonEntry,
          ];

  const standardPerso: ModelTarget[] =
    autoProfile === 'local_first'
      ? [
          ...localReasonEntry,
          { provider: 'gemini', model: 'gemini-2.5-pro' },
          { provider: 'claude-code', model: 'sonnet' },
          { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
        ]
      : autoProfile === 'opus_first'
        ? [
            { provider: 'claude-code', model: 'opus' },
            { provider: 'gemini', model: 'gemini-2.5-pro' },
            { provider: 'claude-code', model: 'sonnet' },
            { provider: 'anthropic', model: 'claude-opus-4-1-20250805' },
            { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
            ...localReasonEntry,
          ]
        : [
            { provider: 'gemini', model: 'gemini-2.5-pro' },
            { provider: 'claude-code', model: 'sonnet' },
            { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
            ...localReasonEntry,
          ];

  const fastCloudPro: ModelTarget[] = [
    { provider: 'claude-code', model: 'haiku' },
    { provider: 'bedrock', model: 'anthropic.claude-haiku-4-5-20251001-v1:0' },
    { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
    { provider: 'claude-code', model: 'sonnet' },
  ];
  const fastCloudPerso: ModelTarget[] = [
    { provider: 'gemini', model: 'gemini-2.5-flash' },
    { provider: 'claude-code', model: 'haiku' },
    { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
  ];

  const candidatesByTier: Record<TaskComplexityTier, ModelTarget[]> = {
    fast:
      autoProfile === 'local_first'
        ? [...localFastEntry, ...(mode === 'pro' ? fastCloudPro : fastCloudPerso)]
        : mode === 'pro'
          ? [...fastCloudPro.slice(0, 3), ...localFastEntry, fastCloudPro[3]]
          : [...fastCloudPerso, ...localFastEntry],
    standard: mode === 'pro' ? standardPro : standardPerso,
    deep:
      mode === 'pro'
        ? [
            ...(autoProfile === 'local_first' ? localReasonEntry : []),
            { provider: 'claude-code', model: 'opus' },
            { provider: 'claude-code', model: 'sonnet' },
            { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
            { provider: 'anthropic', model: 'claude-opus-4-1-20250805' },
            { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
            ...(autoProfile === 'local_first' ? [] : localReasonEntry),
          ]
        : [
            ...(autoProfile === 'local_first' ? localReasonEntry : []),
            { provider: 'claude-code', model: 'opus' },
            { provider: 'gemini', model: 'gemini-2.5-pro' },
            { provider: 'anthropic', model: 'claude-opus-4-1-20250805' },
            { provider: 'claude-code', model: 'sonnet' },
            ...(autoProfile === 'local_first' ? [] : localReasonEntry),
          ],
    vision:
      mode === 'pro'
        ? [
            ...(autoProfile === 'local_first' ? localVisionEntry : []),
            { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
            { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
            ...(autoProfile === 'local_first' ? [] : localVisionEntry),
          ]
        : [
            ...(autoProfile === 'local_first' ? localVisionEntry : []),
            { provider: 'gemini', model: 'gemini-2.5-pro' },
            { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
            ...(autoProfile === 'local_first' ? [] : localVisionEntry),
          ],
  };

  const { allowed } = policyGate.filterChainForMode(mode, candidatesByTier[tier]);

  // Place les providers déjà configurés en priorité pour éviter les tentatives inutiles
  const configured = allowed.filter((t) =>
    t.provider === 'ollama'
      ? capabilityMatrix
        ? capabilityMatrix.local.ollamaRunning
        : Boolean(providers.ollama?.isConfigured())
      : Boolean(providers[t.provider]?.isConfigured()),
  );
  const rest = allowed.filter((t) => !configured.includes(t));
  return [...configured, ...rest];
}
