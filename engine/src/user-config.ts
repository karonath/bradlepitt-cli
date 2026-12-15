import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { atomicWriteFileSync } from './atomic-fs.js';
import { Mode, ModelTarget, PolicyConfig, ProviderId } from './types.js';

export type SarcasmLevel = 'brad' | 'light' | 'none';
export type BradLanguage = 'fr' | 'en';
export type EnterprisePolicyPreset =
  | 'claude_bedrock_local'
  | 'bedrock_strict'
  | 'local_only'
  | 'custom';

export interface BradCalibrationConfig {
  version: 1;
  userName?: string;
  role?: string;
  stack?: string[];
  language: BradLanguage;
  sarcasmLevel: SarcasmLevel;
  customInstructions?: string;
  zones?: {
    proRoots?: string[];
    persoRoots?: string[];
  };
  awsProfile?: string;
  awsRegion?: string;
  updatedAt?: string;
}

export interface ResolvedBradPaths {
  bradHome: string;
  isUserHomeMode: boolean;
  repoRoot: string;
  brainRoot: string;
  stateDir: string;
  policiesOverridePath?: string;
  calibrationPath: string;
  vaultProDir: string;
  vaultPersoDir: string;
  customBrainDir: string;
  localAuthTokenPath: string;
}

export const ALL_PROVIDER_IDS: readonly ProviderId[] = [
  'claude-code',
  'bedrock',
  'anthropic',
  'gemini',
  'ollama',
] as const;

/**
 * Résout les chemins d'exécution BradLePiTt :
 * - Respecte toujours les variables d'environnement explicites (BRAD_HOME, BRAD_STATE_DIR, etc.)
 * - Utilise `~/.bradlepitt/` dès qu'une config utilisateur y existe (mode installé)
 * - Conserve `<repoRoot>/state` en mode développement local sans config utilisateur (0 régression)
 */
export function resolveBradPaths(options: {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  preferUserHome?: boolean;
}): ResolvedBradPaths {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const repoRoot = path.resolve(options.repoRoot);
  const defaultUserHome = path.join(homeDir, '.bradlepitt');
  const explicitHome = env.BRAD_HOME?.trim() ? path.resolve(env.BRAD_HOME.trim()) : undefined;
  const bradHome = explicitHome ?? defaultUserHome;

  const hasUserConfig =
    fs.existsSync(path.join(bradHome, 'calibration.yaml')) ||
    fs.existsSync(path.join(bradHome, 'policies.yaml'));

  const isUserHomeMode = Boolean(
    options.preferUserHome ||
      explicitHome ||
      (!env.BRAD_STATE_DIR && hasUserConfig),
  );

  const brainRoot = env.BRAD_BRAIN_ROOT?.trim()
    ? path.resolve(env.BRAD_BRAIN_ROOT.trim())
    : path.join(repoRoot, 'brain');

  const stateDir = env.BRAD_STATE_DIR?.trim()
    ? path.resolve(env.BRAD_STATE_DIR.trim())
    : isUserHomeMode
      ? path.join(bradHome, 'state')
      : path.join(repoRoot, 'state');

  const calibrationPath = env.BRAD_CALIBRATION_PATH?.trim()
    ? path.resolve(env.BRAD_CALIBRATION_PATH.trim())
    : path.join(bradHome, 'calibration.yaml');

  const candidatePolicyOverride = env.BRAD_POLICIES_PATH?.trim()
    ? path.resolve(env.BRAD_POLICIES_PATH.trim())
    : isUserHomeMode
      ? path.join(bradHome, 'policies.yaml')
      : undefined;

  const policiesOverridePath =
    candidatePolicyOverride && fs.existsSync(candidatePolicyOverride)
      ? candidatePolicyOverride
      : undefined;

  const vaultProDir = env.BRAD_VAULT_PRO?.trim()
    ? path.resolve(env.BRAD_VAULT_PRO.trim())
    : path.join(bradHome, 'vault-pro');

  const vaultPersoDir = env.BRAD_VAULT_PERSO?.trim()
    ? path.resolve(env.BRAD_VAULT_PERSO.trim())
    : path.join(bradHome, 'vault-perso');

  const customBrainDir = path.join(bradHome, 'custom-brain');
  const localAuthTokenPath = path.join(stateDir, 'local-auth-token');

  return {
    bradHome,
    isUserHomeMode,
    repoRoot,
    brainRoot,
    stateDir,
    policiesOverridePath,
    calibrationPath,
    vaultProDir,
    vaultPersoDir,
    customBrainDir,
    localAuthTokenPath,
  };
}

