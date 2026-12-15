import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import YAML from 'yaml';
import {
  AwsDiscoveryResult,
  ClaudeCodeDiscoveryResult,
  discoverAwsProfiles,
  discoverClaudeCodeCli,
  discoverOllamaModels,
  OllamaDiscoveryResult,
} from './auto-discovery.js';
import {
  CLI_ANSI,
  paint,
  renderBradBanner,
  renderBradQuip,
  renderBradSectionTitle,
  shouldUseAnsiColor,
} from './cli-avatar.js';
import { DlpShield } from './dlp-shield.js';
import { BedrockAdapter } from './providers/bedrock.js';
import { SecretsVault } from './secrets-vault.js';
import { Mode, ProviderId } from './types.js';
import {
  ALL_PROVIDER_IDS,
  BradCalibrationConfig,
  BradLanguage,
  buildEnterprisePolicyConfig,
  ensureLocalAuthToken,
  EnterprisePolicyPreset,
  loadCalibrationConfig,
  readLocalAuthToken,
  resolveBedrockRegionalModelId,
  resolveBradPaths,
  SarcasmLevel,
  saveCalibrationConfig,
  saveEnterprisePolicyConfig,
  validatePolicyInvariants,
} from './user-config.js';

export interface BradInitOptions {
  repoRoot: string;
  baseUrl?: string;
  nonInteractive?: boolean;
  bradHome?: string;
  preset?: EnterprisePolicyPreset;
  proProviders?: ProviderId[];
  persoProviders?: ProviderId[];
  proRoot?: string;
  persoRoot?: string;
  awsProfile?: string;
  awsRegion?: string;
  dlpTerms?: string[];
  role?: string;
  stack?: string[];
  userName?: string;
  language?: BradLanguage;
  sarcasmLevel?: SarcasmLevel;
  defaultMode?: Mode;
  skipStart?: boolean;
  skipLivePing?: boolean;
  out?: (line: string) => void;
}

export interface BradInitResult {
  ok: boolean;
  bradHome: string;
  stateDir: string;
  policiesPath: string;
  calibrationPath: string;
  localAuthTokenPath: string;
  vaultProDir: string;
  vaultPersoDir: string;
  preset: EnterprisePolicyPreset;
  proAllowedProviders: ProviderId[];
  persoAllowedProviders: ProviderId[];
  sarcasmLevel: SarcasmLevel;
  dlpTermsCount: number;
  engineStarted: boolean;
  livePingOk: boolean;
}

function expandTilde(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (clean === '~') return os.homedir();
  if (clean.startsWith('~/')) return path.join(os.homedir(), clean.slice(2));
  return path.resolve(clean);
}

function buildDiscoveryQuip(
  claude: ClaudeCodeDiscoveryResult,
  aws: AwsDiscoveryResult,
  ollama: OllamaDiscoveryResult,
): string {
  if (claude.detected && aws.detected && ollama.reachable) {
    return 'Claude Code, AWS Bedrock ET Ollama local déjà en place. Enfin quelqu’un qui arrive équipé.';
  }
  if (claude.detected && aws.detected) {
    return 'Claude Code + AWS Bedrock déjà détectés. Zéro clé API à copier-coller — on ne va pas perdre de temps.';
  }
  if (aws.detected) {
    return `Profil AWS détecté (${aws.activeProfile ?? 'default'} · ${aws.region}). On branche Bedrock proprement et on verrouille le coffre PRO.`;
  }
  if (claude.detected) {
    return 'Claude Code CLI prêt sur la machine. On a déjà de quoi bosser sans sortir une seule clé API.';
  }
  if (ollama.reachable) {
    return `Aucun cloud détecté, mais Ollama tourne en local (${ollama.bestModel ?? 'prêt'}). Mode 100 % souverain à 0 $ assumé.`;
  }
  return 'Aucun moteur cloud ou Ollama détecté pour l’instant. Pas de panique : on pose tes règles maintenant et tu brancheras Claude/Bedrock juste après.';
}

