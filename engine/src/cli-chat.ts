import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  CLI_ANSI,
  createBradSpinner,
  paint,
  renderBradBanner,
  renderBradQuip,
  shouldUseAnsiColor,
} from './cli-avatar.js';
import {
  collectGitDiff,
  handleBradReviewCommand,
  handleBradSearchCommand,
  handleBradShadowCommand,
  handleBradTeamCommand,
  handleBradToolsCommand,
  handleBradMemoryCommand,
} from './cli-commands.js';
import { runBradInit } from './cli-init.js';
import { DlpShield } from './dlp-shield.js';
import { TurnDlpPseudonymizer } from './dlp-reverser.js';
import { FolderRecord, Mode, ResponseDepth } from './types.js';
import {
  computeEngineBuildFingerprint,
  readLocalAuthToken,
  ResolvedBradPaths,
} from './user-config.js';

export interface CliApiClient {
  baseUrl: string;
  getAuthHeaders: () => Record<string, string>;
  requestJson: <T = unknown>(route: string, init?: RequestInit) => Promise<T>;
}

/**
 * Démarre silencieusement le moteur local si la cible est loopback (127.0.0.1 / localhost)
 * et que le serveur ne répond pas encore — et recharge proprement un daemon obsolète
 * lorsque son empreinte de build diffère du binaire compilé sur disque.
 */
export async function ensureLocalEngineRunning(options: {
  baseUrl: string;
  paths: ResolvedBradPaths;
  silent?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{ startedNow: boolean; reloadedStale?: boolean; reachable: boolean }> {
  const env = options.env ?? process.env;
  const baseUrl = options.baseUrl.replace(/\/$/, '');

  const probeHealth = async (): Promise<{
    ok: boolean;
    buildFingerprint?: string;
    pid?: number;
  }> => {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (!res.ok) return { ok: false };
      const data = (await res.json().catch(() => ({}))) as {
        buildFingerprint?: string;
        pid?: number;
      };
      return { ok: true, buildFingerprint: data.buildFingerprint, pid: data.pid };
    } catch {
      return { ok: false };
    }
  };

  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    parsedUrl = null;
  }
  const isLoopback = Boolean(
    parsedUrl && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsedUrl.hostname),
  );
  const serverJs = path.join(options.paths.repoRoot, 'engine', 'dist', 'src', 'server.js');
  const expectedFingerprint = computeEngineBuildFingerprint(options.paths.repoRoot);

  let reloadedStale = false;
  const initialHealth = await probeHealth();
  if (initialHealth.ok) {
    const isStale =
      isLoopback &&
      env.BRAD_NO_AUTOSTART !== '1' &&
      env.BRAD_NO_AUTORELOAD !== '1' &&
      expectedFingerprint !== 'dev' &&
      typeof initialHealth.buildFingerprint === 'string' &&
      initialHealth.buildFingerprint !== 'dev' &&
      initialHealth.buildFingerprint !== expectedFingerprint &&
      fs.existsSync(serverJs);

    if (!isStale) {
      return { startedNow: false, reloadedStale: false, reachable: true };
    }

    // Daemon périmé détecté (code recompilé depuis son lancement) -> arrêt gracieux + redémarrage propre
    const token = readLocalAuthToken(options.paths.stateDir);
    try {
      await fetch(`${baseUrl}/api/shutdown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: '{}',
        signal: AbortSignal.timeout(1500),
      });
    } catch {
      // Non bloquant
    }
    for (let i = 0; i < 15; i += 1) {
      await new Promise((r) => setTimeout(r, 140));
      if (!(await probeHealth()).ok) {
        reloadedStale = true;
        break;
      }
    }
    if (!reloadedStale) {
      // Si l'ancien daemon n'a pas cédé le port (ex. jeton différent), continue sans casser la session
      return { startedNow: false, reloadedStale: false, reachable: true };
    }
  }

  if (env.BRAD_NO_AUTOSTART === '1') {
    return { startedNow: false, reloadedStale: false, reachable: false };
  }

  if (!parsedUrl || !isLoopback) {
    return { startedNow: false, reloadedStale: false, reachable: false };
  }

  if (!fs.existsSync(serverJs)) {
    return { startedNow: false, reloadedStale: false, reachable: false };
  }

  const port = parsedUrl.port || '4317';
  fs.mkdirSync(options.paths.stateDir, { recursive: true, mode: 0o700 });
  const outFd = fs.openSync(path.join(options.paths.stateDir, 'daemon.log'), 'a', 0o600);
  const errFd = fs.openSync(path.join(options.paths.stateDir, 'daemon.err.log'), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [serverJs], {
      cwd: path.join(options.paths.repoRoot, 'engine'),
      env: {
        ...env,
        BRAD_PORT: port,
        ...(options.paths.isUserHomeMode ? { BRAD_HOME: options.paths.bradHome } : {}),
      },
      detached: true,
      stdio: ['ignore', outFd, errFd],
    });
    child.unref();
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }

  for (let i = 0; i < 24; i += 1) {
    await new Promise((r) => setTimeout(r, 220));
    if ((await probeHealth()).ok) {
      return { startedNow: true, reloadedStale, reachable: true };
    }
  }

  return { startedNow: false, reloadedStale, reachable: false };
}

export function createCliApiClient(baseUrl: string, stateDir: string): CliApiClient {
  const cleanBase = baseUrl.replace(/\/$/, '');
  const getAuthHeaders = (): Record<string, string> => {
    const token = readLocalAuthToken(stateDir);
    return token ? { authorization: `Bearer ${token}` } : {};
  };
  const requestJson = async <T = unknown>(route: string, init: RequestInit = {}): Promise<T> => {
    const res = await fetch(`${cleanBase}${route}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...getAuthHeaders(),
        ...(init.headers ?? {}),
      },
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(String(data.error || `HTTP ${res.status} sur ${route}`));
    }
    return data as T;
  };
  return { baseUrl: cleanBase, getAuthHeaders, requestJson };
}

/**
 * Normalise un chemin hiérarchique de dossier (ex. "Acme / Cloud / API" -> ["Acme", "Cloud", "API"]).
 */