/**
 * Génère ou relit le jeton d'authentification local `chmod 0600` protégeant 127.0.0.1:4317.
 */
export function ensureLocalAuthToken(stateDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.BRAD_API_TOKEN?.trim();
  if (fromEnv && fromEnv.length >= 16) return fromEnv;

  const dir = path.resolve(stateDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(dir, 'local-auth-token');

  if (fs.existsSync(tokenPath)) {
    try {
      const existing = fs.readFileSync(tokenPath, 'utf8').trim();
      if (existing.length >= 32) {
        try {
          fs.chmodSync(tokenPath, 0o600);
        } catch {
          // Ignore chmod error on non-POSIX FS
        }
        return existing;
      }
    } catch {
      // Régénère si illisible
    }
  }

  const token = crypto.randomBytes(32).toString('hex');
  atomicWriteFileSync(tokenPath, `${token}\n`, { fileMode: 0o600 });
  return token;
}

/**
 * Lit le jeton local existant sans le créer (utilisé par le CLI, MCP et l'extension).
 */
export function readLocalAuthToken(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromEnv = env.BRAD_API_TOKEN?.trim();
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  if (!stateDir) return undefined;
  const tokenPath = path.join(path.resolve(stateDir), 'local-auth-token');
  if (!fs.existsSync(tokenPath)) return undefined;
  try {
    const val = fs.readFileSync(tokenPath, 'utf8').trim();
    return val.length >= 16 ? val : undefined;
  } catch {
    return undefined;
  }
}

export function loadCalibrationConfig(filePath?: string): BradCalibrationConfig | null {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = YAML.parse(raw) as Partial<BradCalibrationConfig> | null;
    if (!parsed || typeof parsed !== 'object') return null;

    const sarcasmLevel: SarcasmLevel =
      parsed.sarcasmLevel === 'light' || parsed.sarcasmLevel === 'none'
        ? parsed.sarcasmLevel
        : 'brad';
    const language: BradLanguage = parsed.language === 'en' ? 'en' : 'fr';

    return {
      version: 1,
      ...(typeof parsed.userName === 'string' && parsed.userName.trim()
        ? { userName: parsed.userName.trim().slice(0, 80) }
        : {}),
      ...(typeof parsed.role === 'string' && parsed.role.trim()
        ? { role: parsed.role.trim().slice(0, 120) }
        : {}),
      ...(Array.isArray(parsed.stack)
        ? {
            stack: parsed.stack
              .map((s) => String(s ?? '').trim())
              .filter(Boolean)
              .slice(0, 16),
          }
        : {}),
      language,
      sarcasmLevel,
      ...(typeof parsed.customInstructions === 'string' && parsed.customInstructions.trim()
        ? { customInstructions: parsed.customInstructions.trim().slice(0, 600) }
        : {}),
      ...(parsed.zones && typeof parsed.zones === 'object'
        ? {
            zones: {
              proRoots: Array.isArray(parsed.zones.proRoots)
                ? parsed.zones.proRoots.map((r) => String(r ?? '').trim()).filter(Boolean)
                : [],
              persoRoots: Array.isArray(parsed.zones.persoRoots)
                ? parsed.zones.persoRoots.map((r) => String(r ?? '').trim()).filter(Boolean)
                : [],
            },
          }
        : {}),
      ...(typeof parsed.awsProfile === 'string' && parsed.awsProfile.trim()
        ? { awsProfile: parsed.awsProfile.trim() }
        : {}),
      ...(typeof parsed.awsRegion === 'string' && parsed.awsRegion.trim()
        ? { awsRegion: parsed.awsRegion.trim() }
        : {}),
      ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
    };
  } catch {
    return null;
  }
}