function buildProfileMarkdown(mode: Mode, cfg: BradCalibrationConfig): string {
  const lines = [
    `# Profil ${mode.toUpperCase()} — BradLePiTt`,
    '',
    ...(cfg.userName ? [`- **Utilisateur :** ${cfg.userName}`] : []),
    ...(cfg.role ? [`- **Rôle :** ${cfg.role}`] : []),
    ...(cfg.stack && cfg.stack.length > 0 ? [`- **Stack / domaines :** ${cfg.stack.join(', ')}`] : []),
    `- **Langue par défaut :** ${cfg.language === 'en' ? 'English' : 'Français'}`,
    `- **Initialisé le :** ${new Date().toISOString().slice(0, 10)}`,
    '',
    '## Contexte & priorités',
    mode === 'pro'
      ? '- Espace professionnel strictement étanche (aucune fuite vers PERSO ou le dépôt générique).'
      : '- Espace personnel étanche (aucun accès aux projets, connecteurs ou mémoire PRO).',
    '',
  ];
  return lines.join('\n');
}

function parseProviderListInput(raw: string, fallback: ProviderId[]): ProviderId[] {
  const valid = new Set<string>(ALL_PROVIDER_IDS);
  const items = raw
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is ProviderId => valid.has(s));
  return items.length > 0 ? Array.from(new Set(items)) : fallback;
}

async function isEngineHealthy(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

async function startLocalEngineDetached(
  repoRoot: string,
  bradHome: string,
  baseUrl: string,
): Promise<boolean> {
  if (await isEngineHealthy(baseUrl)) return true;
  const serverJs = path.join(repoRoot, 'engine', 'dist', 'src', 'server.js');
  if (!fs.existsSync(serverJs)) return false;

  const logDir = path.join(bradHome, 'state');
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const outFd = fs.openSync(path.join(logDir, 'daemon.log'), 'a', 0o600);
  const errFd = fs.openSync(path.join(logDir, 'daemon.err.log'), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [serverJs], {
      cwd: path.join(repoRoot, 'engine'),
      env: {
        ...process.env,
        BRAD_HOME: bradHome,
      },
      detached: true,
      stdio: ['ignore', outFd, errFd],
    });
    child.unref();
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }

  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    if (await isEngineHealthy(baseUrl)) return true;
  }
  return false;
}

/**
 * Assistant d'installation et de calibrage incarné par BradLePiTt (`brad init`).
 */
