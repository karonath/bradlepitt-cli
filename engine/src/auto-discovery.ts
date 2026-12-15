import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface DiscoveredAwsProfile {
  name: string;
  region?: string;
  isSso?: boolean;
}

export interface AwsDiscoveryResult {
  detected: boolean;
  profiles: DiscoveredAwsProfile[];
  activeProfile?: string;
  region: string;
  source: string;
}

export interface OllamaDiscoveryResult {
  reachable: boolean;
  baseUrl: string;
  models: string[];
  bestModel?: string;
}

export interface ClaudeCodeDiscoveryResult {
  detected: boolean;
  binaryPath?: string;
  source?: string;
}

/**
 * Recherche le binaire officiel `claude` embarqué dans les extensions IDE
 * (~/.vscode/extensions, ~/.cursor/extensions).
 * Trie par nom décroissant pour sélectionner la version la plus récente.
 */
export function findClaudeCodeInIdeExtensions(
  extensionRoots?: string[],
): string | undefined {
  const home = os.homedir();
  const roots = extensionRoots ?? [
    path.join(home, '.vscode', 'extensions'),
    path.join(home, '.cursor', 'extensions'),
  ];

  const matches: string[] = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    const claudeDirs = entries
      .filter((e) => e.isDirectory() && e.name.startsWith('anthropic.claude-code-'))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

    for (const dir of claudeDirs) {
      const bin = path.join(root, dir, 'resources', 'native-binary', 'claude');
      try {
        if (fs.existsSync(bin)) {
          fs.accessSync(bin, fs.constants.X_OK);
          matches.push(bin);
        }
      } catch {
        // Non exécutable
      }
    }
  }

  return matches[0];
}

/**
 * Détecte si le CLI officiel Claude Code (`claude`) est installé sur la machine
 * (PATH standard ou embarqué dans une extension VS Code / Cursor).
 * Ne lit aucun secret interne : utilise uniquement le binaire CLI officiel.
 */
export function discoverClaudeCodeCli(
  extraPaths: string[] = [],
  ideExtensionRoots?: string[],
): ClaudeCodeDiscoveryResult {
  const envDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  const candidatePaths = [
    ...extraPaths,
    ...envDirs.map((d) => path.join(d, 'claude')),
    path.join(home, '.local', 'bin', 'claude'),
    path.join(home, '.claude', 'local', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  ];

  for (const candidate of candidatePaths) {
    try {
      if (fs.existsSync(candidate)) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return { detected: true, binaryPath: candidate, source: 'CLI système' };
      }
    } catch {
      // Non exécutable ou inaccessible
    }
  }

  const ideBin = findClaudeCodeInIdeExtensions(ideExtensionRoots);
  if (ideBin) {
    return {
      detected: true,
      binaryPath: ideBin,
      source: 'extension IDE (anthropic.claude-code)',
    };
  }

  return { detected: false };
}

const PREFERRED_LOCAL_PATTERNS = [
  /^qwen4/i,
  /^qwen3\.5/i,
  /^qwen3/i,
  /^gemma4/i,
  /^gemma3/i,
  /^deepseek-r1/i,
  /^llama4/i,
  /^qwen2\.5/i,
  /^gemma/i,
  /^llama3/i,
];

const EMBEDDING_MODEL_RE = /embed|nomic|bge|mxbai|snowflake-arctic-embed/i;

/**
 * Détecte automatiquement les profils AWS présents dans ~/.aws/config et
 * ~/.aws/credentials SANS jamais lire ni exposer les clés secrètes.
 */
