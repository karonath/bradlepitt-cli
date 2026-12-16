#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CheckpointScope, SystemCheckpointStore } from './checkpoint-store.js';
import {
  CLI_ANSI,
  createBradSpinner,
  paint,
  renderBradQuip,
  shouldUseAnsiColor,
} from './cli-avatar.js';
import {
  buildFolderFullPath,
  createCliApiClient,
  createTerminalMarkdownStreamer,
  ensureFolderPathViaApi,
  ensureLocalEngineRunning,
  findFolderByPathOrId,
  formatFolderTreeForTerminal,
  runBradChatRepl,
  streamChatTurnOverSse,
} from './cli-chat.js';
import {
  handleBradAgentsCommand,
  handleBradAidlcCommand,
  handleBradConnectCommand,
  handleBradLocalCommand,
  handleBradMemoryCommand,
  handleBradReviewCommand,
  handleBradRouteCommand,
  handleBradSearchCommand,
  handleBradSessionsCommand,
  handleBradShadowCommand,
  handleBradSkillsCommand,
  handleBradTeamCommand,
  handleBradToolsCommand,
  runBradDemoShowcase,
} from './cli-commands.js';
import { runBradDoctor, runBradInit } from './cli-init.js';
import { handleBradKbCommand } from './cli-kb.js';
import { installBradMcpClient, McpInstallTarget } from './cli-mcp-install.js';
import { handleBradUpdateCommand } from './cli-update.js';
import { TurnDlpPseudonymizer } from './dlp-reverser.js';
import { DlpShield } from './dlp-shield.js';
import { startBradMcpStdioServer } from './mcp-server.js';
import { BradOrchestrator } from './orchestrator.js';
import { FolderRecord, Mode, ProviderId, ResponseDepth } from './types.js';
import {
  ALL_PROVIDER_IDS,
  EnterprisePolicyPreset,
  readLocalAuthToken,
  resolveBradPaths,
  SarcasmLevel,
} from './user-config.js';

const BASE_URL = (process.env.BRAD_URL || 'http://127.0.0.1:4317').replace(/\/$/, '');
const LAUNCH_AGENT_LABEL = 'com.bradlepitt.engine';

function resolveCliPaths() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(__dirname, '../../..');
  return resolveBradPaths({ repoRoot });
}

function getCliAuthHeaders(): Record<string, string> {
  const paths = resolveCliPaths();
  const token = readLocalAuthToken(paths.stateDir);
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function readStdinIfPiped(hasPromptArgs: boolean): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let gotAny = false;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onEnd);
      process.stdin.pause();
      (process.stdin as { unref?: () => void }).unref?.();
      resolve(Buffer.concat(chunks).toString('utf8').trim());
    };

    const onData = (chunk: Buffer | string) => {
      gotAny = true;
      clearTimeout(idleTimer);
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    const onEnd = () => finish();

    const idleTimer = setTimeout(() => {
      if (!gotAny && hasPromptArgs) finish();
    }, 250);

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onEnd);
    process.stdin.resume();
  });
}

async function apiJson(route: string, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(`${BASE_URL}${route}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...getCliAuthHeaders(),
      ...(init.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.error || `HTTP ${res.status} sur ${route}`));
  }
  return data;
}

function printUsage(full = false): void {
  if (!full) {
    console.log(`BradLePiTt — Orchestrateur IA souverain & anti-complaisant (${BASE_URL})

Commandes du quotidien :
  brad                           Ouvre le chat continu (ou lance l'onboarding la 1re fois)
  brad pro [dossier|"question"]  Chat continu PRO (optionnel : dossier ou 1re question directe)
  brad perso [dossier|"question"] Chat continu PERSO
  brad resume [-p]               Reprend instantanément ta dernière conversation
  brad "<ta question>"           Question rapide one-shot en streaming (accepte stdin pipé)
  brad work <Client/Lot> [-p]    Crée/ouvre le dossier, lie le repo courant (.) et lance le chat
  brad review [-p] [--staged]    Lit automatiquement ton git diff et le fait challenger par Brad
  brad demo [--offline]          Démo express 30s : DLP réversible live, pièges sécu & 1er challenge
  brad claude [-p|--perso]       Branche Brad en MCP dans Claude Code (ton verbatim + dossiers)
  brad check                     Diagnostic complet 0 token (Bedrock SSO, PolicyGate, DLP, sandbox)

Autres utiles :
  brad setup   · Configurer / recalibrer Brad      brad cost    · FinOps & économies local
  brad shield  · Bouclier DLP réversible           brad team    · Équipe Multi-Agents Round 2
  brad search  · Mémoire Hybride + SQLite FTS5     brad shadow  · Diffs sandboxés Shadow Workspace
  brad kb      · Knowledge Hub MCP multi-tenant    brad update  · Mettre à jour Brad (--check)

Tape \`brad help all\` pour la bibliothèque complète des commandes.`);
    return;
  }

  console.log(`BradLePiTt — Bibliothèque complète de commandes (${BASE_URL})

1. Conversation & Code Review
  brad                           Onboarding (1re fois) ou chat terminal streaming
  brad pro [dossier]             Chat verrouillé PRO (alias de \`brad chat -p [-F dossier]\`)
  brad perso [dossier]           Chat verrouillé PERSO
  brad chat [-m pro|perso] [-p] [-F dossier] [-s id] [-d express|balanced|deep]
  brad "<question>" / brad ask [-p] [-F dossier] [-f fichier] [--json] "<prompt>"
  brad review [-p] [-F dossier] [--staged] [focus]
                                 Revue senior sans complaisance du git diff courant
  brad sessions [list|search <q>|export <id> [--redact]] [-p]

2. Dossiers Projets Hiérarchiques & Recherche
  brad work <Client/Lot> [-p]    Crée/ouvre le dossier, lie cwd (.), indexe FTS5 et lance le chat
  brad folder|f list|create|link|sync|watch|pin|archive|delete [-p]
  brad search "<requête>" [-p] [-F dossier]
                                 Recherche unifiée Mémoire Hybride + fichiers locaux SQLite FTS5

3. Multi-Agents (Débat Round 2), Shadow Workspace & Optimizer
  brad team "<mission>" [-p] [-F dossier] [--agents scout,architect,red-team]
  brad shadow list|diff|apply|discard [runId]
  brad agents list|optimize <id> [--with-skills] [--release]|rollback <id> [v]|reset <id> [-p]

4. Cerveau, Mémoire, Skills, Tool-Forge & AI-DLC
  brad mem|memory [list|search <q>|save <titre> <contenu>|reindex] [-p]
  brad skills [list|show <nom>|forge <nom> --desc "..." --body "..." [-p]|delete <nom>]
  brad tools [list|run <id> [--input '{...}'] [--file <chemin>]] [-p]
  brad aidlc [status|verify|close] <dossier> [boltId] [-p]

5. Modèles Cloud, Headless Ollama Studio & FinOps
  brad models                    Sonde live 0 token des 5 providers
  brad local [status|ram|pull <m>|bench <m>|unload <m>|delete <m>]
  brad route [balanced|opus_first|local_first] [-p]
  brad cost|usage                Coûts jour/mois, Prompt Cache Hit %, économies local 0 $

6. Sécurité, DLP, Sauvegardes & Auto-réparation
  brad shield|dlp [list|add <terme>|test "<texte>"]
  brad backup export|inspect|import [-p] ...
  brad undo|checkpoints [create "<label>"] / brad rollback <id|baseline> [scope]
  brad eval                      Preuve automatisée PRO/PERSO, DLP, Taint, RAG, JSON repair
  brad trace [--limit 20]        Traces NDJSON temps réel (pipable dans jq)

7. Intégrations & Système
  brad claude|cursor [-p|--perso]  /  brad mcp-install [claude-code|cursor|print] [-p]
  brad mcp-serve [-m pro|perso]  Serveur MCP Stdio souverain (verbatim + dossiers + prompts)
  brad kb [demo|guide|start|status|stop|claude|cursor|doctor|blueprint|init|serve|connect|list|tree|grep|search|read|write|delete|push|ingest|review|history|rollback|reindex|export|import|audit|tenant]
                                 Feature isolée Knowledge Hub MCP HTTP multi-tenant (DLP, sas inbox, RGPD)
  brad connect [list|test <id>|import <mcp.json>] [-p]
  brad auto [list|run <id>] [-p]
  brad setup|init                Onboarding & calibrage incarné par Brad (avatar Braille HD)
  brad check|doctor              Diagnostic complet 0 token
  brad update [--check|--rebuild] Met à jour Brad depuis GitHub, recompile et préserve ~/.bradlepitt
  brad start  |  brad health  |  brad daemon [status|install|uninstall]`);
}

