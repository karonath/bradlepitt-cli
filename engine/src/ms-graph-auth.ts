import crypto from 'node:crypto';
import { SecretsVault } from './secrets-vault.js';

export interface MsGraphOAuthConfig {
  /** 'organizations', 'common', 'consumers', ou GUID Tenant Entra ID */
  tenantId: string;
  /** Application (client) ID de l'App Registration Entra ID (Public Client / Device Code) */
  clientId: string;
  /** Scopes Microsoft Graph délégués (ex. offline_access User.Read Mail.Read ...) */
  scopes?: string[];
}

export interface StoredMsGraphTokenBundle {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope?: string;
  updatedAt: string;
}

export interface MsGraphDeviceFlowStart {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
  message: string;
}

export interface MsGraphDeviceFlowPollResult {
  status: 'pending' | 'connected' | 'error';
  detail: string;
  expiresAt?: number;
  scope?: string;
  nextIntervalSec?: number;
}

interface PendingDeviceFlow {
  flowId: string;
  connectorId: string;
  tenantId: string;
  clientId: string;
  deviceCode: string;
  expiresAt: number;
  intervalSec: number;
}

export const DEFAULT_MS_GRAPH_READONLY_SCOPES = [
  'offline_access',
  'User.Read',
  'Mail.Read',
  'Calendars.Read',
  'Files.Read.All',
  'Chat.Read',
];

export const DEFAULT_MS_GRAPH_READWRITE_SCOPES = [
  'offline_access',
  'User.Read',
  'Mail.ReadWrite',
  'Mail.Send',
  'Calendars.ReadWrite',
  'Files.ReadWrite.All',
  'Chat.ReadWrite',
];

const pendingFlows = new Map<string, PendingDeviceFlow>();
const inFlightRefresh = new Map<string, Promise<string>>();

function sanitizeTenantId(raw?: string): string {
  const clean = (raw ?? 'organizations').trim();
  if (!clean || !/^[a-zA-Z0-9._-]+$/.test(clean)) {
    throw new Error('Tenant ID Microsoft Entra invalide (attendu : "organizations", "common" ou un GUID).');
  }
  return clean;
}

function sanitizeClientId(raw?: string): string {
  const clean = (raw ?? '').trim();
  if (!clean || !/^[a-zA-Z0-9._-]{8,128}$/.test(clean)) {
    throw new Error(
      'Client ID Entra ID manquant ou invalide. Renseigne l’Application (client) ID de ton App Registration dans le connecteur.',
    );
  }
  return clean;
}

export function msGraphSecretKeyForConnector(connectorId: string): string {
  return `connector:${connectorId}:ms_graph_oauth`;
}

export function parseStoredMsGraphBundle(raw?: string): StoredMsGraphTokenBundle | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredMsGraphTokenBundle>;
    if (typeof parsed.accessToken === 'string' && parsed.accessToken.length > 0) {
      return {
        accessToken: parsed.accessToken,
        ...(typeof parsed.refreshToken === 'string' && parsed.refreshToken.length > 0
          ? { refreshToken: parsed.refreshToken }
          : {}),
        expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0,
        ...(typeof parsed.scope === 'string' ? { scope: parsed.scope } : {}),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
    }
  } catch {
    // Ignore format invalide
  }
  return null;
}

export function describeMsGraphTokenState(raw?: string): {
  connected: boolean;
  label: string;
} {
  const bundle = parseStoredMsGraphBundle(raw);
  if (!bundle) {
    return { connected: false, label: 'MS365 non connecté (clique sur 🔐 Connecter Microsoft 365)' };
  }
  const now = Date.now();
  if (bundle.expiresAt > now + 60_000) {
    const mins = Math.max(1, Math.round((bundle.expiresAt - now) / 60_000));
    return {
      connected: true,
      label: `MS365 connecté (token valide ~${mins} min${bundle.refreshToken ? ' · refresh auto actif' : ''})`,
    };
  }
  if (bundle.refreshToken) {
    return {
      connected: true,
      label: 'MS365 connecté (refresh token prêt · renouvellement auto au prochain appel)',
    };
  }
  return {
    connected: false,
    label: 'Session MS365 expirée — clique sur 🔄 Reconnecter Microsoft 365',
  };
}