export function saveCalibrationConfig(filePath: string, config: BradCalibrationConfig): void {
  const dir = path.dirname(path.resolve(filePath));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload: BradCalibrationConfig = {
    ...config,
    version: 1,
    updatedAt: new Date().toISOString(),
  };
  const header =
    '# Calibrage personnel BradLePiTt (couche personnalisable — l’ADN anti-complaisance & auto-challenge reste verrouillé)\n';
  atomicWriteFileSync(filePath, `${header}${YAML.stringify(payload)}`, { fileMode: 0o600 });
}

/**
 * Construit le bloc prompt système injectant le calibrage utilisateur
 * SANS JAMAIS affaiblir les invariants ADN Brad (anti-complaisance, auto-challenge, épistémologie).
 */
export function formatCalibrationPromptBlock(
  cfg: BradCalibrationConfig,
  crisisMode = false,
): string {
  const lines: string[] = ['## Calibrage utilisateur (ADN Brad verrouillé)'];
  if (cfg.userName) lines.push(`- **Interlocuteur :** ${cfg.userName}`);
  if (cfg.role) lines.push(`- **Rôle :** ${cfg.role}`);
  if (cfg.stack && cfg.stack.length > 0) {
    lines.push(`- **Stack / domaines :** ${cfg.stack.join(', ')}`);
  }
  lines.push(
    `- **Langue par défaut :** ${cfg.language === 'en' ? 'English (unless user writes in another language)' : 'Français (sauf demande contraire)'}`,
  );

  if (crisisMode) {
    lines.push(
      '- **Curseur de ton :** Mode Crise actif — zéro sarcasme, pragmatisme chirurgical immédiat.',
    );
  } else if (cfg.sarcasmLevel === 'none') {
    lines.push(
      '- **Curseur de ton :** Chirurgical (zéro sarcasme). **INVARIANTS ADN VERROUILLÉS :** anti-complaisance radicale, challenge franc des idées fragiles, bloc « Faille / Contre-argument » sur les décisions structurantes et épistémologie stricte restent 100 % actifs.',
    );
  } else if (cfg.sarcasmLevel === 'light') {
    lines.push(
      '- **Curseur de ton :** Direct avec ironie légère (pique subtile en ouverture si pertinent, jamais lourde). Anti-complaisance et auto-challenge 100 % actifs.',
    );
  } else {
    lines.push(
      '- **Curseur de ton :** Brad Original (1 pique sarcastique courte et sèche en ouverture de nouveau sujet, coupée immédiatement en crise et sur tout livrable externe). Anti-complaisance et auto-challenge 100 % actifs.',
    );
  }

  if (cfg.customInstructions) {
    lines.push(`- **Préférences de travail :** ${cfg.customInstructions}`);
  }
  return lines.join('\n');
}

/**
 * Résout l'identifiant d'inference profile AWS Bedrock adapté à la région (eu.* / us.* / ap.*).
 */
export function resolveBedrockRegionalModelId(modelId: string, region?: string): string {
  const clean = modelId.trim();
  if (!clean) return clean;
  if (
    clean.startsWith('arn:') ||
    /^(eu|us|ap|global)\./i.test(clean)
  ) {
    return clean;
  }
  if (!clean.startsWith('anthropic.claude-')) {
    return clean;
  }
  // Les modèles Claude 4.x / 3.7+ sur Bedrock utilisent les cross-region inference profiles (eu./us./ap.)
  const needsGeoPrefix = /claude-(sonnet-4|haiku-4|opus-4|3-7|3-5-sonnet-20241022)/i.test(clean);
  if (!needsGeoPrefix) return clean;

  const reg = (region ?? '').trim().toLowerCase();
  if (reg.startsWith('eu-')) return `eu.${clean}`;
  if (reg.startsWith('us-')) return `us.${clean}`;
  if (reg.startsWith('ap-')) return `ap.${clean}`;
  return clean;
}

