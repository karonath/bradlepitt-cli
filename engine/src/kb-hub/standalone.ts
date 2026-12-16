#!/usr/bin/env node
import path from 'node:path';
import {
  CompositeKbAuthAdapter,
  loadOrCreateLocalTokens,
  LocalTokenKbAuthAdapter,
  OidcJwksKbAuthAdapter,
} from './auth-adapter.js';
import { KbHubHttpServer, RunningKbHubServer } from './mcp-http-server.js';
import { KbSecurityGuard } from './security-guard.js';
import { FsGitKbStorageAdapter } from './storage-fs-git.js';
import { KbAuthAdapter, KbDlpPolicyMode } from './types.js';

export interface StartKbHubStandaloneOptions {
  rootDir: string;
  host?: string;
  port?: number;
  dlpMode?: KbDlpPolicyMode;
  authMode?: 'local' | 'oidc' | 'hybrid';
  oidcIssuer?: string;
  oidcAudience?: string;
  oidcJwksUri?: string;
  publicBaseUrl?: string;
  initialTenants?: string[];
  customDlpTerms?: string[];
  /** Opt-in explicite requis pour exposer un mode auth=local sur une interface non-loopback (ex. 0.0.0.0) */
  allowInsecureNetwork?: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export interface StartedKbHubBundle {
  server: RunningKbHubServer;
  storage: FsGitKbStorageAdapter;
  security: KbSecurityGuard;
  localTokens: ReturnType<typeof loadOrCreateLocalTokens> | null;
  stop: () => Promise<void>;
}

/**
 * Démarre le serveur Knowledge Hub autonome (zéro dépendance vers `BradOrchestrator`).
 * Utilisable tel quel par `brad kb serve` OU dans un conteneur Docker/ECS minimal.
 */
export async function startKbHubStandalone(
  options: StartKbHubStandaloneOptions,
): Promise<StartedKbHubBundle> {
  const rootDir = path.resolve(options.rootDir);
  const storage = new FsGitKbStorageAdapter(rootDir, {
    dlpMode: options.dlpMode ?? 'block',
    customDlpTerms: options.customDlpTerms,
  });
  const manifest = storage.getManifest();
  const effectiveDlp = options.dlpMode ?? manifest.dlpMode;

  const security = new KbSecurityGuard({
    auditLogPath: path.join(rootDir, 'audit.ndjson'),
    dlpMode: effectiveDlp,
    customDlpTerms: options.customDlpTerms ?? manifest.customDlpTerms,
    antiExfiltration: manifest.antiExfiltration,
  });

  const host = options.host ?? '127.0.0.1';
  const authMode = options.authMode ?? (options.oidcIssuer ? 'hybrid' : 'local');
  if (!isLoopbackHost(host) && authMode === 'local' && !options.allowInsecureNetwork) {
    throw new Error(
      `Garde-fou sécurité réseau : impossible d'exposer le Knowledge Hub sur "${host}" avec --auth local. Active --auth oidc --issuer <url> (ou passe --allow-insecure-network en connaissance de cause derrière un reverse-proxy TLS/OIDC).`,
    );
  }
  let auth: KbAuthAdapter;
  let localTokens: ReturnType<typeof loadOrCreateLocalTokens> | null = null;

  if (authMode === 'oidc') {
    if (!options.oidcIssuer) {
      throw new Error('oidcIssuer requis en mode auth="oidc".');
    }
    auth = new OidcJwksKbAuthAdapter({
      issuer: options.oidcIssuer,
      audience: options.oidcAudience,
      jwksUri: options.oidcJwksUri,
    });
  } else if (authMode === 'hybrid' && options.oidcIssuer) {
    localTokens = loadOrCreateLocalTokens(rootDir);
    auth = new CompositeKbAuthAdapter([
      new OidcJwksKbAuthAdapter({
        issuer: options.oidcIssuer,
        audience: options.oidcAudience,
        jwksUri: options.oidcJwksUri,
      }),
      new LocalTokenKbAuthAdapter(localTokens.tokens),
    ]);
  } else {
    localTokens = loadOrCreateLocalTokens(rootDir);
    auth = new LocalTokenKbAuthAdapter(localTokens.tokens);
  }

  if (Array.isArray(options.initialTenants) && options.initialTenants.length > 0) {
    const sysActor = {
      id: 'system@kb-hub',
      displayName: 'KB Hub System',
      actorType: 'system' as const,
      role: 'admin' as const,
      allowedTenants: ['*'],
      authSource: 'system',
    };
    for (const rawSlug of options.initialTenants) {
      const slug = rawSlug.trim().toLowerCase();
      if (!slug || slug === 'global') continue;
      const exists = await storage.getTenant(slug);
      if (!exists) {
        await storage.createTenant(slug, slug, sysActor);
      }
    }
  }

  const httpServer = new KbHubHttpServer({
    storage,
    security,
    auth,
    host,
    port: options.port ?? 4320,
    publicBaseUrl: options.publicBaseUrl,
  });
  const running = await httpServer.start();

  return {
    server: running,
    storage,
    security,
    localTokens,
    stop: async () => {
      await running.close();
      storage.close();
    },
  };
}

// Exécution directe si invoqué comme binaire standalone (`node dist/src/kb-hub/standalone.js`)
const isDirectMain =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('/kb-hub/standalone.js') ||
    process.argv[1].endsWith('\\kb-hub\\standalone.js'));

if (isDirectMain) {
  const rootDir = process.env.KB_HUB_DIR || path.resolve(process.cwd(), 'kb-hub-data');
  const host = process.env.KB_HUB_HOST || '127.0.0.1';
  const port = Number(process.env.KB_HUB_PORT || '4320');
  const dlpMode = (process.env.KB_HUB_DLP_MODE || 'block') as KbDlpPolicyMode;
  const oidcIssuer = process.env.KB_HUB_OIDC_ISSUER || undefined;
  const oidcAudience = process.env.KB_HUB_OIDC_AUDIENCE || undefined;
  const allowInsecureNetwork = process.env.KB_HUB_ALLOW_INSECURE_NETWORK === '1';

  void startKbHubStandalone({
    rootDir,
    host,
    port,
    dlpMode,
    oidcIssuer,
    oidcAudience,
    allowInsecureNetwork,
  }).then((bundle) => {
    console.log(`[brad-kb-hub] Serveur MCP HTTP prêt sur ${bundle.server.url}`);
    console.log(`[brad-kb-hub] Répertoire : ${rootDir} · DLP : ${dlpMode}`);
    const shutdown = () => {
      void bundle.stop().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}