function buildLaunchAgentPlist(repoRoot: string): string {
  const nodeBin = process.execPath;
  const serverJs = path.join(repoRoot, 'engine', 'dist', 'src', 'server.js');
  const paths = resolveBradPaths({ repoRoot });
  const logOut = path.join(paths.stateDir, 'daemon.log');
  const logErr = path.join(paths.stateDir, 'daemon.err.log');
  const localBin = path.dirname(nodeBin);
  const homeEnvXml = paths.isUserHomeMode
    ? `\n    <key>BRAD_HOME</key>\n    <string>${paths.bradHome}</string>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${serverJs}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${path.join(repoRoot, 'engine')}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${localBin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>${homeEnvXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logOut}</string>
  <key>StandardErrorPath</key>
  <string>${logErr}</string>
</dict>
</plist>
`;
}

function createOfflineCheckpointStore(): SystemCheckpointStore {
  const paths = resolveCliPaths();
  return new SystemCheckpointStore({ workspaceRoot: paths.repoRoot, stateDir: paths.stateDir });
}

async function ensureEngineOrThrow(): Promise<void> {
  const paths = resolveCliPaths();
  const boot = await ensureLocalEngineRunning({ baseUrl: BASE_URL, paths });
  if (!boot.reachable) {
    throw new Error(
      `Moteur local BradLePiTt injoignable sur ${BASE_URL}. Lance \`brad start\` ou \`brad doctor\`.`,
    );
  }
}

