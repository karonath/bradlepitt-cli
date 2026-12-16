import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { CLI_ANSI, paint, renderBradQuip, renderBradSectionTitle, shouldUseAnsiColor } from './cli-avatar.js';
import { formatMarkdownForTerminal } from './cli-chat.js';
import { DlpShield } from './dlp-shield.js';
import {
  extractOfficeDocumentTextAsync,
  extractPdfTextAsync,
  isRichDocumentExt,
} from './document-reader.js';
import {
  FsGitKbStorageAdapter,
  generateKbBlueprint,
  KbBlueprintKind,
  KbDlpPolicyMode,
  KbError,
  KbExportBundle,
  KbHubClient,
  loadOrCreateLocalTokens,
  LocalTokensFile,
  runKbHubDiagnostics,
  startKbHubStandalone,
  writeKbBlueprintToDir,
} from './kb-hub/index.js';

export interface SavedKbConnection {
  url: string;
  token: string;
  mcpPath: string;
  name: string;
  scope: 'pro' | 'common';
  updatedAt: string;
}

export interface BradKbCommandOptions {
  stateDir: string;
  useColor?: boolean;
  /** Callback optionnel pour enregistrer aussi le connecteur dans l'engine Brad local s'il tourne */
  registerInBradEngine?: (conn: SavedKbConnection) => Promise<boolean>;
  /** Callback optionnel pour lancer le mode guidé conversationnel avec Brad + skill knowledge-hub */
  startGuidedChat?: (mode: 'pro' | 'perso', initialPrompt: string) => Promise<void>;
}

export function maskKbToken(token: string): string {
  const clean = token.trim();
  if (clean.length <= 12) return '••••••••';
  return `${clean.slice(0, 8)}…${clean.slice(-4)}`;
}

export function buildKbGuidePrompt(focus = ''): string {
  const clean = focus.trim().toLowerCase();
  const baseRules =
    'Active le skill `knowledge-hub` en mode strictement ÉTAPE PAR ÉTAPE et ZÉRO SORTIE (tu pilotes et exécutes chaque étape directement ici dans Brad avec validation [O/n], sans jamais me renvoyer taper des commandes ailleurs). Réponse courte (6 lignes max), 1 seule question ou 1 seul GO à la fois.';

  if (clean === 'ha' || clean === 'ha-aws' || clean === 'lambda' || clean === 'multi') {
    return `${baseRules} Objectif : concevoir, contrôler et déployer l'architecture Multi-Nœuds HA / Multi-Lambda AWS. Commence par vérifier mes prérequis ou poser UNIQUEMENT la question n°1 (région AWS, OIDC dispo, ou Plan B).`;
  }
  if (clean === 'oidc' || clean === 'auth' || clean === 'entra') {
    return `${baseRules} Objectif : configurer l'authentification OIDC (ou activer le Plan B hybride si je n'ai pas les droits admin IAM). Pose UNIQUEMENT la question n°1.`;
  }
  if (clean === 'docker' || clean === 'container') {
    return `${baseRules} Objectif : conteneuriser et tester \`brad-kb-hub\` dans Docker sans sortir de Brad. Pose UNIQUEMENT la question n°1.`;
  }
  if (clean === 'ingest' || clean === 'agent' || clean === 'worker') {
    return `${baseRules} Objectif : ingérer des documents/transcripts via le sas \`inbox/\` puis les promouvoir en \`verified/\` directement ici. Pose UNIQUEMENT la question n°1.`;
  }
  return `${baseRules} Ne lance aucun outil maintenant : pose-moi UNIQUEMENT la question n°1 pour démarrer le cadrage de mon Knowledge Hub.`;
}

export function installKbMcpIntoExternalClient(options: {
  target: 'claude-code' | 'cursor';
  baseUrl: string;
  token: string;
  profile?: 'dynamic' | 'readonly' | 'contributor' | 'agent-ingest' | 'admin';
  serverName?: string;
  configPathOverride?: string;
}): {
  target: 'claude-code' | 'cursor';
  serverName: string;
  configPath: string;
  endpointUrl: string;
} {
  const profile = options.profile ?? 'contributor';
  const mcpPath = profile === 'dynamic' ? '/mcp' : `/mcp/${profile}`;
  const endpointUrl = `${options.baseUrl.replace(/\/$/, '')}${mcpPath}`;
  const serverName = options.serverName?.trim() || 'knowledge-hub';
  const configPath =
    options.configPathOverride ||
    (options.target === 'cursor'
      ? path.join(os.homedir(), '.cursor', 'mcp.json')
      : path.join(os.homedir(), '.claude.json'));

  let existing: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }

  const prevServers =
    existing.mcpServers && typeof existing.mcpServers === 'object' && !Array.isArray(existing.mcpServers)
      ? { ...(existing.mcpServers as Record<string, unknown>) }
      : {};

  prevServers[serverName] = {
    type: 'http',
    url: endpointUrl,
    headers: {
      Authorization: `Bearer ${options.token}`,
    },
  };

  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(configPath, {
    ...existing,
    mcpServers: prevServers,
  });

  return {
    target: options.target,
    serverName,
    configPath,
    endpointUrl,
  };
}

function kbConfigPath(stateDir: string): string {
  return path.join(path.resolve(stateDir), 'kb-client.json');
}

interface KbDaemonState {
  pid: number;
  url: string;
  port: number;
  rootDir: string;
  dlpMode: KbDlpPolicyMode;
  startedAt: string;
}

function kbDaemonStatePath(stateDir: string): string {
  return path.join(path.resolve(stateDir), 'kb-hub-daemon.json');
}

function loadKbDaemonState(stateDir: string): KbDaemonState | null {
  const file = kbDaemonStatePath(stateDir);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as KbDaemonState;
    if (parsed?.pid && parsed?.url) return parsed;
  } catch {
    // Ignore
  }
  return null;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function probeKbHealth(baseUrl: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return data?.ok ? data : null;
  } catch {
    return null;
  }
}

async function isPortFree(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, host);
  });
}

async function findFreePort(host: string, preferredPort: number): Promise<number> {
  for (let p = preferredPort; p < preferredPort + 25; p += 1) {
    if (await isPortFree(host, p)) return p;
  }
  return 0;
}

function formatDlpRecoveryAdvice(err: KbError): string {
  return [
    err.message,
    '',
    '  Solutions proposées par Brad :',
    '    1. Retirer le secret / PII du fichier source puis relancer la commande.',
    '    2. Si le terme est un faux positif métier, tester un brouillon nettoyé en zone `inbox/`.',
    '    3. Pour une politique de masquage auto (non bloquante) sur un hub de test : `--dlp redact`.',
  ].join('\n');
}

export function loadSavedKbConnection(stateDir: string): SavedKbConnection | null {
  const file = kbConfigPath(stateDir);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as SavedKbConnection;
    if (parsed?.url && parsed?.token) return parsed;
  } catch {
    // Ignore
  }
  return null;
}