export async function runBradInit(options: BradInitOptions): Promise<BradInitResult> {
  const log = options.out ?? ((line: string) => console.log(line));
  const useColor = shouldUseAnsiColor();
  const baseUrl = (options.baseUrl ?? process.env.BRAD_URL ?? 'http://127.0.0.1:4317').replace(
    /\/$/,
    '',
  );

  const envWithHome: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.bradHome ? { BRAD_HOME: options.bradHome } : {}),
  };
  const paths = resolveBradPaths({
    repoRoot: options.repoRoot,
    env: envWithHome,
    preferUserHome: true,
  });

  const interactive = !options.nonInteractive && Boolean(process.stdin.isTTY);
  const rl = interactive
    ? createInterface({ input: process.stdin, output: process.stdout })
    : null;

  const ask = async (question: string, defaultVal = ''): Promise<string> => {
    if (!rl) return defaultVal;
    const hint = defaultVal ? paint(` [${defaultVal}]`, CLI_ANSI.gray, useColor) : '';
    const answer = (await rl.question(`  ${question}${hint} : `)).trim();
    return answer || defaultVal;
  };

  try {
    log('');
    log(
      renderBradBanner({
        mood: 'sarcastic',
        tone: 'pro',
        title: 'BradLePiTt · Installation souveraine',
        subtitle: 'CLI v0.3',
        speech:
          'Encore un outil IA dans ton terminal… Rassure-toi, moi au moins je ne vais pas applaudir tes idées bancales. 90 secondes de config et on bosse.',
        footer: `Coffre cible : ${paths.bradHome} (hors Git, chmod 0700)`,
        useColor,
      }),
    );

    // --- Étape 1 : Auto-détection 0 secret ---
    log(renderBradSectionTitle('[1/5]', 'Scan de ta machine (0 secret lu)', useColor));
    const claude = discoverClaudeCodeCli();
    const aws = discoverAwsProfiles();
    const ollama = await discoverOllamaModels();
    const ramGb = Math.max(4, Math.round(os.totalmem() / 1024 ** 3));

    const okMark = paint('✓', CLI_ANSI.emerald, useColor);
    const offMark = paint('○', CLI_ANSI.gray, useColor);
    log(
      `  ${claude.detected ? okMark : offMark} Claude Code CLI : ${
        claude.detected ? `${claude.binaryPath} (${claude.source})` : 'non détecté'
      }`,
    );
    log(
      `  ${aws.detected ? okMark : offMark} AWS Bedrock     : ${
        aws.detected
          ? `${aws.profiles.map((p) => `${p.name}${p.isSso ? ' [SSO]' : ''}`).join(', ') || aws.source} · région ${aws.region}`
          : 'aucun profil ~/.aws détecté'
      }`,
    );
    log(
      `  ${ollama.reachable ? okMark : offMark} Ollama local    : ${
        ollama.reachable
          ? `${ollama.models.length} modèle(s) · ${ramGb} Go RAM${ollama.bestModel ? ` · recommandé : ${ollama.bestModel}` : ''}`
          : `inactif (${ramGb} Go RAM disponibles)`
      }`,
    );
    log(renderBradQuip(buildDiscoveryQuip(claude, aws, ollama), { tone: 'pro', useColor }));

    // --- Étape 2 : Règles Vault PRO ---
    log(renderBradSectionTitle('[2/5]', 'Règles de ton Vault PRO (propres à ton entreprise)', useColor));
    let preset: EnterprisePolicyPreset = options.preset ?? 'claude_bedrock_local';
    let proAllowed: ProviderId[] | undefined = options.proProviders;
    let awsProfile = options.awsProfile ?? aws.activeProfile;
    let awsRegion = options.awsRegion ?? aws.region;
    let proRoot = options.proRoot ?? '';

    if (interactive) {
      log('  Quels moteurs autorises-tu en mode PRO ?');
      log('    [1] Claude (Claude Code / AWS Bedrock / Anthropic) + Ollama local  (recommandé)');
      log('    [2] AWS Bedrock uniquement + Ollama local (strict entreprise AWS)');
      log('    [3] 100 % Local Ollama uniquement (zéro egress cloud)');
      log('    [4] Sur mesure (choisir provider par provider)');
      const choice = await ask('Choix PRO (1-4)', '1');
      if (choice === '2') preset = 'bedrock_strict';
      else if (choice === '3') preset = 'local_only';
      else if (choice === '4') {
        preset = 'custom';
        log(`  Providers disponibles : ${ALL_PROVIDER_IDS.join(', ')}`);
        const rawCustom = await ask('Providers autorisés en PRO (séparés par virgule)', 'claude-code,bedrock,ollama');
        proAllowed = parseProviderListInput(rawCustom, ['claude-code', 'bedrock', 'ollama']);
      } else {
        preset = 'claude_bedrock_local';
      }

      const usesBedrock =
        preset === 'claude_bedrock_local' ||
        preset === 'bedrock_strict' ||
        Boolean(proAllowed?.includes('bedrock'));

      if (usesBedrock && aws.detected) {
        if (aws.profiles.length > 1) {
          log(`  Profils AWS trouvés : ${aws.profiles.map((p) => p.name).join(', ')}`);
          awsProfile = await ask('Profil AWS Bedrock par défaut', aws.activeProfile ?? aws.profiles[0].name);
        }
        const selectedProfObj = aws.profiles.find((p) => p.name === awsProfile);
        awsRegion = await ask(
          'Région AWS Bedrock (ex. eu-west-3, eu-central-1, us-east-1)',
          selectedProfObj?.region ?? aws.region ?? 'eu-central-1',
        );
      }

      proRoot = await ask('Répertoire projets PRO sur disque (optionnel, ex. ~/work)', proRoot);
    }

    const previewGeoModel = resolveBedrockRegionalModelId(
      'anthropic.claude-sonnet-4-5-20250929-v1:0',
      awsRegion,
    );
    log(
      renderBradQuip(
        preset === 'local_only'
          ? 'PRO verrouillé en 100 % local Ollama. Zéro octet vers le cloud, ton RSSI peut dormir tranquille.'
          : `PRO verrouillé en dur (${preset === 'custom' ? (proAllowed ?? []).join(', ') : preset}).${awsRegion ? ` Bedrock calibré sur ${previewGeoModel} (${awsRegion}).` : ''}`,
        { tone: 'pro', useColor },
      ),
    );

    // --- Étape 3 : Règles Vault PERSO ---
    log(renderBradSectionTitle('[3/5]', 'Règles de ton Vault PERSO', useColor));
    let persoAllowed: ProviderId[] = options.persoProviders ?? [
      'claude-code',
      'gemini',
      'anthropic',
      'ollama',
    ];
    let persoRoot = options.persoRoot ?? '';

    if (interactive) {
      log(`  Providers disponibles : ${ALL_PROVIDER_IDS.join(', ')}`);
      const rawPerso = await ask(
        'Providers autorisés en PERSO',
        persoAllowed.join(','),
      );
      persoAllowed = parseProviderListInput(rawPerso, persoAllowed);
      persoRoot = await ask('Répertoire projets PERSO sur disque (optionnel, ex. ~/perso)', persoRoot);
    }

    log(
      renderBradQuip(
        'Étanchéité PRO ↔ PERSO armée en code. Tes side-projects ne croiseront jamais tes dossiers clients.',
        { tone: 'perso', useColor },
      ),
    );

    // --- Étape 4 : Bouclier DLP & Calibrage Brad ---
    log(renderBradSectionTitle('[4/5]', 'Bouclier DLP & Calibrage de ton Brad', useColor));
    let dlpTerms: string[] = (options.dlpTerms ?? []).map((t) => t.trim()).filter(Boolean);
    let userName = options.userName ?? '';
    let role = options.role ?? '';
    let stack: string[] = options.stack ?? [];
    let language: BradLanguage = options.language ?? 'fr';
    let sarcasmLevel: SarcasmLevel = options.sarcasmLevel ?? 'brad';

    if (interactive) {
      const rawTerms = await ask(
        'Noms clients / projets confidentiels à masquer vers le cloud (séparés par virgule, optionnel)',
        dlpTerms.join(', '),
      );
      dlpTerms = rawTerms
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length >= 3);

      if (dlpTerms.length === 0) {
        log(
          renderBradQuip(
            'Aucun nom client protégé ? Courageux. Ne viens pas pleurer devant ton RSSI plus tard — tu pourras en ajouter à tout moment.',
            { tone: 'pro', useColor },
          ),
        );
      } else {
        log(
          renderBradQuip(
            `${dlpTerms.length} terme(s) protégé(s) par pseudonymisation réversible en RAM : le cloud ne verra que [DLP:CONFIDENTIEL_n], toi tu liras les vrais noms.`,
            { tone: 'pro', useColor },
          ),
        );
      }

      userName = await ask('Ton prénom / pseudo (optionnel)', userName);
      role = await ask('Ton rôle (ex. Staff Backend, Cloud Architect, DevSecOps)', role || 'Ingénieur Logiciel / Cloud');
      const rawStack = await ask('Ta stack / domaines (ex. TypeScript, AWS, Terraform, K8s)', stack.join(', '));
      stack = rawStack
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const rawLang = (await ask('Langue par défaut (fr / en)', language)).toLowerCase();
      language = rawLang === 'en' ? 'en' : 'fr';

      log('  Dose de sarcasme (anti-complaisance & auto-challenge restent toujours verrouillés ON) :');
      log('    [1] Brad Original (défaut — 1 pique sèche en ouverture, coupée en crise)');
      log('    [2] Léger (ton direct, ironie subtile)');
      log('    [3] Chirurgical (0 sarcasme, franchise totale)');
      const rawSarc = await ask('Choix du ton (1-3)', '1');
      if (rawSarc === '2') sarcasmLevel = 'light';
      else if (rawSarc === '3') sarcasmLevel = 'none';
      else sarcasmLevel = 'brad';

      if (sarcasmLevel === 'none') {
        log(
          renderBradQuip(
            'Mode chirurgical sans humour ? OK, je range les piques. Par contre si ton architecture prend l’eau, je continuerai à te le dire cash.',
            { tone: 'pro', useColor },
          ),
        );
      } else if (sarcasmLevel === 'light') {
        log(
          renderBradQuip(
            'Ironie légère notée. Je dose les piques, pas la rigueur.',
            { tone: 'pro', useColor },
          ),
        );
      } else {
        log(
          renderBradQuip(
            'Brad Original validé. Prépare-toi à te faire challenger proprement.',
            { tone: 'pro', useColor },
          ),
        );
      }
    }

    // --- Étape 5 : Écriture sécurisée & vérification ---
    log(renderBradSectionTitle('[5/5]', 'Écriture du coffre sécurisé & démarrage', useColor));

    fs.mkdirSync(paths.bradHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.vaultProDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.vaultPersoDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(paths.customBrainDir, 'skills'), { recursive: true, mode: 0o700 });

    const policy = buildEnterprisePolicyConfig({
      preset,
      proAllowedProviders: proAllowed,
      persoAllowedProviders: persoAllowed,
      defaultMode: options.defaultMode ?? 'perso',
      awsRegion,
      localModel: ollama.bestModel,
    });
    const policiesPath = path.join(paths.bradHome, 'policies.yaml');
    saveEnterprisePolicyConfig(policiesPath, policy);

    const calibration: BradCalibrationConfig = {
      version: 1,
      ...(userName ? { userName } : {}),
      ...(role ? { role } : {}),
      ...(stack.length > 0 ? { stack } : {}),
      language,
      sarcasmLevel,
      zones: {
        proRoots: proRoot ? [expandTilde(proRoot)] : [],
        persoRoots: persoRoot ? [expandTilde(persoRoot)] : [],
      },
      ...(awsProfile ? { awsProfile } : {}),
      ...(awsRegion ? { awsRegion } : {}),
    };
    saveCalibrationConfig(paths.calibrationPath, calibration);

    // Profils privés PRO / PERSO initiaux (ne jamais écraser un profil déjà rempli)
    const proProfilePath = path.join(paths.vaultProDir, 'profile.md');
    const persoProfilePath = path.join(paths.vaultPersoDir, 'profile.md');
    if (!fs.existsSync(proProfilePath)) {
      fs.writeFileSync(proProfilePath, buildProfileMarkdown('pro', calibration), {
        encoding: 'utf8',
        mode: 0o600,
      });
    }
    if (!fs.existsSync(persoProfilePath)) {
      fs.writeFileSync(persoProfilePath, buildProfileMarkdown('perso', calibration), {
        encoding: 'utf8',
        mode: 0o600,
      });
    }

    // Jeton d'authentification local (0600)
    const token = ensureLocalAuthToken(paths.stateDir, envWithHome);

    // Stockage profil/région AWS Bedrock (zéro clé secrète)
    if (awsProfile || awsRegion) {
      const secrets = new SecretsVault(paths.stateDir);
      if (awsProfile) secrets.set('llm:bedrock_profile', awsProfile);
      if (awsRegion) secrets.set('llm:bedrock_region', awsRegion);
      if (policy.modes.pro.llm.allowedProviders.includes('bedrock')) {
        secrets.set('llm:bedrock_enabled', 'true');
      }
    }

    // Configuration DLP Shield + termes confidentiels initiaux
    if (dlpTerms.length > 0) {
      const dlp = new DlpShield(paths.stateDir);
      const existing = dlp.getConfig();
      const merged = Array.from(new Set([...existing.customTerms, ...dlpTerms]));
      dlp.updateConfig({ enabled: true, mode: 'redact', customTerms: merged });
    }

    log(`  ${okMark} Politiques PRO/PERSO : ${policiesPath}`);
    log(`  ${okMark} Calibrage Brad       : ${paths.calibrationPath}`);
    log(`  ${okMark} Jeton API local      : ${paths.localAuthTokenPath} (chmod 0600)`);
    log(`  ${okMark} Coffres isolés       : vault-pro/ & vault-perso/ (chmod 0700)`);

    let engineStarted = false;
    let livePingOk = false;

    if (!options.skipStart) {
      let shouldStart = true;
      if (interactive) {
        const ans = (await ask('Démarrer le moteur local Brad maintenant ? (O/n)', 'O')).toLowerCase();
        shouldStart = ans !== 'n' && ans !== 'non' && ans !== 'no';
      }
      if (shouldStart) {
        engineStarted = await startLocalEngineDetached(options.repoRoot, paths.bradHome, baseUrl);
        log(
          `  ${engineStarted ? okMark : offMark} Moteur local (${baseUrl}) : ${
            engineStarted ? 'actif et protégé par jeton' : 'non démarré (lance `npm start` dans engine/ ou `brad daemon install`)'
          }`,
        );
      }
    }

    if (engineStarted && !options.skipLivePing) {
      try {
        const healthRes = await fetch(`${baseUrl}/api/providers/health`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: '{}',
          signal: AbortSignal.timeout(4000),
        });
        if (healthRes.ok) {
          const data = (await healthRes.json()) as {
            providers?: Array<{ id: string; ok: boolean; detail?: string }>;
          };
          const healthyProvs = (data.providers ?? []).filter((p) => p.ok);
          livePingOk = healthyProvs.length > 0;
          if (livePingOk) {
            log(
              `  ${okMark} Sonde live providers : ${healthyProvs.map((p) => p.id).join(', ')}`,
            );
          }
        }
      } catch {
        // Non bloquant
      }
    }

    log('');
    log(
      renderBradBanner({
        mood: 'celebrate',
        tone: 'perso',
        title: 'BradLePiTt est prêt.',
        subtitle: `PRO: ${policy.modes.pro.llm.allowedProviders.join(', ')}`,
        speech:
          'Config propre, coffres isolés, DLP armé. On arrête les présentations — teste-moi tout de suite sur du concret.',
        footer: 'Prochaines commandes :',
        useColor,
      }),
    );
    log(`  1. ${paint('brad demo', CLI_ANSI.cyan, useColor)}             — démo express 30s (DLP réversible live + piège sécu + 1er challenge)`);
    log(`  2. ${paint('brad pro', CLI_ANSI.cyan, useColor)} / ${paint('brad perso', CLI_ANSI.cyan, useColor)} — chat continu streaming (choix moteur + palette \`/\` + /done RAG)`);
    log(`  3. ${paint('brad review', CLI_ANSI.cyan, useColor)}           — revue senior anti-complaisante de ton \`git diff\` courant`);
    log(`  4. ${paint('brad claude', CLI_ANSI.cyan, useColor)}           — brancher Brad en MCP dans Claude Code (ton verbatim + dossiers)`);
    log('');

    return {
      ok: true,
      bradHome: paths.bradHome,
      stateDir: paths.stateDir,
      policiesPath,
      calibrationPath: paths.calibrationPath,
      localAuthTokenPath: paths.localAuthTokenPath,
      vaultProDir: paths.vaultProDir,
      vaultPersoDir: paths.vaultPersoDir,
      preset,
      proAllowedProviders: policy.modes.pro.llm.allowedProviders,
      persoAllowedProviders: policy.modes.perso.llm.allowedProviders,
      sarcasmLevel,
      dlpTermsCount: dlpTerms.length,
      engineStarted,
      livePingOk,
    };
  } finally {
    rl?.close();
  }
}

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

