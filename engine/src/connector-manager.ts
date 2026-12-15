import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import {
  describeMsGraphTokenState,
  getValidMsGraphAccessToken,
  MsGraphDeviceFlowPollResult,
  MsGraphDeviceFlowStart,
  MsGraphOAuthConfig,
  msGraphSecretKeyForConnector,
  pollMsGraphDeviceLogin,
  startMsGraphDeviceLogin,
} from './ms-graph-auth.js';
import { PolicyGate } from './policy-gate.js';
import { SecretsVault } from './secrets-vault.js';
import { SENSITIVE_ENV_RE } from './security-patterns.js';
import { ConnectorScope, Mode, PolicyError } from './types.js';

export type ConnectorKind = 'rest_api' | 'mcp_http' | 'mcp_stdio';
export type ConnectorAccessLevel = 'read_only' | 'read_write';
export type DiagnosticStatus = 'ok' | 'partial' | 'error' | 'untested';

export interface ConnectorDiagnostic {
  status: DiagnosticStatus;
  checkedAt: string;
  latencyMs: number;
  detail: string;
}

export interface CachedMcpToolSummary {
  name: string;
  description?: string;
  paramNames?: string[];
  tier: 'tier0_readonly' | 'tier2_sensitive';
}

export interface ConnectorConfig {
  id: string;
  name: string;
  kind: ConnectorKind;
  scope: ConnectorScope;
  accessLevel: ConnectorAccessLevel;
  enabled: boolean;
  description?: string;
  // REST API
  baseUrl?: string;
  testPath?: string;
  // MCP Streamable HTTP
  url?: string;
  // MCP Stdio
  command?: string;
  args?: string[];
  /** Garde le processus MCP Stdio vivant entre plusieurs appels (indispensable pour Playwright/Chrome) */
  persistentSession?: boolean;
  /** Variables d'environnement non sensibles pour MCP Stdio */
  env?: Record<string, string>;
  /** Mapping nom de variable env -> nom de clé dans SecretsVault (JAMAIS de valeur brute sur disque) */
  envSecretKeys?: Record<string, string>;
  // Auth (référence UNIQUEMENT un nom de clé dans SecretsVault, jamais la valeur)
  authType?: 'none' | 'bearer' | 'header' | 'oauth2_ms_graph';
  authHeaderName?: string;
  secretKey?: string;
  /** Configuration OAuth2 non secrète (Tenant ID, Client ID, Scopes) pour Microsoft Graph */
  oauthConfig?: MsGraphOAuthConfig;
  lastDiagnostic?: ConnectorDiagnostic;
  /** Catalogue compact des outils MCP découverts via tools/list (Progressive Disclosure) */
  cachedTools?: CachedMcpToolSummary[];
  toolsCachedAt?: string;
}

export interface ConnectorView extends ConnectorConfig {
  hasSecret: boolean;
  secretPreview: string | null;
  effectiveStatus: DiagnosticStatus | 'disabled' | 'blocked_by_mode';
}

export interface CreateConnectorInput {
  id?: string;
  name: string;
  kind: ConnectorKind;
  scope: ConnectorScope;
  accessLevel?: ConnectorAccessLevel;
  enabled?: boolean;
  description?: string;
  baseUrl?: string;
  testPath?: string;
  url?: string;
  command?: string;
  args?: string[];
  persistentSession?: boolean;
  env?: Record<string, string>;
  envSecretKeys?: Record<string, string>;
  authType?: 'none' | 'bearer' | 'header' | 'oauth2_ms_graph';
  authHeaderName?: string;
  secretKey?: string;
  oauthConfig?: MsGraphOAuthConfig;
}

export interface RestExecuteRequest {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Doit être explicitement true après accord utilisateur pour toute écriture (Tier 2). */
  approved?: boolean;
}

export interface RestExecuteResponse {
  status: number;
  ok: boolean;
  latencyMs: number;
  body: unknown;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  tier: 'tier0_readonly' | 'tier2_sensitive';
}

export interface ConnectorActionRequest {
  action: 'mcp_tool' | 'mcp_list_tools' | 'rest';
  toolName?: string;
  args?: Record<string, unknown>;
  method?: RestExecuteRequest['method'];
  path?: string;
  body?: unknown;
  approved?: boolean;
}

export interface ConnectorActionResult {
  connectorId: string;
  connectorName: string;
  action: 'mcp_tool' | 'mcp_list_tools' | 'rest';
  label: string;
  ok: boolean;
  status?: number;
  durationMs: number;
  tier: 'tier0_readonly' | 'tier2_sensitive';
  outputText: string;
  outputPreview: string;
}

const READONLY_MCP_TOOL_PREFIX =
  /^(?:list|get|read|search|find|fetch|describe|query|inspect|lookup|status|health|show|count|check)(?:[_\-.\s]|[A-Z]|$)/;
const READONLY_BROWSER_MCP_TOOLS = new Set<string>([
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_tabs',
  'browser_console_messages',
  'browser_network_requests',
  'browser_wait_for',
  'browser_navigate',
  'browser_navigate_back',
  'take_snapshot',
  'take_screenshot',
  'list_pages',
  'select_page',
  'wait_for',
  'list_console_messages',
  'get_console_message',
  'list_network_requests',
  'get_network_request',
  'navigate_page',
]);
const MUTATING_MCP_TOOL_WORDS =
  /(?:delete|remove|drop|destroy|create|add|insert|update|edit|modify|write|set|put|post|patch|send|publish|deploy|exec|run|trigger|approve|cancel|close|archive|revoke|grant|merge|click|type|fill|upload|press_key|evaluate|select_option|drag)/i;
const SENSITIVE_HOST_ENV_RE = SENSITIVE_ENV_RE;

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

