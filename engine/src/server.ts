import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DlpBlockedError } from './dlp-shield.js';
import { BradOrchestrator } from './orchestrator.js';
import { handleChatRoutes } from './routes/chat.js';
import { handleConnectorsSecretsRoutes } from './routes/connectors-secrets.js';
import { handleFoldersMemoryRoutes } from './routes/folders-memory.js';
import {
  InvalidJsonBodyError,
  PayloadTooLargeError,
  RouteContext,
  RouteHandler,
  sendJson,
  serveStaticFile,
} from './routes/http-utils.js';
import { handleMeetingsRoutes } from './routes/meetings.js';
import { handleSessionsRoutes } from './routes/sessions.js';
import { handleSystemOllamaRoutes } from './routes/system-ollama.js';
import { TeamStreamEvent } from './team-dispatcher.js';
import { PolicyError } from './types.js';
import { BudgetSoftStopError } from './usage-tracker.js';
import { ensureLocalAuthToken, resolveBradPaths } from './user-config.js';

const HOST = '127.0.0.1';
const DEFAULT_PORT = Number(process.env.BRAD_PORT ?? 4317);

export interface ServerOptions {
  uiRoot?: string;
  /** Jeton local optionnel : lorsqu'il est défini, toutes les routes /api/* exigent ce jeton. */
  authToken?: string;
}

function constantTimeTokenEquals(expected: string, candidate: string | undefined): boolean {
  if (!candidate) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractRequestAuthToken(
  req: http.IncomingMessage,
  pathname: string,
  url: URL,
): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const m = authHeader.match(/^Bearer\s+(.+)$/i);
    if (m?.[1]) return m[1].trim();
  }
  const bradHeader = req.headers['x-brad-token'];
  if (typeof bradHeader === 'string' && bradHeader.trim()) {
    return bradHeader.trim();
  }
  // EventSource navigateur ne permet pas d'en-tête custom : ?token= autorisé uniquement sur GET /api/events
  if ((req.method ?? 'GET') === 'GET' && pathname === '/api/events') {
    const qTok = url.searchParams.get('token')?.trim();
    if (qTok) return qTok;
  }
  return undefined;
}

const DOMAIN_ROUTERS: RouteHandler[] = [
  handleSystemOllamaRoutes,
  handleConnectorsSecretsRoutes,
  handleFoldersMemoryRoutes,
  handleMeetingsRoutes,
  handleSessionsRoutes,
  handleChatRoutes,
];

const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isAllowedLocalHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    if (endBracket < 0) return false;
    return ALLOWED_HOSTNAMES.has(trimmed.slice(0, endBracket + 1));
  }
  const hostname = trimmed.split(':')[0];
  return ALLOWED_HOSTNAMES.has(hostname);
}

function isAllowedOriginHeader(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // Requêtes CLI / Node fetch sans Origin
  const low = originHeader.trim().toLowerCase();
  if (!low || low === 'null') return false;
  if (low.startsWith('vscode-webview://')) return true;
  try {
    const u = new URL(low);
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      ALLOWED_HOSTNAMES.has(u.hostname)
    );
  } catch {
    return false;
  }
}