export function saveKbConnection(stateDir: string, conn: SavedKbConnection): void {
  fs.mkdirSync(path.resolve(stateDir), { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(kbConfigPath(stateDir), conn);
}

function parseFlag(args: string[], names: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    if (names.includes(args[i]) && args[i + 1] !== undefined) {
      return args[i + 1];
    }
  }
  return undefined;
}

function hasFlag(args: string[], names: string[]): boolean {
  return args.some((a) => names.includes(a));
}

function positionalArgs(args: string[], flagsWithValues: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (flagsWithValues.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    out.push(a);
  }
  return out;
}

function resolveTokenFromFile(tokenFileOrDir: string, role: string): string {
  const resolved = path.resolve(tokenFileOrDir);
  const candidate =
    fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
      ? path.join(resolved, 'kb-tokens.json')
      : resolved;
  if (!fs.existsSync(candidate)) {
    throw new Error(`Fichier de jetons introuvable : "${candidate}".`);
  }
  const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as LocalTokensFile;
  const match =
    parsed.tokens?.find((t) => t.role === role) ??
    parsed.tokens?.find((t) => t.role === 'contributor') ??
    parsed.tokens?.[0];
  if (!match?.token) {
    throw new Error(`Aucun jeton trouvé pour le rôle "${role}" dans "${candidate}".`);
  }
  return match.token;
}

function resolveClient(args: string[], stateDir: string): KbHubClient {
  const saved = loadSavedKbConnection(stateDir);
  const url = parseFlag(args, ['--url']) || process.env.BRAD_KB_URL || saved?.url;
  const tokenFile = parseFlag(args, ['--token-file']);
  const role = parseFlag(args, ['--role']) || 'contributor';
  const token =
    (tokenFile ? resolveTokenFromFile(tokenFile, role) : undefined) ||
    parseFlag(args, ['--token']) ||
    process.env.BRAD_KB_TOKEN ||
    saved?.token;
  const profile = parseFlag(args, ['--profile']);
  const mcpPath = profile
    ? profile === 'dynamic'
      ? '/mcp'
      : `/mcp/${profile}`
    : saved?.mcpPath || '/mcp';

  if (!url || !token) {
    throw new Error(
      'Aucun Knowledge Hub connecté. Lance `brad kb connect <url> --token-file <dir>` ou teste en 30s avec `brad kb demo`.',
    );
  }
  return new KbHubClient({ baseUrl: url, token, mcpPath });
}

function printKbHelp(stateDir: string, useColor: boolean): void {
  const saved = loadSavedKbConnection(stateDir);
  console.log(renderBradSectionTitle('KB', 'Brad Knowledge Hub — Feature isolée MCP multi-tenant', useColor));
  if (saved) {
    console.log(
      paint(
        `  Connecté : ${saved.url}${saved.mcpPath} (nom=${saved.name}, scope=${saved.scope})\n`,
        CLI_ANSI.emerald,
        useColor,
      ),
    );
  } else {
    console.log(
      paint('  Aucun hub distant connecté pour le moment.\n', CLI_ANSI.gray, useColor),
    );
  }
  console.log(`  Pilotage complet SANS SORTIR de Brad (recommandé, étape par étape) :
    ${paint('brad kb guide [-p|--perso]', CLI_ANSI.cyan, useColor)}           Brad cadrage + setup + tests + ingestion étape par étape
    ${paint('brad kb guide ha -p', CLI_ANSI.cyan, useColor)}                  Brad pilote la cible Multi-Nœuds HA / Multi-Lambda (aws/terraform/contrôles)
    ${paint('brad kb guide <oidc|docker|ingest> -p', CLI_ANSI.cyan, useColor)} Brad pilote une étape précise sans te faire sortir du cockpit
    ${paint('brad kb demo', CLI_ANSI.cyan, useColor)}                         Démo express 30s (DLP, grep+FTS5, sas inbox, purge RGPD)

  Commandes directes (aussi disponibles dans le chat via \`/kb ...\`) :
    ${paint('brad kb start [dir] [--tenants a,b]', CLI_ANSI.cyan, useColor)}  Init + démarre en arrière-plan + connecte Brad automatiquement
    ${paint('brad kb claude | cursor [--profile contributor|readonly|agent-ingest]', CLI_ANSI.cyan, useColor)}
                                         Branche le Knowledge Hub en 1 clic dans Claude Code ou Cursor
    ${paint('brad kb doctor [dir] [--target ha] [--fix]', CLI_ANSI.cyan, useColor)} Auto-diagnostic live (/health), auto-réparation & initiatives proactives
    ${paint('brad kb blueprint <docker|oidc|agent-worker|ha-aws> [--out <dir>]', CLI_ANSI.cyan, useColor)}
                                         Génère le kit prêt à déployer (y compris HA Multi-Lambda AWS)
    ${paint('brad kb status  |  brad kb stop', CLI_ANSI.cyan, useColor)}      Vérifier ou arrêter le serveur en arrière-plan

  Serveur foreground (Docker/ECS) & connexion manuelle :
    brad kb init <dir> [--tenants a,b] [--dlp block|redact] [--show-tokens]
    brad kb serve <dir> [--port 4320] [--auth local|oidc|hybrid] [--issuer <url>] [--audience <aud>]
    brad kb connect <url> --token-file <dir> [--role admin|contributor|reader|agent_ingest] [--profile dynamic|readonly|contributor|agent-ingest|admin]

  Exploiter la KB connectée (zéro copie locale · --json pour jq) :
    brad kb list                         Lister les tenants accessibles
    brad kb tree -t <tenant>             Arborescence (INDEX.md, verified, inbox, assets)
    brad kb grep "<motif>" -t <tenant>   Recherche agentique exacte/regex côté serveur
    brad kb search "<requête>" -t <t>    Recherche FTS5 BM25 à extraits courts
    brad kb read <chemin> -t <tenant> [--lines 1:40]
    brad kb write <chemin> -t <tenant> (--file <src> | --content "<texte>") [--zone verified|inbox]
    brad kb delete <chemin> -t <tenant>  Suppression versionnée (rollback Git possible)
    brad kb push <fichier> -t <tenant>   Upload binaire Data Plane (PDF/Office extrait + URL signée)
    brad kb ingest <fichier> -t <tenant> Pré-scan DLP + dépôt structuré en sas inbox/
    brad kb review -t <tenant> [--promote <inboxPath> --to <verifiedPath>]
    brad kb history -t <tenant> [--path <p>] [--diff]
    brad kb rollback <chemin> -t <tenant> --commit <hash>
    brad kb reindex [dir]                Reconstruire l'index FTS5 depuis les Markdown
    brad kb export -t <tenant> -o <f>    Exporter un tenant portable (SHA-256)
    brad kb import <f> [-t <tenant>]     Importer un bundle (sous contrôle DLP serveur)
    brad kb audit [-t <tenant>] [--status ok|denied|blocked_dlp|anomaly]
    brad kb tenant <create|archive|unarchive|purge> <slug> [--confirm]`);
}

/**
 * Démo autonome en 30 secondes (zéro LLM, zéro résidu disque) démontrant toutes les garanties
 * du module isolé Knowledge Hub.
 */
export async function runBradKbDemo(useColor = shouldUseAnsiColor()): Promise<{
  ok: boolean;
  dlpBlocked: boolean;
  agentVerifiedBlocked: boolean;
  grepHits: number;
  searchHits: number;
  purgedTenant: string;
}> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-kb-demo-'));
  console.log(renderBradSectionTitle('DEMO', 'Brad Knowledge Hub — Démo Express (0 token, 0 résidu)', useColor));
  console.log(
    renderBradQuip(
      'Un POC multi-tenant avec DLP bloquant, sas inbox pour agents, recherche agentique et purge RGPD en 5 secondes. Pas besoin de 40 slides.',
      { tone: 'pro', useColor },
    ),
  );

  const bundle = await startKbHubStandalone({
    rootDir: tmpDir,
    host: '127.0.0.1',
    port: 0,
    dlpMode: 'block',
    authMode: 'local',
    initialTenants: ['acme', 'globex'],
  });

  try {
    const tokens = bundle.localTokens!.tokens;
    const adminTok = tokens.find((t) => t.role === 'admin')!.token;
    const contribTok = tokens.find((t) => t.role === 'contributor')!.token;
    const agentTok = tokens.find((t) => t.role === 'agent_ingest')!.token;

    const adminClient = new KbHubClient({ baseUrl: bundle.server.url, token: adminTok, mcpPath: '/mcp/admin' });
    const contribClient = new KbHubClient({ baseUrl: bundle.server.url, token: contribTok, mcpPath: '/mcp/contributor' });
    const agentClient = new KbHubClient({ baseUrl: bundle.server.url, token: agentTok, mcpPath: '/mcp/agent-ingest' });

    let dlpBlocked = false;
    try {
      await contribClient.callTool('kb_write', {
        tenant: 'acme',
        path: 'verified/architecture/aws.md',
        content: 'Clé prod accidentelle : AKIAIOSFODNN7EXAMPLE',
      });
    } catch (err) {
      dlpBlocked = err instanceof KbError && err.code === 'DLP_BLOCKED';
    }
    console.log(
      `  ${paint(dlpBlocked ? '✓' : '✗', dlpBlocked ? CLI_ANSI.emerald : CLI_ANSI.red, useColor)} DLP serveur bloquant : secret AWS rejeté avant écriture disque`,
    );

    await contribClient.callTool('kb_write', {
      tenant: 'acme',
      path: 'verified/architecture/cloud-target.md',
      content: '# Architecture cible Acme\n\nMigration prévue vers ECS Fargate avec identité OIDC et zéro copie locale.\n',
      message: 'Ajout architecture cible',
    });
    const grepRes = await contribClient.callTool<{ count: number }>('kb_grep', {
      tenant: 'acme',
      pattern: 'Fargate',
    });
    const searchRes = await contribClient.callTool<{ count: number }>('kb_search', {
      tenant: 'acme',
      query: 'migration OIDC',
    });
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Recherche serveur : kb_grep=${grepRes.count} hit(s) · kb_search(FTS5)=${searchRes.count} hit(s)`,
    );

    let agentVerifiedBlocked = false;
    try {
      await agentClient.callTool('kb_write', {
        tenant: 'acme',
        path: 'verified/decisions/direct.md',
        zone: 'verified',
        content: 'Tentative agent directe dans verified/',
      });
    } catch (err) {
      agentVerifiedBlocked = err instanceof KbError && err.code === 'FORBIDDEN';
    }
    await agentClient.callTool('kb_write', {
      tenant: 'acme',
      path: 'inbox/meeting-2026-12-16.md',
      zone: 'inbox',
      content: '# Compte-rendu (brouillon agent)\n\n- Décision : démarrage du pilote MCP cette semaine.\n',
      source: 'meeting-transcript',
    });
    const promo = await contribClient.callTool<{ toPath: string; commitHash: string }>('kb_promote', {
      tenant: 'acme',
      inboxPath: 'inbox/meeting-2026-12-16.md',
      targetVerifiedPath: 'verified/decisions/pilote-mcp.md',
      note: 'Validé après revue humaine',
    });
    console.log(
      `  ${paint(agentVerifiedBlocked ? '✓' : '✗', agentVerifiedBlocked ? CLI_ANSI.emerald : CLI_ANSI.red, useColor)} Sas agents autonomes : écriture directe verified/ bloquée · inbox/ -> promu vers ${promo.toPath} (${promo.commitHash.slice(0, 7)})`,
    );

    const purge = await adminClient.callTool<{ tenant: string; removedFiles: number; removedIndexEntries: number }>(
      'kb_tenant_manage',
      { op: 'purge', tenant: 'globex', confirmPurge: true },
    );
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Purge RGPD tenant "${purge.tenant}" : ${purge.removedFiles} fichier(s) + ${purge.removedIndexEntries} entrée(s) FTS5 supprimés (zéro résidu)`,
    );
    console.log(
      paint(
        '\n  Prochaine étape : `brad kb guide -p` pour cadrer ton vrai hub avec Brad, ou `brad kb init ./mon-kb --tenants client-a`.\n',
        CLI_ANSI.gray,
        useColor,
      ),
    );

    return {
      ok: dlpBlocked && agentVerifiedBlocked && grepRes.count > 0 && searchRes.count > 0,
      dlpBlocked,
      agentVerifiedBlocked,
      grepHits: grepRes.count,
      searchHits: searchRes.count,
      purgedTenant: purge.tenant,
    };
  } finally {
    await bundle.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function handleBradKbCommand(
  args: string[],
  options: BradKbCommandOptions,
): Promise<void> {
  const useColor = options.useColor ?? shouldUseAnsiColor();
  const sub = (args[0] || '').toLowerCase();
  const rest = args.slice(1);
  const asJson = hasFlag(rest, ['--json']);

  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    printKbHelp(options.stateDir, useColor);
    return;
  }

  if (sub === 'demo') {
    await runBradKbDemo(useColor);
    return;
  }

  if (sub === 'guide') {
    const mode: 'pro' | 'perso' = hasFlag(rest, ['--perso']) ? 'perso' : 'pro';
    const focus = positionalArgs(rest, new Set([])).join(' ').trim().toLowerCase();
    const prompt = buildKbGuidePrompt(focus);
    if (options.startGuidedChat) {
      await options.startGuidedChat(mode, prompt);
      return;
    }
    console.log(renderBradSectionTitle('GUIDE', 'Mode co-architecte Knowledge Hub (Zéro sortie)', useColor));
    console.log(`  Lance directement :\n    brad ${mode} "${prompt}"`);
    return;
  }

  if (sub === 'start') {
    const pos = positionalArgs(rest, new Set(['--port', '--host', '--dlp', '--tenants', '--role', '--scope']));
    const targetDir = path.resolve(pos[0] || path.join(options.stateDir, 'kb-hub-data'));
    let port = Number(parseFlag(rest, ['--port']) || '4320');
    const host = parseFlag(rest, ['--host']) || '127.0.0.1';
    const dlpMode = (parseFlag(rest, ['--dlp']) || 'block') as KbDlpPolicyMode;
    const role = parseFlag(rest, ['--role']) || 'admin';
    const scope: 'pro' | 'common' = parseFlag(rest, ['--scope']) === 'common' ? 'common' : 'pro';
    const tenants = (parseFlag(rest, ['--tenants']) || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    // 1. Initialise le stockage & les jetons si besoin
    const storage = new FsGitKbStorageAdapter(targetDir, { dlpMode });
    try {
      const sysActor = {
        id: 'system@kb-hub',
        displayName: 'KB Hub Start',
        actorType: 'system' as const,
        role: 'admin' as const,
        allowedTenants: ['*'],
        authSource: 'system',
      };
      for (const slug of tenants) {
        if (slug === 'global') continue;
        const exists = await storage.getTenant(slug);
        if (!exists) await storage.createTenant(slug, slug, sysActor);
      }
      loadOrCreateLocalTokens(targetDir);
    } finally {
      storage.close();
    }

    let baseUrl = `http://${host}:${port}`;
    let health = await probeKbHealth(baseUrl);
    let pid: number | null = loadKbDaemonState(options.stateDir)?.pid ?? null;
    let startedNow = false;
    let portReassignedFrom: number | null = null;

    if (!health) {
      // Si le port demandé est déjà occupé par un autre service, bascule proprement sur le prochain port libre
      if (!(await isPortFree(host, port))) {
        const freePort = await findFreePort(host, port + 1);
        if (!freePort) {
          throw new Error(`Port ${port} occupé et aucun port libre trouvé entre ${port + 1} et ${port + 25}.`);
        }
        portReassignedFrom = port;
        port = freePort;
        baseUrl = `http://${host}:${port}`;
      }
      const __dirname = path.dirname(fileURLToPath(import.meta.url));
      const standaloneJs = path.join(__dirname, 'kb-hub', 'standalone.js');
      if (!fs.existsSync(standaloneJs)) {
        throw new Error(`Binaire standalone introuvable : "${standaloneJs}". Lance \`npm run build\`.`);
      }
      fs.mkdirSync(path.resolve(options.stateDir), { recursive: true, mode: 0o700 });
      const logPath = path.join(path.resolve(options.stateDir), 'kb-hub.log');
      const logFd = fs.openSync(logPath, 'a', 0o600);
      try {
        const child = spawn(process.execPath, [standaloneJs], {
          detached: true,
          stdio: ['ignore', logFd, logFd],
          env: {
            ...process.env,
            KB_HUB_DIR: targetDir,
            KB_HUB_HOST: host,
            KB_HUB_PORT: String(port),
            KB_HUB_DLP_MODE: dlpMode,
          },
        });
        child.unref();
        pid = child.pid ?? null;
      } finally {
        fs.closeSync(logFd);
      }

      for (let i = 0; i < 25; i += 1) {
        await new Promise((r) => setTimeout(r, 180));
        health = await probeKbHealth(baseUrl);
        if (health) {
          startedNow = true;
          break;
        }
      }
      if (!health) {
        throw new Error(
          `Le serveur Knowledge Hub n'a pas répondu sur ${baseUrl} (voir ${path.join(options.stateDir, 'kb-hub.log')}).`,
        );
      }
      if (pid) {
        atomicWriteJsonSync(kbDaemonStatePath(options.stateDir), {
          pid,
          url: baseUrl,
          port,
          rootDir: targetDir,
          dlpMode,
          startedAt: new Date().toISOString(),
        } satisfies KbDaemonState);
      }
    }

    // 2. Auto-connexion Brad CLI (sans secret dans l'historique shell)
    const token = resolveTokenFromFile(targetDir, role);
    const saved: SavedKbConnection = {
      url: baseUrl,
      token,
      mcpPath: '/mcp',
      name: 'knowledge-hub',
      scope,
      updatedAt: new Date().toISOString(),
    };
    saveKbConnection(options.stateDir, saved);
    if (options.registerInBradEngine) {
      await options.registerInBradEngine(saved).catch(() => false);
    }

    if (asJson) {
      console.log(JSON.stringify({ ok: true, startedNow, pid, url: baseUrl, rootDir: targetDir, role, dlpMode }, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('START', `Knowledge Hub prêt en arrière-plan : ${baseUrl}`, useColor));
    if (portReassignedFrom) {
      console.log(
        `  ${paint('↻', CLI_ANSI.amber, useColor)} Port ${portReassignedFrom} déjà occupé → bascule automatique sur ${port}`,
      );
    }
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} ${startedNow ? 'Démarré' : 'Déjà actif'}${pid ? ` (PID ${pid})` : ''} · DLP ${dlpMode} · Brad CLI connecté automatiquement (rôle=${role})`,
    );
    console.log(
      `  ${paint('·', CLI_ANSI.gray, useColor)} Stockage : ${targetDir}`,
    );
    console.log(
      paint(
        '\n  Tu peux continuer sans sortir dans Brad : `brad kb guide -p` · ou ici : `brad kb list` · `brad kb doctor` · `brad kb stop`\n',
        CLI_ANSI.cyan,
        useColor,
      ),
    );
    return;
  }

  if (sub === 'status') {
    const daemon = loadKbDaemonState(options.stateDir);
    const saved = loadSavedKbConnection(options.stateDir);
    const url = saved?.url || daemon?.url || 'http://127.0.0.1:4320';
    const health = await probeKbHealth(url);
    const payload = {
      running: Boolean(health),
      url,
      pid: daemon?.pid && isPidAlive(daemon.pid) ? daemon.pid : null,
      rootDir: daemon?.rootDir ?? null,
      connected: Boolean(saved),
      dlpMode: health?.dlpMode ?? daemon?.dlpMode ?? null,
      tenantsCount: health?.tenantsCount ?? null,
    };
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('STATUS', 'Brad Knowledge Hub', useColor));
    if (health) {
      console.log(
        `  ${paint('●', CLI_ANSI.emerald, useColor)} En ligne sur ${url}${payload.pid ? ` (PID ${payload.pid})` : ''} · DLP ${String(payload.dlpMode)} · ${String(payload.tenantsCount)} tenant(s)`,
      );
      if (payload.rootDir) console.log(`  ${paint('·', CLI_ANSI.gray, useColor)} Stockage : ${payload.rootDir}`);
    } else {
      console.log(`  ${paint('○', CLI_ANSI.amber, useColor)} Arrêté (lance \`brad kb start --tenants client-a\` pour démarrer + connecter en 1 commande)`);
    }
    return;
  }

  if (sub === 'stop') {
    const daemon = loadKbDaemonState(options.stateDir);
    if (!daemon) {
      console.log(paint('  Aucun daemon Knowledge Hub enregistré.', CLI_ANSI.gray, useColor));
      return;
    }
    let stopped = false;
    if (isPidAlive(daemon.pid)) {
      try {
        process.kill(daemon.pid, 'SIGTERM');
        stopped = true;
      } catch {
        // Déjà arrêté
      }
      for (let i = 0; i < 15; i += 1) {
        if (!isPidAlive(daemon.pid)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    try {
      fs.unlinkSync(kbDaemonStatePath(options.stateDir));
    } catch {
      // Ignore
    }
    if (asJson) {
      console.log(JSON.stringify({ ok: true, stopped, pid: daemon.pid }, null, 2));
      return;
    }
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Knowledge Hub arrêté${stopped ? ` (PID ${daemon.pid})` : ' (déjà inactif)'}.`,
    );
    return;
  }

  if (sub === 'claude' || sub === 'cursor') {
    const target: 'claude-code' | 'cursor' = sub === 'cursor' ? 'cursor' : 'claude-code';
    const rawProfile = (parseFlag(rest, ['--profile']) || 'contributor').toLowerCase();
    const validProfiles = ['dynamic', 'readonly', 'contributor', 'agent-ingest', 'admin'] as const;
    const profile = (
      validProfiles.includes(rawProfile as (typeof validProfiles)[number])
        ? rawProfile
        : 'contributor'
    ) as 'dynamic' | 'readonly' | 'contributor' | 'agent-ingest' | 'admin';

    const daemon = loadKbDaemonState(options.stateDir);
    const saved = loadSavedKbConnection(options.stateDir);
    const baseUrl = parseFlag(rest, ['--url']) || saved?.url || daemon?.url;
    if (!baseUrl) {
      throw new Error(
        'Aucun Knowledge Hub actif. Lance d’abord `brad kb start --tenants client-a` puis relance `brad kb claude`.',
      );
    }

    const roleForProfile =
      profile === 'readonly'
        ? 'reader'
        : profile === 'agent-ingest'
          ? 'agent_ingest'
          : profile === 'admin'
            ? 'admin'
            : 'contributor';
    const tokenFile = parseFlag(rest, ['--token-file']) || daemon?.rootDir;
    let token = parseFlag(rest, ['--token']) || process.env.BRAD_KB_TOKEN;
    if (!token && tokenFile) {
      try {
        token = resolveTokenFromFile(tokenFile, roleForProfile);
      } catch {
        // Fallback sur la connexion sauvée
      }
    }
    if (!token) token = saved?.token;
    if (!token) {
      throw new Error(
        'Aucun jeton Knowledge Hub trouvé. Lance `brad kb start` ou passe `--token-file <dir>`.',
      );
    }

    const installed = installKbMcpIntoExternalClient({
      target,
      baseUrl,
      token,
      profile,
      serverName: parseFlag(rest, ['--name']) || 'knowledge-hub',
      configPathOverride: parseFlag(rest, ['--config']),
    });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...installed }, null, 2));
      return;
    }
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Knowledge Hub branché dans ${target === 'cursor' ? 'Cursor' : 'Claude Code'} (${installed.configPath})`,
    );
    console.log(
      `  ${paint('·', CLI_ANSI.gray, useColor)} Serveur MCP : ${installed.serverName} → ${installed.endpointUrl} (jeton écrit en 0600, jamais affiché)`,
    );
    console.log(
      paint(
        `  Redémarre ${target === 'cursor' ? 'Cursor' : 'Claude Code'} puis interroge \`kb_list_tenants\` / \`kb_search\` / \`kb_grep\`.`,
        CLI_ANSI.cyan,
        useColor,
      ),
    );
    return;
  }

  if (sub === 'doctor') {
    const pos = positionalArgs(rest, new Set(['--target', '--host', '--auth', '--url']));
    const daemon = loadKbDaemonState(options.stateDir);
    const saved = loadSavedKbConnection(options.stateDir);
    const targetDir = path.resolve(pos[0] || daemon?.rootDir || path.join(options.stateDir, 'kb-hub-data'));
    const target: 'local' | 'ha' = parseFlag(rest, ['--target']) === 'ha' ? 'ha' : 'local';
    const host = parseFlag(rest, ['--host']) || '127.0.0.1';
    const authMode = (parseFlag(rest, ['--auth']) || 'local') as 'local' | 'oidc' | 'hybrid';
    const autoFix = hasFlag(rest, ['--fix']);
    const serverUrl = parseFlag(rest, ['--url']) || saved?.url || daemon?.url || `http://${host}:4320`;

    const report = await runKbHubDiagnostics({
      rootDir: targetDir,
      target,
      host,
      authMode,
      autoFix,
      serverUrl,
    });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    const badge =
      report.overallStatus === 'ok'
        ? paint('SAIN', CLI_ANSI.emerald, useColor)
        : report.overallStatus === 'warn'
          ? paint('ATTENTION', CLI_ANSI.amber, useColor)
          : paint('ACTION REQUISE', CLI_ANSI.red, useColor);
    console.log(
      renderBradSectionTitle(
        'DOCTOR',
        `Diagnostic Knowledge Hub [${target.toUpperCase()}] — ${badge}`,
        useColor,
      ),
    );
    for (const c of report.checks) {
      const icon =
        c.status === 'ok'
          ? paint('✓', CLI_ANSI.emerald, useColor)
          : c.status === 'fixed'
            ? paint('↻', CLI_ANSI.cyan, useColor)
            : c.status === 'warn'
              ? paint('⚠', CLI_ANSI.amber, useColor)
              : paint('✗', CLI_ANSI.red, useColor);
      console.log(`  ${icon} ${paint(c.label, CLI_ANSI.bold, useColor)} — ${paint(c.detail, CLI_ANSI.dim, useColor)}`);
      if (c.remediation) console.log(`      ${paint(`→ Fix : ${c.remediation}`, CLI_ANSI.cyan, useColor)}`);
      if (c.workaround) console.log(`      ${paint(`→ Plan B : ${c.workaround}`, CLI_ANSI.amber, useColor)}`);
    }

    if (report.initiatives.length > 0) {
      console.log(`\n  ${paint('Initiatives proposées par Brad :', `${CLI_ANSI.bold}${CLI_ANSI.cyan}`, useColor)}`);
      for (const init of report.initiatives) {
        const prioColor =
          init.priority === 'high' ? CLI_ANSI.red : init.priority === 'medium' ? CLI_ANSI.amber : CLI_ANSI.gray;
        console.log(
          `    • ${paint(`[${init.priority.toUpperCase()}]`, prioColor, useColor)} ${paint(init.title, CLI_ANSI.bold, useColor)}`,
        );
        console.log(`      ${paint(init.reason, CLI_ANSI.gray, useColor)}`);
        console.log(`      ${paint(`$ ${init.suggestedCommand}`, CLI_ANSI.cyan, useColor)}`);
        if (init.workaroundIfBlocked) {
          console.log(`      ${paint(`Plan B : ${init.workaroundIfBlocked}`, CLI_ANSI.dim, useColor)}`);
        }
      }
    }
    return;
  }

  if (sub === 'blueprint') {
    const pos = positionalArgs(rest, new Set(['--out', '-o']));
    const rawKind = (pos[0] || '').toLowerCase();
    const validKinds: KbBlueprintKind[] = ['docker', 'oidc', 'agent-worker', 'ha-aws'];
    if (!validKinds.includes(rawKind as KbBlueprintKind)) {
      throw new Error(
        `Usage : brad kb blueprint <${validKinds.join('|')}> [--out <dossier>]`,
      );
    }
    const kind = rawKind as KbBlueprintKind;
    const outDir = parseFlag(rest, ['--out', '-o']);
    if (outDir) {
      const { bundle, writtenFiles } = writeKbBlueprintToDir(kind, outDir);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, kind, title: bundle.title, writtenFiles, nextCommands: bundle.nextCommands }, null, 2));
        return;
      }
      console.log(renderBradSectionTitle('BLUEPRINT', bundle.title, useColor));
      console.log(`  ${paint(bundle.summary, CLI_ANSI.dim, useColor)}`);
      console.log(`  Fichiers générés dans ${path.resolve(outDir)} :`);
      for (const f of writtenFiles) {
        console.log(`    ${paint('✓', CLI_ANSI.emerald, useColor)} ${f}`);
      }
      console.log(paint('\n  Continuer étape par étape dans Brad (sans sortir) :', CLI_ANSI.cyan, useColor));
      for (const cmd of bundle.nextCommands) {
        console.log(`    $ ${cmd}`);
      }
      return;
    }

    const bundle = generateKbBlueprint(kind);
    if (asJson) {
      console.log(JSON.stringify(bundle, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('BLUEPRINT', bundle.title, useColor));
    console.log(`  ${paint(bundle.summary, CLI_ANSI.dim, useColor)}`);
    console.log(`  Contenu prêt à générer (${bundle.files.length} fichier(s)) :`);
    for (const f of bundle.files) {
      console.log(`    • ${paint(f.relPath, CLI_ANSI.cyan, useColor)} (${f.content.split('\n').length} lignes)`);
    }
    console.log(
      paint(
        `\n  Pour écrire les fichiers sur disque :\n    brad kb blueprint ${kind} --out ./kb-${kind}-kit\n`,
        CLI_ANSI.cyan,
        useColor,
      ),
    );
    return;
  }

  if (sub === 'reindex') {
    const pos = positionalArgs(rest, new Set([]));
    const daemon = loadKbDaemonState(options.stateDir);
    const targetDir = path.resolve(pos[0] || daemon?.rootDir || path.join(options.stateDir, 'kb-hub-data'));
    const storage = new FsGitKbStorageAdapter(targetDir);
    try {
      const rep = await storage.reindexAll();
      if (asJson) {
        console.log(JSON.stringify(rep, null, 2));
        return;
      }
      console.log(
        `  ${paint('✓', CLI_ANSI.emerald, useColor)} Index FTS5 reconstruit : ${rep.docsIndexed} doc(s) sur ${rep.tenantsScanned} tenant(s) (${rep.durationMs} ms).`,
      );
    } finally {
      storage.close();
    }
    return;
  }

  if (sub === 'export') {
    const daemon = loadKbDaemonState(options.stateDir);
    const targetDir = path.resolve(
      parseFlag(rest, ['--dir']) || daemon?.rootDir || path.join(options.stateDir, 'kb-hub-data'),
    );
    const exportTenant = parseFlag(rest, ['-t', '--tenant']) || 'global';
    const outFile = path.resolve(
      parseFlag(rest, ['-o', '--out']) || `./kb-export-${exportTenant}.json`,
    );
    const storage = new FsGitKbStorageAdapter(targetDir);
    try {
      const bundle = await storage.exportTenantBundle(exportTenant, {
        includeAssets: !hasFlag(rest, ['--no-assets']),
      });
      atomicWriteJsonSync(outFile, bundle);
      if (asJson) {
        console.log(
          JSON.stringify(
            { ok: true, tenant: bundle.tenant, outFile, docs: bundle.documents.length, assets: bundle.assets.length },
            null,
            2,
          ),
        );
        return;
      }
      console.log(
        `  ${paint('✓', CLI_ANSI.emerald, useColor)} Export portable créé : ${outFile} (${bundle.documents.length} doc(s), ${bundle.assets.length} asset(s), SHA-256 vérifiés).`,
      );
    } finally {
      storage.close();
    }
    return;
  }

  if (sub === 'init') {
    const pos = positionalArgs(rest, new Set(['--tenants', '--dlp']));
    const targetDir = path.resolve(pos[0] || './kb-hub-data');
    const dlpMode = (parseFlag(rest, ['--dlp']) || 'block') as KbDlpPolicyMode;
    const showTokens = hasFlag(rest, ['--show-tokens']);
    const rawTenants = parseFlag(rest, ['--tenants']) || '';
    const tenants = rawTenants
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const storage = new FsGitKbStorageAdapter(targetDir, { dlpMode });
    try {
      const sysActor = {
        id: 'system@kb-hub',
        displayName: 'KB Hub Init',
        actorType: 'system' as const,
        role: 'admin' as const,
        allowedTenants: ['*'],
        authSource: 'system',
      };
      for (const slug of tenants) {
        if (slug === 'global') continue;
        const exists = await storage.getTenant(slug);
        if (!exists) await storage.createTenant(slug, slug, sysActor);
      }
      const tokens = loadOrCreateLocalTokens(targetDir);
      const list = await storage.listTenants();
      console.log(renderBradSectionTitle('INIT', `Knowledge Hub initialisé : ${targetDir}`, useColor));
      console.log(`  Tenants : ${list.map((t) => paint(t.slug, CLI_ANSI.cyan, useColor)).join(', ')} · DLP serveur : ${paint(dlpMode, CLI_ANSI.emerald, useColor)}`);
      console.log(`  Jetons locaux (stockés chmod 0600 dans ${path.join(targetDir, 'kb-tokens.json')}) :`);
      for (const tok of tokens.tokens) {
        const displayTok = showTokens ? tok.token : maskKbToken(tok.token);
        console.log(
          `    • ${paint(tok.role.padEnd(12), CLI_ANSI.bold, useColor)} ${paint(`(${tok.actorType})`, CLI_ANSI.gray, useColor)} ${tok.id.padEnd(18)} ${paint(displayTok, CLI_ANSI.dim, useColor)}`,
        );
      }
      if (!showTokens) {
        console.log(paint('    (jetons masqués par sécurité — passe --show-tokens ou utilise --token-file)', CLI_ANSI.gray, useColor));
      }
      console.log(
        paint(
          `\n  Démarrer le serveur MCP HTTP :\n    brad kb serve "${targetDir}" --port 4320 --dlp ${dlpMode}\n`,
          CLI_ANSI.cyan,
          useColor,
        ),
      );
    } finally {
      storage.close();
    }
    return;
  }

  if (sub === 'serve') {
    const pos = positionalArgs(
      rest,
      new Set(['--port', '--host', '--dlp', '--auth', '--issuer', '--audience', '--jwks-uri', '--tenants']),
    );
    const targetDir = path.resolve(pos[0] || './kb-hub-data');
    const port = Number(parseFlag(rest, ['--port']) || '4320');
    const host = parseFlag(rest, ['--host']) || '127.0.0.1';
    const dlpMode = (parseFlag(rest, ['--dlp']) || 'block') as KbDlpPolicyMode;
    const authMode = (parseFlag(rest, ['--auth']) || undefined) as 'local' | 'oidc' | 'hybrid' | undefined;
    const oidcIssuer = parseFlag(rest, ['--issuer']);
    const oidcAudience = parseFlag(rest, ['--audience']);
    const oidcJwksUri = parseFlag(rest, ['--jwks-uri']);
    const showTokens = hasFlag(rest, ['--show-tokens']);
    const allowInsecureNetwork = hasFlag(rest, ['--allow-insecure-network']);
    const initialTenants = (parseFlag(rest, ['--tenants']) || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const bundle = await startKbHubStandalone({
      rootDir: targetDir,
      host,
      port,
      dlpMode,
      authMode,
      oidcIssuer,
      oidcAudience,
      oidcJwksUri,
      initialTenants,
      allowInsecureNetwork,
    });

    console.log(renderBradSectionTitle('SERVE', `Brad Knowledge Hub MCP HTTP en écoute : ${bundle.server.url}`, useColor));
    console.log(`  Stockage : ${targetDir} ${paint('(fs-git + FTS5 local au nœud)', CLI_ANSI.gray, useColor)} · DLP : ${paint(dlpMode, CLI_ANSI.emerald, useColor)}`);
    console.log(`  Endpoints MCP profilés :`);
    console.log(`    • ${bundle.server.url}/mcp              ${paint('(dynamique selon rôle)', CLI_ANSI.gray, useColor)}`);
    console.log(`    • ${bundle.server.url}/mcp/readonly     ${paint('(lecture / recherche uniquement)', CLI_ANSI.gray, useColor)}`);
    console.log(`    • ${bundle.server.url}/mcp/contributor  ${paint('(lecture + écriture + promote)', CLI_ANSI.gray, useColor)}`);
    console.log(`    • ${bundle.server.url}/mcp/agent-ingest ${paint('(agents autonomes → inbox/ uniquement)', CLI_ANSI.gray, useColor)}`);
    console.log(`    • ${bundle.server.url}/mcp/admin        ${paint('(administration & purge RGPD)', CLI_ANSI.gray, useColor)}`);
    console.log(`  Data Plane : POST /assets/upload · GET /assets/download?token=…`);

    if (bundle.localTokens) {
      const contrib = bundle.localTokens.tokens.find((t) => t.role === 'contributor');
      const tokenDisplay = showTokens ? contrib?.token ?? '<TOKEN>' : '<VOIR_kb-tokens.json>';
      console.log(
        paint(
          `\n  Connecter Brad CLI (dans un 2e terminal, sans exposer le secret dans l'historique) :\n    brad kb connect ${bundle.server.url} --token-file "${targetDir}" --role admin\n`,
          CLI_ANSI.cyan,
          useColor,
        ),
      );
      console.log(paint('  Snippet MCP générique (Claude Code / Cursor / client MCP HTTP) :', CLI_ANSI.dim, useColor));
      console.log(
        JSON.stringify(
          {
            mcpServers: {
              'knowledge-hub': {
                type: 'http',
                url: `${bundle.server.url}/mcp/contributor`,
                headers: { Authorization: `Bearer ${tokenDisplay}` },
              },
            },
          },
          null,
          2,
        ),
      );
    }

    await new Promise<void>((resolve) => {
      const stop = () => {
        console.log('\n[brad kb serve] Arrêt propre en cours…');
        void bundle.stop().finally(resolve);
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return;
  }

  if (sub === 'connect') {
    const pos = positionalArgs(rest, new Set(['--token', '--token-file', '--role', '--profile', '--name', '--scope']));
    const url = (pos[0] || parseFlag(rest, ['--url']) || '').replace(/\/$/, '');
    const tokenFile = parseFlag(rest, ['--token-file']);
    const role = parseFlag(rest, ['--role']) || 'admin';
    const token =
      (tokenFile ? resolveTokenFromFile(tokenFile, role) : undefined) ||
      parseFlag(rest, ['--token']) ||
      process.env.BRAD_KB_TOKEN ||
      '';
    const profile = parseFlag(rest, ['--profile']) || 'dynamic';
    const name = parseFlag(rest, ['--name']) || 'knowledge-hub';
    const scope: 'pro' | 'common' = parseFlag(rest, ['--scope']) === 'common' ? 'common' : 'pro';

    if (!url || !token) {
      throw new Error(
        'Usage : brad kb connect <url> --token-file <dir> [--role admin|contributor] [--profile dynamic|readonly|contributor]',
      );
    }
    const mcpPath = profile === 'dynamic' ? '/mcp' : `/mcp/${profile}`;
    const client = new KbHubClient({ baseUrl: url, token, mcpPath });

    let health: Record<string, unknown>;
    let tools: Array<{ name: string }>;
    try {
      health = await client.health();
      tools = await client.listTools();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/fetch failed|ECONNREFUSED/i.test(msg)) {
        throw new Error(
          `Serveur Knowledge Hub inaccessible sur ${url}. Lance d'abord \`brad kb serve\` dans un autre terminal.`,
        );
      }
      throw err;
    }

    const saved: SavedKbConnection = {
      url,
      token,
      mcpPath,
      name,
      scope,
      updatedAt: new Date().toISOString(),
    };
    saveKbConnection(options.stateDir, saved);

    let registeredInEngine = false;
    if (options.registerInBradEngine) {
      registeredInEngine = await options.registerInBradEngine(saved).catch(() => false);
    }

    const payload = {
      ok: true,
      connectedTo: `${url}${mcpPath}`,
      service: health.service,
      dlpMode: health.dlpMode,
      toolsDiscovered: tools.map((t) => t.name),
      registeredInBradEngine: registeredInEngine,
      zeroLocalCopyPolicy: true,
    };
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('CONNECT', `Connecté au Knowledge Hub : ${url}${mcpPath}`, useColor));
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} DLP serveur : ${String(health.dlpMode ?? 'block')} · ${tools.length} outil(s) MCP découverts · Politique zéro copie locale active`,
    );
    console.log(
      `  ${paint('·', CLI_ANSI.gray, useColor)} Outils : ${paint(tools.map((t) => t.name).join(', '), CLI_ANSI.gray, useColor)}`,
    );
    if (registeredInEngine) {
      console.log(`  ${paint('✓', CLI_ANSI.emerald, useColor)} Connecteur enregistré aussi dans Brad Engine (coffre secrets 0600)`);
    }
    return;
  }

  // Commandes opérant sur le hub connecté
  const client = resolveClient(rest, options.stateDir);
  const tenant = parseFlag(rest, ['-t', '--tenant']) || 'global';

  if (sub === 'list') {
    const res = await client.callTool<{
      count: number;
      tenants: Array<{
        slug: string;
        label: string;
        archived: boolean;
        docCount: number;
        inboxCount: number;
        assetCount: number;
      }>;
    }>('kb_list_tenants');
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('KB', `Tenants accessibles (${res.count})`, useColor));
    for (const t of res.tenants) {
      const badge = t.archived ? paint(' [ARCHIVÉ]', CLI_ANSI.amber, useColor) : '';
      console.log(
        `  • ${paint(t.slug.padEnd(16), `${CLI_ANSI.bold}${CLI_ANSI.cyan}`, useColor)} verified:${t.docCount}  inbox:${t.inboxCount}  assets:${t.assetCount}${badge}`,
      );
    }
    return;
  }

  if (sub === 'tree') {
    const zone = parseFlag(rest, ['--zone']) || 'all';
    const res = await client.callTool<{
      tenant: string;
      count: number;
      entries: Array<{ path: string; zone: string; sizeBytes: number; updatedAt: string }>;
    }>('kb_tree', { tenant, zone });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('TREE', `${res.tenant} (${res.count} fichier(s))`, useColor));
    for (const e of res.entries) {
      const zColor = e.zone === 'verified' ? CLI_ANSI.emerald : e.zone === 'inbox' ? CLI_ANSI.amber : CLI_ANSI.gray;
      console.log(
        `  • ${paint(e.path.padEnd(44), zColor, useColor)} ${paint(`${e.sizeBytes} o · ${e.updatedAt.slice(0, 10)}`, CLI_ANSI.gray, useColor)}`,
      );
    }
    return;
  }

  if (sub === 'grep') {
    const pos = positionalArgs(rest, new Set(['-t', '--tenant', '--zone', '--url', '--token', '--token-file', '--role', '--profile']));
    const pattern = pos.join(' ').trim();
    if (!pattern) throw new Error('Usage : brad kb grep "<motif>" -t <tenant>');
    const res = await client.callTool<{
      tenant: string;
      count: number;
      hits: Array<{ path: string; line: number; text: string }>;
    }>('kb_grep', {
      tenant,
      pattern,
      zone: parseFlag(rest, ['--zone']) || 'all',
      caseSensitive: hasFlag(rest, ['--case-sensitive', '-s']),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('GREP', `${res.tenant} · "${pattern}" (${res.count} hit(s))`, useColor));
    if (res.hits.length === 0) {
      console.log(paint('  (aucune correspondance)', CLI_ANSI.gray, useColor));
      return;
    }
    for (const h of res.hits) {
      console.log(`  ${paint(`${h.path}:${h.line}`, CLI_ANSI.cyan, useColor)}  ${h.text}`);
    }
    return;
  }

  if (sub === 'search') {
    const pos = positionalArgs(rest, new Set(['-t', '--tenant', '--zone', '--limit', '--url', '--token', '--token-file', '--role', '--profile']));
    const query = pos.join(' ').trim();
    if (!query) throw new Error('Usage : brad kb search "<requête>" -t <tenant>');
    const limit = parseFlag(rest, ['--limit']);
    const res = await client.callTool<{
      tenant: string;
      count: number;
      hits: Array<{ path: string; score: number; excerpt: string }>;
    }>('kb_search', {
      tenant,
      query,
      zone: parseFlag(rest, ['--zone']) || 'all',
      ...(limit ? { limit: Number(limit) } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('SEARCH', `${res.tenant} · "${query}" (${res.count} résultat(s))`, useColor));
    if (res.hits.length === 0) {
      console.log(paint('  (aucun résultat)', CLI_ANSI.gray, useColor));
      return;
    }
    for (const h of res.hits) {
      console.log(`  • ${paint(h.path, `${CLI_ANSI.bold}${CLI_ANSI.cyan}`, useColor)} ${paint(`(score ${h.score})`, CLI_ANSI.gray, useColor)}`);
      console.log(`    ${paint(h.excerpt, CLI_ANSI.dim, useColor)}`);
    }
    return;
  }

  if (sub === 'read') {
    const pos = positionalArgs(rest, new Set(['-t', '--tenant', '--lines', '--url', '--token', '--token-file', '--role', '--profile']));
    const docPath = pos[0];
    if (!docPath) throw new Error('Usage : brad kb read <chemin> -t <tenant> [--lines 1:40]');
    const linesSpec = parseFlag(rest, ['--lines']);
    let startLine: number | undefined;
    let endLine: number | undefined;
    if (linesSpec && linesSpec.includes(':')) {
      const [a, b] = linesSpec.split(':').map((n) => Number(n));
      if (Number.isFinite(a) && a > 0) startLine = a;
      if (Number.isFinite(b) && b > 0) endLine = b;
    }
    const res = await client.callTool<{
      tenant: string;
      path: string;
      content: string;
      sha256: string;
      startLine: number;
      endLine: number;
      totalLines: number;
    }>('kb_read', { tenant, path: docPath, startLine, endLine });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      renderBradSectionTitle(
        'READ',
        `${res.tenant}/${res.path} (L${res.startLine}-${res.endLine}/${res.totalLines} · sha ${res.sha256.slice(0, 8)})`,
        useColor,
      ),
    );
    console.log(formatMarkdownForTerminal(res.content, useColor, { indent: '  ' }));
    return;
  }

  if (sub === 'write') {
    const pos = positionalArgs(
      rest,
      new Set(['-t', '--tenant', '--zone', '--file', '--content', '--message', '--expected-sha', '--url', '--token', '--token-file', '--role', '--profile']),
    );
    const docPath = pos[0];
    const fileArg = parseFlag(rest, ['--file', '-f']);
    const contentArg = parseFlag(rest, ['--content']);
    const content = fileArg
      ? fs.readFileSync(path.resolve(fileArg), 'utf8')
      : contentArg?.replace(/\\n/g, '\n');
    if (!docPath || content === undefined) {
      throw new Error('Usage : brad kb write <chemin> -t <tenant> (--file <src> | --content "<texte>")');
    }
    let res: {
      tenant: string;
      path: string;
      commitHash: string;
      sha256: string;
      created: boolean;
    };
    try {
      res = await client.callTool('kb_write', {
        tenant,
        path: docPath,
        content,
        zone: parseFlag(rest, ['--zone']),
        expectedSha: parseFlag(rest, ['--expected-sha']),
        message: parseFlag(rest, ['--message', '-m']),
      });
    } catch (err) {
      if (err instanceof KbError && err.code === 'DLP_BLOCKED') {
        throw new KbError('DLP_BLOCKED', formatDlpRecoveryAdvice(err), 422, err.details);
      }
      throw err;
    }
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} ${res.created ? 'Créé' : 'Mis à jour'} : ${paint(`${res.tenant}/${res.path}`, CLI_ANSI.cyan, useColor)} ${paint(`(commit ${res.commitHash.slice(0, 7)} · sha ${res.sha256.slice(0, 8)})`, CLI_ANSI.gray, useColor)}`,
    );
    return;
  }

  if (sub === 'delete') {
    const pos = positionalArgs(rest, new Set(['-t', '--tenant', '--reason', '--url', '--token', '--token-file', '--role', '--profile']));
    const docPath = pos[0];
    if (!docPath) throw new Error('Usage : brad kb delete <chemin> -t <tenant> [--reason "..."]');
    const res = await client.callTool<{ tenant: string; path: string; commitHash: string }>('kb_delete', {
      tenant,
      path: docPath,
      reason: parseFlag(rest, ['--reason']),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Supprimé (versionné Git, rollback possible) : ${res.tenant}/${res.path} ${paint(`(${res.commitHash.slice(0, 7)})`, CLI_ANSI.gray, useColor)}`,
    );
    return;
  }

  if (sub === 'import') {
    const pos = positionalArgs(rest, new Set(['-t', '--tenant', '--url', '--token', '--token-file', '--role', '--profile']));
    const inFile = pos[0];
    if (!inFile) throw new Error('Usage : brad kb import <export.json> [-t <tenant>]');
    const bundle = JSON.parse(fs.readFileSync(path.resolve(inFile), 'utf8')) as KbExportBundle;
    if (bundle?.format !== 'brad-kb-tenant-export' || !Array.isArray(bundle.documents)) {
      throw new Error('Format de bundle d’export invalide.');
    }
    const targetTenant = parseFlag(rest, ['-t', '--tenant']) || bundle.tenant;
    let importedDocs = 0;
    let dlpBlockedDocs = 0;
    for (const doc of bundle.documents) {
      try {
        await client.callTool('kb_write', {
          tenant: targetTenant,
          path: doc.path,
          zone: doc.zone,
          content: doc.content,
          message: `import bundle (${bundle.tenant})`,
        });
        importedDocs += 1;
      } catch (err) {
        if (err instanceof KbError && err.code === 'DLP_BLOCKED') {
          dlpBlockedDocs += 1;
        } else {
          throw err;
        }
      }
    }
    const report = {
      tenant: targetTenant,
      importedDocs,
      dlpBlockedDocs,
      totalInBundle: bundle.documents.length,
    };
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Import terminé sur "${targetTenant}" : ${importedDocs}/${bundle.documents.length} doc(s) importés${dlpBlockedDocs > 0 ? paint(` · ${dlpBlockedDocs} bloqué(s) par DLP`, CLI_ANSI.amber, useColor) : ''}.`,
    );
    return;
  }

  if (sub === 'push') {
    const pos = positionalArgs(rest, new Set(['-t', '--tenant', '--zone', '--url', '--token', '--token-file', '--role', '--profile']));
    const filePath = pos[0];
    if (!filePath) throw new Error('Usage : brad kb push <fichier> -t <tenant> [--zone inbox|verified]');
    const zone = parseFlag(rest, ['--zone']) === 'verified' ? 'verified' : 'inbox';
    let res: {
      ok?: boolean;
      asset?: {
        tenant: string;
        assetPath: string;
        sizeBytes: number;
        companionNotePath?: string;
        commitHash: string;
      };
    };
    try {
      res = (await client.uploadAssetFile({ tenant, filePath, zone })) as typeof res;
    } catch (err) {
      if (err instanceof KbError && err.code === 'DLP_BLOCKED') {
        throw new KbError('DLP_BLOCKED', formatDlpRecoveryAdvice(err), 422, err.details);
      }
      throw err;
    }
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const a = res.asset;
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Asset importé : ${paint(`${a?.tenant ?? tenant}/${a?.assetPath ?? filePath}`, CLI_ANSI.cyan, useColor)} ${paint(`(${a?.sizeBytes ?? 0} o${a?.companionNotePath ? ` · fiche ${a.companionNotePath}` : ''}${a?.commitHash ? ` · ${a.commitHash.slice(0, 7)}` : ''})`, CLI_ANSI.gray, useColor)}`,
    );
    return;
  }

  if (sub === 'ingest') {
    const pos = positionalArgs(rest, new Set(['-t', '--tenant', '--title', '--url', '--token', '--token-file', '--role', '--profile']));
    const filePath = pos[0];
    if (!filePath) throw new Error('Usage : brad kb ingest <transcript.md|doc.pdf|doc.docx> -t <tenant>');
    const abs = path.resolve(filePath);
    const ext = path.extname(abs).toLowerCase();
    let rawText = '';
    if (ext === '.pdf') {
      rawText = (await extractPdfTextAsync(abs)).text;
    } else if (isRichDocumentExt(ext)) {
      rawText = await extractOfficeDocumentTextAsync(abs);
    } else {
      rawText = fs.readFileSync(abs, 'utf8');
    }

    const localDlp = new DlpShield();
    localDlp.updateConfig({ enabled: true, mode: 'block' });
    const scan = localDlp.scanText(rawText);
    if (scan.findings.size > 0) {
      const summary = Array.from(scan.findings.values())
        .map((f) => `${f.label} (x${f.count})`)
        .join(', ');
      const dlpErr = new KbError(
        'DLP_BLOCKED',
        `Pré-vol DLP local : ingestion bloquée avant envoi réseau (${summary}).`,
      );
      throw new KbError('DLP_BLOCKED', formatDlpRecoveryAdvice(dlpErr), 422);
    }

    const baseName = path.basename(abs, ext).replace(/[^a-zA-Z0-9._-]/g, '-').toLowerCase();
    const dateStamp = new Date().toISOString().slice(0, 10);
    const inboxPath = `inbox/${dateStamp}-${baseName}.md`;
    const title = parseFlag(rest, ['--title']) || path.basename(abs);
    const structured = [
      `# Brouillon d'ingestion : ${title}`,
      '',
      `- **Statut :** \`inbox_pending_review\``,
      `- **Source :** \`${path.basename(abs)}\``,
      `- **Date d'ingestion :** ${new Date().toISOString()}`,
      '',
      '> Revue recommandée avant promotion vers `verified/` (`brad kb review -t ' + tenant + ' --promote ' + inboxPath + ' --to verified/...`).',
      '',
      '## Contenu extrait',
      '',
      rawText.trim().slice(0, 80_000),
      '',
    ].join('\n');

    let res: { tenant: string; path: string; commitHash: string };
    try {
      res = await client.callTool<{ tenant: string; path: string; commitHash: string }>('kb_write', {
        tenant,
        path: inboxPath,
        zone: 'inbox',
        content: structured,
        message: `ingest: ${path.basename(abs)}`,
        source: path.basename(abs),
      });
    } catch (err) {
      if (err instanceof KbError && err.code === 'DLP_BLOCKED') {
        throw new KbError('DLP_BLOCKED', formatDlpRecoveryAdvice(err), 422, err.details);
      }
      throw err;
    }
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Brouillon déposé en sas : ${paint(`${res.tenant}/${res.path}`, CLI_ANSI.amber, useColor)} ${paint(`(${res.commitHash.slice(0, 7)})`, CLI_ANSI.gray, useColor)}`,
    );
    return;
  }

  if (sub === 'review') {
    const promotePath = parseFlag(rest, ['--promote']);
    const toPath = parseFlag(rest, ['--to']);
    if (promotePath && toPath) {
      const res = await client.callTool<{ tenant: string; fromPath: string; toPath: string; commitHash: string }>(
        'kb_promote',
        {
          tenant,
          inboxPath: promotePath,
          targetVerifiedPath: toPath,
          note: parseFlag(rest, ['--note']),
        },
      );
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(
        `  ${paint('✓', CLI_ANSI.emerald, useColor)} Promu : ${res.fromPath} → ${paint(res.toPath, CLI_ANSI.cyan, useColor)} ${paint(`(${res.commitHash.slice(0, 7)})`, CLI_ANSI.gray, useColor)}`,
      );
      return;
    }
    const inbox = await client.callTool<{
      tenant: string;
      count: number;
      entries: Array<{ path: string; sizeBytes: number; updatedAt: string }>;
    }>('kb_tree', { tenant, zone: 'inbox' });
    if (asJson) {
      console.log(JSON.stringify(inbox, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('INBOX', `${inbox.tenant} · ${inbox.count} brouillon(s) en attente`, useColor));
    if (inbox.entries.length === 0) {
      console.log(paint('  (sas inbox vide)', CLI_ANSI.gray, useColor));
      return;
    }
    for (const e of inbox.entries) {
      console.log(`  • ${paint(e.path, CLI_ANSI.amber, useColor)} ${paint(`(${e.sizeBytes} o · ${e.updatedAt.slice(0, 10)})`, CLI_ANSI.gray, useColor)}`);
    }
    return;
  }

  if (sub === 'history') {
    const res = await client.callTool<{
      tenant: string;
      entries: Array<{ shortHash: string; date: string; authorEmail: string; subject: string; diff?: string }>;
    }>('kb_history', {
      tenant,
      path: parseFlag(rest, ['--path']),
      limit: parseFlag(rest, ['--limit']) ? Number(parseFlag(rest, ['--limit'])) : undefined,
      includeDiff: hasFlag(rest, ['--diff']),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('HISTORY', `${res.tenant} (${res.entries.length} commit(s))`, useColor));
    for (const e of res.entries) {
      console.log(
        `  ${paint(e.shortHash, CLI_ANSI.amber, useColor)} ${paint(e.date.slice(0, 16).replace('T', ' '), CLI_ANSI.gray, useColor)} ${paint(e.authorEmail, CLI_ANSI.cyan, useColor)} — ${e.subject}`,
      );
      if (e.diff) console.log(paint(e.diff, CLI_ANSI.dim, useColor));
    }
    return;
  }

  if (sub === 'rollback') {
    const pos = positionalArgs(rest, new Set(['-t', '--tenant', '--commit', '--url', '--token', '--token-file', '--role', '--profile']));
    const docPath = pos[0];
    const commitHash = parseFlag(rest, ['--commit']);
    if (!docPath || !commitHash) {
      throw new Error('Usage : brad kb rollback <chemin> -t <tenant> --commit <hash>');
    }
    const res = await client.callTool<{
      tenant: string;
      path: string;
      restoredFromCommit: string;
      newCommitHash: string;
    }>('kb_rollback', { tenant, path: docPath, commitHash });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Restauré : ${paint(`${res.tenant}/${res.path}`, CLI_ANSI.cyan, useColor)} depuis ${paint(res.restoredFromCommit.slice(0, 7), CLI_ANSI.amber, useColor)} ${paint(`(commit ${res.newCommitHash.slice(0, 7)})`, CLI_ANSI.gray, useColor)}`,
    );
    return;
  }

  if (sub === 'audit') {
    const res = await client.callTool<{
      count: number;
      entries: Array<{
        timestamp: string;
        status: string;
        actorId: string;
        action: string;
        tenant?: string;
        detail?: string;
      }>;
    }>('kb_audit_tail', {
      tenant: parseFlag(rest, ['-t', '--tenant']),
      status: parseFlag(rest, ['--status']),
      limit: parseFlag(rest, ['--limit']) ? Number(parseFlag(rest, ['--limit'])) : undefined,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(renderBradSectionTitle('AUDIT', `Journal d'audit (${res.count} événement(s))`, useColor));
    for (const e of res.entries) {
      const sColor =
        e.status === 'ok'
          ? CLI_ANSI.emerald
          : e.status === 'blocked_dlp' || e.status === 'anomaly'
            ? CLI_ANSI.red
            : CLI_ANSI.amber;
      console.log(
        `  ${paint(e.timestamp.slice(11, 19), CLI_ANSI.gray, useColor)} ${paint(`[${e.status}]`.padEnd(13), sColor, useColor)} ${paint(e.actorId, CLI_ANSI.cyan, useColor)} · ${e.action}${e.tenant ? ` (${e.tenant})` : ''}${e.detail ? paint(` — ${e.detail}`, CLI_ANSI.gray, useColor) : ''}`,
      );
    }
    return;
  }

  if (sub === 'tenant') {
    const op = (rest[0] || '').toLowerCase();
    const slug = rest[1] || '';
    if (!['create', 'archive', 'unarchive', 'purge'].includes(op) || !slug) {
      throw new Error('Usage : brad kb tenant <create|archive|unarchive|purge> <slug> [--label <nom>] [--confirm]');
    }
    const res = await client.callTool<Record<string, unknown>>('kb_tenant_manage', {
      op,
      tenant: slug,
      label: parseFlag(rest, ['--label']),
      confirmPurge: hasFlag(rest, ['--confirm']),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (op === 'purge') {
      console.log(
        `  ${paint('✓', CLI_ANSI.emerald, useColor)} Purge RGPD terminée pour "${String(res.tenant ?? slug)}" : ${String(res.removedFiles ?? 0)} doc(s), ${String(res.removedAssets ?? 0)} asset(s), ${String(res.removedIndexEntries ?? 0)} entrée(s) FTS5 supprimés (zéro résidu).`,
      );
    } else if (op === 'archive' || op === 'unarchive') {
      console.log(
        `  ${paint('✓', CLI_ANSI.emerald, useColor)} Tenant "${String(res.slug ?? slug)}" ${op === 'archive' ? 'archivé (lecture seule)' : 'désarchivé (actif)'}.`,
      );
    } else {
      console.log(
        `  ${paint('✓', CLI_ANSI.emerald, useColor)} Tenant "${String(res.slug ?? slug)}" créé (verified/inbox/assets + INDEX.md prêts).`,
      );
    }
    return;
  }

  throw new Error(`Sous-commande \`brad kb ${sub}\` inconnue. Tape \`brad kb help\`.`);
}