export function classifyMcpToolTier(
  toolName: string,
  annotations?: McpToolAnnotations,
): 'tier0_readonly' | 'tier2_sensitive' {
  const clean = toolName.trim();
  if (!clean) return 'tier2_sensitive';
  // Les outils d'observation/navigation navigateur sûrs restent Tier 0 même si @playwright/mcp
  // laisse `destructiveHint: true` par défaut selon la spec MCP.
  if (READONLY_BROWSER_MCP_TOOLS.has(clean.toLowerCase())) return 'tier0_readonly';
  if (annotations?.destructiveHint === true) return 'tier2_sensitive';
  if (MUTATING_MCP_TOOL_WORDS.test(clean)) return 'tier2_sensitive';
  if (annotations?.readOnlyHint === true) return 'tier0_readonly';
  if (READONLY_MCP_TOOL_PREFIX.test(clean)) return 'tier0_readonly';
  return 'tier2_sensitive';
}

function shouldUsePersistentStdioSession(conn: ConnectorConfig): boolean {
  if (conn.persistentSession === true) return true;
  if (conn.persistentSession === false) return false;
  const cmd = `${conn.command ?? ''} ${(conn.args ?? []).join(' ')}`;
  return /@playwright\/mcp|chrome-devtools-mcp|puppeteer|browser-mcp/i.test(cmd);
}

function resolveStdioBinary(bin: string): string {
  const trimmed = bin.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\')) return trimmed;
  const nodeBinDir = path.dirname(process.execPath);
  const candidate = path.join(nodeBinDir, trimmed);
  try {
    if (fs.existsSync(candidate)) {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    }
  } catch {
    // Fallback au PATH système
  }
  return trimmed;
}

export function expandBrowserProfilePlaceholders(
  tokens: string[],
  stateDir?: string,
): string[] {
  const baseDir = stateDir
    ? path.resolve(stateDir, 'browser-profiles')
    : path.join(os.homedir(), '.bradlepitt', 'browser-profiles');
  return tokens.map((tok) => {
    let out = tok;
    if (out.includes('{{BRAD_BROWSER_PROFILE_PRO}}')) {
      const proDir = path.join(baseDir, 'pro');
      try {
        fs.mkdirSync(proDir, { recursive: true, mode: 0o700 });
      } catch {
        // Non bloquant
      }
      out = out.replace(/\{\{BRAD_BROWSER_PROFILE_PRO\}\}/g, proDir);
    }
    if (out.includes('{{BRAD_BROWSER_PROFILE_PERSO}}')) {
      const persoDir = path.join(baseDir, 'perso');
      try {
        fs.mkdirSync(persoDir, { recursive: true, mode: 0o700 });
      } catch {
        // Non bloquant
      }
      out = out.replace(/\{\{BRAD_BROWSER_PROFILE_PERSO\}\}/g, persoDir);
    }
    return out;
  });
}

function splitCommandLine(command: string, explicitArgs?: string[]): { bin: string; args: string[] } {
  if (Array.isArray(explicitArgs) && explicitArgs.length > 0) {
    return { bin: command.trim(), args: explicitArgs.map(String) };
  }
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command.trim())) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  const [bin = '', ...args] = tokens;
  return { bin, args };
}

function buildSanitizedStdioEnv(
  conn: ConnectorConfig,
  secrets: SecretsVault,
): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_HOST_ENV_RE.test(k)) continue;
    cleanEnv[k] = v;
  }
  const nodeBinDir = path.dirname(process.execPath);
  const existingPath = cleanEnv.PATH ?? '';
  if (!existingPath.split(path.delimiter).includes(nodeBinDir)) {
    cleanEnv.PATH = existingPath ? `${nodeBinDir}${path.delimiter}${existingPath}` : nodeBinDir;
  }
  if (conn.env) {
    for (const [k, v] of Object.entries(conn.env)) {
      cleanEnv[k] = String(v);
    }
  }
  if (conn.envSecretKeys) {
    for (const [envVar, secretKey] of Object.entries(conn.envSecretKeys)) {
      const raw = secrets.getRaw(secretKey);
      if (raw !== undefined) {
        cleanEnv[envVar] = raw;
      }
    }
  }
  if (conn.secretKey && conn.authType && conn.authType !== 'none') {
    const raw = secrets.getRaw(conn.secretKey);
    if (raw !== undefined) {
      cleanEnv[conn.authHeaderName?.trim() || 'MCP_API_KEY'] = raw;
    }
  }
  return cleanEnv;
}

/**
 * Exécute un échange JSON-RPC 2.0 réel sur un serveur MCP Stdio local :
 * spawn sans shell (shell: false), handshake initialize -> notifications/initialized -> method,
 * timeout borné et terminaison propre SIGTERM -> SIGKILL garantie.
 */
async function callMcpStdioRpc(
  conn: ConnectorConfig,
  secrets: SecretsVault,
  method: 'initialize' | 'tools/list' | 'tools/call',
  params: Record<string, unknown>,
  timeoutMs = 10_000,
  stateDir?: string,
): Promise<Record<string, unknown>> {
  if (!conn.command || !conn.command.trim()) {
    throw new Error('command manquante pour ce serveur MCP Stdio.');
  }
  const split = splitCommandLine(conn.command, conn.args);
  const bin = resolveStdioBinary(split.bin);
  const args = expandBrowserProfilePlaceholders(split.args, stateDir);
  if (!bin) {
    throw new Error('Commande MCP Stdio vide.');
  }

  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = spawn(bin, args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildSanitizedStdioEnv(conn, secrets),
    });

    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let sentMain = false;

    const cleanup = () => {
      clearTimeout(timer);
      try {
        if (!child.killed) child.kill('SIGTERM');
        setTimeout(() => {
          try {
            if (!child.killed) child.kill('SIGKILL');
          } catch {
            // Ignore
          }
        }, 400).unref();
      } catch {
        // Ignore
      }
    };

    const finishOk = (payload: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(payload);
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      finishErr(
        new Error(
          `Timeout MCP Stdio (${timeoutMs} ms) sur "${conn.name}"${stderrBuf ? ` — ${stderrBuf.trim().slice(0, 200)}` : ''}.`,
        ),
      );
    }, timeoutMs);

    child.stdin.on('error', () => {
      // Évite tout crash serveur EPIPE si le serveur MCP ferme prématurément
    });
    child.on('error', (err) => {
      finishErr(new Error(`Impossible de lancer "${bin}" : ${err.message}`));
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 2000) stderrBuf += chunk.toString('utf8');
    });

    const MAX_STDOUT_BUF = 4 * 1024 * 1024;
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      if (stdoutBuf.length > MAX_STDOUT_BUF) {
        stdoutBuf = stdoutBuf.slice(-MAX_STDOUT_BUF);
      }
      let nl = stdoutBuf.indexOf('\n');
      while (nl >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        nl = stdoutBuf.indexOf('\n');
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (msg.id === 1) {
            if (method === 'initialize') {
              finishOk(msg);
              return;
            }
            if (!sentMain) {
              sentMain = true;
              child.stdin.write(
                `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`,
              );
              child.stdin.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: 2, method, params })}\n`,
              );
            }
          } else if (msg.id === 2) {
            finishOk(msg);
            return;
          }
        } catch {
          // Ignore les éventuelles lignes de logs non-JSON sur stdout
        }
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        finishErr(
          new Error(
            `Serveur MCP Stdio "${conn.name}" fermé prématurément (exit ${code ?? '?'})${stderrBuf ? ` : ${stderrBuf.trim().slice(0, 220)}` : ''}.`,
          ),
        );
      }
    });

    // Démarre le handshake MCP initialize
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'bradlepitt', version: '0.1.0' },
        },
      })}\n`,
    );
  });
}