/**
 * Valide les invariants de sécurité génériques de tout fichier `policies.yaml` (entreprise ou perso).
 * - `requireDefaultProGeminiBan`: true uniquement pour le socle générique `brain/core/policies.yaml`
 *   afin de préserver la barrière par défaut du dépôt tout en autorisant les politiques sur mesure
 *   (ex. entreprise GCP) dans `~/.bradlepitt/policies.yaml`.
 */
export function validatePolicyInvariants(
  parsed: unknown,
  options: { requireDefaultProGeminiBan?: boolean; fileLabel?: string } = {},
): string[] {
  const label = options.fileLabel ?? 'policies.yaml';
  const errors: string[] = [];
  if (!parsed || typeof parsed !== 'object') {
    return [`${label} invalide : objet YAML attendu.`];
  }
  const obj = parsed as Record<string, unknown>;
  const session = obj.session as { lockModeOnStart?: boolean } | undefined;
  if (session?.lockModeOnStart !== true) {
    errors.push(`Invariant violé dans ${label} : session.lockModeOnStart doit rester true.`);
  }

  const modes = obj.modes as
    | Record<
        string,
        {
          llm?: {
            allowedProviders?: string[];
            deniedProviders?: string[];
            defaultChain?: Array<{ provider?: string }>;
            subagentPreferredChain?: Array<{ provider?: string }>;
          };
          connectors?: {
            allowedScopes?: string[];
            deniedScopes?: string[];
          };
          filesystem?: {
            readDeniedScopes?: string[];
            writeDeniedScopes?: string[];
          };
        }
      >
    | undefined;

  for (const mode of ['pro', 'perso'] as const) {
    const m = modes?.[mode];
    if (!m?.llm) {
      errors.push(`Mode "${mode}" manquant ou incomplet dans ${label}.`);
      continue;
    }
    const allowed = Array.isArray(m.llm.allowedProviders) ? m.llm.allowedProviders : [];
    const denied = Array.isArray(m.llm.deniedProviders) ? m.llm.deniedProviders : [];
    if (allowed.length === 0) {
      errors.push(`Mode "${mode}" dans ${label} doit autoriser au moins 1 provider LLM.`);
    }
    const overlap = allowed.filter((p) => denied.includes(p));
    if (overlap.length > 0) {
      errors.push(
        `Conflit dans ${label} (mode ${mode}) : provider(s) à la fois autorisés et interdits (${overlap.join(', ')}).`,
      );
    }
    for (const chainKey of ['defaultChain', 'subagentPreferredChain'] as const) {
      const chain = Array.isArray(m.llm[chainKey]) ? m.llm[chainKey]! : [];
      for (const target of chain) {
        const prov = target?.provider;
        if (prov && (!allowed.includes(prov) || denied.includes(prov))) {
          errors.push(
            `Chaîne ${mode}.${chainKey} invalide dans ${label} : provider "${prov}" hors liste autorisée.`,
          );
        }
      }
    }
  }

  const proConnDenied = modes?.pro?.connectors?.deniedScopes ?? [];
  const persoConnDenied = modes?.perso?.connectors?.deniedScopes ?? [];
  if (modes?.pro?.connectors && !proConnDenied.includes('perso')) {
    errors.push(`Étanchéité violée dans ${label} : mode PRO doit bloquer les connecteurs "perso".`);
  }
  if (modes?.perso?.connectors && !persoConnDenied.includes('pro')) {
    errors.push(`Étanchéité violée dans ${label} : mode PERSO doit bloquer les connecteurs "pro".`);
  }

  const proFsWriteDenied = modes?.pro?.filesystem?.writeDeniedScopes ?? [];
  const persoFsReadDenied = modes?.perso?.filesystem?.readDeniedScopes ?? [];
  if (modes?.pro?.filesystem && !proFsWriteDenied.includes('perso')) {
    errors.push(`Étanchéité violée dans ${label} : mode PRO doit interdire l'écriture dans "perso".`);
  }
  if (modes?.perso?.filesystem && !persoFsReadDenied.includes('pro')) {
    errors.push(`Étanchéité violée dans ${label} : mode PERSO doit interdire la lecture dans "pro".`);
  }

  if (options.requireDefaultProGeminiBan) {
    const proAllowed = modes?.pro?.llm?.allowedProviders ?? [];
    const proDenied = modes?.pro?.llm?.deniedProviders ?? [];
    if (proAllowed.includes('gemini') || !proDenied.includes('gemini')) {
      errors.push(
        `Invariant de sécurité violé dans ${label} : Gemini doit rester strictement interdit en mode PRO.`,
      );
    }
  }

  return errors;
}