function resolveScopes(config: MsGraphOAuthConfig, accessLevel: 'read_only' | 'read_write'): string {
  const base =
    Array.isArray(config.scopes) && config.scopes.length > 0
      ? config.scopes.map((s) => s.trim()).filter(Boolean)
      : accessLevel === 'read_write'
        ? DEFAULT_MS_GRAPH_READWRITE_SCOPES
        : DEFAULT_MS_GRAPH_READONLY_SCOPES;
  const set = new Set<string>(['offline_access', 'User.Read', ...base]);
  return Array.from(set).join(' ');
}

function purgeExpiredFlows(): void {
  const now = Date.now();
  for (const [id, flow] of pendingFlows.entries()) {
    if (flow.expiresAt <= now) {
      pendingFlows.delete(id);
    }
  }
}

/**
 * Démarre un flux OAuth2 Device Code Microsoft Entra ID (RFC 8628, Public Client, zéro secret client).
 */
export async function startMsGraphDeviceLogin(options: {
  connectorId: string;
  config: MsGraphOAuthConfig;
  accessLevel: 'read_only' | 'read_write';
  fetchImpl?: typeof fetch;
}): Promise<MsGraphDeviceFlowStart> {
  purgeExpiredFlows();
  const tenantId = sanitizeTenantId(options.config.tenantId);
  const clientId = sanitizeClientId(options.config.clientId);
  const scope = resolveScopes(options.config, options.accessLevel);
  const doFetch = options.fetchImpl ?? fetch;

  const url = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/devicecode`;
  const form = new URLSearchParams({
    client_id: clientId,
    scope,
  });

  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000),
  });

  const data = (await res.json().catch(() => ({}))) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    expires_in?: number;
    interval?: number;
    message?: string;
    error?: string;
    error_description?: string;
  };

  if (!res.ok || !data.device_code || !data.user_code) {
    const errMsg = data.error_description || data.error || `HTTP ${res.status}`;
    throw new Error(`Impossible de démarrer la connexion Microsoft 365 : ${errMsg.slice(0, 260)}`);
  }

  const flowId = `msdf_${crypto.randomBytes(8).toString('hex')}`;
  const expiresIn = Math.max(60, Number(data.expires_in) || 900);
  const interval = Math.max(2, Number(data.interval) || 5);
  pendingFlows.set(flowId, {
    flowId,
    connectorId: options.connectorId,
    tenantId,
    clientId,
    deviceCode: data.device_code,
    expiresAt: Date.now() + expiresIn * 1000,
    intervalSec: interval,
  });

  return {
    flowId,
    userCode: data.user_code,
    verificationUri: data.verification_uri || 'https://microsoft.com/devicelogin',
    expiresIn,
    interval,
    message:
      data.message ||
      `Ouvre ${data.verification_uri || 'https://microsoft.com/devicelogin'} et saisis le code ${data.user_code}.`,
  };
}

/**
 * Interroge Microsoft Entra ID pour finaliser le Device Code Flow et enregistrer
 * les tokens OAuth2 dans SecretsVault (chmod 0600, jamais en clair dans l'UI).
 */
export async function pollMsGraphDeviceLogin(options: {
  flowId: string;
  connectorId: string;
  secrets: SecretsVault;
  fetchImpl?: typeof fetch;
}): Promise<MsGraphDeviceFlowPollResult> {
  purgeExpiredFlows();
  const flow = pendingFlows.get(options.flowId);
  if (!flow || flow.connectorId !== options.connectorId) {
    return {
      status: 'error',
      detail: 'Session de connexion Microsoft expirée ou inconnue. Relance la connexion.',
    };
  }

  const doFetch = options.fetchImpl ?? fetch;
  const url = `https://login.microsoftonline.com/${encodeURIComponent(flow.tenantId)}/oauth2/v2.0/token`;
  const form = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    client_id: flow.clientId,
    device_code: flow.deviceCode,
  });

  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000),
  });

  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
    error_description?: string;
  };

  if (res.ok && data.access_token) {
    const expiresInSec = Math.max(60, Number(data.expires_in) || 3600);
    const bundle: StoredMsGraphTokenBundle = {
      accessToken: data.access_token,
      ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
      expiresAt: Date.now() + expiresInSec * 1000,
      ...(data.scope ? { scope: data.scope } : {}),
      updatedAt: new Date().toISOString(),
    };
    options.secrets.set(msGraphSecretKeyForConnector(options.connectorId), JSON.stringify(bundle));
    pendingFlows.delete(options.flowId);
    return {
      status: 'connected',
      detail: `Compte Microsoft 365 connecté (${bundle.refreshToken ? 'renouvellement auto actif' : 'token temporaire'}).`,
      expiresAt: bundle.expiresAt,
      scope: bundle.scope,
    };
  }

  if (data.error === 'authorization_pending') {
    return {
      status: 'pending',
      detail: 'En attente de validation dans le navigateur Microsoft…',
      nextIntervalSec: flow.intervalSec,
    };
  }
  if (data.error === 'slow_down') {
    flow.intervalSec = Math.min(15, flow.intervalSec + 2);
    return {
      status: 'pending',
      detail: 'En attente de validation Microsoft (cadence ajustée)…',
      nextIntervalSec: flow.intervalSec,
    };
  }

  pendingFlows.delete(options.flowId);
  return {
    status: 'error',
    detail: `Connexion Microsoft interrompue (${data.error ?? `HTTP ${res.status}`}) : ${(data.error_description ?? '').slice(0, 220)}`,
  };
}