export function discoverAwsProfiles(
  awsDir: string = path.join(os.homedir(), '.aws'),
): AwsDiscoveryResult {
  const profileMap = new Map<string, DiscoveredAwsProfile>();

  const parseIniHeaders = (filePath: string, stripProfilePrefix: boolean) => {
    if (!fs.existsSync(filePath)) return;
    const raw = fs.readFileSync(filePath, 'utf8');
    let currentProfile: string | null = null;

    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;

      const sectionMatch = line.match(/^\[(.+)\]$/);
      if (sectionMatch) {
        let name = sectionMatch[1].trim();
        if (stripProfilePrefix && name.startsWith('profile ')) {
          name = name.slice('profile '.length).trim();
        }
        currentProfile = name;
        if (!profileMap.has(name)) {
          profileMap.set(name, { name });
        }
        continue;
      }

      // On lit UNIQUEMENT la région et le type SSO — jamais aws_secret_access_key ni aws_session_token
      if (currentProfile && /^region\s*=/i.test(line)) {
        const regionVal = line.split('=')[1]?.trim();
        if (regionVal) {
          profileMap.get(currentProfile)!.region = regionVal;
        }
      } else if (currentProfile && /^(sso_start_url|sso_session|sso_account_id)\s*=/i.test(line)) {
        profileMap.get(currentProfile)!.isSso = true;
      }
    }
  };

  parseIniHeaders(path.join(awsDir, 'config'), true);
  parseIniHeaders(path.join(awsDir, 'credentials'), false);

  const profiles = Array.from(profileMap.values()).sort((a, b) =>
    a.name === 'default' ? -1 : b.name === 'default' ? 1 : a.name.localeCompare(b.name),
  );

  const envProfile = process.env.AWS_PROFILE;
  const hasEnvCreds = Boolean(
    process.env.AWS_ACCESS_KEY_ID || process.env.AWS_BEARER_TOKEN_BEDROCK,
  );

  const activeProfile =
    envProfile ?? (profiles.length > 0 ? profiles[0].name : undefined);
  const activeObj = profiles.find((p) => p.name === activeProfile);
  const region =
    process.env.AWS_REGION ??
    process.env.AWS_DEFAULT_REGION ??
    activeObj?.region ??
    'eu-central-1';

  if (hasEnvCreds) {
    return {
      detected: true,
      profiles,
      activeProfile,
      region,
      source: 'variables environnement AWS',
    };
  }

  if (profiles.length > 0) {
    return {
      detected: true,
      profiles,
      activeProfile,
      region,
      source: `~/.aws (${profiles.length} profil${profiles.length > 1 ? 's' : ''})`,
    };
  }

  return {
    detected: false,
    profiles: [],
    region,
    source: 'aucun profil ~/.aws détecté',
  };
}

export function pickBestLocalModel(models: string[]): string | undefined {
  if (models.length === 0) return undefined;
  const chatModels = models.filter((m) => !EMBEDDING_MODEL_RE.test(m));
  const pool = chatModels.length > 0 ? chatModels : models;
  for (const pattern of PREFERRED_LOCAL_PATTERNS) {
    const match = pool.find((m) => pattern.test(m));
    if (match) return match;
  }
  return pool[0];
}

/**
 * Sonde silencieusement Ollama local pour détecter les modèles Qwen/Gemma réellement installés.
 */
export async function discoverOllamaModels(
  baseUrl: string = process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434',
): Promise<OllamaDiscoveryResult> {
  const cleanUrl = baseUrl.replace(/\/$/, '');
  try {
    const res = await fetch(`${cleanUrl}/api/tags`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      return { reachable: false, baseUrl: cleanUrl, models: [] };
    }
    const data = (await res.json()) as {
      models?: Array<{ name: string; size?: number }>;
    };
    const rawModels = (data.models ?? []).filter((m) => Boolean(m?.name));
    const models = rawModels.map((m) => m.name);
    const totalRamGb = Math.max(4, Math.round(os.totalmem() / 1024 ** 3));
    const maxSafeBytes = totalRamGb * (process.platform === 'darwin' && process.arch === 'arm64' ? 0.78 : 0.6) * 1024 ** 3;
    const fittingModels = rawModels
      .filter((m) => !m.size || m.size <= maxSafeBytes)
      .map((m) => m.name);
    const bestModel = pickBestLocalModel(fittingModels.length > 0 ? fittingModels : models);
    return {
      reachable: true,
      baseUrl: cleanUrl,
      models,
      bestModel,
    };
  } catch {
    return { reachable: false, baseUrl: cleanUrl, models: [] };
  }
}