function buildChainForProviders(
  allowed: ProviderId[],
  options: { awsRegion?: string; localModel?: string; subagent?: boolean },
): ModelTarget[] {
  const local = options.localModel?.trim() || 'qwen3:30b-a3b';
  const bedrockSonnet = resolveBedrockRegionalModelId(
    'anthropic.claude-sonnet-4-5-20250929-v1:0',
    options.awsRegion,
  );
  const bedrockHaiku = resolveBedrockRegionalModelId(
    'anthropic.claude-haiku-4-5-20251001-v1:0',
    options.awsRegion,
  );

  const catalog: Record<ProviderId, ModelTarget> = options.subagent
    ? {
        bedrock: { provider: 'bedrock', model: bedrockHaiku },
        'claude-code': { provider: 'claude-code', model: 'haiku' },
        anthropic: { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
        gemini: { provider: 'gemini', model: 'gemini-2.5-flash' },
        ollama: { provider: 'ollama', model: local },
      }
    : {
        'claude-code': { provider: 'claude-code', model: 'sonnet' },
        bedrock: { provider: 'bedrock', model: bedrockSonnet },
        anthropic: { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
        gemini: { provider: 'gemini', model: 'gemini-2.5-pro' },
        ollama: { provider: 'ollama', model: local },
      };

  return allowed.map((p) => catalog[p]);
}

export interface BuildEnterprisePolicyInput {
  preset: EnterprisePolicyPreset;
  proAllowedProviders?: ProviderId[];
  persoAllowedProviders?: ProviderId[];
  defaultMode?: Mode;
  awsRegion?: string;
  localModel?: string;
}

/**
 * Construit un PolicyConfig complet et garanti valide (étanchéité PRO/PERSO en dur)
 * à partir d'un preset entreprise ou d'une sélection personnalisée de providers.
 */
export function buildEnterprisePolicyConfig(input: BuildEnterprisePolicyInput): PolicyConfig {
  const presetProProviders: Record<Exclude<EnterprisePolicyPreset, 'custom'>, ProviderId[]> = {
    claude_bedrock_local: ['claude-code', 'bedrock', 'anthropic', 'ollama'],
    bedrock_strict: ['bedrock', 'ollama'],
    local_only: ['ollama'],
  };

  const proAllowed: ProviderId[] =
    input.preset === 'custom'
      ? Array.from(new Set(input.proAllowedProviders ?? ['claude-code', 'bedrock', 'ollama']))
      : presetProProviders[input.preset];

  const finalProAllowed: ProviderId[] = proAllowed.length > 0 ? proAllowed : ['ollama'];
  const proDenied = ALL_PROVIDER_IDS.filter((p) => !finalProAllowed.includes(p));

  const persoAllowedRaw = Array.from(
    new Set(
      input.persoAllowedProviders && input.persoAllowedProviders.length > 0
        ? input.persoAllowedProviders
        : (['claude-code', 'gemini', 'anthropic', 'ollama'] as ProviderId[]),
    ),
  );
  const persoDenied = ALL_PROVIDER_IDS.filter((p) => !persoAllowedRaw.includes(p));

  const proDescription =
    finalProAllowed.length === 1 && finalProAllowed[0] === 'ollama'
      ? 'Mode professionnel 100 % local (zéro sortie cloud, Ollama uniquement).'
      : `Mode professionnel étanche (${finalProAllowed.join(', ')} uniquement).`;

  const persoDescription = `Mode personnel étanche (${persoAllowedRaw.join(', ')}). Zéro accès aux outils, fichiers ou mémoire PRO.`;

  return {
    version: 1,
    session: {
      lockModeOnStart: true,
      defaultMode: input.defaultMode ?? 'perso',
      allowSilentFallback: false,
    },
    modes: {
      pro: {
        label: 'PRO',
        description: proDescription,
        llm: {
          allowedProviders: finalProAllowed,
          deniedProviders: proDenied,
          defaultChain: buildChainForProviders(finalProAllowed, {
            awsRegion: input.awsRegion,
            localModel: input.localModel,
            subagent: false,
          }),
          subagentPreferredChain: buildChainForProviders(finalProAllowed, {
            awsRegion: input.awsRegion,
            localModel: input.localModel,
            subagent: true,
          }),
        },
        connectors: {
          allowedScopes: ['common', 'pro'],
          deniedScopes: ['perso'],
        },
        filesystem: {
          writeDeniedScopes: ['perso', 'generic_repo'],
        },
      },
      perso: {
        label: 'PERSO',
        description: persoDescription,
        llm: {
          allowedProviders: persoAllowedRaw,
          deniedProviders: persoDenied,
          defaultChain: buildChainForProviders(persoAllowedRaw, {
            awsRegion: input.awsRegion,
            localModel: input.localModel,
            subagent: false,
          }),
          subagentPreferredChain: buildChainForProviders(persoAllowedRaw, {
            awsRegion: input.awsRegion,
            localModel: input.localModel,
            subagent: true,
          }),
        },
        connectors: {
          allowedScopes: ['common', 'perso'],
          deniedScopes: ['pro'],
        },
        filesystem: {
          readDeniedScopes: ['pro'],
          writeDeniedScopes: ['pro'],
        },
      },
    },
    autonomyTiers: {
      tier0_autonomous: [
        'read_only_mcp',
        'read_only_api',
        'read_local_file',
        'write_private_draft',
        'run_readonly_diagnostic',
      ],
      tier1_batch_approval: [
        'write_multiple_private_files',
        'update_local_memory',
        'create_or_update_skill',
        'create_or_update_knowledge',
      ],
      tier2_strict_approval: [
        'send_email',
        'send_chat_message',
        'share_or_publish_content',
        'delete_resource',
        'git_push_protected_branch',
        'create_or_merge_pull_request',
        'infra_apply_or_deploy',
        'modify_permissions_or_config',
      ],
    },
  };
}

export function saveEnterprisePolicyConfig(filePath: string, policy: PolicyConfig): void {
  const errors = validatePolicyInvariants(policy, { fileLabel: path.basename(filePath) });
  if (errors.length > 0) {
    throw new Error(`Politique PRO/PERSO invalide :\n- ${errors.join('\n- ')}`);
  }
  const dir = path.dirname(path.resolve(filePath));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const header =
    '# Politiques de sécurité PRO / PERSO générées pour cet environnement BradLePiTt\n# Enforcées en dur par le PolicyGate du moteur (non contournables par le LLM).\n';
  atomicWriteFileSync(filePath, `${header}${YAML.stringify(policy)}`, { fileMode: 0o600 });
}

/**
 * Calcule une empreinte légère du binaire compilé `engine/dist/src/server.js` (mtime + taille)
 * afin que le CLI détecte automatiquement un daemon obsolète après mise à jour/recompilation.
 */
export function computeEngineBuildFingerprint(repoRoot: string): string {
  const serverJs = path.join(path.resolve(repoRoot), 'engine', 'dist', 'src', 'server.js');
  try {
    const st = fs.statSync(serverJs);
    return `${Math.floor(st.mtimeMs)}-${st.size}`;
  } catch {
    return 'dev';
  }
}