/**
 * Retourne un access_token Microsoft Graph valide, en rafraîchissant automatiquement
 * via refresh_token si le token expire dans moins de 90 secondes (single-flight).
 */
export async function getValidMsGraphAccessToken(options: {
  connectorId: string;
  config: MsGraphOAuthConfig;
  accessLevel: 'read_only' | 'read_write';
  secrets: SecretsVault;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const secretKey = msGraphSecretKeyForConnector(options.connectorId);
  const bundle = parseStoredMsGraphBundle(options.secrets.getRaw(secretKey));
  if (!bundle) {
    throw new Error(
      'Microsoft 365 non connecté. Ouvre l’onglet Connecteurs et clique sur « 🔐 Connecter Microsoft 365 ».',
    );
  }

  if (bundle.expiresAt > Date.now() + 90_000) {
    return bundle.accessToken;
  }

  if (!bundle.refreshToken) {
    throw new Error(
      'Le token Microsoft 365 a expiré et aucun refresh_token n’est présent. Reconnecte Microsoft 365 dans Connecteurs.',
    );
  }

  const existing = inFlightRefresh.get(options.connectorId);
  if (existing) return existing;

  const refreshPromise = (async () => {
    const tenantId = sanitizeTenantId(options.config.tenantId);
    const clientId = sanitizeClientId(options.config.clientId);
    const scope = resolveScopes(options.config, options.accessLevel);
    const doFetch = options.fetchImpl ?? fetch;
    const url = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: bundle.refreshToken!,
      scope,
    });

    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new Error(
        `Renouvellement du token Microsoft 365 échoué (${data.error ?? `HTTP ${res.status}`}) — reconnecte Microsoft 365 dans Connecteurs.`,
      );
    }

    const expiresInSec = Math.max(60, Number(data.expires_in) || 3600);
    const nextBundle: StoredMsGraphTokenBundle = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? bundle.refreshToken,
      expiresAt: Date.now() + expiresInSec * 1000,
      scope: data.scope ?? bundle.scope,
      updatedAt: new Date().toISOString(),
    };
    options.secrets.set(secretKey, JSON.stringify(nextBundle));
    return nextBundle.accessToken;
  })().finally(() => {
    inFlightRefresh.delete(options.connectorId);
  });

  inFlightRefresh.set(options.connectorId, refreshPromise);
  return refreshPromise;
}