export interface BradDoctorResult {
  ok: boolean;
  warnings: number;
  failures: number;
  checks: DoctorCheckItem[];
}

/**
 * Diagnostic complet 0-token de la machine & de la configuration Brad (`brad doctor`).
 */
export async function runBradDoctor(options: {
  repoRoot: string;
  baseUrl?: string;
  bradHome?: string;
  out?: (line: string) => void;
}): Promise<BradDoctorResult> {
  const log = options.out ?? ((line: string) => console.log(line));
  const useColor = shouldUseAnsiColor();
  const baseUrl = (options.baseUrl ?? process.env.BRAD_URL ?? 'http://127.0.0.1:4317').replace(
    /\/$/,
    '',
  );

  const envWithHome: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.bradHome ? { BRAD_HOME: options.bradHome } : {}),
  };
  const paths = resolveBradPaths({ repoRoot: options.repoRoot, env: envWithHome });
  const checks: DoctorCheckItem[] = [];

  // 1. Node version
  const nodeMajor = Number(process.versions.node.split('.')[0] ?? 0);
  checks.push({
    id: 'node',
    label: 'Node.js Runtime',
    status: nodeMajor >= 22 ? 'ok' : 'fail',
    detail:
      nodeMajor >= 22
        ? `v${process.versions.node} (node:sqlite natif disponible)`
        : `v${process.versions.node} (< 22 requis pour SQLite FTS5 natif)`,
  });

  // 2. Policies & Invariants
  const activePoliciesPath =
    paths.policiesOverridePath ?? path.join(paths.brainRoot, 'core', 'policies.yaml');
  if (fs.existsSync(activePoliciesPath)) {
    try {
      const parsed = YAML.parse(fs.readFileSync(activePoliciesPath, 'utf8'));
      const errs = validatePolicyInvariants(parsed, {
        fileLabel: activePoliciesPath,
      });
      const proAllowed = (
        (parsed as { modes?: { pro?: { llm?: { allowedProviders?: string[] } } } })?.modes?.pro?.llm
          ?.allowedProviders ?? []
      ).join(', ');
      checks.push({
        id: 'policies',
        label: 'PolicyGate PRO/PERSO',
        status: errs.length === 0 ? 'ok' : 'fail',
        detail:
          errs.length === 0
            ? `Invariants valides (${paths.policiesOverridePath ? 'config entreprise' : 'socle défaut'} · PRO: ${proAllowed})`
            : errs.join(' ; '),
      });
    } catch (err) {
      checks.push({
        id: 'policies',
        label: 'PolicyGate PRO/PERSO',
        status: 'fail',
        detail: `YAML illisible : ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    checks.push({
      id: 'policies',
      label: 'PolicyGate PRO/PERSO',
      status: 'fail',
      detail: `Introuvable : ${activePoliciesPath}`,
    });
  }

  // 3. Calibration utilisateur
  const calib = loadCalibrationConfig(paths.calibrationPath);
  checks.push({
    id: 'calibration',
    label: 'Calibrage Brad',
    status: calib ? 'ok' : 'warn',
    detail: calib
      ? `sarcasme=${calib.sarcasmLevel} · langue=${calib.language}${calib.role ? ` · ${calib.role}` : ''}`
      : 'Non initialisé — lance `brad init` pour personnaliser ton Brad.',
  });

  // 4. Local Auth Token
  const token = readLocalAuthToken(paths.stateDir, envWithHome);
  checks.push({
    id: 'local_auth',
    label: 'Jeton API local (0600)',
    status: token ? 'ok' : 'warn',
    detail: token
      ? `Actif (${paths.localAuthTokenPath})`
      : 'Non généré (sera créé automatiquement au prochain démarrage serveur ou via `brad init`).',
  });

  // 5. Moteur local joignable
  const engineUp = await isEngineHealthy(baseUrl);
  checks.push({
    id: 'engine',
    label: `Moteur local (${baseUrl})`,
    status: engineUp ? 'ok' : 'warn',
    detail: engineUp
      ? 'Joignable et sain (/health 200 OK)'
      : 'Arrêté — démarre-le via `brad daemon install` ou `npm start` dans engine/.',
  });

  // 6. Claude Code CLI
  const claude = discoverClaudeCodeCli();
  checks.push({
    id: 'claude_code',
    label: 'Claude Code CLI',
    status: claude.detected ? 'ok' : 'warn',
    detail: claude.detected
      ? `${claude.binaryPath} (${claude.source})`
      : 'Non détecté sur le PATH ou dans les extensions IDE.',
  });

  // 7. AWS Bedrock + live SSO check
  const aws = discoverAwsProfiles();
  if (aws.detected) {
    const secrets = new SecretsVault(paths.stateDir);
    const prof = secrets.getRaw('llm:bedrock_profile') ?? calib?.awsProfile ?? aws.activeProfile;
    const reg = secrets.getRaw('llm:bedrock_region') ?? calib?.awsRegion ?? aws.region;
    const bedrock = new BedrockAdapter({
      region: reg,
      getProfile: () => prof,
      enabled: true,
    });
    const hc = await bedrock.healthCheck();
    checks.push({
      id: 'bedrock',
      label: 'AWS Bedrock',
      status: hc.ok ? 'ok' : 'warn',
      detail: `${hc.detail}${hc.models?.length ? ` · modèle: ${hc.models[0]}` : ''}`,
    });
  } else {
    checks.push({
      id: 'bedrock',
      label: 'AWS Bedrock',
      status: 'warn',
      detail: 'Aucun profil ~/.aws détecté.',
    });
  }

  // 8. Ollama local
  const ollama = await discoverOllamaModels();
  checks.push({
    id: 'ollama',
    label: 'Ollama local (0 $)',
    status: ollama.reachable ? 'ok' : 'warn',
    detail: ollama.reachable
      ? `${ollama.models.length} modèle(s)${ollama.bestModel ? ` · principal: ${ollama.bestModel}` : ''}`
      : 'Inactif (fallback 100 % local indisponible tant qu’Ollama est arrêté).',
  });

  // 9. DLP Shield
  const dlp = new DlpShield(paths.stateDir).getConfig();
  checks.push({
    id: 'dlp',
    label: 'Bouclier DLP local',
    status: dlp.enabled && dlp.mode !== 'off' ? 'ok' : 'warn',
    detail:
      dlp.enabled && dlp.mode !== 'off'
        ? `Actif (${dlp.mode}) · ${dlp.customTerms.length} terme(s) métier pseudonymisé(s) en RAM`
        : 'Désactivé',
  });

  // 10. Sandbox OS
  const hasSeatbelt = process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec');
  checks.push({
    id: 'sandbox',
    label: 'Sandbox OS (Tool-Forge / Shadow)',
    status: hasSeatbelt ? 'ok' : 'warn',
    detail: hasSeatbelt
      ? 'macOS Seatbelt (/usr/bin/sandbox-exec) actif — réseau coupé & $HOME isolé'
      : `Mode dégradé env/proxy uniquement (${process.platform} — sans confinement noyau Seatbelt).`,
  });

  const failures = checks.filter((c) => c.status === 'fail').length;
  const warnings = checks.filter((c) => c.status === 'warn').length;
  const mood = failures > 0 ? 'error' : warnings > 3 ? 'sarcastic' : 'celebrate';
  const speech =
    failures > 0
      ? `Il y a ${failures} point(s) rouge(s) à corriger avant de faire le malin en prod.`
      : warnings > 0
        ? `Socle sain (${warnings} avertissement(s) mineurs). Rien de bloquant pour bosser.`
        : 'Tout est au vert, étanche et armé. Zéro excuse pour livrer du code bancal.';

  log('');
  log(
    renderBradBanner({
      mood,
      tone: failures > 0 ? 'error' : 'pro',
      title: 'BradLePiTt · Doctor (0 token)',
      subtitle: paths.isUserHomeMode ? paths.bradHome : 'mode repo local',
      speech,
      useColor,
    }),
  );
  log('');

  for (const item of checks) {
    const icon =
      item.status === 'ok'
        ? paint('✓', CLI_ANSI.emerald, useColor)
        : item.status === 'warn'
          ? paint('!', CLI_ANSI.amber, useColor)
          : paint('✗', CLI_ANSI.red, useColor);
    log(`  ${icon} ${paint(item.label.padEnd(32), CLI_ANSI.bold, useColor)} ${item.detail}`);
  }
  log('');

  return { ok: failures === 0, warnings, failures, checks };
}