const PERSISTENT_STDIO_IDLE_MS = 10 * 60 * 1000;

/**
 * Session MCP Stdio persistante : maintient le serveur (ex. Playwright MCP / Chrome)
 * ouvert entre `initialize`, `tools/list` et `tools/call` successifs afin de conserver
 * la fenêtre navigateur et la session SSO actives, puis ferme proprement après inactivité.
 */
class PersistentMcpStdioSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private initialized = false;
  private nextId = 1;
  private stdoutBuf = '';
  private stderrBuf = '';
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending = new Map<
    number,
    {
      resolve: (msg: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(
    private readonly conn: ConnectorConfig,
    private readonly secrets: SecretsVault,
    private readonly stateDir?: string,
  ) {}

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.close();
    }, PERSISTENT_STDIO_IDLE_MS);
    this.idleTimer.unref();
  }

  private ensureSpawned(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    if (!this.conn.command || !this.conn.command.trim()) {
      throw new Error('command manquante pour ce serveur MCP Stdio.');
    }
    const split = splitCommandLine(this.conn.command, this.conn.args);
    const bin = resolveStdioBinary(split.bin);
    const args = expandBrowserProfilePlaceholders(split.args, this.stateDir);
    if (!bin) throw new Error('Commande MCP Stdio vide.');

    this.stdoutBuf = '';
    this.stderrBuf = '';
    this.initialized = false;

    const child = spawn(bin, args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildSanitizedStdioEnv(this.conn, this.secrets),
    });
    this.child = child;

    child.stdin.on('error', () => {
      // Évite tout crash serveur EPIPE sur session MCP persistante
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (this.stderrBuf.length < 3000) this.stderrBuf += chunk.toString('utf8');
    });

    const MAX_STDOUT_BUF = 4 * 1024 * 1024;
    child.stdout.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf8');
      if (this.stdoutBuf.length > MAX_STDOUT_BUF) {
        this.stdoutBuf = this.stdoutBuf.slice(-MAX_STDOUT_BUF);
      }
      let nl = this.stdoutBuf.indexOf('\n');
      while (nl >= 0) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        nl = this.stdoutBuf.indexOf('\n');
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          const id = typeof msg.id === 'number' ? msg.id : null;
          if (id !== null && this.pending.has(id)) {
            const req = this.pending.get(id)!;
            this.pending.delete(id);
            clearTimeout(req.timer);
            req.resolve(msg);
          }
        } catch {
          // Ignore lignes de logs non-JSON sur stdout
        }
      }
    });

    const failAll = (reason: string) => {
      this.child = null;
      this.initialized = false;
      for (const [id, req] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(req.timer);
        req.reject(new Error(reason));
      }
    };

    child.on('error', (err) => {
      failAll(`Impossible de lancer "${bin}" : ${err.message}`);
    });
    child.on('close', (code) => {
      failAll(
        `Serveur MCP Stdio "${this.conn.name}" fermé (exit ${code ?? '?'})${this.stderrBuf ? ` : ${this.stderrBuf.trim().slice(0, 220)}` : ''}.`,
      );
    });

    return child;
  }

  private sendRaw(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const child = this.ensureSpawned();
    const id = this.nextId++;
    this.touchIdle();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Timeout MCP Stdio (${timeoutMs} ms) sur "${this.conn.name}" (${method})${this.stderrBuf ? ` — ${this.stderrBuf.trim().slice(0, 200)}` : ''}.`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  private initInFlight: Promise<Record<string, unknown>> | null = null;

  async request(
    method: 'initialize' | 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    if (!this.initialized) {
      if (!this.initInFlight) {
        const initTimeout = Math.max(timeoutMs, 25_000);
        this.initInFlight = this.sendRaw(
          'initialize',
          {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'bradlepitt', version: '0.1.0' },
          },
          initTimeout,
        )
          .then((initRes) => {
            try {
              this.child?.stdin.write(
                `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`,
              );
            } catch {
              // Ignore EPIPE
            }
            this.initialized = true;
            return initRes;
          })
          .finally(() => {
            this.initInFlight = null;
          });
      }
      const initRes = await this.initInFlight;
      if (method === 'initialize') {
        return initRes;
      }
    } else if (method === 'initialize') {
      return { jsonrpc: '2.0', result: { reused: true } };
    }
    return this.sendRaw(method, params, timeoutMs);
  }

  close(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.initialized = false;
    if (child && !child.killed) {
      try {
        child.kill('SIGTERM');
        setTimeout(() => {
          try {
            if (!child.killed) child.kill('SIGKILL');
          } catch {
            // Ignore
          }
        }, 400).unref();
      } catch {
        // Ignore
      }
    }
  }
}

async function parseMcpRpcResponse(res: Response): Promise<Record<string, unknown>> {
  const ct = (res.headers.get('content-type') ?? '').toLowerCase();
  const raw = await res.text();
  if (ct.includes('text/event-stream')) {
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (payload && payload !== '[DONE]') {
          try {
            return JSON.parse(payload) as Record<string, unknown>;
          } catch {
            // Continue searching
          }
        }
      }
    }
    return { raw };
  }
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { raw };
  }
}

/**
 * ConnectorManager gère le registre visuel des connecteurs MCP & API REST :
 * - Strictement contrôlé par PolicyGate (scope PRO / PERSO / COMMUN)
 * - Secrets lus exclusivement depuis SecretsVault côté backend (jamais exposés au LLM)
 * - Tests lecture seule non destructifs + enforcement Tier 2 sur les écritures
 */
export class ConnectorManager {
  private readonly policyGate: PolicyGate;
  private readonly secrets: SecretsVault;
  private readonly stateDir?: string;
  private readonly filePath?: string;
  private readonly connectors = new Map<string, ConnectorConfig>();
  private readonly stdioSessions = new Map<string, PersistentMcpStdioSession>();

  constructor(policyGate: PolicyGate, secrets: SecretsVault, stateDir?: string) {
    this.policyGate = policyGate;
    this.secrets = secrets;
    if (stateDir) {
      this.stateDir = path.resolve(stateDir);
      this.filePath = path.join(this.stateDir, 'connectors.json');
      this.load();
    }
  }

  private closeStdioSession(id: string): void {
    const sess = this.stdioSessions.get(id);
    if (sess) {
      sess.close();
      this.stdioSessions.delete(id);
    }
  }

  dispose(): void {
    for (const id of Array.from(this.stdioSessions.keys())) {
      this.closeStdioSession(id);
    }
  }

  private invokeMcpStdio(
    conn: ConnectorConfig,
    method: 'initialize' | 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const isNpxLike = /^\s*(?:npx|uvx)\b/i.test(conn.command ?? '');
    const effectiveTimeout = isNpxLike ? Math.max(timeoutMs, 25_000) : timeoutMs;
    if (shouldUsePersistentStdioSession(conn)) {
      let sess = this.stdioSessions.get(conn.id);
      if (!sess) {
        sess = new PersistentMcpStdioSession(conn, this.secrets, this.stateDir);
        this.stdioSessions.set(conn.id, sess);
      }
      return sess.request(method, params, effectiveTimeout);
    }
    return callMcpStdioRpc(conn, this.secrets, method, params, effectiveTimeout, this.stateDir);
  }

  private toView(c: ConnectorConfig, activeMode?: Mode): ConnectorView {
    let secretMeta: { hasSecret: boolean; maskedPreview: string | null };
    if (c.authType === 'oauth2_ms_graph') {
      const msState = describeMsGraphTokenState(
        this.secrets.getRaw(msGraphSecretKeyForConnector(c.id)),
      );
      secretMeta = {
        hasSecret: msState.connected,
        maskedPreview: msState.label,
      };
    } else {
      secretMeta = c.secretKey
        ? this.secrets.getMetadata(c.secretKey)
        : { hasSecret: false, maskedPreview: null };
    }

    let effectiveStatus: ConnectorView['effectiveStatus'] =
      c.lastDiagnostic?.status ?? 'untested';

    if (!c.enabled) {
      effectiveStatus = 'disabled';
    } else if (activeMode) {
      try {
        this.policyGate.assertConnectorScopeAllowed(activeMode, c.scope);
      } catch {
        effectiveStatus = 'blocked_by_mode';
      }
    }

    return {
      ...c,
      hasSecret: secretMeta.hasSecret,
      secretPreview: secretMeta.maskedPreview,
      effectiveStatus,
    };
  }

  list(activeMode?: Mode): ConnectorView[] {
    return Array.from(this.connectors.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => this.toView(c, activeMode));
  }

  get(id: string): ConnectorConfig | undefined {
    return this.connectors.get(id);
  }

  upsert(input: CreateConnectorInput): ConnectorView {
    const id =
      input.id?.trim() ||
      `${input.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'conn'}-${crypto.randomUUID().slice(0, 6)}`;

    const existing = this.connectors.get(id);
    const record: ConnectorConfig = {
      id,
      name: input.name.trim(),
      kind: input.kind,
      scope: input.scope,
      accessLevel: input.accessLevel ?? existing?.accessLevel ?? 'read_only',
      enabled: input.enabled ?? existing?.enabled ?? true,
      description: input.description ?? existing?.description,
      baseUrl: input.baseUrl?.trim(),
      testPath: input.testPath?.trim() || '/',
      url: input.url?.trim(),
      command: input.command?.trim(),
      args: input.args ?? existing?.args,
      persistentSession: input.persistentSession ?? existing?.persistentSession,
      env: input.env ?? existing?.env,
      envSecretKeys: input.envSecretKeys ?? existing?.envSecretKeys,
      authType: input.authType ?? existing?.authType ?? 'none',
      authHeaderName: input.authHeaderName?.trim(),
      oauthConfig: input.oauthConfig ?? existing?.oauthConfig,
      secretKey:
        (input.authType ?? existing?.authType) === 'oauth2_ms_graph'
          ? msGraphSecretKeyForConnector(id)
          : input.secretKey?.trim() ||
            existing?.secretKey ||
            (input.authType && input.authType !== 'none' ? `connector:${id}` : undefined),
      lastDiagnostic: existing?.lastDiagnostic,
      cachedTools: existing?.cachedTools,
      toolsCachedAt: existing?.toolsCachedAt,
    };

    this.closeStdioSession(id);
    this.connectors.set(id, record);
    this.persist();
    return this.toView(record);
  }

  setEnabled(id: string, enabled: boolean, activeMode?: Mode): ConnectorView {
    const conn = this.connectors.get(id);
    if (!conn) {
      throw new Error(`Connecteur inconnu : "${id}".`);
    }
    conn.enabled = enabled;
    if (!enabled) {
      this.closeStdioSession(id);
    }
    this.persist();
    return this.toView(conn, activeMode);
  }

  remove(id: string): boolean {
    const conn = this.connectors.get(id);
    if (!conn) return false;
    this.closeStdioSession(id);
    if (conn.secretKey && conn.secretKey.startsWith(`connector:${id}`)) {
      this.secrets.delete(conn.secretKey);
    }
    if (conn.envSecretKeys) {
      for (const secretKey of Object.values(conn.envSecretKeys)) {
        if (secretKey.startsWith(`connector:${id}:`)) {
          this.secrets.delete(secretKey);
        }
      }
    }
    this.connectors.delete(id);
    this.persist();
    return true;
  }

  /**
   * Importe un fichier mcp.json au format standard Claude Desktop / Cursor / Windsurf :
   * { "mcpServers": { "name": { "command": "...", "args": [...], "env": {...} } | { "url": "..." } } }
   * Les variables d'environnement sensibles sont automatiquement déposées dans SecretsVault (chmod 0600)
   * et remplacées par des références `envSecretKeys` (zéro secret brut dans connectors.json).
   */
  importMcpJson(
    rawConfig: unknown,
    options: { scope: ConnectorScope; accessLevel?: ConnectorAccessLevel },
  ): { imported: ConnectorView[]; skipped: string[] } {
    const root =
      rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)
        ? (rawConfig as Record<string, unknown>)
        : null;
    const serversObj =
      root?.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
        ? (root.mcpServers as Record<string, unknown>)
        : root;
    if (!serversObj) {
      throw new Error('Format mcp.json invalide : objet "mcpServers" attendu.');
    }

    const imported: ConnectorView[] = [];
    const skipped: string[] = [];

    for (const [serverName, rawEntry] of Object.entries(serversObj)) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        skipped.push(serverName);
        continue;
      }
      const entry = rawEntry as Record<string, unknown>;
      const slug =
        serverName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'mcp';
      const connId = `mcp-${slug}`;

      if (typeof entry.url === 'string' && entry.url.trim()) {
        const view = this.upsert({
          id: connId,
          name: serverName,
          kind: 'mcp_http',
          scope: options.scope,
          accessLevel: options.accessLevel ?? 'read_only',
          url: entry.url.trim(),
          authType: 'none',
        });
        imported.push(view);
        continue;
      }

      if (typeof entry.command === 'string' && entry.command.trim()) {
        const args = Array.isArray(entry.args) ? entry.args.map(String) : undefined;
        const env: Record<string, string> = {};
        const envSecretKeys: Record<string, string> = {};

        if (entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
          for (const [envKey, envVal] of Object.entries(entry.env as Record<string, unknown>)) {
            const valStr = String(envVal ?? '');
            if (!valStr) continue;
            if (SENSITIVE_HOST_ENV_RE.test(envKey)) {
              const vaultKey = `connector:${connId}:env:${envKey}`;
              this.secrets.set(vaultKey, valStr);
              envSecretKeys[envKey] = vaultKey;
            } else {
              env[envKey] = valStr;
            }
          }
        }

        const view = this.upsert({
          id: connId,
          name: serverName,
          kind: 'mcp_stdio',
          scope: options.scope,
          accessLevel: options.accessLevel ?? 'read_only',
          command: entry.command.trim(),
          args,
          env: Object.keys(env).length > 0 ? env : undefined,
          envSecretKeys: Object.keys(envSecretKeys).length > 0 ? envSecretKeys : undefined,
          authType: 'none',
        });
        imported.push(view);
        continue;
      }

      skipped.push(serverName);
    }

    return { imported, skipped };
  }

  private async resolveAuthHeaders(
    conn: ConnectorConfig,
    fetchImpl?: typeof fetch,
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {};
    if (!conn.authType || conn.authType === 'none') {
      return headers;
    }
    if (conn.authType === 'oauth2_ms_graph') {
      if (!conn.oauthConfig) {
        throw new Error(
          `Configuration OAuth2 Microsoft Graph manquante sur "${conn.name}" (Tenant ID + Client ID requis).`,
        );
      }
      const token = await getValidMsGraphAccessToken({
        connectorId: conn.id,
        config: conn.oauthConfig,
        accessLevel: conn.accessLevel,
        secrets: this.secrets,
        fetchImpl,
      });
      headers['authorization'] = `Bearer ${token}`;
      return headers;
    }
    const secret = conn.secretKey ? this.secrets.getRaw(conn.secretKey) : undefined;
    if (!secret) {
      throw new Error(
        `Clé/token manquant dans le coffre sécurisé ("${conn.secretKey ?? conn.id}"). Saisissez-la dans l'onglet Connecteurs (jamais dans le chat).`,
      );
    }
    if (conn.authType === 'bearer') {
      headers['authorization'] = `Bearer ${secret}`;
    } else if (conn.authType === 'header') {
      headers[conn.authHeaderName || 'x-api-key'] = secret;
    }
    return headers;
  }

  /**
   * Démarre un flux OAuth2 Device Code Microsoft 365 / Entra ID sur un connecteur (vérifié par PolicyGate).
   */
  async startMsGraphLogin(
    id: string,
    activeMode: Mode,
    fetchImpl?: typeof fetch,
  ): Promise<MsGraphDeviceFlowStart> {
    const conn = this.connectors.get(id);
    if (!conn) throw new Error(`Connecteur inconnu : "${id}".`);
    this.policyGate.assertConnectorScopeAllowed(activeMode, conn.scope);
    if (conn.authType !== 'oauth2_ms_graph' || !conn.oauthConfig) {
      throw new Error(`Le connecteur "${conn.name}" n'est pas configuré en OAuth2 Microsoft Graph.`);
    }
    return startMsGraphDeviceLogin({
      connectorId: conn.id,
      config: conn.oauthConfig,
      accessLevel: conn.accessLevel,
      fetchImpl,
    });
  }

  /**
   * Interroge la finalisation du flux Device Code Microsoft 365 et stocke les tokens dans SecretsVault (chmod 0600).
   */
  async pollMsGraphLogin(
    id: string,
    activeMode: Mode,
    flowId: string,
    fetchImpl?: typeof fetch,
  ): Promise<MsGraphDeviceFlowPollResult> {
    const conn = this.connectors.get(id);
    if (!conn) throw new Error(`Connecteur inconnu : "${id}".`);
    this.policyGate.assertConnectorScopeAllowed(activeMode, conn.scope);
    return pollMsGraphDeviceLogin({
      flowId,
      connectorId: conn.id,
      secrets: this.secrets,
      fetchImpl,
    });
  }

  /**
   * Déconnecte un compte Microsoft 365 en supprimant le bundle OAuth2 du coffre sécurisé.
   */
  disconnectMsGraph(id: string, activeMode: Mode): ConnectorView {
    const conn = this.connectors.get(id);
    if (!conn) throw new Error(`Connecteur inconnu : "${id}".`);
    this.policyGate.assertConnectorScopeAllowed(activeMode, conn.scope);
    this.secrets.delete(msGraphSecretKeyForConnector(conn.id));
    conn.lastDiagnostic = {
      status: 'untested',
      checkedAt: new Date().toISOString(),
      latencyMs: 0,
      detail: 'Compte Microsoft 365 déconnecté.',
    };
    this.persist();
    return this.toView(conn, activeMode);
  }

  /**
   * Diagnostic lecture seule non destructif d'un connecteur, soumis au PolicyGate du mode actif.
   */
  async testConnector(id: string, activeMode: Mode): Promise<ConnectorView> {
    const conn = this.connectors.get(id);
    if (!conn) {
      throw new Error(`Connecteur inconnu : "${id}".`);
    }

    // Garde-fou dur : impossible de tester un connecteur PRO depuis une session PERSO (et inversement)
    this.policyGate.assertConnectorScopeAllowed(activeMode, conn.scope);

    const t0 = Date.now();
    let diag: ConnectorDiagnostic;

    try {
      if (conn.kind === 'rest_api') {
        if (!conn.baseUrl) {
          throw new Error('baseUrl manquante pour ce connecteur REST.');
        }
        const headers = await this.resolveAuthHeaders(conn);
        const fullUrl = `${conn.baseUrl.replace(/\/$/, '')}/${(conn.testPath || '').replace(/^\//, '')}`;
        const res = await fetch(fullUrl, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(5000),
        });
        diag = {
          status: res.ok ? 'ok' : res.status === 401 || res.status === 403 ? 'error' : 'partial',
          checkedAt: new Date().toISOString(),
          latencyMs: Date.now() - t0,
          detail: `GET ${conn.testPath || '/'} -> HTTP ${res.status}`,
        };
      } else if (conn.kind === 'mcp_http') {
        if (!conn.url) {
          throw new Error('url manquante pour ce serveur MCP Streamable HTTP.');
        }
        const headers = {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(await this.resolveAuthHeaders(conn)),
        };
        const res = await fetch(conn.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'bradlepitt-diagnostic', version: '0.1.0' },
            },
          }),
          signal: AbortSignal.timeout(5000),
        });
        let toolsHint = '';
        if (res.ok) {
          try {
            const discovered = await this.listMcpTools(conn.id, activeMode);
            if (discovered.length > 0) {
              toolsHint = ` · ${discovered.length} outil(s) MCP découverts`;
            }
          } catch {
            // Certains serveurs MCP n'exposent pas tools/list avant session init complète : non bloquant
          }
        }
        diag = {
          status: res.ok ? 'ok' : 'error',
          checkedAt: new Date().toISOString(),
          latencyMs: Date.now() - t0,
          detail: `MCP initialize -> HTTP ${res.status}${toolsHint}`,
        };
      } else {
        // mcp_stdio : handshake JSON-RPC 2.0 réel + découverte tools/list
        if (!conn.command) {
          throw new Error('command manquante pour ce serveur MCP Stdio.');
        }
        const hasMissingSecret =
          conn.authType && conn.authType !== 'none' && conn.secretKey
            ? !this.secrets.has(conn.secretKey)
            : false;

        if (hasMissingSecret) {
          diag = {
            status: 'partial',
            checkedAt: new Date().toISOString(),
            latencyMs: Date.now() - t0,
            detail: `Commande "${conn.command}" déclarée, mais secret "${conn.secretKey}" absent du coffre.`,
          };
        } else {
          await this.invokeMcpStdio(conn, 'initialize', {}, 6_000);
          let toolsHint = '';
          try {
            const discovered = await this.listMcpTools(conn.id, activeMode);
            if (discovered.length > 0) {
              toolsHint = ` · ${discovered.length} outil(s) MCP découverts`;
            }
          } catch {
            // Serveur initialisé sans tools/list : non bloquant
          }
          diag = {
            status: 'ok',
            checkedAt: new Date().toISOString(),
            latencyMs: Date.now() - t0,
            detail: `MCP Stdio initialize OK (${conn.command})${toolsHint}`,
          };
        }
      }
    } catch (err) {
      diag = {
        status: 'error',
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - t0,
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    conn.lastDiagnostic = diag;
    this.persist();
    return this.toView(conn, activeMode);
  }

  /**
   * Exécute un appel REST API via un connecteur configuré avec double garde-fou :
   * 1) PolicyGate (scope PRO/PERSO)
   * 2) Access level + Tier 2 approval pour toute écriture (POST/PUT/PATCH/DELETE)
   */
  async executeRestCall(
    id: string,
    activeMode: Mode,
    req: RestExecuteRequest,
  ): Promise<RestExecuteResponse> {
    const conn = this.connectors.get(id);
    if (!conn) {
      throw new Error(`Connecteur inconnu : "${id}".`);
    }
    if (!conn.enabled) {
      throw new Error(`Connecteur "${conn.name}" désactivé.`);
    }
    if (conn.kind !== 'rest_api' || !conn.baseUrl) {
      throw new Error(`Le connecteur "${conn.name}" n'est pas une API REST exécutable.`);
    }

    // 1. Étanchéité PRO / PERSO en dur
    this.policyGate.assertConnectorScopeAllowed(activeMode, conn.scope);

    // 2. Garde-fou lecture seule / validation Tier 2 sur toute mutation
    const isWrite = req.method !== 'GET' && req.method !== 'HEAD';
    if (isWrite) {
      if (conn.accessLevel === 'read_only') {
        throw new PolicyError(
          'POLICY_TIER2_APPROVAL_REQUIRED',
          `Connecteur "${conn.name}" configuré en lecture seule : requête ${req.method} interdite.`,
          { connectorId: id, method: req.method, accessLevel: conn.accessLevel },
        );
      }
      if (!req.approved) {
        throw new PolicyError(
          'POLICY_TIER2_APPROVAL_REQUIRED',
          `Validation explicite (Tier 2) requise avant d'exécuter ${req.method} ${req.path} sur "${conn.name}".`,
          { connectorId: id, method: req.method, path: req.path },
        );
      }
    }

    const headers: Record<string, string> = {
      ...(await this.resolveAuthHeaders(conn)),
      ...(req.headers ?? {}),
    };
    if (req.body !== undefined && !headers['content-type']) {
      headers['content-type'] = 'application/json';
    }

    const fullUrl = `${conn.baseUrl.replace(/\/$/, '')}/${req.path.replace(/^\//, '')}`;
    const t0 = Date.now();
    const res = await fetch(fullUrl, {
      method: req.method,
      headers,
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });

    const contentType = res.headers.get('content-type') ?? '';
    const parsedBody = contentType.includes('application/json')
      ? await res.json()
      : await res.text();

    return {
      status: res.status,
      ok: res.ok,
      latencyMs: Date.now() - t0,
      body: parsedBody,
    };
  }

  /**
   * Découvre les outils exposés par un connecteur MCP (Streamable HTTP OU Stdio) (`tools/list`)
   * en appliquant PolicyGate PRO/PERSO et les annotations MCP (readOnlyHint / destructiveHint).
   */
  async listMcpTools(id: string, activeMode: Mode): Promise<McpToolDescriptor[]> {
    const conn = this.connectors.get(id);
    if (!conn) throw new Error(`Connecteur inconnu : "${id}".`);
    if (!conn.enabled) throw new Error(`Connecteur "${conn.name}" désactivé.`);
    if (conn.kind !== 'mcp_http' && conn.kind !== 'mcp_stdio') {
      throw new Error(`Le connecteur "${conn.name}" n'est pas un serveur MCP.`);
    }
    this.policyGate.assertConnectorScopeAllowed(activeMode, conn.scope);

    let rpc: Record<string, unknown>;
    if (conn.kind === 'mcp_stdio') {
      rpc = await this.invokeMcpStdio(conn, 'tools/list', {}, 10_000);
    } else {
      if (!conn.url) {
        throw new Error(`Le connecteur "${conn.name}" n'a pas d'URL MCP HTTP.`);
      }
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(await this.resolveAuthHeaders(conn)),
      };
      const res = await fetch(conn.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'tools/list',
          params: {},
        }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        throw new Error(`MCP tools/list HTTP ${res.status}`);
      }
      rpc = await parseMcpRpcResponse(res);
    }

    const result = rpc.result as { tools?: Array<Record<string, unknown>> } | undefined;
    const rawTools = Array.isArray(result?.tools) ? result.tools : [];
    const descriptors: McpToolDescriptor[] = rawTools
      .filter((t) => typeof t?.name === 'string')
      .map((t) => {
        const annotations =
          t.annotations && typeof t.annotations === 'object'
            ? (t.annotations as McpToolAnnotations)
            : undefined;
        return {
          name: String(t.name),
          description: typeof t.description === 'string' ? t.description.slice(0, 240) : undefined,
          inputSchema:
            t.inputSchema && typeof t.inputSchema === 'object'
              ? (t.inputSchema as Record<string, unknown>)
              : undefined,
          tier: classifyMcpToolTier(String(t.name), annotations),
        };
      });

    // Met en cache un résumé compact (Progressive Disclosure) pour injection fiable dans le prompt Brad
    conn.cachedTools = descriptors.slice(0, 30).map((d) => {
      const props =
        d.inputSchema && typeof d.inputSchema.properties === 'object' && d.inputSchema.properties
          ? Object.keys(d.inputSchema.properties as Record<string, unknown>).slice(0, 6)
          : undefined;
      return {
        name: d.name,
        description: d.description?.slice(0, 110),
        paramNames: props && props.length > 0 ? props : undefined,
        tier: d.tier,
      };
    });
    conn.toolsCachedAt = new Date().toISOString();
    this.persist();

    return descriptors;
  }

  /**
   * Exécute un outil MCP (Streamable HTTP OU Stdio) (`tools/call`) avec double garde-fou :
   * 1) PolicyGate (PRO vs PERSO)
   * 2) Classification Tier 0 lecture seule vs Tier 2 validation explicite + annotations MCP + accessLevel
   */
  async callMcpTool(
    id: string,
    activeMode: Mode,
    input: { toolName: string; args?: Record<string, unknown>; approved?: boolean },
  ): Promise<{ ok: boolean; status: number; latencyMs: number; result: unknown; tier: 'tier0_readonly' | 'tier2_sensitive' }> {
    const conn = this.connectors.get(id);
    if (!conn) throw new Error(`Connecteur inconnu : "${id}".`);
    if (!conn.enabled) throw new Error(`Connecteur "${conn.name}" désactivé.`);
    if (conn.kind !== 'mcp_http' && conn.kind !== 'mcp_stdio') {
      throw new Error(`Le connecteur "${conn.name}" n'est pas un serveur MCP exécutable.`);
    }

    this.policyGate.assertConnectorScopeAllowed(activeMode, conn.scope);

    // Utilise le tier découvert (incluant les annotations MCP readOnlyHint/destructiveHint) s'il est en cache,
    // tout en appliquant toujours la règle Tier 0 des outils navigateur sûrs (sauf fermeture d'onglet).
    const cachedTool = conn.cachedTools?.find((t) => t.name === input.toolName);
    const isBrowserTabClose =
      input.toolName.trim().toLowerCase() === 'browser_tabs' &&
      String(input.args?.action ?? '').toLowerCase() === 'close';
    const tier: 'tier0_readonly' | 'tier2_sensitive' = isBrowserTabClose
      ? 'tier2_sensitive'
      : READONLY_BROWSER_MCP_TOOLS.has(input.toolName.trim().toLowerCase())
        ? 'tier0_readonly'
        : cachedTool?.tier ?? classifyMcpToolTier(input.toolName);
    if (tier !== 'tier0_readonly') {
      if (conn.accessLevel === 'read_only') {
        throw new PolicyError(
          'POLICY_TIER2_APPROVAL_REQUIRED',
          `Connecteur "${conn.name}" en lecture seule : l'outil "${input.toolName}" (potentiellement modifiant) est interdit.`,
          { connectorId: id, toolName: input.toolName, accessLevel: conn.accessLevel },
        );
      }
      if (!input.approved) {
        throw new PolicyError(
          'POLICY_TIER2_APPROVAL_REQUIRED',
          `Validation explicite (Tier 2) requise avant d'invoquer l'outil MCP "${input.toolName}" sur "${conn.name}".`,
          { connectorId: id, toolName: input.toolName },
        );
      }
    }

    const t0 = Date.now();
    if (conn.kind === 'mcp_stdio') {
      const rpc = await this.invokeMcpStdio(
        conn,
        'tools/call',
        { name: input.toolName, arguments: input.args ?? {} },
        15_000,
      );
      const rpcErr = rpc.error as { message?: string } | undefined;
      return {
        ok: !rpcErr,
        status: rpcErr ? 500 : 200,
        latencyMs: Date.now() - t0,
        result: rpcErr ? rpcErr.message ?? rpc : rpc.result ?? rpc,
        tier,
      };
    }

    if (!conn.url) {
      throw new Error(`Le connecteur "${conn.name}" n'a pas d'URL MCP HTTP.`);
    }
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(await this.resolveAuthHeaders(conn)),
    };
    const res = await fetch(conn.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: {
          name: input.toolName,
          arguments: input.args ?? {},
        },
      }),
      signal: AbortSignal.timeout(12_000),
    });

    const rpc = await parseMcpRpcResponse(res);
    const rpcErr = rpc.error as { message?: string } | undefined;
    if (!res.ok || rpcErr) {
      return {
        ok: false,
        status: res.status,
        latencyMs: Date.now() - t0,
        result: rpcErr?.message ?? rpc,
        tier,
      };
    }
    return {
      ok: true,
      status: res.status,
      latencyMs: Date.now() - t0,
      result: rpc.result ?? rpc,
      tier,
    };
  }

  /**
   * Point d'entrée unifié « Glass-Box » pour Brad dans le chat (MCP HTTP ou REST API).
   */
  async executeConnectorAction(
    id: string,
    activeMode: Mode,
    req: ConnectorActionRequest,
  ): Promise<ConnectorActionResult> {
    const conn = this.connectors.get(id);
    if (!conn) throw new Error(`Connecteur inconnu : "${id}".`);

    const t0 = Date.now();
    if (req.action === 'mcp_list_tools') {
      const tools = await this.listMcpTools(id, activeMode);
      const outputText = JSON.stringify(tools, null, 2);
      return {
        connectorId: conn.id,
        connectorName: conn.name,
        action: 'mcp_list_tools',
        label: `tools/list (${tools.length} outil(s))`,
        ok: true,
        status: 200,
        durationMs: Date.now() - t0,
        tier: 'tier0_readonly',
        outputText,
        outputPreview: outputText.slice(0, 2400),
      };
    }

    if (req.action === 'mcp_tool') {
      const toolName = (req.toolName ?? '').trim();
      if (!toolName) throw new Error('toolName requis pour un appel MCP.');
      const res = await this.callMcpTool(id, activeMode, {
        toolName,
        args: req.args,
        approved: req.approved,
      });
      const outputText =
        typeof res.result === 'string' ? res.result : JSON.stringify(res.result, null, 2);
      return {
        connectorId: conn.id,
        connectorName: conn.name,
        action: 'mcp_tool',
        label: `mcp:${toolName}`,
        ok: res.ok,
        status: res.status,
        durationMs: res.latencyMs,
        tier: res.tier,
        outputText,
        outputPreview: outputText.slice(0, 2400),
      };
    }

    const method = (req.method ?? 'GET').toUpperCase() as RestExecuteRequest['method'];
    const reqPath = req.path ?? '/';
    const restRes = await this.executeRestCall(id, activeMode, {
      method,
      path: reqPath,
      body: req.body,
      approved: req.approved,
    });
    const outputText =
      typeof restRes.body === 'string'
        ? restRes.body
        : JSON.stringify(restRes.body, null, 2);
    const tier: 'tier0_readonly' | 'tier2_sensitive' =
      method === 'GET' || method === 'HEAD' ? 'tier0_readonly' : 'tier2_sensitive';
    return {
      connectorId: conn.id,
      connectorName: conn.name,
      action: 'rest',
      label: `${method} ${reqPath}`,
      ok: restRes.ok,
      status: restRes.status,
      durationMs: restRes.latencyMs,
      tier,
      outputText,
      outputPreview: outputText.slice(0, 2400),
    };
  }

  reload(): void {
    this.connectors.clear();
    try {
      this.load();
    } catch {
      // Ignore si fichier absent/corrompu
    }
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    const raw = fs.readFileSync(this.filePath, 'utf8');
    const items = JSON.parse(raw) as ConnectorConfig[];
    for (const item of items) {
      this.connectors.set(item.id, item);
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    atomicWriteJsonSync(this.filePath, Array.from(this.connectors.values()));
  }
}