export function createEngineServer(
  orchestrator: BradOrchestrator,
  options: ServerOptions = {},
): http.Server {
  const defaultUiRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../ui',
  );
  const uiRoot = options.uiRoot ?? defaultUiRoot;
  const authToken = options.authToken?.trim() || undefined;

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const url = new URL(rawUrl, `http://${HOST}`);
    const pathname = url.pathname;

    // Garde-fou réseau dur anti-DNS Rebinding & anti-CSRF Cross-Origin sur localhost
    if (!isAllowedLocalHostHeader(req.headers.host)) {
      return sendJson(res, 403, {
        error: 'En-tête Host non autorisé (protection anti-DNS Rebinding).',
        code: 'POLICY_DENIED_ORIGIN',
      });
    }
    const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
    if (secFetchSite === 'cross-site' && pathname.startsWith('/api/')) {
      return sendJson(res, 403, {
        error: 'Requête cross-site bloquée vers l’API locale BradLePiTt.',
        code: 'POLICY_DENIED_ORIGIN',
      });
    }
    if (MUTATING_METHODS.has(method) && pathname.startsWith('/api/')) {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (!isAllowedOriginHeader(origin)) {
        return sendJson(res, 403, {
          error: `Origine "${origin}" refusée pour une mutation API locale (protection CSRF).`,
          code: 'POLICY_DENIED_ORIGIN',
        });
      }
      const ct = String(req.headers['content-type'] ?? '').toLowerCase();
      if (origin && ct && (ct.startsWith('text/plain') || ct.startsWith('application/x-www-form-urlencoded'))) {
        return sendJson(res, 415, {
          error: 'Content-Type application/json requis pour les requêtes navigateur.',
          code: 'POLICY_DENIED_ORIGIN',
        });
      }
    }

    // Garde-fou d'authentification locale par jeton (quand authToken est configuré)
    if (authToken && pathname.startsWith('/api/')) {
      const provided = extractRequestAuthToken(req, pathname, url);
      if (!constantTimeTokenEquals(authToken, provided)) {
        return sendJson(res, 401, {
          error: 'Authentification locale requise (jeton BradLePiTt manquant ou invalide).',
          code: 'AUTH_TOKEN_REQUIRED',
        });
      }
    }

    try {
      // --- Cockpit Web UI (statique local) ---
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const indexPath = path.join(uiRoot, 'index.html');
        if (authToken && fs.existsSync(indexPath)) {
          const html = fs.readFileSync(indexPath, 'utf8');
          const safeMeta = `<meta name="brad-token" content="${authToken.replace(/"/g, '&quot;')}" />`;
          const injected = html.includes('</head>')
            ? html.replace('</head>', `  ${safeMeta}\n</head>`)
            : `${safeMeta}\n${html}`;
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'x-frame-options': 'DENY',
            'referrer-policy': 'no-referrer',
            'content-security-policy':
              "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' http://127.0.0.1:* http://localhost:*; frame-ancestors 'none';",
          });
          res.end(injected);
          return;
        }
        if (serveStaticFile(res, uiRoot, 'index.html')) return;
        return sendJson(res, 200, {
          ok: true,
          service: 'bradlepitt-engine',
          edition: 'terminal-first',
          message: 'Moteur local BradLePiTt actif. Utilise la CLI `brad` dans ton terminal.',
        });
      }

      if (method === 'GET' && pathname.startsWith('/assets/')) {
        const rawRel = rawUrl.split('?')[0].slice('/assets/'.length);
        let decodedRel: string;
        try {
          decodedRel = decodeURIComponent(rawRel);
        } catch {
          return sendJson(res, 400, { error: 'Chemin d’asset invalide.' });
        }
        if (rawRel.includes('..') || decodedRel.includes('..')) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        if (serveStaticFile(res, uiRoot, decodedRel)) return;
        return sendJson(res, 404, { error: 'Asset introuvable.' });
      }

      // --- Flux temps réel SSE (Équipe Live, Réunion Live & Ollama Jobs) ---
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'x-content-type-options': 'nosniff',
          connection: 'keep-alive',
        });

        const safeWrite = (chunk: string) => {
          if (res.writableEnded || res.destroyed) return;
          try {
            res.write(chunk);
          } catch {
            // Flux fermé
          }
        };

        const sendEvent = (event: TeamStreamEvent) => {
          safeWrite(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        };

        sendEvent({
          type: 'snapshot',
          timestamp: new Date().toISOString(),
          runs: orchestrator.getTeamDispatcher().listRuns(),
        });

        const unsubscribe = orchestrator.getTeamDispatcher().subscribe(sendEvent);
        const unsubMeeting = orchestrator.subscribeMeetingLive((ev) => {
          safeWrite(`event: meeting_live\ndata: ${JSON.stringify(ev)}\n\n`);
        });
        const unsubOllama = orchestrator.getOllamaManager().subscribe((job) => {
          safeWrite(`event: ollama_job\ndata: ${JSON.stringify(job)}\n\n`);
        });
        safeWrite(
          `event: system_activity_snapshot\ndata: ${JSON.stringify({ activities: orchestrator.getRecentSystemActivities() })}\n\n`,
        );
        const unsubActivity = orchestrator.subscribeSystemActivity((ev) => {
          safeWrite(`event: system_activity\ndata: ${JSON.stringify(ev)}\n\n`);
        });
        const heartbeat = setInterval(() => {
          safeWrite(': ping\n\n');
        }, 15_000);

        res.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
          unsubMeeting();
          unsubOllama();
          unsubActivity();
        });
        return;
      }

      // --- Routeurs API par domaine ---
      const ctx: RouteContext = {
        req,
        res,
        method,
        pathname,
        rawUrl,
        url,
        orchestrator,
        server,
        host: HOST,
      };

      for (const router of DOMAIN_ROUTERS) {
        if (await router(ctx)) return;
      }

      return sendJson(res, 404, { error: `Route inconnue : ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof InvalidJsonBodyError || err instanceof URIError) {
        return sendJson(res, 400, {
          error: err.message || 'Requête invalide.',
          code: 'BAD_REQUEST',
        });
      }
      if (err instanceof PayloadTooLargeError) {
        return sendJson(res, 413, {
          error: err.message,
          code: 'PAYLOAD_TOO_LARGE',
        });
      }
      if (err instanceof PolicyError) {
        return sendJson(res, 403, {
          error: err.message,
          code: err.code,
          details: err.details,
        });
      }
      if (err instanceof BudgetSoftStopError) {
        return sendJson(res, 402, {
          error: err.message,
          code: err.code,
          details: err.details,
        });
      }
      if (err instanceof DlpBlockedError) {
        return sendJson(res, 422, {
          error: err.message,
          code: err.code,
          details: err.details,
        });
      }
      return sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
  return server;
}

// Exécution directe en mode serveur local (strictement lié à 127.0.0.1)
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../..',
  );
  const paths = resolveBradPaths({ repoRoot });
  const customSkillsDir = path.join(paths.customBrainDir, 'skills');

  const orchestrator = new BradOrchestrator({
    brainRoot: paths.brainRoot,
    stateDir: paths.stateDir,
    policiesOverridePath: paths.policiesOverridePath,
    calibrationPath: paths.calibrationPath,
    extraSkillsDirs: fs.existsSync(customSkillsDir) ? [customSkillsDir] : [],
    vaultPaths: {
      pro: fs.existsSync(paths.vaultProDir) ? paths.vaultProDir : process.env.BRAD_VAULT_PRO,
      perso: fs.existsSync(paths.vaultPersoDir) ? paths.vaultPersoDir : process.env.BRAD_VAULT_PERSO,
    },
  });

  const authToken =
    process.env.BRAD_DISABLE_LOCAL_AUTH === '1'
      ? undefined
      : ensureLocalAuthToken(paths.stateDir);

  const server = createEngineServer(orchestrator, {
    uiRoot: path.join(repoRoot, 'ui'),
    authToken,
  });
  server.listen(DEFAULT_PORT, HOST, () => {
    const authLabel = authToken ? ' · auth locale active' : '';
    const homeLabel = paths.isUserHomeMode ? ` · home: ${paths.bradHome}` : '';
    console.log(
      `[BradLePiTt] Cockpit prêt sur http://${HOST}:${DEFAULT_PORT} (mode défaut: ${orchestrator.getDefaultMode().toUpperCase()}${authLabel}${homeLabel})`,
    );
    // Capture la baseline initiale immuable (baseline-v0) au premier démarrage et sonde les 5 providers (0 token)
    try {
      orchestrator.getCheckpointStore()?.ensureBaseline();
    } catch {
      // Non bloquant
    }
    void orchestrator.syncInfrastructureState('Démarrage moteur', { silent: true }).catch(() => {});
    orchestrator.getAutomationEngine().start();
    orchestrator.startEnabledVaultWatchers();
  });
  const gracefulStop = () => {
    try {
      orchestrator.getAutomationEngine().stop();
      orchestrator.getVaultWatcher().dispose();
      orchestrator.getConnectorManager().dispose();
    } catch {
      // Non bloquant
    }
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(() => process.exit(0));
  };
  server.on('close', () => {
    orchestrator.getAutomationEngine().stop();
    orchestrator.getVaultWatcher().dispose();
    orchestrator.getConnectorManager().dispose();
  });
  process.once('SIGINT', gracefulStop);
  process.once('SIGTERM', gracefulStop);
}