const KNOWN_COMMANDS = new Set([
  '-h',
  '--help',
  '--help-all',
  'help',
  'pro',
  'perso',
  'resume',
  'last',
  'work',
  'review',
  'claude',
  'cursor',
  'check',
  'setup',
  'shield',
  'web',
  'undo',
  'team',
  'shadow',
  'agents',
  'search',
  'local',
  'route',
  'connect',
  'skills',
  'aidlc',
  'chat',
  'init',
  'doctor',
  'start',
  'open',
  'health',
  'models',
  'checkpoints',
  'rollback',
  'eval',
  'sessions',
  'trace',
  'auto',
  'automations',
  'tools',
  'mem',
  'memory',
  'mcp-serve',
  'mcp-install',
  'daemon',
  'backup',
  'folder',
  'folders',
  'f',
  'dlp',
  'usage',
  'cost',
  'ask',
  'demo',
  'kb',
  'update',
  'upgrade',
]);

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let cmd = argv[0];

  // Sans argument : `brad` lance automatiquement l'onboarding la 1re fois, puis `brad chat` (ou `ask` si stdin pipé)
  if (!cmd) {
    if (!process.stdin.isTTY) {
      cmd = 'ask';
    } else {
      const paths = resolveCliPaths();
      const hasAnyConfig =
        fs.existsSync(paths.calibrationPath) ||
        Boolean(paths.policiesOverridePath) ||
        fs.existsSync(path.join(paths.stateDir, 'sessions-index.json'));
      if (!hasAnyConfig) {
        await runBradInit({ repoRoot: paths.repoRoot, baseUrl: BASE_URL });
        return;
      }
      await runBradChatRepl({
        baseUrl: BASE_URL,
        paths,
        mode: 'perso',
      });
      return;
    }
  }

  // Fallback intelligent : `brad "ma question"` ou `brad -p "ma question"` -> `ask` direct !
  if (
    !KNOWN_COMMANDS.has(cmd) &&
    (!cmd.startsWith('-') ||
      cmd === '-p' ||
      cmd === '--pro' ||
      cmd === '-m' ||
      cmd === '--mode' ||
      cmd === '-F' ||
      cmd === '--folder' ||
      cmd === '-f' ||
      cmd === '--file' ||
      cmd === '-d' ||
      cmd === '--depth')
  ) {
    cmd = 'ask';
  }

  if (cmd === '--help-all' || (cmd === 'help' && (argv[1] === 'all' || argv[1] === '--all'))) {
    printUsage(true);
    return;
  }

  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printUsage(false);
    return;
  }

  if (cmd === 'demo') {
    const paths = resolveCliPaths();
    const offline = argv.includes('--offline') || argv.includes('--non-interactive');
    let client;
    if (!offline) {
      const boot = await ensureLocalEngineRunning({ baseUrl: BASE_URL, paths, silent: true });
      if (boot.reachable) {
        client = createCliApiClient(BASE_URL, paths.stateDir);
      }
    }
    await runBradDemoShowcase({
      client,
      offline,
      nonInteractive: argv.includes('--non-interactive'),
    });
    return;
  }

  // --- Commandes réflexes humaines ---
  if (cmd === 'pro' || cmd === 'perso') {
    const paths = resolveCliPaths();
    let folderQuery: string | undefined;
    let modelQuery: string | undefined;
    const textParts: string[] = [];
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i];
      if ((a === '-F' || a === '--folder') && argv[i + 1]) {
        folderQuery = argv[++i];
      } else if ((a === '-M' || a === '--model') && argv[i + 1]) {
        modelQuery = argv[++i];
      } else if (!a.startsWith('-')) {
        textParts.push(a);
      }
    }
    const joined = textParts.join(' ').trim();
    let initialPrompt: string | undefined;
    if (joined) {
      if (!folderQuery && !joined.includes(' ') && textParts.length === 1) {
        folderQuery = joined;
      } else {
        initialPrompt = joined;
      }
    }
    await runBradChatRepl({
      baseUrl: BASE_URL,
      paths,
      mode: cmd,
      folderQuery,
      initialPrompt,
      modelQuery,
    });
    return;
  }

  if (cmd === 'resume' || cmd === 'last') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    const client = createCliApiClient(BASE_URL, paths.stateDir);
    const modeFilter: Mode | null =
      argv.includes('-p') || argv.includes('--pro')
        ? 'pro'
        : argv.includes('--perso')
          ? 'perso'
          : null;
    const data = await client.requestJson<{
      sessions: Array<{ id: string; mode: Mode; folderId?: string | null; archived?: boolean; updatedAt?: string }>;
    }>('/api/sessions');
    const candidates = (data.sessions ?? [])
      .filter((s) => !s.archived && (!modeFilter || s.mode === modeFilter))
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    const latest = candidates[0];
    if (!latest) {
      console.log('Aucune session précédente trouvée — ouverture d’une session neuve.');
      await runBradChatRepl({ baseUrl: BASE_URL, paths, mode: modeFilter ?? 'perso' });
      return;
    }
    await runBradChatRepl({
      baseUrl: BASE_URL,
      paths,
      mode: latest.mode,
      sessionId: latest.id,
      folderQuery: latest.folderId ?? undefined,
    });
    return;
  }

  if (cmd === 'work') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    const client = createCliApiClient(BASE_URL, paths.stateDir);
    const useColor = shouldUseAnsiColor();
    let mode: Mode = 'pro';
    const parts: string[] = [];
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i];
      if ((a === '-m' || a === '--mode') && argv[i + 1]) {
        mode = argv[++i].toLowerCase() === 'perso' ? 'perso' : 'pro';
      } else if (a === '--perso') {
        mode = 'perso';
      } else if (a === '-p' || a === '--pro') {
        mode = 'pro';
      } else {
        parts.push(a);
      }
    }
    const folderQuery = parts.join(' ').trim();
    if (!folderQuery) {
      throw new Error('Usage : brad work <Client/Projet> [-p|--perso]');
    }
    const cwd = process.cwd();
    const ensured = await ensureFolderPathViaApi(client, mode, folderQuery, {
      workspacePath: cwd,
    });
    try {
      const sync = await client.requestJson<{ indexedFiles?: number }>(
        `/api/folders/${encodeURIComponent(ensured.folder.id)}/vault-index/sync`,
        { method: 'POST', body: '{}' },
      );
      console.log(
        paint(
          `✓ Workspace lié (${cwd}) · ${sync.indexedFiles ?? 0} fichier(s) indexé(s) dans « ${ensured.fullPath} »`,
          CLI_ANSI.emerald,
          useColor,
        ),
      );
    } catch {
      // Non bloquant si le workspace n'est pas indexable
    }
    await runBradChatRepl({
      baseUrl: BASE_URL,
      paths,
      mode,
      folderQuery: ensured.fullPath,
    });
    return;
  }

  if (cmd === 'review') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradReviewCommand(
      { client: createCliApiClient(BASE_URL, paths.stateDir) },
      argv.slice(1),
    );
    return;
  }

  if (cmd === 'claude' || cmd === 'cursor') {
    const paths = resolveCliPaths();
    const useColor = shouldUseAnsiColor();
    const mode: Mode = argv.includes('--perso') || argv.includes('perso') ? 'perso' : 'pro';
    const res = installBradMcpClient({
      target: cmd === 'cursor' ? 'cursor' : 'claude-code',
      mode,
      paths,
      baseUrl: BASE_URL,
    });
    console.log(
      paint(
        `✓ BradLePiTt (${mode.toUpperCase()}) branché dans ${cmd === 'cursor' ? 'Cursor' : 'Claude Code'} (${res.configPath}).`,
        CLI_ANSI.emerald,
        useColor,
      ),
    );
    console.log(
      renderBradQuip(
        `Redémarre ${cmd === 'cursor' ? 'Cursor' : 'Claude Code'} et appelle \`brad_ask\`. Je garde mon sarcasme verbatim et tes dossiers projets.`,
        { tone: mode, useColor },
      ),
    );
    return;
  }

  if (cmd === 'update' || cmd === 'upgrade') {
    const paths = resolveCliPaths();
    handleBradUpdateCommand(argv.slice(1), { repoRoot: paths.repoRoot });
    return;
  }

  if (cmd === 'kb') {
    const paths = resolveCliPaths();
    await handleBradKbCommand(argv.slice(1), {
      stateDir: paths.stateDir,
      useColor: shouldUseAnsiColor(),
      registerInBradEngine: async (conn) => {
        const secretKey = `connector:${conn.name}:kb_token`;
        await apiJson(`/api/secrets/${encodeURIComponent(secretKey)}`, {
          method: 'PUT',
          body: JSON.stringify({ value: conn.token }),
        });
        await apiJson('/api/connectors', {
          method: 'POST',
          body: JSON.stringify({
            id: conn.name,
            name: `Knowledge Hub (${conn.name})`,
            kind: 'mcp_http',
            scope: conn.scope,
            accessLevel: conn.mcpPath.endsWith('/readonly') ? 'read_only' : 'read_write',
            enabled: true,
            url: `${conn.url}${conn.mcpPath}`,
            authType: 'bearer',
            secretKey,
            description: 'Connecteur Knowledge Hub MCP isolé (zéro copie locale)',
          }),
        });
        return true;
      },
      startGuidedChat: async (mode, initialPrompt) => {
        await runBradChatRepl({
          baseUrl: BASE_URL,
          paths,
          mode,
          initialPrompt,
        });
      },
    });
    return;
  }

  if (cmd === 'team') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradTeamCommand({ client: createCliApiClient(BASE_URL, paths.stateDir) }, argv.slice(1));
    return;
  }

  if (cmd === 'shadow') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradShadowCommand({ client: createCliApiClient(BASE_URL, paths.stateDir) }, argv.slice(1));
    return;
  }

  if (cmd === 'agents') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradAgentsCommand({ client: createCliApiClient(BASE_URL, paths.stateDir) }, argv.slice(1));
    return;
  }

  if (cmd === 'search') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradSearchCommand({ client: createCliApiClient(BASE_URL, paths.stateDir) }, argv.slice(1));
    return;
  }

  if (cmd === 'local') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradLocalCommand({ client: createCliApiClient(BASE_URL, paths.stateDir) }, argv.slice(1));
    return;
  }

  if (cmd === 'route') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradRouteCommand({ client: createCliApiClient(BASE_URL, paths.stateDir) }, argv.slice(1));
    return;
  }

  if (cmd === 'connect') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradConnectCommand({ client: createCliApiClient(BASE_URL, paths.stateDir) }, argv.slice(1));
    return;
  }

  if (cmd === 'skills') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradSkillsCommand({ client: createCliApiClient(BASE_URL, paths.stateDir) }, argv.slice(1));
    return;
  }

  if (cmd === 'aidlc') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradAidlcCommand({ client: createCliApiClient(BASE_URL, paths.stateDir) }, argv.slice(1));
    return;
  }

  if (cmd === 'undo') {
    cmd = argv[1] && argv[1] !== 'list' ? 'rollback' : 'checkpoints';
  }

  if (cmd === 'check') cmd = 'doctor';
  if (cmd === 'setup') cmd = 'init';
  if (cmd === 'shield') cmd = 'dlp';
  if (cmd === 'web') cmd = 'open';
  if (cmd === 'f') cmd = 'folder';
  if (cmd === 'mem') cmd = 'memory';

  if (cmd === 'chat') {
    const paths = resolveCliPaths();
    let mode: Mode = 'perso';
    let sessionId: string | undefined;
    let folderQuery: string | undefined;
    let modelQuery: string | undefined;
    let depth: ResponseDepth = 'balanced';

    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if ((arg === '-m' || arg === '--mode') && argv[i + 1]) {
        mode = argv[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
      } else if (arg === '-p' || arg === '--pro') {
        mode = 'pro';
      } else if ((arg === '-F' || arg === '--folder') && argv[i + 1]) {
        folderQuery = argv[++i];
      } else if ((arg === '-M' || arg === '--model') && argv[i + 1]) {
        modelQuery = argv[++i];
      } else if ((arg === '-s' || arg === '--session') && argv[i + 1]) {
        sessionId = argv[++i];
      } else if ((arg === '-d' || arg === '--depth') && argv[i + 1]) {
        const d = argv[++i].toLowerCase();
        if (d === 'express' || d === 'balanced' || d === 'deep') depth = d;
      }
    }

    await runBradChatRepl({
      baseUrl: BASE_URL,
      paths,
      mode,
      sessionId,
      folderQuery,
      depth,
      modelQuery,
    });
    return;
  }

  if (cmd === 'folder' || cmd === 'folders') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    const client = createCliApiClient(BASE_URL, paths.stateDir);
    const useColor = shouldUseAnsiColor();
    const sub = argv[1] && !argv[1].startsWith('-') ? argv[1].toLowerCase() : 'list';
    let mode: Mode = 'perso';
    let explicitMode = false;
    let brief: string | undefined;
    let workspacePath: string | undefined;
    let doSync = false;
    const positional: string[] = [];

    const startIdx = argv[1] && !argv[1].startsWith('-') ? 2 : 1;
    for (let i = startIdx; i < argv.length; i += 1) {
      const arg = argv[i];
      if ((arg === '-m' || arg === '--mode') && argv[i + 1]) {
        mode = argv[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
        explicitMode = true;
      } else if (arg === '-p' || arg === '--pro') {
        mode = 'pro';
        explicitMode = true;
      } else if (arg === '--brief' && argv[i + 1]) {
        brief = argv[++i];
      } else if ((arg === '--ws' || arg === '--workspace') && argv[i + 1]) {
        workspacePath = path.resolve(argv[++i]);
      } else if (arg === '--sync') {
        doSync = true;
      } else {
        positional.push(arg);
      }
    }

    if (sub === 'list' || sub === 'ls') {
      const qs = explicitMode ? `?mode=${mode}` : '';
      const data = await client.requestJson<{ folders: FolderRecord[] }>(`/api/folders${qs}`);
      console.log(formatFolderTreeForTerminal(data.folders ?? [], useColor));
      return;
    }

    if (sub === 'create' || sub === 'new') {
      const rawPath = positional[0];
      if (!rawPath) {
        throw new Error('Usage : brad folder create <Client/Projet/Lot> [-m pro|perso] [-p] [--brief "..."] [--ws <dir>]');
      }
      const res = await ensureFolderPathViaApi(client, mode, rawPath, { brief, workspacePath });
      console.log(
        paint(
          `✓ Dossier [${mode.toUpperCase()}] prêt : ${res.fullPath} (id: ${res.folder.id})`,
          CLI_ANSI.emerald,
          useColor,
        ),
      );
      if (workspacePath && doSync) {
        const sync = await client.requestJson<{ indexedFiles?: number }>(
          `/api/folders/${encodeURIComponent(res.folder.id)}/vault-index/sync`,
          { method: 'POST', body: '{}' },
        );
        console.log(`  Index SQLite FTS5 synchronisé (${sync.indexedFiles ?? 0} fichier(s)).`);
      }
      return;
    }

    if (sub === 'link' || sub === 'link-ws') {
      const folderQuery = positional[0];
      const targetDir = path.resolve(positional[1] ?? process.cwd());
      if (!folderQuery) {
        throw new Error('Usage : brad folder link <Client/Projet> [chemin=.] [-m pro|perso] [-p] [--sync]');
      }
      const list = await client.requestJson<{ folders: FolderRecord[] }>(
        `/api/folders?mode=${mode}`,
      );
      const found = findFolderByPathOrId(list.folders ?? [], mode, folderQuery);
      if (!found) {
        throw new Error(`Dossier introuvable en mode ${mode.toUpperCase()} : "${folderQuery}".`);
      }
      await client.requestJson(`/api/folders/${encodeURIComponent(found.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ workspacePath: targetDir }),
      });
      console.log(
        paint(
          `✓ Workspace lié à « ${buildFolderFullPath(found, list.folders ?? [])} » : ${targetDir}`,
          CLI_ANSI.emerald,
          useColor,
        ),
      );
      if (doSync) {
        const sync = await client.requestJson<{ indexedFiles?: number }>(
          `/api/folders/${encodeURIComponent(found.id)}/vault-index/sync`,
          { method: 'POST', body: '{}' },
        );
        console.log(`  Index SQLite FTS5 synchronisé (${sync.indexedFiles ?? 0} fichier(s)).`);
      }
      return;
    }

    if (sub === 'pin') {
      const folderQuery = positional[0];
      const text = positional.slice(1).join(' ').trim();
      if (!folderQuery || !text) {
        throw new Error('Usage : brad folder pin <Client/Projet> "<décision clé>" [-m pro|perso] [-p]');
      }
      const list = await client.requestJson<{ folders: FolderRecord[] }>(
        `/api/folders?mode=${mode}`,
      );
      const found = findFolderByPathOrId(list.folders ?? [], mode, folderQuery);
      if (!found) {
        throw new Error(`Dossier introuvable en mode ${mode.toUpperCase()} : "${folderQuery}".`);
      }
      await client.requestJson(`/api/folders/${encodeURIComponent(found.id)}/pins`, {
        method: 'POST',
        body: JSON.stringify({ text, kind: 'decision' }),
      });
      console.log(
        paint(
          `📌 Épinglé sur « ${buildFolderFullPath(found, list.folders ?? [])} » : ${text}`,
          CLI_ANSI.amber,
          useColor,
        ),
      );
      return;
    }

    if (sub === 'sync') {
      const folderQuery = positional[0];
      if (!folderQuery) throw new Error('Usage : brad folder sync <Client/Projet> [-p]');
      const list = await client.requestJson<{ folders: FolderRecord[] }>(
        `/api/folders?mode=${mode}`,
      );
      const found = findFolderByPathOrId(list.folders ?? [], mode, folderQuery);
      if (!found) {
        throw new Error(`Dossier introuvable en mode ${mode.toUpperCase()} : "${folderQuery}".`);
      }
      const sync = await client.requestJson<{ indexedFiles?: number }>(
        `/api/folders/${encodeURIComponent(found.id)}/vault-index/sync`,
        { method: 'POST', body: '{}' },
      );
      console.log(
        paint(
          `✓ Index SQLite FTS5 synchronisé pour « ${buildFolderFullPath(found, list.folders ?? [])} » (${sync.indexedFiles ?? 0} fichier(s)).`,
          CLI_ANSI.emerald,
          useColor,
        ),
      );
      return;
    }

    if (sub === 'watch') {
      const folderQuery = positional[0];
      const toggle = (positional[1] ?? 'on').toLowerCase();
      if (!folderQuery) throw new Error('Usage : brad folder watch <Client/Projet> [on|off] [-p]');
      const list = await client.requestJson<{ folders: FolderRecord[] }>(
        `/api/folders?mode=${mode}`,
      );
      const found = findFolderByPathOrId(list.folders ?? [], mode, folderQuery);
      if (!found) {
        throw new Error(`Dossier introuvable en mode ${mode.toUpperCase()} : "${folderQuery}".`);
      }
      const enabled = toggle !== 'off' && toggle !== 'false' && toggle !== '0';
      await client.requestJson(
        `/api/folders/${encodeURIComponent(found.id)}/vault-index/watch`,
        { method: 'PATCH', body: JSON.stringify({ enabled }) },
      );
      console.log(
        paint(
          `✓ Live Watch ${enabled ? 'activé' : 'désactivé'} sur « ${buildFolderFullPath(found, list.folders ?? [])} ».`,
          CLI_ANSI.emerald,
          useColor,
        ),
      );
      return;
    }

    if (sub === 'archive') {
      const folderQuery = positional[0];
      if (!folderQuery) throw new Error('Usage : brad folder archive <Client/Projet> [-p]');
      const list = await client.requestJson<{ folders: FolderRecord[] }>(
        `/api/folders?mode=${mode}`,
      );
      const found = findFolderByPathOrId(list.folders ?? [], mode, folderQuery);
      if (!found) {
        throw new Error(`Dossier introuvable en mode ${mode.toUpperCase()} : "${folderQuery}".`);
      }
      await client.requestJson(`/api/folders/${encodeURIComponent(found.id)}/archive`, {
        method: 'PATCH',
        body: JSON.stringify({ archived: true }),
      });
      console.log(paint(`✓ Dossier archivé en cascade : ${found.name}`, CLI_ANSI.amber, useColor));
      return;
    }

    if (sub === 'delete' || sub === 'rm') {
      const folderQuery = positional[0];
      if (!folderQuery) throw new Error('Usage : brad folder delete <Client/Projet> [-p]');
      const list = await client.requestJson<{ folders: FolderRecord[] }>(
        `/api/folders?mode=${mode}`,
      );
      const found = findFolderByPathOrId(list.folders ?? [], mode, folderQuery);
      if (!found) {
        throw new Error(`Dossier introuvable en mode ${mode.toUpperCase()} : "${folderQuery}".`);
      }
      await client.requestJson(`/api/folders/${encodeURIComponent(found.id)}`, {
        method: 'DELETE',
      });
      console.log(paint(`✓ Dossier supprimé en cascade (sessions + mémoire + index purgés) : ${found.name}`, CLI_ANSI.amber, useColor));
      return;
    }

    throw new Error('Usage : brad folder [list|create|link|sync|watch|pin|archive|delete] ...');
  }

  if (cmd === 'dlp') {
    const paths = resolveCliPaths();
    const useColor = shouldUseAnsiColor();
    const sub = (argv[1] ?? 'list').toLowerCase();

    if (sub === 'test') {
      const sample = argv.slice(2).join(' ').trim();
      if (!sample) {
        throw new Error('Usage : brad dlp test "<texte contenant un nom client, IBAN ou clé>"');
      }
      const dlp = new DlpShield(paths.stateDir);
      const rev = new TurnDlpPseudonymizer(dlp.getConfig().customTerms);
      const pseudo = rev.pseudonymizeText(sample);
      const scan = dlp.scanText(pseudo.text);
      const rehydrated = rev.rehydrateText(scan.redacted);
      console.log(`Entrée brute  : ${sample}`);
      console.log(`Envoyé cloud  : ${paint(scan.redacted, CLI_ANSI.amber, useColor)}`);
      console.log(`Réhydraté RAM : ${paint(rehydrated.text, CLI_ANSI.emerald, useColor)}`);
      console.log(`Détections    : ${scan.findings.size} catégorie(s) DLP + ${rev.getUsedEntityCount()} terme(s) pseudonymisé(s)`);
      return;
    }

    if (sub === 'add') {
      const term = argv.slice(2).join(' ').trim();
      if (!term || term.length < 3) {
        throw new Error('Usage : brad dlp add "<NomClient>" (3 caractères minimum)');
      }
      const dlp = new DlpShield(paths.stateDir);
      const cur = dlp.getConfig();
      const merged = Array.from(new Set([...cur.customTerms, term]));
      dlp.updateConfig({ enabled: true, customTerms: merged });
      // Synchronise le moteur live s'il tourne déjà
      try {
        await apiJson('/api/dlp/config', {
          method: 'PUT',
          body: JSON.stringify({ enabled: true, customTerms: merged }),
        });
      } catch {
        // Persisté sur disque même serveur arrêté
      }
      console.log(
        paint(
          `✓ Terme ajouté au bouclier DLP réversible : "${term}" (${merged.length} terme(s) actif(s))`,
          CLI_ANSI.emerald,
          useColor,
        ),
      );
      return;
    }

    const dlp = new DlpShield(paths.stateDir).getConfig();
    console.log(`Bouclier DLP : ${dlp.enabled ? dlp.mode.toUpperCase() : 'INACTIF'}`);
    console.log(
      `Filtres      : secrets=${dlp.detectSecrets ? 'ON' : 'OFF'} · IBAN=${dlp.detectIban ? 'ON' : 'OFF'} · CB=${dlp.detectCards ? 'ON' : 'OFF'} · NIR=${dlp.detectNir ? 'ON' : 'OFF'}`,
    );
    console.log(
      `Termes métier (${dlp.customTerms.length}) : ${dlp.customTerms.length > 0 ? dlp.customTerms.join(', ') : '(aucun — ajoute avec `brad dlp add <terme>`)'}`,
    );
    return;
  }

  if (cmd === 'usage' || cmd === 'cost') {
    await ensureEngineOrThrow();
    const u = (await apiJson('/api/usage')) as {
      today?: {
        calls?: number;
        totalTokens?: number;
        estimatedUsd?: number;
        cacheHitRatePct?: number;
        cacheSavedUsd?: number;
        localSavedUsd?: number;
      };
      month?: {
        calls?: number;
        totalTokens?: number;
        estimatedUsd?: number;
        cacheHitRatePct?: number;
        cacheSavedUsd?: number;
        localSavedUsd?: number;
      };
      byMode?: {
        pro?: { totalTokens?: number; estimatedUsd?: number };
        perso?: { totalTokens?: number; estimatedUsd?: number };
      };
    };
    console.log('BradLePiTt · FinOps & Économies locales');
    console.log(
      `  Aujourd’hui : ${u.today?.calls ?? 0} appel(s) · ${u.today?.totalTokens ?? 0} tok · $${(u.today?.estimatedUsd ?? 0).toFixed(4)} · cache hit ${u.today?.cacheHitRatePct ?? 0}% · économie cache $${(u.today?.cacheSavedUsd ?? 0).toFixed(4)} · économie local $${(u.today?.localSavedUsd ?? 0).toFixed(3)}`,
    );
    console.log(
      `  Ce mois     : ${u.month?.calls ?? 0} appel(s) · ${u.month?.totalTokens ?? 0} tok · $${(u.month?.estimatedUsd ?? 0).toFixed(4)} · cache hit ${u.month?.cacheHitRatePct ?? 0}% · économie cache $${(u.month?.cacheSavedUsd ?? 0).toFixed(4)} · économie local $${(u.month?.localSavedUsd ?? 0).toFixed(3)}`,
    );
    console.log(
      `  Répartition : PRO ${u.byMode?.pro?.totalTokens ?? 0} tok ($${(u.byMode?.pro?.estimatedUsd ?? 0).toFixed(4)}) | PERSO ${u.byMode?.perso?.totalTokens ?? 0} tok ($${(u.byMode?.perso?.estimatedUsd ?? 0).toFixed(4)})`,
    );
    return;
  }

  if (cmd === 'mcp-install') {
    const paths = resolveCliPaths();
    const useColor = shouldUseAnsiColor();
    let target: McpInstallTarget = 'claude-code';
    let mode: Mode = 'pro';
    let serverName: string | undefined;

    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg === 'claude-code' || arg === 'cursor' || arg === 'print') {
        target = arg;
      } else if ((arg === '-m' || arg === '--mode') && argv[i + 1]) {
        mode = argv[++i].toLowerCase() === 'perso' ? 'perso' : 'pro';
      } else if (arg === '-p' || arg === '--pro') {
        mode = 'pro';
      } else if (arg === '--perso') {
        mode = 'perso';
      } else if (arg === '--name' && argv[i + 1]) {
        serverName = argv[++i];
      }
    }

    const res = installBradMcpClient({
      target,
      mode,
      paths,
      baseUrl: BASE_URL,
      serverName,
    });
    if (res.target === 'print') {
      console.log(res.snippetJson);
    } else {
      console.log(
        paint(
          `✓ Serveur MCP "${res.serverName}" inscrit dans ${res.configPath} (mode verrouillé ${mode.toUpperCase()}).`,
          CLI_ANSI.emerald,
          useColor,
        ),
      );
      console.log(
        renderBradQuip(
          `Redémarre ${res.target === 'cursor' ? 'Cursor' : 'Claude Code'} et appelle \`brad_ask\` (avec folderPath si tu veux le contexte projet). J’y garde mon sarcasme verbatim.`,
          { tone: mode, useColor },
        ),
      );
    }
    return;
  }

  if (cmd === 'init') {
    const paths = resolveCliPaths();
    let nonInteractive = false;
    let bradHome: string | undefined;
    let preset: EnterprisePolicyPreset | undefined;
    let proProviders: ProviderId[] | undefined;
    let persoProviders: ProviderId[] | undefined;
    let proRoot: string | undefined;
    let persoRoot: string | undefined;
    let awsProfile: string | undefined;
    let awsRegion: string | undefined;
    let dlpTerms: string[] | undefined;
    let role: string | undefined;
    let userName: string | undefined;
    let stack: string[] | undefined;
    let language: 'fr' | 'en' | undefined;
    let sarcasmLevel: SarcasmLevel | undefined;
    let defaultMode: Mode | undefined;
    let skipStart = false;
    let skipLivePing = false;

    const validProvs = new Set<string>(ALL_PROVIDER_IDS);
    const parseProvs = (val: string): ProviderId[] =>
      val
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s): s is ProviderId => validProvs.has(s));

    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg === '--non-interactive' || arg === '-y') nonInteractive = true;
      else if (arg === '--no-start' || arg === '--skip-start') skipStart = true;
      else if (arg === '--no-ping') skipLivePing = true;
      else if (arg === '--home' && argv[i + 1]) {
        bradHome = argv[++i];
      } else if (arg === '--preset' && argv[i + 1]) {
        const p = argv[++i] as EnterprisePolicyPreset;
        if (['claude_bedrock_local', 'bedrock_strict', 'local_only', 'custom'].includes(p)) {
          preset = p;
        }
      } else if (arg === '--pro-providers' && argv[i + 1]) {
        proProviders = parseProvs(argv[++i]);
      } else if (arg === '--perso-providers' && argv[i + 1]) {
        persoProviders = parseProvs(argv[++i]);
      } else if (arg === '--pro-root' && argv[i + 1]) {
        proRoot = argv[++i];
      } else if (arg === '--perso-root' && argv[i + 1]) {
        persoRoot = argv[++i];
      } else if (arg === '--aws-profile' && argv[i + 1]) {
        awsProfile = argv[++i];
      } else if (arg === '--aws-region' && argv[i + 1]) {
        awsRegion = argv[++i];
      } else if (arg === '--dlp-terms' && argv[i + 1]) {
        dlpTerms = argv[++i]
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
      } else if (arg === '--role' && argv[i + 1]) {
        role = argv[++i];
      } else if (arg === '--name' && argv[i + 1]) {
        userName = argv[++i];
      } else if (arg === '--stack' && argv[i + 1]) {
        stack = argv[++i]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      } else if (arg === '--lang' && argv[i + 1]) {
        language = argv[++i].toLowerCase() === 'en' ? 'en' : 'fr';
      } else if (arg === '--sarcasm' && argv[i + 1]) {
        const s = argv[++i].toLowerCase();
        if (s === 'brad' || s === 'light' || s === 'none') sarcasmLevel = s;
      } else if (arg === '--default-mode' && argv[i + 1]) {
        defaultMode = argv[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
      }
    }

    await runBradInit({
      repoRoot: paths.repoRoot,
      baseUrl: BASE_URL,
      nonInteractive,
      bradHome,
      preset,
      proProviders,
      persoProviders,
      proRoot,
      persoRoot,
      awsProfile,
      awsRegion,
      dlpTerms,
      role,
      userName,
      stack,
      language,
      sarcasmLevel,
      defaultMode,
      skipStart,
      skipLivePing,
    });
    return;
  }

  if (cmd === 'doctor') {
    const paths = resolveCliPaths();
    let bradHome: string | undefined;
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === '--home' && argv[i + 1]) {
        bradHome = argv[++i];
      }
    }
    const res = await runBradDoctor({
      repoRoot: paths.repoRoot,
      baseUrl: BASE_URL,
      bradHome,
    });
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'start') {
    const paths = resolveCliPaths();
    try {
      await apiJson('/health');
      console.log(`[BradLePiTt] Moteur déjà actif sur ${BASE_URL}`);
      return;
    } catch {
      // Démarre en arrière-plan
    }
    const serverJs = path.join(paths.repoRoot, 'engine', 'dist', 'src', 'server.js');
    fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    const outFd = fs.openSync(path.join(paths.stateDir, 'daemon.log'), 'a', 0o600);
    const errFd = fs.openSync(path.join(paths.stateDir, 'daemon.err.log'), 'a', 0o600);
    try {
      const child = spawn(process.execPath, [serverJs], {
        cwd: path.join(paths.repoRoot, 'engine'),
        env: {
          ...process.env,
          ...(paths.isUserHomeMode ? { BRAD_HOME: paths.bradHome } : {}),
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
      try {
        await apiJson('/health');
        console.log(`[BradLePiTt] Moteur démarré sur ${BASE_URL}`);
        return;
      } catch {
        // Attend le boot
      }
    }
    throw new Error(`Le moteur ne répond pas encore sur ${BASE_URL}. Vérifie ${path.join(paths.stateDir, 'daemon.err.log')}.`);
  }

  if (cmd === 'open') {
    const opener =
      process.platform === 'darwin'
        ? 'open'
        : process.platform === 'win32'
          ? 'start'
          : 'xdg-open';
    spawnSync(opener, [BASE_URL], { stdio: 'ignore' });
    console.log(`[BradLePiTt] Ouverture du Cockpit sur ${BASE_URL}`);
    return;
  }

  if (cmd === 'health') {
    const data = await apiJson('/health');
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'models') {
    const data = (await apiJson('/api/providers/health', { method: 'POST', body: '{}' })) as {
      providers: Array<{
        id: string;
        ok: boolean;
        status?: string;
        models?: string[];
        latencyMs?: number;
        detail: string;
      }>;
    };
    for (const p of data.providers) {
      const icon = p.ok ? '✓' : '✗';
      const ms = p.latencyMs !== undefined ? ` (${p.latencyMs} ms)` : '';
      const mods = p.models?.length ? ` [${p.models.slice(0, 4).join(', ')}]` : '';
      console.log(`${icon} ${p.id.padEnd(12)} ${p.detail}${ms}${mods}`);
    }
    return;
  }

  if (cmd === 'checkpoints') {
    try {
      const data = (await apiJson('/api/checkpoints')) as {
        checkpoints: Array<{ id: string; kind: string; createdAt: string; fileCount: number; label: string }>;
      };
      for (const c of data.checkpoints) {
        console.log(`${c.id}  [${c.kind}]  ${c.createdAt}  (${c.fileCount} fich.)  ${c.label}`);
      }
    } catch {
      const store = createOfflineCheckpointStore();
      store.ensureBaseline();
      for (const c of store.listCheckpoints()) {
        console.log(`${c.id}  [${c.kind}]  ${c.createdAt}  (${c.fileCount} fich.)  ${c.label}`);
      }
    }
    return;
  }

  if (cmd === 'rollback') {
    const target = argv[1];
    if (!target) {
      throw new Error('Usage : brad rollback <checkpointId|baseline> [all|config|brain|ui|engine]');
    }
    const rawScope = (argv[2] ?? 'all').toLowerCase();
    const scope: CheckpointScope =
      rawScope === 'config' || rawScope === 'brain' || rawScope === 'ui' || rawScope === 'engine'
        ? rawScope
        : 'all';
    try {
      const res =
        target === 'baseline' || target === 'baseline-v0'
          ? await apiJson('/api/checkpoints/restore-baseline', {
              method: 'POST',
              body: JSON.stringify({ scope }),
            })
          : await apiJson(`/api/checkpoints/${encodeURIComponent(target)}/rollback`, {
              method: 'POST',
              body: JSON.stringify({ scope }),
            });
      console.log(JSON.stringify(res, null, 2));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isNetworkDown =
        err instanceof TypeError || /ECONNREFUSED|fetch failed|ENOTFOUND|network/i.test(msg);
      if (!isNetworkDown) {
        throw err;
      }
      // Secours hors-ligne UNIQUEMENT si le serveur BradLePiTt est éteint / injoignable
      const store = createOfflineCheckpointStore();
      const res =
        target === 'baseline' || target === 'baseline-v0'
          ? store.restoreBaseline(scope)
          : store.rollback(target, { scopeFilter: scope });
      console.log(JSON.stringify({ ok: true, offlineRecovery: true, ...res }, null, 2));
    }
    return;
  }

  if (cmd === 'eval') {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const evalPath = path.join(__dirname, 'eval-runner.js');
    const res = spawnSync(process.execPath, [evalPath], { stdio: 'inherit' });
    process.exitCode = res.status ?? 1;
    return;
  }

  if (cmd === 'sessions') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradSessionsCommand(
      { client: createCliApiClient(BASE_URL, paths.stateDir) },
      argv.slice(1),
    );
    return;
  }

  if (cmd === 'trace') {
    let limit = 25;
    for (let i = 1; i < argv.length; i += 1) {
      if ((argv[i] === '-n' || argv[i] === '--limit') && argv[i + 1]) {
        limit = Number(argv[i + 1]) || 25;
        i += 1;
      }
    }
    const res = await fetch(`${BASE_URL}/api/trace?format=ndjson&limit=${limit}`, {
      headers: getCliAuthHeaders(),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} sur /api/trace`);
    process.stdout.write(await res.text());
    return;
  }

  if (cmd === 'auto' || cmd === 'automations') {
    const sub = argv[1] && !argv[1].startsWith('-') ? argv[1] : 'list';
    let mode: 'pro' | 'perso' | null = null;
    for (let i = 1; i < argv.length; i += 1) {
      if ((argv[i] === '-m' || argv[i] === '--mode') && argv[i + 1]) {
        mode = argv[i + 1].toLowerCase() === 'pro' ? 'pro' : 'perso';
        i += 1;
      } else if (argv[i] === '-p') {
        mode = 'pro';
      }
    }
    if (sub === 'run') {
      const id = argv[2];
      if (!id || id.startsWith('-')) throw new Error('Usage : brad auto run <id> [-m pro|perso]');
      const res = await apiJson(`/api/automations/${encodeURIComponent(id)}/run`, {
        method: 'POST',
        body: JSON.stringify(mode ? { mode } : {}),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const qs = mode ? `?mode=${mode}` : '';
    const data = (await apiJson(`/api/automations${qs}`)) as {
      automations: Array<{
        id: string;
        name: string;
        mode: string;
        enabled: boolean;
        trigger: { kind: string; expression?: string; everyMinutes?: number };
        runsToday: number;
        maxDailyRuns: number;
      }>;
    };
    for (const a of data.automations) {
      const trig =
        a.trigger.kind === 'cron'
          ? `cron(${a.trigger.expression})`
          : a.trigger.kind === 'interval'
            ? `${a.trigger.everyMinutes}m`
            : 'manual';
      console.log(
        `${a.enabled ? '●' : '○'} ${a.id.padEnd(24)} [${a.mode.toUpperCase()}]  ${trig.padEnd(20)} (${a.runsToday}/${a.maxDailyRuns})  ${a.name}`,
      );
    }
    return;
  }

  if (cmd === 'tools') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradToolsCommand(
      { client: createCliApiClient(BASE_URL, paths.stateDir) },
      argv.slice(1),
    );
    return;
  }

  if (cmd === 'memory') {
    await ensureEngineOrThrow();
    const paths = resolveCliPaths();
    await handleBradMemoryCommand(
      { client: createCliApiClient(BASE_URL, paths.stateDir) },
      argv.slice(1),
    );
    return;
  }

  if (cmd === 'mcp-serve') {
    let mode: 'pro' | 'perso' = 'perso';
    for (let i = 1; i < argv.length; i += 1) {
      if ((argv[i] === '-m' || argv[i] === '--mode') && argv[i + 1]) {
        mode = argv[i + 1].toLowerCase() === 'pro' ? 'pro' : 'perso';
        i += 1;
      } else if (argv[i] === '-p') {
        mode = 'pro';
      }
    }
    const paths = resolveCliPaths();
    const authToken = readLocalAuthToken(paths.stateDir);
    startBradMcpStdioServer({
      baseUrl: BASE_URL,
      mode,
      authToken,
      brainRoot: paths.brainRoot,
    });
    return;
  }

  if (cmd === 'daemon') {
    const sub = (argv[1] || 'status').toLowerCase();
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(__dirname, '../../..');
    const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
    if (sub === 'status') {
      const installed = fs.existsSync(plistPath);
      let healthy = false;
      try {
        await apiJson('/health');
        healthy = true;
      } catch {
        healthy = false;
      }
      console.log(
        JSON.stringify(
          {
            platform: process.platform,
            label: LAUNCH_AGENT_LABEL,
            plistPath,
            installed,
            engineReachable: healthy,
            baseUrl: BASE_URL,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (process.platform !== 'darwin') {
      throw new Error('brad daemon install/uninstall est supporté uniquement sur macOS (LaunchAgent).');
    }
    if (sub === 'install') {
      fs.mkdirSync(path.dirname(plistPath), { recursive: true });
      fs.writeFileSync(plistPath, buildLaunchAgentPlist(repoRoot), { mode: 0o644 });
      spawnSync('launchctl', ['unload', plistPath], { stdio: 'ignore' });
      const load = spawnSync('launchctl', ['load', '-w', plistPath], { encoding: 'utf8' });
      if (load.status !== 0) {
        throw new Error(`launchctl load a échoué : ${(load.stderr || '').trim()}`);
      }
      console.log(`LaunchAgent installé et démarré : ${plistPath}`);
      return;
    }
    if (sub === 'uninstall') {
      if (fs.existsSync(plistPath)) {
        spawnSync('launchctl', ['unload', '-w', plistPath], { stdio: 'ignore' });
        fs.unlinkSync(plistPath);
      }
      console.log(`LaunchAgent désinstallé : ${plistPath}`);
      return;
    }
    throw new Error('Usage : brad daemon [status|install|uninstall]');
  }

  if (cmd === 'backup') {
    const sub = (argv[1] || '').toLowerCase();
    let mode: 'pro' | 'perso' = 'perso';
    let outFile = '';
    let inFile = '';
    let passphrase = process.env.BRAD_BACKUP_PASSPHRASE || '';
    let overwrite = false;

    for (let i = 2; i < argv.length; i += 1) {
      const arg = argv[i];
      if ((arg === '-m' || arg === '--mode') && argv[i + 1]) {
        mode = argv[i + 1].toLowerCase() === 'pro' ? 'pro' : 'perso';
        i += 1;
      } else if (arg === '-p') {
        mode = 'pro';
      } else if ((arg === '-o' || arg === '--out') && argv[i + 1]) {
        outFile = argv[i + 1];
        i += 1;
      } else if ((arg === '--passphrase' || arg === '--password') && argv[i + 1]) {
        passphrase = argv[i + 1];
        i += 1;
      } else if (arg === '--overwrite') {
        overwrite = true;
      } else if (!arg.startsWith('-') && !inFile) {
        inFile = arg;
      }
    }

    const paths = resolveCliPaths();
    const orch = new BradOrchestrator({
      brainRoot: paths.brainRoot,
      stateDir: paths.stateDir,
      policiesOverridePath: paths.policiesOverridePath,
      calibrationPath: paths.calibrationPath,
    });
    try {
      if (sub === 'export') {
        const { fileName, envelope } = orch.exportEncryptedVaultBackup(mode, passphrase);
        const dest = path.resolve(outFile || fileName);
        fs.writeFileSync(dest, JSON.stringify(envelope, null, 2), { encoding: 'utf8', mode: 0o600 });
        console.log(
          JSON.stringify({ ok: true, mode, file: dest, counts: envelope.counts }, null, 2),
        );
        return;
      }
      if (sub === 'inspect') {
        if (!inFile) throw new Error('Chemin du fichier .bradbackup requis.');
        const raw = fs.readFileSync(path.resolve(inFile), 'utf8');
        const summary = orch.inspectEncryptedVaultBackup(raw, passphrase);
        console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
        return;
      }
      if (sub === 'import') {
        if (!inFile) throw new Error('Chemin du fichier .bradbackup requis.');
        const raw = fs.readFileSync(path.resolve(inFile), 'utf8');
        const report = orch.importEncryptedVaultBackup(raw, passphrase, mode, {
          conflictPolicy: overwrite ? 'overwrite' : 'skip',
        });
        console.log(JSON.stringify({ ok: true, report }, null, 2));
        return;
      }
      throw new Error('Usage : brad backup [export|inspect|import] ...');
    } finally {
      orch.getVaultWatcher().dispose();
    }
  }

  if (cmd === 'ask') {
    await ensureEngineOrThrow();
    let mode: 'pro' | 'perso' = 'perso';
    let sessionId: string | null = null;
    let folderQuery: string | null = null;
    let depth: 'express' | 'balanced' | 'deep' = 'balanced';
    let asJson = false;
    const fileRefs: string[] = [];
    const promptParts: string[] = [];

    const startIdx = argv[0] === 'ask' ? 1 : 0;
    for (let i = startIdx; i < argv.length; i += 1) {
      const arg = argv[i];
      if ((arg === '-m' || arg === '--mode') && argv[i + 1]) {
        mode = argv[i + 1].toLowerCase() === 'pro' ? 'pro' : 'perso';
        i += 1;
      } else if (arg === '-p' || arg === '--pro') {
        mode = 'pro';
      } else if ((arg === '-F' || arg === '--folder') && argv[i + 1]) {
        folderQuery = argv[i + 1];
        i += 1;
      } else if ((arg === '-s' || arg === '--session') && argv[i + 1]) {
        sessionId = argv[i + 1];
        i += 1;
      } else if ((arg === '-d' || arg === '--depth') && argv[i + 1]) {
        const d = argv[i + 1].toLowerCase();
        if (d === 'express' || d === 'balanced' || d === 'deep') depth = d;
        i += 1;
      } else if ((arg === '-f' || arg === '--file') && argv[i + 1]) {
        fileRefs.push(path.resolve(argv[i + 1]));
        i += 1;
      } else if (arg === '--json') {
        asJson = true;
      } else {
        promptParts.push(arg);
      }
    }

    const rawPrompt = promptParts.join(' ').trim();
    const stdinText = await readStdinIfPiped(rawPrompt.length > 0);
    if (!rawPrompt && !stdinText && fileRefs.length === 0) {
      throw new Error('Fournis un prompt, -f <fichier>, ou pipe du contenu sur stdin (ex. git diff | brad ask "review").');
    }

    const filePrefix = fileRefs.map((f) => `@${f}`).join(' ');
    const basePrompt = [filePrefix, rawPrompt].filter(Boolean).join('\n').trim();
    const message = stdinText
      ? `${basePrompt || 'Analyse le contenu fourni sur stdin.'}\n\n\`\`\`\n${stdinText.slice(0, 32_000)}\n\`\`\``
      : basePrompt;

    let folderId: string | undefined;
    if (folderQuery && !sessionId) {
      const paths = resolveCliPaths();
      const client = createCliApiClient(BASE_URL, paths.stateDir);
      const ensured = await ensureFolderPathViaApi(client, mode, folderQuery);
      folderId = ensured.folder.id;
    }

    if (!sessionId) {
      const created = (await apiJson('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({
          mode,
          ...(folderId ? { folderId } : {}),
        }),
      })) as { id: string };
      sessionId = created.id;
    }

    if (asJson) {
      const result = (await apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/chat`, {
        method: 'POST',
        body: JSON.stringify({ message, depth }),
      })) as Record<string, unknown>;
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    const paths = resolveCliPaths();
    const client = createCliApiClient(BASE_URL, paths.stateDir);
    const useColor = shouldUseAnsiColor();
    const isTty = Boolean(process.stdout.isTTY);
    const mdStreamer = isTty
      ? createTerminalMarkdownStreamer({
          useColor,
          indent: '  ',
          write: (chunk) => process.stdout.write(chunk),
        })
      : null;
    const spinner = createBradSpinner('réfléchit…', { tone: mode, useColor });
    let streamed = false;

    try {
      const res = await streamChatTurnOverSse(
        client,
        sessionId,
        { message, depth },
        {
          onStatus: (lbl) => {
            if (!streamed && lbl) spinner.update(lbl);
          },
          onDelta: (delta) => {
            if (!streamed) {
              spinner.stop();
              if (isTty) {
                const accent = mode === 'pro' ? CLI_ANSI.cyan : CLI_ANSI.emerald;
                process.stdout.write(`\n  ${paint('◉ Brad', `${CLI_ANSI.bold}${accent}`, useColor)}\n`);
              }
              streamed = true;
            }
            if (mdStreamer) mdStreamer.push(delta);
            else process.stdout.write(delta);
          },
        },
      );
      spinner.stop();
      if (streamed && mdStreamer) {
        mdStreamer.flush();
        process.stdout.write('\n');
      } else if (!streamed && res.reply) {
        console.log(res.reply);
      } else {
        process.stdout.write('\n');
      }
      if (isTty) {
        const meta: string[] = [];
        if (res.provider && res.model) meta.push(`${res.provider}/${res.model}`);
        if (res.fallbackNotice?.badge) meta.push(res.fallbackNotice.badge);
        meta.push('continuer : brad resume');
        console.log(paint(`  ╰─ ${meta.join(' · ')}`, CLI_ANSI.gray, useColor));
      }
      if (res.coachAdvice?.title) {
        console.error(
          `\n[brad · validation HITL requise dans le Cockpit] ${res.coachAdvice.title} — ${res.coachAdvice.reason ?? ''}`,
        );
      }
    } catch (err) {
      spinner.stop();
      throw err;
    }
    return;
  }

  throw new Error(`Commande inconnue : "${cmd}". Utilise "brad --help".`);
}

main().catch((err) => {
  console.error(`[brad] Erreur : ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