export function splitFolderPathSegments(rawPath: string): string[] {
  return rawPath
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function buildFolderFullPath(folder: FolderRecord, allFolders: FolderRecord[]): string {
  const byId = new Map(allFolders.map((f) => [f.id, f]));
  const parts: string[] = [];
  const seen = new Set<string>();
  let cur: FolderRecord | undefined = folder;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    parts.unshift(cur.name);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return parts.join(' / ');
}

export function findFolderByPathOrId(
  folders: FolderRecord[],
  mode: Mode,
  query: string,
): FolderRecord | undefined {
  const clean = query.trim();
  if (!clean) return undefined;
  const pool = folders.filter((f) => f.mode === mode && !f.archived);

  // 1. Match exact par ID
  const byId = pool.find((f) => f.id === clean);
  if (byId) return byId;

  // 2. Match exact par chemin complet insensible à la casse ("acme/cloud")
  const targetSegs = splitFolderPathSegments(clean).map((s) => s.toLowerCase());
  const byFullPath = pool.find((f) => {
    const fSegs = splitFolderPathSegments(buildFolderFullPath(f, pool)).map((s) => s.toLowerCase());
    return (
      fSegs.length === targetSegs.length &&
      fSegs.every((seg, i) => seg === targetSegs[i])
    );
  });
  if (byFullPath) return byFullPath;

  // 3. Match sur un seul segment par nom exact
  if (targetSegs.length === 1) {
    return pool.find((f) => f.name.toLowerCase() === targetSegs[0]);
  }
  return undefined;
}

export async function ensureFolderPathViaApi(
  client: CliApiClient,
  mode: Mode,
  rawPath: string,
  options: { brief?: string; workspacePath?: string } = {},
): Promise<{ folder: FolderRecord; fullPath: string; createdCount: number }> {
  const segments = splitFolderPathSegments(rawPath);
  if (segments.length === 0) {
    throw new Error('Nom de dossier requis (ex. "Acme" ou "Acme/Cloud/API").');
  }
  if (segments.length > 3) {
    throw new Error('Profondeur maximale : 3 niveaux (ex. Client/Projet/Lot).');
  }

  const listData = await client.requestJson<{ folders: FolderRecord[] }>(
    `/api/folders?mode=${encodeURIComponent(mode)}`,
  );
  const pool = [...(listData.folders ?? [])];

  let parentId: string | null = null;
  let current: FolderRecord | undefined;
  let createdCount = 0;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const isLeaf = i === segments.length - 1;
    const existing = pool.find(
      (f) =>
        f.mode === mode &&
        !f.archived &&
        (f.parentId ?? null) === parentId &&
        f.name.toLowerCase() === seg.toLowerCase(),
    );
    if (existing) {
      current = existing;
      parentId = existing.id;
      if (isLeaf && (options.brief || options.workspacePath)) {
        current = await client.requestJson<FolderRecord>(
          `/api/folders/${encodeURIComponent(existing.id)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              ...(options.brief ? { brief: options.brief } : {}),
              ...(options.workspacePath ? { workspacePath: options.workspacePath } : {}),
            }),
          },
        );
      }
    } else {
      const created: FolderRecord = await client.requestJson<FolderRecord>('/api/folders', {
        method: 'POST',
        body: JSON.stringify({
          name: seg,
          mode,
          ...(parentId ? { parentId } : {}),
          ...(isLeaf && options.brief ? { brief: options.brief } : {}),
          ...(isLeaf && options.workspacePath ? { workspacePath: options.workspacePath } : {}),
        }),
      });
      pool.push(created);
      current = created;
      parentId = created.id;
      createdCount += 1;
    }
  }

  return {
    folder: current!,
    fullPath: buildFolderFullPath(current!, pool),
    createdCount,
  };
}

/**
 * Formate l'arbre hiérarchique des dossiers pour le terminal.
 */
export function formatFolderTreeForTerminal(
  folders: FolderRecord[],
  useColor = shouldUseAnsiColor(),
): string {
  const active = folders.filter((f) => !f.archived);
  if (active.length === 0) {
    return paint('  (aucun dossier — crée ton premier arbre avec `brad folder create Client/Projet`)', CLI_ANSI.gray, useColor);
  }

  const lines: string[] = [];
  const renderLevel = (parentId: string | null, prefix: string) => {
    const children = active
      .filter((f) => (f.parentId ?? null) === parentId)
      .sort((a, b) => a.name.localeCompare(b.name, 'fr'));
    children.forEach((f, idx) => {
      const isLast = idx === children.length - 1;
      const branch = isLast ? '└─ ' : '├─ ';
      const modeBadge =
        f.mode === 'pro'
          ? paint('[PRO]', CLI_ANSI.cyan, useColor)
          : paint('[PERSO]', CLI_ANSI.emerald, useColor);
      const pinTag = f.pins.length > 0 ? paint(` 📌${f.pins.length}`, CLI_ANSI.amber, useColor) : '';
      const wsTag = f.workspacePath ? paint(` (${f.workspacePath})`, CLI_ANSI.gray, useColor) : '';
      const briefTag = f.brief ? paint(` — ${f.brief.slice(0, 56)}`, CLI_ANSI.dim, useColor) : '';
      lines.push(
        `  ${paint(prefix + branch, CLI_ANSI.gray, useColor)}${modeBadge} ${paint(f.name, CLI_ANSI.bold, useColor)}${pinTag}${wsTag}${briefTag}`,
      );
      renderLevel(f.id, prefix + (isLast ? '   ' : '│  '));
    });
  };

  renderLevel(null, '');
  return lines.join('\n');
}

const ANSI_ITALIC = '\x1b[3m';
const ANSI_STRIP_RE = /\x1b\[[0-9;]*m/g;

function visibleLength(str: string): number {
  return str.replace(ANSI_STRIP_RE, '').length;
}

function formatInlineMarkdown(line: string, useColor: boolean): string {
  if (!useColor) return line;
  // Protège le code inline pour ne pas transformer * ou ** dedans
  const codeSpans: string[] = [];
  let out = line.replace(/`([^`]+)`/g, (_, c: string) => {
    const idx = codeSpans.push(paint(c, CLI_ANSI.cyan, true)) - 1;
    return `\x00CODE${idx}\x00`;
  });
  // Gras **...**
  out = out.replace(/\*\*([^*]+)\*\*/g, (_, b: string) => paint(b, `${CLI_ANSI.bold}${CLI_ANSI.white}`, true));
  // Italique *...* (hors puces en début de ligne)
  out = out.replace(/(^|[\s(])\*([^*\n]+?)\*(?=$|[\s.,;:!?)\]])/g, (_, lead: string, it: string) =>
    `${lead}${ANSI_ITALIC}${CLI_ANSI.dim}${it}${CLI_ANSI.reset}`,
  );
  out = out.replace(/\x00CODE(\d+)\x00/g, (_, idxStr: string) => codeSpans[Number(idxStr)] ?? '');
  return out;
}

function wrapTerminalLine(line: string, maxWidth: number, continuationIndent = ''): string {
  if (maxWidth <= 20 || visibleLength(line) <= maxWidth) return line;
  const words = line.split(/(\s+)/);
  const lines: string[] = [];
  let current = '';
  let currentLen = 0;

  for (const token of words) {
    const tokLen = visibleLength(token);
    if (currentLen > 0 && currentLen + tokLen > maxWidth && token.trim().length > 0) {
      lines.push(current.trimEnd());
      current = `${continuationIndent}${token.trimStart()}`;
      currentLen = visibleLength(current);
    } else {
      current += token;
      currentLen += tokLen;
    }
  }
  if (current.length > 0) lines.push(current.trimEnd());
  return lines.join('\n');
}

function formatSingleMarkdownLine(
  line: string,
  state: { inCode: boolean },
  useColor: boolean,
  options: { indent?: string; maxWidth?: number } = {},
): string {
  const indent = options.indent ?? '';
  const maxWidth = options.maxWidth ?? 0;

  const fence = line.match(/^\s*```([a-zA-Z0-9_+-]*)\s*$/);
  if (fence) {
    state.inCode = !state.inCode;
    if (state.inCode) {
      const lang = fence[1] ? ` ${fence[1]} ` : '';
      return `${indent}${paint(`┌──${lang}${'─'.repeat(Math.max(4, 36 - lang.length))}`, CLI_ANSI.gray, useColor)}`;
    }
    return `${indent}${paint(`└${'─'.repeat(38)}`, CLI_ANSI.gray, useColor)}`;
  }

  if (state.inCode) {
    return `${indent}${paint('│ ', CLI_ANSI.gray, useColor)}${paint(line, CLI_ANSI.cyan, useColor)}`;
  }

  if (/^\s*[-_*]{3,}\s*$/.test(line)) {
    return `${indent}${paint('─'.repeat(48), CLI_ANSI.gray, useColor)}`;
  }

  const heading = line.match(/^(#{1,3})\s+(.+)$/);
  if (heading) {
    const level = heading[1].length;
    const prefix = level === 1 ? '▌ ' : level === 2 ? '▸ ' : '';
    const title = formatInlineMarkdown(heading[2].trim(), false);
    return `${indent}${paint(`${prefix}${title}`, `${CLI_ANSI.bold}${CLI_ANSI.cyan}`, useColor)}`;
  }

  if (line.startsWith('> ')) {
    const body = formatInlineMarkdown(line.slice(2), useColor);
    const rendered = `${indent}${paint('▎ ', CLI_ANSI.amber, useColor)}${paint(body, CLI_ANSI.dim, useColor)}`;
    return maxWidth > 0 ? wrapTerminalLine(rendered, maxWidth, `${indent}${paint('▎ ', CLI_ANSI.amber, useColor)}`) : rendered;
  }

  // Tableaux Markdown compacts
  if (/^\s*\|.+\|\s*$/.test(line)) {
    if (/^\s*\|[\s:-]+(?:\|[\s:-]+)*\|\s*$/.test(line)) {
      return `${indent}${paint(line.replace(/[^|]/g, '─').replace(/\|/g, '┼'), CLI_ANSI.gray, useColor)}`;
    }
    const cells = line
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => formatInlineMarkdown(c.trim(), useColor));
    return `${indent}${paint('│ ', CLI_ANSI.gray, useColor)}${cells.join(paint(' │ ', CLI_ANSI.gray, useColor))}${paint(' │', CLI_ANSI.gray, useColor)}`;
  }

  // Puces (- ou *)
  const bullet = line.match(/^(\s*)[-*]\s+(.+)$/);
  if (bullet) {
    const pad = bullet[1];
    const body = formatInlineMarkdown(bullet[2], useColor);
    const rendered = `${indent}${pad}${paint('•', CLI_ANSI.cyan, useColor)} ${body}`;
    return maxWidth > 0 ? wrapTerminalLine(rendered, maxWidth, `${indent}${pad}  `) : rendered;
  }

  // Listes numérotées (1. ...)
  const numbered = line.match(/^(\s*)(\d+\.)\s+(.+)$/);
  if (numbered) {
    const pad = numbered[1];
    const num = numbered[2];
    const body = formatInlineMarkdown(numbered[3], useColor);
    const rendered = `${indent}${pad}${paint(num, `${CLI_ANSI.bold}${CLI_ANSI.cyan}`, useColor)} ${body}`;
    return maxWidth > 0 ? wrapTerminalLine(rendered, maxWidth, `${indent}${pad}${' '.repeat(num.length + 1)}`) : rendered;
  }

  const formatted = `${indent}${formatInlineMarkdown(line, useColor)}`;
  return maxWidth > 0 ? wrapTerminalLine(formatted, maxWidth, indent) : formatted;
}

/**
 * Rendu Markdown riche & lisible pour terminal ANSI (titres, gras, italique, code inline,
 * puces, listes numérotées, citations, tableaux, blocs de code et wrapping propre).
 */
export function formatMarkdownForTerminal(
  raw: string,
  useColor = shouldUseAnsiColor(),
  options: { indent?: string; maxWidth?: number } = {},
): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const state = { inCode: false };
  return lines.map((line) => formatSingleMarkdownLine(line, state, useColor, options)).join('\n');
}

export interface TerminalMarkdownStreamer {
  push: (delta: string) => void;
  flush: () => void;
  reset: () => void;
}

/**
 * Streamer Markdown ligne-par-ligne pour le terminal :
 * formate chaque ligne complète en direct dès le `\n` (zéro latence perçue, fini les `**bruts**`),
 * tout en appliquant une marge gauche et un wrapping lisible adapté à la largeur du terminal.
 */
export function createTerminalMarkdownStreamer(options: {
  useColor?: boolean;
  indent?: string;
  maxWidth?: number;
  write?: (chunk: string) => void;
} = {}): TerminalMarkdownStreamer {
  const useColor = options.useColor ?? shouldUseAnsiColor();
  const indent = options.indent ?? '  ';
  const cols = process.stdout.columns || 96;
  const maxWidth = options.maxWidth ?? Math.max(60, Math.min(cols - 2, 96));
  const write = options.write ?? ((s: string) => process.stdout.write(s));

  let buffer = '';
  const state = { inCode: false };

  return {
    push(delta: string) {
      buffer += delta.replace(/\r\n/g, '\n');
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        write(`${formatSingleMarkdownLine(line, state, useColor, { indent, maxWidth })}\n`);
        nl = buffer.indexOf('\n');
      }
    },
    flush() {
      if (buffer.length > 0) {
        write(formatSingleMarkdownLine(buffer, state, useColor, { indent, maxWidth }));
        buffer = '';
      }
    },
    reset() {
      buffer = '';
      state.inCode = false;
    },
  };
}

const NOISY_INTERNAL_ACTIVITY_RE =
  /^(?:Réponse générée|Synthèse parallèle prête|Analyse prête|Entrées résolues|⏯ Reprise ReAct HITL)/i;

export function isNoisyInternalActivity(label: string): boolean {
  return NOISY_INTERNAL_ACTIVITY_RE.test(label.trim());
}

export function compactActivityLabel(label: string, maxLen = 76): string {
  const oneLine = label.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

export function formatCompactTokenCount(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return String(tokens);
}

export interface StreamActivityEvent {
  id?: string;
  kind?: string;
  label?: string;
  status?: 'running' | 'done' | 'error';
  detail?: string;
  durationMs?: number;
}

export interface StreamTurnResult {
  reply: string;
  provider?: string;
  model?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
  };
  fallbackNotice?: { badge?: string } | null;
  dlpReport?: {
    findingsCount?: number;
    mode?: string;
    summary?: string | null;
    reversibleEntities?: number;
    rehydratedCount?: number;
    providerIsLocal?: boolean;
    findings?: Array<{ category?: string; label?: string; count?: number }>;
  } | null;
  coachAdvice?: {
    kind?: string;
    title?: string;
    reason?: string;
    payload?: Record<string, unknown>;
  } | null;
  context?: { usagePct?: number; health?: string; pins?: unknown[] };
  aborted?: boolean;
}

/**
 * Consomme un flux SSE BradLePiTt (`/chat/stream`, `/command?stream=1`, `/action?stream=1`, `/connector-call?stream=1`).
 */
export async function streamSseRoute(
  client: CliApiClient,
  routePath: string,
  payload: Record<string, unknown>,
  callbacks: {
    onDelta?: (text: string) => void;
    onStatus?: (label: string) => void;
    onActivity?: (activity: StreamActivityEvent) => void;
    onReset?: () => void;
    signal?: AbortSignal;
  } = {},
): Promise<StreamTurnResult> {
  const res = await fetch(`${client.baseUrl}${routePath}`, {
    method: 'POST',
    signal: callbacks.signal,
    headers: {
      'content-type': 'application/json',
      ...client.getAuthHeaders(),
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `HTTP ${res.status} sur ${routePath}`);
  }
  if (!res.body) {
    throw new Error('Flux SSE vide reçu du serveur BradLePiTt.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let streamed = '';
  let finalResult: StreamTurnResult | null = null;
  let streamError: string | null = null;
  let wasAborted = false;

  const processFrame = (frame: string) => {
    if (!frame.trim()) return;
    let evName = 'message';
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) evName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    } catch {
      return;
    }

    if (evName === 'delta' && typeof parsed.text === 'string') {
      streamed += parsed.text;
      callbacks.onDelta?.(parsed.text);
    } else if (evName === 'status' && typeof parsed.label === 'string') {
      callbacks.onStatus?.(parsed.label);
    } else if (evName === 'activity') {
      callbacks.onActivity?.(parsed as unknown as StreamActivityEvent);
    } else if (evName === 'reset') {
      streamed = '';
      callbacks.onReset?.();
    } else if (evName === 'final') {
      finalResult = parsed as unknown as StreamTurnResult;
    } else if (evName === 'aborted') {
      wasAborted = true;
    } else if (evName === 'error') {
      streamError = String(parsed.error || 'Erreur de génération BradLePiTt.');
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sepIdx = buf.indexOf('\n\n');
    while (sepIdx >= 0) {
      const frame = buf.slice(0, sepIdx);
      buf = buf.slice(sepIdx + 2);
      processFrame(frame);
      sepIdx = buf.indexOf('\n\n');
    }
  }
  if (buf.trim()) processFrame(buf);

  if (streamError) throw new Error(streamError);
  if (finalResult) return finalResult;
  return { reply: streamed, aborted: wasAborted };
}

/**
 * Consomme le flux SSE `/api/sessions/:id/chat/stream` et streame les jetons en temps réel.
 */
export async function streamChatTurnOverSse(
  client: CliApiClient,
  sessionId: string,
  payload: Record<string, unknown>,
  callbacks: {
    onDelta?: (text: string) => void;
    onStatus?: (label: string) => void;
    onActivity?: (activity: StreamActivityEvent) => void;
    onReset?: () => void;
    signal?: AbortSignal;
  } = {},
): Promise<StreamTurnResult> {
  return streamSseRoute(
    client,
    `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`,
    payload,
    callbacks,
  );
}

export interface SlashCommandEntry {
  command: string;
  usage: string;
  group: 'Contexte & Dossiers' | 'Moteurs & Agents' | 'Mémoire, Outils & Sécurité' | 'Session';
  description: string;
}

export const CHAT_SLASH_CATALOG: readonly SlashCommandEntry[] = [
  { command: '/folder', usage: '/folder [Client/Lot]', group: 'Contexte & Dossiers', description: 'Arbre dossiers ou bascule/création dans un projet' },
  { command: '/pin', usage: '/pin [-f] <décision>', group: 'Contexte & Dossiers', description: 'Épingle une décision (session, ou -f dossier)' },
  { command: '/search', usage: '/search <requête>', group: 'Contexte & Dossiers', description: 'Recherche unifiée Mémoire Hybride + SQLite FTS5' },
  { command: '/handover', usage: '/handover', group: 'Contexte & Dossiers', description: 'Passe le relais vers une session neuve propre' },

  { command: '/model', usage: '/model [auto|n|nom]', group: 'Moteurs & Agents', description: 'Affiche ou change le modèle actif à chaud' },
  { command: '/team', usage: '/team <mission>', group: 'Moteurs & Agents', description: 'Lance une équipe Multi-Agents v2 (Débat Round 2)' },
  { command: '/shadow', usage: '/shadow [list|diff|apply|discard]', group: 'Moteurs & Agents', description: 'Inspecte ou applique un diff du Shadow Workspace' },
  { command: '/review', usage: '/review [--staged] [focus]', group: 'Moteurs & Agents', description: 'Revue auto du git diff courant sans quitter le chat' },
  { command: '/depth', usage: '/depth [express|balanced|deep]', group: 'Moteurs & Agents', description: 'Ajuste la profondeur de raisonnement' },

  { command: '/mem', usage: '/mem [list|search|save ...]', group: 'Mémoire, Outils & Sécurité', description: 'Consulte ou sauvegarde dans la Mémoire Hybride' },
  { command: '/tools', usage: '/tools [list|run <id>]', group: 'Mémoire, Outils & Sécurité', description: 'Liste ou exécute un micro-outil Tool-Forge SHA-256' },
  { command: '/shield', usage: '/shield [list|add|test ...]', group: 'Mémoire, Outils & Sécurité', description: 'Bouclier DLP réversible en RAM (alias /dlp)' },
  { command: '/pro', usage: '/pro', group: 'Mémoire, Outils & Sécurité', description: 'Ouvre une nouvelle session verrouillée PRO' },
  { command: '/perso', usage: '/perso', group: 'Mémoire, Outils & Sécurité', description: 'Ouvre une nouvelle session verrouillée PERSO' },
  { command: '/crisis', usage: '/crisis', group: 'Mémoire, Outils & Sécurité', description: 'Active/coupe le Mode Crise (zéro sarcasme)' },
  { command: '/cost', usage: '/cost', group: 'Mémoire, Outils & Sécurité', description: 'FinOps : coûts, Prompt Cache Hit %, économies local' },
  { command: '/kb', usage: '/kb [status|doctor|list|search|review|blueprint]', group: 'Mémoire, Outils & Sécurité', description: 'Piloter & diagnostiquer le Knowledge Hub multi-tenant' },

  { command: '/done', usage: '/done', group: 'Session', description: 'Menu de clôture (garder · RAG · RAG+jeter · supprimer)' },
  { command: '/clear', usage: '/clear', group: 'Session', description: 'Nettoie l’écran et réaffiche la bannière' },
  { command: '/exit!', usage: '/exit!', group: 'Session', description: 'Quitte immédiatement sans menu' },
] as const;

export function completeChatSlashInput(line: string): [string[], string] {
  if (!line.startsWith('/')) return [[], line];
  const allCmds = [
    ...CHAT_SLASH_CATALOG.map((c) => c.command),
    '/dlp',
    '/help',
    '/exit',
  ];
  const low = line.toLowerCase();
  const hits = allCmds.filter((c) => c.startsWith(low));
  return [hits.length > 0 ? hits : allCmds, line];
}

export function renderSlashPalette(
  filterPrefix = '',
  useColor = shouldUseAnsiColor(),
): string {
  const low = filterPrefix.trim().toLowerCase();
  const entries = low
    ? CHAT_SLASH_CATALOG.filter(
        (e) => e.command.startsWith(low) || e.description.toLowerCase().includes(low.replace(/^\//, '')),
      )
    : CHAT_SLASH_CATALOG;

  if (entries.length === 0) {
    return paint(`  Aucune commande "/" ne correspond à "${filterPrefix}". Tape \`/\` pour tout voir.`, CLI_ANSI.amber, useColor);
  }

  const groups: Array<SlashCommandEntry['group']> = [
    'Contexte & Dossiers',
    'Moteurs & Agents',
    'Mémoire, Outils & Sécurité',
    'Session',
  ];

  const lines: string[] = [
    '',
    paint(
      low
        ? `  Palette "/" — filtrée sur "${low}" (astuce : utilise Tab pour compléter) :`
        : '  Palette "/" — toutes les features disponibles dans Brad (astuce : / + Tab pour compléter) :',
      CLI_ANSI.bold,
      useColor,
    ),
  ];

  for (const grp of groups) {
    const items = entries.filter((e) => e.group === grp);
    if (items.length === 0) continue;
    lines.push(`\n  ${paint(grp, `${CLI_ANSI.bold}${CLI_ANSI.gray}`, useColor)}`);
    for (const item of items) {
      lines.push(
        `    ${paint(item.usage.padEnd(32), CLI_ANSI.cyan, useColor)} ${item.description}`,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

export type ParsedSlashCommand =
  | { cmd: 'help'; filter?: string }
  | { cmd: 'exit'; force: boolean }
  | { cmd: 'clear' }
  | { cmd: 'pro' }
  | { cmd: 'perso' }
  | { cmd: 'crisis' }
  | { cmd: 'cost' }
  | { cmd: 'handover' }
  | { cmd: 'model'; arg: string }
  | { cmd: 'depth'; arg: string }
  | { cmd: 'folder'; arg: string }
  | { cmd: 'pin'; arg: string; toFolder: boolean }
  | { cmd: 'dlp'; arg: string }
  | { cmd: 'search'; arg: string }
  | { cmd: 'team'; arg: string }
  | { cmd: 'shadow'; arg: string }
  | { cmd: 'review'; arg: string }
  | { cmd: 'mem'; arg: string }
  | { cmd: 'tools'; arg: string }
  | { cmd: 'kb'; arg: string }
  | { cmd: 'unknown'; raw: string };

export function parseChatSlashCommand(input: string): ParsedSlashCommand | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return null;
  if (trimmed === '/') return { cmd: 'help' };

  const firstSpace = trimmed.indexOf(' ');
  const head = (firstSpace >= 0 ? trimmed.slice(1, firstSpace) : trimmed.slice(1)).toLowerCase();
  const rest = firstSpace >= 0 ? trimmed.slice(firstSpace + 1).trim() : '';

  if (head === 'help' || head === '?') return { cmd: 'help', filter: rest || undefined };
  if (head === 'exit!' || head === 'quit!' || head === 'q!') return { cmd: 'exit', force: true };
  if (head === 'exit' || head === 'quit' || head === 'q' || head === 'done' || head === 'bye' || head === 'end') {
    return { cmd: 'exit', force: false };
  }
  if (head === 'clear' || head === 'cls') return { cmd: 'clear' };
  if (head === 'pro') return { cmd: 'pro' };
  if (head === 'perso') return { cmd: 'perso' };
  if (head === 'crisis' || head === 'crise') return { cmd: 'crisis' };
  if (head === 'cost' || head === 'usage') return { cmd: 'cost' };
  if (head === 'handover' || head === 'new') return { cmd: 'handover' };
  if (head === 'model' || head === 'models' || head === 'm') return { cmd: 'model', arg: rest };
  if (head === 'depth') return { cmd: 'depth', arg: rest };
  if (head === 'folder' || head === 'dossier' || head === 'f') return { cmd: 'folder', arg: rest };
  if (head === 'pin') {
    const toFolder = rest.startsWith('-f ') || rest.startsWith('--folder ');
    const arg = toFolder ? rest.replace(/^(-f|--folder)\s+/, '').trim() : rest;
    return { cmd: 'pin', arg, toFolder };
  }
  if (head === 'dlp' || head === 'shield') return { cmd: 'dlp', arg: rest };
  if (head === 'search' || head === 's') return { cmd: 'search', arg: rest };
  if (head === 'team') return { cmd: 'team', arg: rest };
  if (head === 'shadow') return { cmd: 'shadow', arg: rest };
  if (head === 'review') return { cmd: 'review', arg: rest };
  if (head === 'mem' || head === 'memory') return { cmd: 'mem', arg: rest };
  if (head === 'tools' || head === 'tool') return { cmd: 'tools', arg: rest };
  if (head === 'kb') return { cmd: 'kb', arg: rest };

  // Si l'utilisateur tape un préfixe partiel (ex. "/sh" ou "/t"), ouvre la palette filtrée !
  const partialMatches = CHAT_SLASH_CATALOG.filter((e) => e.command.startsWith(`/${head}`));
  if (partialMatches.length > 0 && !rest) {
    return { cmd: 'help', filter: `/${head}` };
  }

  return { cmd: 'unknown', raw: trimmed };
}

export interface SelectableModelEntry {
  id: string;
  provider: string;
  model: string;
  label?: string;
  available: boolean;
  isLocal?: boolean;
  reason?: string;
}

export interface SessionModelChoice {
  kind: 'auto' | 'fixed';
  autoProfile?: 'balanced' | 'opus_first' | 'local_first';
  preferredTarget?: { provider: string; model: string };
  displayLabel: string;
}

export interface ModeModelsSnapshot {
  mode: Mode;
  routingPolicy: 'balanced' | 'opus_first' | 'local_first';
  availableModels: SelectableModelEntry[];
  unavailableModels: SelectableModelEntry[];
}

export async function fetchModeModelsForCli(
  client: CliApiClient,
  mode: Mode,
): Promise<ModeModelsSnapshot> {
  const data = await client.requestJson<{
    routingPolicy?: 'balanced' | 'opus_first' | 'local_first';
    models?: SelectableModelEntry[];
  }>(`/api/models?mode=${encodeURIComponent(mode)}`);
  const all = Array.isArray(data.models) ? data.models : [];
  const availableModels = all.filter((m) => m.available);
  const unavailableModels = all.filter((m) => !m.available);
  const routingPolicy =
    data.routingPolicy === 'opus_first' || data.routingPolicy === 'local_first'
      ? data.routingPolicy
      : 'balanced';
  return { mode, routingPolicy, availableModels, unavailableModels };
}

export function resolveModelPickerSelection(
  rawInput: string,
  routingPolicy: 'balanced' | 'opus_first' | 'local_first',
  availableModels: SelectableModelEntry[],
): SessionModelChoice {
  const clean = rawInput.trim();
  const autoDefault: SessionModelChoice = {
    kind: 'auto',
    autoProfile: routingPolicy,
    displayLabel: `Auto (${routingPolicy})`,
  };
  if (!clean || clean === '0' || clean.toLowerCase() === 'auto') {
    return autoDefault;
  }
  if (clean === 'balanced' || clean === 'opus_first' || clean === 'local_first') {
    return { kind: 'auto', autoProfile: clean, displayLabel: `Auto (${clean})` };
  }

  const num = Number(clean);
  if (Number.isInteger(num) && num >= 1 && num <= availableModels.length) {
    const picked = availableModels[num - 1];
    return {
      kind: 'fixed',
      preferredTarget: { provider: picked.provider, model: picked.model },
      displayLabel: `${picked.provider}/${picked.model}`,
    };
  }

  // Match par "provider/model" ou nom de modèle partiel
  const low = clean.toLowerCase();
  const byExact = availableModels.find(
    (m) =>
      `${m.provider}/${m.model}`.toLowerCase() === low ||
      m.model.toLowerCase() === low ||
      m.id.toLowerCase() === low,
  );
  if (byExact) {
    return {
      kind: 'fixed',
      preferredTarget: { provider: byExact.provider, model: byExact.model },
      displayLabel: `${byExact.provider}/${byExact.model}`,
    };
  }

  const byPrefix = availableModels.find(
    (m) =>
      `${m.provider}/${m.model}`.toLowerCase().includes(low) ||
      m.model.toLowerCase().includes(low),
  );
  if (byPrefix) {
    return {
      kind: 'fixed',
      preferredTarget: { provider: byPrefix.provider, model: byPrefix.model },
      displayLabel: `${byPrefix.provider}/${byPrefix.model}`,
    };
  }

  return autoDefault;
}

export function formatModelPickerLines(
  snapshot: ModeModelsSnapshot,
  useColor = shouldUseAnsiColor(),
): string[] {
  const lines: string[] = [];
  const policyDesc =
    snapshot.routingPolicy === 'local_first'
      ? 'Ollama local 0 $ prioritaire'
      : snapshot.routingPolicy === 'opus_first'
        ? 'Claude Opus/Sonnet prioritaire'
        : 'Équilibré cloud + fallback local';
  lines.push(
    `    ${paint('[0]', CLI_ANSI.cyan, useColor)} ${paint(`Auto intelligent (${snapshot.routingPolicy})`, CLI_ANSI.bold, useColor)} ${paint(`— ${policyDesc} [Entrée]`, CLI_ANSI.gray, useColor)}`,
  );
  const capped = snapshot.availableModels.slice(0, 12);
  capped.forEach((m, i) => {
    const num = paint(`[${i + 1}]`, CLI_ANSI.cyan, useColor);
    const kindTag =
      m.provider === 'ollama' || m.isLocal
        ? paint('local 0 $', CLI_ANSI.emerald, useColor)
        : paint('cloud', CLI_ANSI.gray, useColor);
    lines.push(`    ${num} ${m.provider}/${m.model}  ${paint('(', CLI_ANSI.gray, useColor)}${kindTag}${paint(')', CLI_ANSI.gray, useColor)}`);
  });
  return lines;
}

export interface BradChatReplOptions {
  baseUrl: string;
  paths: ResolvedBradPaths;
  mode: Mode;
  sessionId?: string;
  folderQuery?: string;
  depth?: ResponseDepth;
  /** Question initiale optionnelle exécutée tout de suite avant de garder le chat ouvert */
  initialPrompt?: string;
  /** Modèle forcé optionnel (ex. "claude-code/sonnet", "ollama/qwen3:14b" ou "auto") */
  modelQuery?: string;
  /** Désactive le sélecteur interactif de modèle avant le 1er tour */
  skipModelPicker?: boolean;
}

export type SessionCloseChoice =
  | 'keep'
  | 'capitalize_keep'
  | 'capitalize_delete'
  | 'delete';

export interface SessionCloseResult {
  choice: SessionCloseChoice;
  capitalizedNoteId?: string;
  capitalizedTitle?: string;
  promotedPin?: boolean;
  sessionDeleted: boolean;
}

/**
 * Exécute le choix de clôture d'une session terminal :
 * - keep              : garde la session (reprenable via `brad resume`)
 * - capitalize_keep   : distille la session en Mémoire Hybride RAG permanente + garde le chat
 * - capitalize_delete : distille en Mémoire Hybride RAG permanente (+ épingle dossier) puis supprime le chat brut
 * - delete            : supprime définitivement la session + mémoire non permanente (zéro trace)
 */
export async function executeSessionCloseChoice(
  client: CliApiClient,
  options: {
    sessionId: string;
    mode: Mode;
    choice: SessionCloseChoice;
    hasFolder?: boolean;
    useColor?: boolean;
    out?: (line: string) => void;
  },
): Promise<SessionCloseResult> {
  const useColor = options.useColor ?? shouldUseAnsiColor();
  const log = options.out ?? ((l: string) => console.log(l));

  if (options.choice === 'keep') {
    log(
      renderBradQuip(
        'Session conservée. Reprends quand tu veux avec `brad resume`.',
        { tone: options.mode, useColor },
      ),
    );
    return { choice: 'keep', sessionDeleted: false };
  }

  if (options.choice === 'delete') {
    await client.requestJson(`/api/sessions/${encodeURIComponent(options.sessionId)}`, {
      method: 'DELETE',
    });
    log(
      paint(
        '  ✓ Session et conversation supprimées définitivement (zéro trace).',
        CLI_ANSI.amber,
        useColor,
      ),
    );
    return { choice: 'delete', sessionDeleted: true };
  }

  // capitalize_keep ou capitalize_delete
  const spinner = createBradSpinner('distille la conversation en Mémoire Hybride RAG…', {
    tone: options.mode,
    useColor,
  });
  let cap: {
    note?: { id: string; title: string };
    promotedPin?: boolean;
  };
  try {
    cap = await client.requestJson<{
      note?: { id: string; title: string };
      promotedPin?: boolean;
    }>(`/api/sessions/${encodeURIComponent(options.sessionId)}/capitalize`, {
      method: 'POST',
      body: JSON.stringify({
        category: 'decision',
        tags: ['terminal', 'rag'],
        promoteToFolder: Boolean(options.hasFolder),
        permanent: true,
      }),
    });
  } finally {
    spinner.stop();
  }

  const title = cap.note?.title ?? 'Synthèse session';
  const pinSuffix = cap.promotedPin ? ' + 📌 épinglé sur le dossier' : '';

  if (options.choice === 'capitalize_delete') {
    await client.requestJson(`/api/sessions/${encodeURIComponent(options.sessionId)}`, {
      method: 'DELETE',
    });
    log(
      paint(
        `  ✓ Savoir capitalisé en Mémoire RAG (« ${title} »${pinSuffix}) · chat brut supprimé.`,
        CLI_ANSI.emerald,
        useColor,
      ),
    );
    return {
      choice: 'capitalize_delete',
      capitalizedNoteId: cap.note?.id,
      capitalizedTitle: title,
      promotedPin: Boolean(cap.promotedPin),
      sessionDeleted: true,
    };
  }

  log(
    paint(
      `  ✓ Session capitalisée en Mémoire RAG (« ${title} »${pinSuffix}) et conservée.`,
      CLI_ANSI.emerald,
      useColor,
    ),
  );
  return {
    choice: 'capitalize_keep',
    capitalizedNoteId: cap.note?.id,
    capitalizedTitle: title,
    promotedPin: Boolean(cap.promotedPin),
    sessionDeleted: false,
  };
}

function printChatHelp(useColor: boolean, filter?: string): void {
  console.log(renderSlashPalette(filter ?? '', useColor));
}

/**
 * Cockpit conversationnel interactif full-terminal (`brad` / `brad chat`).
 */
export async function runBradChatRepl(options: BradChatReplOptions): Promise<void> {
  const useColor = shouldUseAnsiColor();
  const boot = await ensureLocalEngineRunning({
    baseUrl: options.baseUrl,
    paths: options.paths,
  });
  if (!boot.reachable) {
    throw new Error(
      `Impossible de joindre ou démarrer le moteur local sur ${options.baseUrl}. Lance \`brad doctor\` pour diagnostiquer.`,
    );
  }

  const client = createCliApiClient(options.baseUrl, options.paths.stateDir);
  let mode: Mode = options.mode;
  let depth: ResponseDepth = options.depth ?? 'balanced';
  let crisisMode = false;
  let activeFolder: FolderRecord | null = null;
  let activeFolderPath = '';
  let activeModelChoice: SessionModelChoice = {
    kind: 'auto',
    displayLabel: 'Auto',
  };

  if (options.folderQuery) {
    const ensured = await ensureFolderPathViaApi(client, mode, options.folderQuery);
    activeFolder = ensured.folder;
    activeFolderPath = ensured.fullPath;
  }

  let sessionId = options.sessionId ?? '';
  const openFreshSession = async (targetMode: Mode, folderId?: string | null) => {
    const created = await client.requestJson<{ id: string }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        mode: targetMode,
        ...(folderId ? { folderId } : {}),
      }),
    });
    sessionId = created.id;
  };

  if (!sessionId) {
    await openFreshSession(mode, activeFolder?.id);
  }

  const printBanner = () => {
    console.log('');
    console.log(
      renderBradBanner({
        mood: crisisMode ? 'idle' : 'sarcastic',
        tone: crisisMode ? 'crisis' : mode,
        title: `BradLePiTt · Chat Terminal`,
        subtitle: `${mode.toUpperCase()}${activeFolderPath ? ` · ${activeFolderPath}` : ''}${boot.reloadedStale ? ' · moteur rechargé (nouvelle version)' : boot.startedNow ? ' · moteur auto-démarré' : ''}`,
        speech: activeFolderPath
          ? `Session verrouillée ${mode.toUpperCase()} dans « ${activeFolderPath} ». Contexte hérité chargé — qu'est-ce qu'on attaque ?`
          : `Session verrouillée ${mode.toUpperCase()}. Tape /folder pour bosser dans un dossier projet, /model pour changer de moteur, ou balance ton sujet.`,
        footer: `Moteur: ${activeModelChoice.displayLabel} · Profondeur: ${depth} · tape \`/\` (ou / + Tab) pour toutes les features`,
        useColor,
      }),
    );
    console.log('');
  };

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    completer: completeChatSlashInput,
  });

  const pickModelInteractive = async (
    targetMode: Mode,
    preselectedQuery?: string,
    allowPrompt = true,
  ): Promise<boolean> => {
    let snap: ModeModelsSnapshot;
    try {
      snap = await fetchModeModelsForCli(client, targetMode);
    } catch {
      return true;
    }

    if (snap.availableModels.length === 0) {
      console.log('');
      console.log(
        renderBradBanner({
          mood: 'error',
          tone: 'error',
          title: `Aucun moteur LLM actif en mode ${targetMode.toUpperCase()}`,
          speech:
            'Je veux bien te challenger, mais je n’ai aucun moteur disponible dans ce mode. On règle ça en 30 secondes :',
          useColor,
        }),
      );
      console.log('');
      console.log(`  1. ${paint('AWS Bedrock', CLI_ANSI.cyan, useColor)}  → lance \`aws sso login\` ou configure \`~/.aws\` puis \`brad setup\``);
      console.log(`  2. ${paint('Claude Code', CLI_ANSI.cyan, useColor)}  → installe Claude Code CLI (\`claude\`) — zéro clé API`);
      console.log(`  3. ${paint('Ollama local', CLI_ANSI.emerald, useColor)} → démarre Ollama (\`ollama serve\` + \`ollama pull qwen3:14b\`)`);
      console.log(`  4. ${paint('Clé API', CLI_ANSI.gray, useColor)}      → lance \`brad setup\` ou ouvre \`brad web\` pour le coffre secrets`);
      console.log('');

      if (allowPrompt && process.stdin.isTTY) {
        let ans = 'n';
        try {
          ans = (await rl.question(`  Lancer l’assistant \`brad setup\` maintenant ? ${paint('[O/n]', CLI_ANSI.gray, useColor)} : `)).trim().toLowerCase() || 'o';
        } catch {
          ans = 'n';
        }
        if (ans !== 'n' && ans !== 'non' && ans !== 'no') {
          rl.pause();
          await runBradInit({ repoRoot: options.paths.repoRoot, baseUrl: options.baseUrl });
        }
      }
      return false;
    }

    if (preselectedQuery) {
      activeModelChoice = resolveModelPickerSelection(
        preselectedQuery,
        snap.routingPolicy,
        snap.availableModels,
      );
      return true;
    }

    if (!allowPrompt || !process.stdin.isTTY) {
      activeModelChoice = {
        kind: 'auto',
        autoProfile: snap.routingPolicy,
        displayLabel: `Auto (${snap.routingPolicy})`,
      };
      return true;
    }

    console.log(
      renderBradQuip(
        `Sur quel moteur on bosse pour cette session ${targetMode.toUpperCase()} ?`,
        { tone: targetMode, useColor },
      ),
    );
    console.log('');
    for (const line of formatModelPickerLines(snap, useColor)) {
      console.log(line);
    }
    console.log('');
    let pickedRaw = '0';
    try {
      pickedRaw = (await rl.question(`  Modèle ${paint('[0]', CLI_ANSI.gray, useColor)} : `)).trim();
    } catch {
      pickedRaw = '0';
    }
    activeModelChoice = resolveModelPickerSelection(
      pickedRaw,
      snap.routingPolicy,
      snap.availableModels.slice(0, 12),
    );
    console.log(
      paint(`  ✓ Moteur sélectionné : ${activeModelChoice.displayLabel}\n`, CLI_ANSI.emerald, useColor),
    );
    return true;
  };

  // Vérifie la dispo des modèles avant de démarrer ; propose le sélecteur si interactif sans initialPrompt
  const shouldAskModelAtStart =
    !options.skipModelPicker && !options.initialPrompt && !options.modelQuery && Boolean(process.stdin.isTTY);

  const readyToChat = await pickModelInteractive(mode, options.modelQuery, shouldAskModelAtStart);
  if (!readyToChat) {
    rl.close();
    return;
  }

  printBanner();

  let inFlightAbort: AbortController | null = null;

  const onSigint = () => {
    if (inFlightAbort) {
      inFlightAbort.abort();
      inFlightAbort = null;
    } else {
      console.log('');
      rl.close();
    }
  };
  process.on('SIGINT', onSigint);

  let pendingInitialPrompt = options.initialPrompt?.trim() || '';
  let turnCount = options.sessionId ? 1 : 0;

  try {
    while (true) {
      let line: string;
      if (pendingInitialPrompt) {
        line = pendingInitialPrompt;
        pendingInitialPrompt = '';
        console.log(
          `${paint('›', CLI_ANSI.bold, useColor)} ${paint(line, CLI_ANSI.dim, useColor)}`,
        );
      } else {
        const modeTag =
          mode === 'pro'
            ? paint('PRO', `${CLI_ANSI.bold}${CLI_ANSI.cyan}`, useColor)
            : paint('PERSO', `${CLI_ANSI.bold}${CLI_ANSI.emerald}`, useColor);
        const crisisTag = crisisMode ? paint(' ⚡CRISE', CLI_ANSI.amber, useColor) : '';
        const folderTag = activeFolderPath
          ? paint(` · ${activeFolderPath}`, CLI_ANSI.gray, useColor)
          : '';
        const modelTag =
          activeModelChoice.kind === 'fixed'
            ? paint(` · ${activeModelChoice.displayLabel}`, CLI_ANSI.dim, useColor)
            : '';
        const promptStr = `[${modeTag}${crisisTag}${folderTag}${modelTag}] ${paint('›', CLI_ANSI.bold, useColor)} `;

        try {
          line = (await rl.question(promptStr)).trim();
        } catch {
          break;
        }
      }
      if (!line) continue;

      const slash = parseChatSlashCommand(line);
      if (slash) {
        if (slash.cmd === 'exit') {
          if (slash.force || turnCount === 0) {
            console.log(
              renderBradQuip('À plus. Essaie de ne rien casser en prod d’ici là.', {
                tone: mode,
                useColor,
              }),
            );
            break;
          }
          console.log('');
          console.log(
            renderBradQuip('On plie bagage. Qu’est-ce qu’on fait de cette session ?', {
              tone: mode,
              useColor,
            }),
          );
          console.log('');
          console.log(`    ${paint('[1]', CLI_ANSI.cyan, useColor)} Garder la session                          ${paint('(reprendre via `brad resume`) [Entrée]', CLI_ANSI.gray, useColor)}`);
          console.log(`    ${paint('[2]', CLI_ANSI.emerald, useColor)} Capitaliser en Mémoire RAG + garder        ${paint('(extrait décisions/solutions → RAG hybride)', CLI_ANSI.gray, useColor)}`);
          console.log(`    ${paint('[3]', CLI_ANSI.emerald, useColor)} Capitaliser en Mémoire RAG + jeter le chat ${paint('(garde le savoir durable, zéro bruit)', CLI_ANSI.gray, useColor)}`);
          console.log(`    ${paint('[4]', CLI_ANSI.red, useColor)} Quitter & supprimer définitivement         ${paint('(purge session + mémoire liée, zéro trace)', CLI_ANSI.gray, useColor)}`);
          console.log('');

          let rawChoice = '1';
          try {
            rawChoice = (await rl.question(`  Choix ${paint('[1]', CLI_ANSI.gray, useColor)} : `)).trim() || '1';
          } catch {
            rawChoice = '1';
          }
          const choiceMap: Record<string, SessionCloseChoice> = {
            '1': 'keep',
            '2': 'capitalize_keep',
            '3': 'capitalize_delete',
            '4': 'delete',
          };
          const choice = choiceMap[rawChoice] ?? 'keep';
          await executeSessionCloseChoice(client, {
            sessionId,
            mode,
            choice,
            hasFolder: Boolean(activeFolder),
            useColor,
          });
          break;
        }
        if (slash.cmd === 'help') {
          printChatHelp(useColor, slash.filter);
          continue;
        }
        if (slash.cmd === 'clear') {
          console.clear();
          printBanner();
          continue;
        }
        if (slash.cmd === 'pro' || slash.cmd === 'perso') {
          mode = slash.cmd;
          activeFolder = null;
          activeFolderPath = '';
          turnCount = 0;
          await openFreshSession(mode, null);
          console.log(
            renderBradQuip(
              `Nouvelle session strictement verrouillée ${mode.toUpperCase()} (zéro mélange d'historique).`,
              { tone: mode, useColor },
            ),
          );
          await pickModelInteractive(mode, undefined, true);
          continue;
        }
        if (slash.cmd === 'model') {
          if (slash.arg) {
            await pickModelInteractive(mode, slash.arg, false);
            console.log(
              paint(`  ✓ Moteur actif : ${activeModelChoice.displayLabel}`, CLI_ANSI.emerald, useColor),
            );
          } else {
            await pickModelInteractive(mode, undefined, true);
          }
          continue;
        }
        if (slash.cmd === 'crisis') {
          crisisMode = !crisisMode;
          console.log(
            renderBradQuip(
              crisisMode
                ? 'Mode Crise activé : zéro sarcasme, pragmatisme chirurgical.'
                : 'Mode Crise désactivé : je ressors les piques.',
              { tone: crisisMode ? 'crisis' : mode, useColor },
            ),
          );
          continue;
        }
        if (slash.cmd === 'depth') {
          if (slash.arg === 'express' || slash.arg === 'balanced' || slash.arg === 'deep') {
            depth = slash.arg;
            console.log(paint(`  ✓ Profondeur : ${depth}`, CLI_ANSI.emerald, useColor));
          } else {
            console.log(paint(`  Profondeur actuelle : ${depth} (valeurs : express | balanced | deep)`, CLI_ANSI.gray, useColor));
          }
          continue;
        }
        if (slash.cmd === 'folder') {
          if (!slash.arg) {
            const list = await client.requestJson<{ folders: FolderRecord[] }>(
              `/api/folders?mode=${encodeURIComponent(mode)}`,
            );
            console.log(formatFolderTreeForTerminal(list.folders ?? [], useColor));
          } else {
            const ensured = await ensureFolderPathViaApi(client, mode, slash.arg);
            activeFolder = ensured.folder;
            activeFolderPath = ensured.fullPath;
            await openFreshSession(mode, activeFolder.id);
            console.log(
              paint(
                `  ✓ Dossier actif (${mode.toUpperCase()}) : ${activeFolderPath}${ensured.createdCount > 0 ? ' (créé)' : ''} — nouvelle session liée.`,
                CLI_ANSI.emerald,
                useColor,
              ),
            );
          }
          continue;
        }
        if (slash.cmd === 'pin') {
          if (!slash.arg) {
            console.log(paint('  Usage : /pin [-f] <décision ou contrainte clé>', CLI_ANSI.gray, useColor));
            continue;
          }
          if (slash.toFolder && activeFolder) {
            await client.requestJson(`/api/folders/${encodeURIComponent(activeFolder.id)}/pins`, {
              method: 'POST',
              body: JSON.stringify({ text: slash.arg, kind: 'decision' }),
            });
            console.log(paint(`  📌 Épinglé sur le dossier « ${activeFolderPath} »`, CLI_ANSI.amber, useColor));
          } else {
            await client.requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/pins`, {
              method: 'POST',
              body: JSON.stringify({ text: slash.arg, kind: 'decision' }),
            });
            console.log(paint('  📌 Épinglé dans la session (survivra au compactage & handover).', CLI_ANSI.amber, useColor));
          }
          continue;
        }
        if (slash.cmd === 'dlp') {
          if (slash.arg.startsWith('add ')) {
            const term = slash.arg.slice(4).trim();
            const cur = await client.requestJson<{ config: { customTerms: string[] } }>('/api/dlp/config');
            const merged = Array.from(new Set([...(cur.config.customTerms ?? []), term]));
            await client.requestJson('/api/dlp/config', {
              method: 'PUT',
              body: JSON.stringify({ customTerms: merged }),
            });
            console.log(paint(`  ✓ Terme DLP ajouté (pseudonymisation RAM réversible) : ${term}`, CLI_ANSI.emerald, useColor));
          } else if (slash.arg.startsWith('test ')) {
            const sample = slash.arg.slice(5).trim();
            const dlp = new DlpShield(options.paths.stateDir);
            const rev = new TurnDlpPseudonymizer(dlp.getConfig().customTerms);
            const pseudo = rev.pseudonymizeText(sample);
            const scan = dlp.scanText(pseudo.text);
            const rehydrated = rev.rehydrateText(scan.redacted);
            console.log(`  Vers cloud : ${paint(scan.redacted, CLI_ANSI.amber, useColor)}`);
            console.log(`  Réhydraté  : ${paint(rehydrated.text, CLI_ANSI.emerald, useColor)}`);
          } else {
            const cur = await client.requestJson<{
              config: { enabled: boolean; mode: string; customTerms: string[] };
            }>('/api/dlp/config');
            console.log(
              `  DLP : ${cur.config.enabled ? cur.config.mode : 'off'} · termes métier : ${
                cur.config.customTerms.length > 0 ? cur.config.customTerms.join(', ') : '(aucun)'
              }`,
            );
          }
          continue;
        }
        if (slash.cmd === 'cost') {
          const u = await client.requestJson<{
            today?: { totalTokens?: number; estimatedUsd?: number; cacheHitRatePct?: number; localSavedUsd?: number };
            month?: { totalTokens?: number; estimatedUsd?: number; cacheSavedUsd?: number };
          }>(`/api/usage?sessionId=${encodeURIComponent(sessionId)}`);
          console.log(
            `  Aujourd’hui : ${u.today?.totalTokens ?? 0} tok · $${(u.today?.estimatedUsd ?? 0).toFixed(4)} · cache hit ${u.today?.cacheHitRatePct ?? 0}% · économie local $${(u.today?.localSavedUsd ?? 0).toFixed(3)}`,
          );
          console.log(
            `  Ce mois     : ${u.month?.totalTokens ?? 0} tok · $${(u.month?.estimatedUsd ?? 0).toFixed(4)} · économie cache $${(u.month?.cacheSavedUsd ?? 0).toFixed(4)}`,
          );
          continue;
        }
        if (slash.cmd === 'handover') {
          const ho = await client.requestJson<{ newSession?: { id: string } }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/handover`,
            { method: 'POST', body: JSON.stringify({ carryContext: true }) },
          );
          if (ho.newSession?.id) {
            sessionId = ho.newSession.id;
            console.log(paint(`  ✓ Handover effectué vers nouvelle session propre (${sessionId.slice(0, 12)}…).`, CLI_ANSI.emerald, useColor));
          }
          continue;
        }
        if (slash.cmd === 'search') {
          if (!slash.arg) {
            console.log(paint('  Usage : /search <requête> (recherche Mémoire Hybride + fichiers locaux SQLite FTS5)', CLI_ANSI.gray, useColor));
            continue;
          }
          await handleBradSearchCommand(
            { client, useColor },
            ['-m', mode, ...(activeFolderPath ? ['-F', activeFolderPath] : []), slash.arg],
          );
          continue;
        }
        if (slash.cmd === 'team') {
          if (!slash.arg) {
            console.log(paint('  Usage : /team <mission> (lance Multi-Agents v2 + Débat Round 2)', CLI_ANSI.gray, useColor));
            continue;
          }
          await handleBradTeamCommand(
            { client, useColor },
            ['-m', mode, ...(activeFolderPath ? ['-F', activeFolderPath] : []), slash.arg],
          );
          continue;
        }
        if (slash.cmd === 'shadow') {
          const sArgs = slash.arg ? slash.arg.split(/\s+/) : ['list'];
          await handleBradShadowCommand({ client, useColor }, sArgs);
          continue;
        }
        if (slash.cmd === 'review') {
          const git = collectGitDiff();
          if (!git.inGitRepo) {
            console.log(paint('  Ce répertoire n’est pas un dépôt Git.', CLI_ANSI.amber, useColor));
            continue;
          }
          const rArgs = [
            '-m',
            mode,
            ...(activeFolderPath ? ['-F', activeFolderPath] : []),
            ...(slash.arg ? slash.arg.split(/\s+/) : []),
          ];
          await handleBradReviewCommand({ client, useColor }, rArgs);
          continue;
        }
        if (slash.cmd === 'mem') {
          const mArgs = ['-m', mode, ...(slash.arg ? slash.arg.split(/\s+/) : ['list'])];
          await handleBradMemoryCommand({ client, useColor }, mArgs);
          continue;
        }
        if (slash.cmd === 'tools') {
          const tArgs = ['-m', mode, ...(slash.arg ? slash.arg.split(/\s+/) : ['list'])];
          await handleBradToolsCommand({ client, useColor }, tArgs);
          continue;
        }
        if (slash.cmd === 'kb') {
          const { handleBradKbCommand } = await import('./cli-kb.js');
          const kbArgs = slash.arg ? slash.arg.split(/\s+/) : ['status'];
          try {
            await handleBradKbCommand(kbArgs, {
              stateDir: options.paths.stateDir,
              useColor,
            });
          } catch (err) {
            console.log(
              paint(`  ✗ ${err instanceof Error ? err.message : String(err)}`, CLI_ANSI.red, useColor),
            );
          }
          continue;
        }
        console.log(paint(`  Commande inconnue : ${slash.raw} (tape \`/\` pour voir la palette complète)`, CLI_ANSI.amber, useColor));
        continue;
      }

      // --- Tour de conversation streaming SSE avec activité compacte & Markdown ANSI ---
      const verboseTrace = process.env.BRAD_VERBOSE === '1';
      const accentTone = crisisMode ? CLI_ANSI.amber : mode === 'pro' ? CLI_ANSI.cyan : CLI_ANSI.emerald;

      const runStreamedEndpointWithLiveUi = async (
        routePath: string,
        bodyPayload: Record<string, unknown>,
        initialSpinnerLabel: string,
      ): Promise<StreamTurnResult> => {
        inFlightAbort = new AbortController();
        let printedAnyToken = false;
        const shownActivityIds = new Set<string>();
        const mdStreamer = createTerminalMarkdownStreamer({
          useColor,
          indent: '  ',
          write: (chunk) => process.stdout.write(chunk),
        });
        const spinner = createBradSpinner(initialSpinnerLabel, {
          tone: crisisMode ? 'crisis' : mode,
          useColor,
        });

        try {
          const res = await streamSseRoute(client, routePath, bodyPayload, {
            signal: inFlightAbort.signal,
            onStatus: (label) => {
              if (!printedAnyToken && label) {
                spinner.update(compactActivityLabel(label, 64));
              }
            },
            onActivity: (act) => {
              if (!act?.label) return;
              if (act.status === 'running') {
                if (!printedAnyToken) spinner.update(compactActivityLabel(act.label, 64));
                return;
              }
              if (!verboseTrace && act.status !== 'error' && isNoisyInternalActivity(act.label)) {
                return;
              }
              const key = `${act.id ?? act.label}:${act.status}`;
              if (shownActivityIds.has(key)) return;
              shownActivityIds.add(key);
              const compactLbl = compactActivityLabel(act.label, 76);
              const dur =
                typeof act.durationMs === 'number' && act.durationMs > 0
                  ? paint(` · ${act.durationMs} ms`, CLI_ANSI.gray, useColor)
                  : '';
              const mark =
                act.status === 'error'
                  ? paint('✗', CLI_ANSI.red, useColor)
                  : paint('· ✓', CLI_ANSI.gray, useColor);
              const lineOut = `  ${mark} ${paint(compactLbl, CLI_ANSI.gray, useColor)}${dur}`;
              if (!printedAnyToken) {
                spinner.logAbove(lineOut);
                spinner.update('analyse…');
              } else {
                mdStreamer.flush();
                process.stderr.write(`\n${lineOut}\n`);
              }
            },
            onReset: () => {
              if (printedAnyToken) {
                mdStreamer.flush();
                mdStreamer.reset();
                process.stdout.write(
                  `\n${paint('  ┄┄┄ mise à jour après outils ┄┄┄', CLI_ANSI.gray, useColor)}\n`,
                );
                printedAnyToken = false;
              }
            },
            onDelta: (delta) => {
              if (!printedAnyToken) {
                spinner.stop();
                process.stdout.write(
                  `\n  ${paint('◉ Brad', `${CLI_ANSI.bold}${accentTone}`, useColor)}\n`,
                );
                printedAnyToken = true;
              }
              mdStreamer.push(delta);
            },
          });

          spinner.stop();
          if (printedAnyToken) {
            mdStreamer.flush();
          } else if (res.reply) {
            process.stdout.write(
              `\n  ${paint('◉ Brad', `${CLI_ANSI.bold}${accentTone}`, useColor)}\n${formatMarkdownForTerminal(res.reply, useColor, { indent: '  ', maxWidth: Math.max(60, Math.min((process.stdout.columns || 96) - 2, 96)) })}`,
            );
          }
          turnCount += 1;
          process.stdout.write('\n');

          // Pied de tour discret : modèle, tokens compacts, cache hit, fallback, DLP
          const metaParts: string[] = [];
          if (res.provider && res.model) metaParts.push(`${res.provider}/${res.model}`);
          const totalTok = (res.usage?.inputTokens ?? 0) + (res.usage?.outputTokens ?? 0);
          if (totalTok > 0) metaParts.push(`${formatCompactTokenCount(totalTok)} tok`);
          if ((res.usage?.cacheReadInputTokens ?? 0) > 0) {
            metaParts.push(`cache ${formatCompactTokenCount(res.usage!.cacheReadInputTokens!)}`);
          }
          if (res.context?.usagePct !== undefined) metaParts.push(`ctx ${res.context.usagePct}%`);
          if (res.fallbackNotice?.badge) metaParts.push(res.fallbackNotice.badge);
          if ((res.dlpReport?.findingsCount ?? 0) > 0) {
            metaParts.push(`🛡 DLP:${res.dlpReport!.findingsCount}`);
          }
          if (metaParts.length > 0) {
            console.log(paint(`  ╰─ ${metaParts.join(' · ')}`, CLI_ANSI.gray, useColor));
          }
          // Preuve visuelle live du Bouclier DLP réversible quand des données ont été protégées vers le cloud
          if (res.dlpReport && ((res.dlpReport.findingsCount ?? 0) > 0 || (res.dlpReport.reversibleEntities ?? 0) > 0)) {
            const labels = (res.dlpReport.findings ?? [])
              .map((f) => `${f.label ?? f.category ?? 'sensible'}${f.count && f.count > 1 ? ` ×${f.count}` : ''}`)
              .slice(0, 4)
              .join(', ');
            const revPart =
              (res.dlpReport.rehydratedCount ?? 0) > 0
                ? ` → ${res.dlpReport.rehydratedCount} réhydraté(s) localement en RAM`
                : (res.dlpReport.reversibleEntities ?? 0) > 0
                  ? ` → ${res.dlpReport.reversibleEntities} entité(s) pseudonymisée(s) en RAM`
                  : ' → masqué(s) avant envoi cloud';
            console.log(
              paint(
                `  🛡 DLP actif · ${res.dlpReport.findingsCount ?? res.dlpReport.reversibleEntities} élément(s) protégé(s)${labels ? ` (${labels})` : ''}${revPart}`,
                CLI_ANSI.emerald,
                useColor,
              ),
            );
          }
          return res;
        } finally {
          spinner.stop();
          inFlightAbort = null;
        }
      };

      const modelBodyPatch =
        activeModelChoice.kind === 'fixed' && activeModelChoice.preferredTarget
          ? { preferredTarget: activeModelChoice.preferredTarget }
          : activeModelChoice.autoProfile
            ? { autoProfile: activeModelChoice.autoProfile }
            : {};

      try {
        let turnRes = await runStreamedEndpointWithLiveUi(
          `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`,
          {
            message: line,
            depth,
            crisisMode,
            ...modelBodyPatch,
          },
          'réfléchit…',
        );

        // Boucle HITL interactive dans le terminal si Brad demande une validation Tier 1/2
        for (let hitlRound = 0; hitlRound < 3 && turnRes.coachAdvice; hitlRound += 1) {
          const adv = turnRes.coachAdvice;
          const payload = (adv.payload ?? {}) as Record<string, unknown>;
          const isApproval =
            adv.kind === 'command_approval' ||
            adv.kind === 'action_approval' ||
            adv.kind === 'connector_approval' ||
            adv.kind === 'web_search_approval';

          if (!isApproval) {
            if (adv.title) {
              console.log(
                paint(
                  `  💡 ${adv.title}${adv.reason ? ` — ${adv.reason}` : ''}`,
                  CLI_ANSI.amber,
                  useColor,
                ),
              );
            }
            break;
          }

          console.log('');
          console.log(paint(`  ⚠ Validation requise : ${adv.title ?? adv.kind}`, `${CLI_ANSI.bold}${CLI_ANSI.amber}`, useColor));
          if (adv.kind === 'command_approval' && typeof payload.command === 'string') {
            console.log(`    $ ${paint(payload.command, CLI_ANSI.cyan, useColor)}`);
          } else if (adv.kind === 'action_approval') {
            console.log(`    Action : ${paint(String(payload.kind ?? ''), CLI_ANSI.cyan, useColor)}${payload.preview ? `\n    ${String(payload.preview).slice(0, 260)}` : ''}`);
          } else if (adv.kind === 'web_search_approval' && typeof payload.query === 'string') {
            console.log(`    Requête Web : ${paint(payload.query, CLI_ANSI.cyan, useColor)}`);
          } else if (adv.kind === 'connector_approval') {
            console.log(`    Connecteur : ${paint(String(payload.connectorId ?? ''), CLI_ANSI.cyan, useColor)} (${String(payload.toolName || payload.path || '')})`);
          }
          if (adv.reason) {
            console.log(paint(`    Raison : ${adv.reason}`, CLI_ANSI.gray, useColor));
          }

          let ans = 'n';
          try {
            ans = (await rl.question(`  Autoriser et exécuter maintenant ? ${paint('[O/n]', CLI_ANSI.gray, useColor)} : `)).trim().toLowerCase() || 'o';
          } catch {
            ans = 'n';
          }
          if (ans === 'n' || ans === 'non' || ans === 'no') {
            console.log(paint('  (annulé par l’utilisateur)', CLI_ANSI.gray, useColor));
            break;
          }

          if (adv.kind === 'command_approval') {
            turnRes = await runStreamedEndpointWithLiveUi(
              `/api/sessions/${encodeURIComponent(sessionId)}/command?stream=1`,
              {
                command: payload.command,
                cwd: payload.cwd || undefined,
                approved: true,
                originalQuestion: payload.originalQuestion ?? line,
                depth,
                crisisMode,
                ...modelBodyPatch,
              },
              `exécute $ ${String(payload.command ?? '').slice(0, 48)}…`,
            );
          } else if (adv.kind === 'action_approval') {
            turnRes = await runStreamedEndpointWithLiveUi(
              `/api/sessions/${encodeURIComponent(sessionId)}/action?stream=1`,
              {
                kind: payload.kind,
                params: payload.params ?? {},
                approved: true,
                originalQuestion: payload.originalQuestion ?? line,
                depth,
                crisisMode,
                ...modelBodyPatch,
              },
              `exécute ${String(payload.kind ?? 'action')}…`,
            );
          } else if (adv.kind === 'connector_approval') {
            let parsedArgs: Record<string, unknown> | undefined;
            if (typeof payload.argsJson === 'string') {
              try {
                parsedArgs = JSON.parse(payload.argsJson) as Record<string, unknown>;
              } catch {
                parsedArgs = undefined;
              }
            }
            turnRes = await runStreamedEndpointWithLiveUi(
              `/api/sessions/${encodeURIComponent(sessionId)}/connector-call?stream=1`,
              {
                connectorId: payload.connectorId,
                action: payload.action,
                toolName: payload.toolName || undefined,
                method: payload.method || undefined,
                path: payload.path || undefined,
                args: parsedArgs,
                approved: true,
                originalQuestion: payload.originalQuestion ?? line,
                depth,
                crisisMode,
                ...modelBodyPatch,
              },
              `interroge ${String(payload.connectorId ?? 'connecteur')}…`,
            );
          } else if (adv.kind === 'web_search_approval') {
            turnRes = await runStreamedEndpointWithLiveUi(
              `/api/sessions/${encodeURIComponent(sessionId)}/web-search?stream=1`,
              {
                query: payload.query,
                approved: true,
                originalQuestion: payload.originalQuestion ?? line,
                readTopPages: 2,
                depth,
                crisisMode,
                ...modelBodyPatch,
              },
              `recherche Web « ${String(payload.query ?? '').slice(0, 40)} »…`,
            );
          }
        }
        console.log('');
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          console.log(paint('\n  (génération interrompue)\n', CLI_ANSI.amber, useColor));
        } else {
          console.log(
            paint(
              `\n  ✗ ${err instanceof Error ? err.message : String(err)}\n`,
              CLI_ANSI.red,
              useColor,
            ),
          );
        }
      }
    }
  } finally {
    process.off('SIGINT', onSigint);
    rl.close();
  }
}
