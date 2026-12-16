import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJsonSync } from '../atomic-fs.js';
import { KbActor, KbActorType, KbAuthAdapter, KbRole } from './types.js';

export interface LocalTokenRecord {
  token: string;
  id: string;
  displayName: string;
  actorType: KbActorType;
  role: KbRole;
  allowedTenants: string[];
}

export interface LocalTokensFile {
  version: 1;
  tokens: LocalTokenRecord[];
}

function extractBearerToken(header?: string): string | null {
  if (!header) return null;
  const match = header.trim().match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function safeTokenEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Charge ou génère un trousseau local de jetons par rôle (`admin`, `contributor`, `reader`, `agent_ingest`)
 * stocké en `chmod 0600` pour tester immédiatement les profils humains et agents autonomes.
 */
export function loadOrCreateLocalTokens(rootDir: string): LocalTokensFile {
  const filePath = path.join(path.resolve(rootDir), 'kb-tokens.json');
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as LocalTokensFile;
      if (parsed && Array.isArray(parsed.tokens) && parsed.tokens.length > 0) {
        return parsed;
      }
    } catch {
      // Régénère proprement
    }
  }

  const gen = (prefix: string) => `${prefix}_${crypto.randomBytes(18).toString('hex')}`;
  const created: LocalTokensFile = {
    version: 1,
    tokens: [
      {
        token: gen('kba'),
        id: 'admin@kb.local',
        displayName: 'Local Admin',
        actorType: 'human',
        role: 'admin',
        allowedTenants: ['*'],
      },
      {
        token: gen('kbc'),
        id: 'engineer@kb.local',
        displayName: 'Local Engineer',
        actorType: 'human',
        role: 'contributor',
        allowedTenants: ['*'],
      },
      {
        token: gen('kbr'),
        id: 'reader@kb.local',
        displayName: 'Local Reader',
        actorType: 'human',
        role: 'reader',
        allowedTenants: ['*'],
      },
      {
        token: gen('kbg'),
        id: 'agent/ingestor',
        displayName: 'Autonomous Ingestor Agent',
        actorType: 'agent',
        role: 'agent_ingest',
        allowedTenants: ['*'],
      },
    ],
  };
  atomicWriteJsonSync(filePath, created);
  return created;
}

/**
 * Adaptateur d'authentification par jetons Bearer locaux / M2M (`agent-token`).
 */
export class LocalTokenKbAuthAdapter implements KbAuthAdapter {
  readonly kind = 'local';
  private readonly records: LocalTokenRecord[];

  constructor(records: LocalTokenRecord[]) {
    this.records = records;
  }

  async authenticate(authorizationHeader?: string): Promise<KbActor | null> {
    const token = extractBearerToken(authorizationHeader);
    if (!token) return null;
    for (const rec of this.records) {
      if (safeTokenEquals(token, rec.token)) {
        return {
          id: rec.id,
          displayName: rec.displayName,
          actorType: rec.actorType,
          role: rec.role,
          allowedTenants: [...rec.allowedTenants],
          authSource: rec.actorType === 'agent' ? 'agent-token' : 'local',
        };
      }
    }
    return null;
  }
}

export interface OidcJwksAuthOptions {
  /** URL d'émetteur OIDC standard (Entra ID, Okta, Keycloak, Cognito, etc.) */
  issuer: string;
  /** Audience attendue (`aud` / Client ID API) */
  audience?: string;
  /** URL JWKS explicite (sinon découverte via `/.well-known/openid-configuration`) */
  jwksUri?: string;
  /** Clés JWK injectées directement (pratique pour tests unitaires offline ou air-gapped) */
  staticJwks?: Array<Record<string, unknown>>;
  /** Rôle par défaut si aucun claim de rôle n'est mappé */
  defaultRole?: KbRole;
  /** Mapping nom de rôle/groupe dans le JWT -> KbRole */
  roleClaimMap?: Record<string, KbRole>;
  /** Nom du claim listant les tenants autorisés (défaut : `kb_tenants`) */
  tenantsClaim?: string;
  fetchImpl?: typeof fetch;
}

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

interface JwtClaims {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  preferred_username?: string;
  upn?: string;
  email?: string;
  name?: string;
  roles?: string[];
  groups?: string[];
  azp?: string;
  idtyp?: string;
  [key: string]: unknown;
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

/**
 * Adaptateur OIDC standard (zéro dépendance npm, vérification cryptographique RS256/ES256 native Node `crypto`).
 * Compatible Entra ID, Okta, Keycloak, Cognito + métadonnées RFC 9728 (`/.well-known/oauth-protected-resource`)
 * pour les clients MCP OAuth 2.1.
 */
export class OidcJwksKbAuthAdapter implements KbAuthAdapter {
  readonly kind = 'oidc';
  private readonly issuer: string;
  private readonly audience?: string;
  private jwksUri?: string;
  private readonly staticJwks?: Array<Record<string, unknown>>;
  private readonly defaultRole: KbRole;
  private readonly roleClaimMap: Record<string, KbRole>;
  private readonly tenantsClaim: string;
  private readonly fetchImpl: typeof fetch;
  private cachedJwks: { keys: Array<Record<string, unknown>>; expiresAt: number } | null = null;

  constructor(options: OidcJwksAuthOptions) {
    this.issuer = options.issuer.replace(/\/$/, '');
    this.audience = options.audience?.trim() || undefined;
    this.jwksUri = options.jwksUri?.trim() || undefined;
    this.staticJwks = options.staticJwks;
    this.defaultRole = options.defaultRole ?? 'reader';
    this.roleClaimMap = {
      'kb.admin': 'admin',
      'kb-admin': 'admin',
      admin: 'admin',
      'kb.contributor': 'contributor',
      'kb-contributor': 'contributor',
      contributor: 'contributor',
      'kb.agent': 'agent_ingest',
      'kb.agent_ingest': 'agent_ingest',
      'kb.reader': 'reader',
      reader: 'reader',
      ...(options.roleClaimMap ?? {}),
    };
    this.tenantsClaim = options.tenantsClaim ?? 'kb_tenants';
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  describeProtectedResource(serverBaseUrl: string): Record<string, unknown> {
    return {
      resource: serverBaseUrl.replace(/\/$/, ''),
      authorization_servers: [this.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ['kb.read', 'kb.write', 'kb.ingest', 'kb.admin'],
    };
  }

  private async resolveJwks(): Promise<Array<Record<string, unknown>>> {
    if (this.staticJwks) return this.staticJwks;
    const now = Date.now();
    if (this.cachedJwks && this.cachedJwks.expiresAt > now) {
      return this.cachedJwks.keys;
    }

    if (!this.jwksUri) {
      const discoRes = await this.fetchImpl(`${this.issuer}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!discoRes.ok) {
        throw new Error(`OIDC discovery HTTP ${discoRes.status}`);
      }
      const disco = (await discoRes.json()) as { jwks_uri?: string };
      if (!disco.jwks_uri) {
        throw new Error('OIDC discovery sans jwks_uri.');
      }
      this.jwksUri = disco.jwks_uri;
    }

    const jwksRes = await this.fetchImpl(this.jwksUri, {
      signal: AbortSignal.timeout(5000),
    });
    if (!jwksRes.ok) {
      throw new Error(`OIDC JWKS HTTP ${jwksRes.status}`);
    }
    const body = (await jwksRes.json()) as { keys?: Array<Record<string, unknown>> };
    const keys = Array.isArray(body.keys) ? body.keys : [];
    this.cachedJwks = { keys, expiresAt: now + 10 * 60 * 1000 };
    return keys;
  }

  private resolveRole(claims: JwtClaims): KbRole {
    const rawValues: string[] = [];
    if (Array.isArray(claims.roles)) rawValues.push(...claims.roles.map(String));
    if (Array.isArray(claims.groups)) rawValues.push(...claims.groups.map(String));
    if (typeof claims.scp === 'string') rawValues.push(...claims.scp.split(/\s+/));

    const priority: Record<KbRole, number> = {
      reader: 1,
      agent_ingest: 2,
      contributor: 3,
      admin: 4,
    };
    let best: KbRole | null = null;
    for (const val of rawValues) {
      const mapped = this.roleClaimMap[val.trim().toLowerCase()];
      if (mapped && (!best || priority[mapped] > priority[best])) {
        best = mapped;
      }
    }
    return best ?? this.defaultRole;
  }

  async authenticate(authorizationHeader?: string): Promise<KbActor | null> {
    const token = extractBearerToken(authorizationHeader);
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const header = decodeBase64UrlJson<JwtHeader>(parts[0]);
    const claims = decodeBase64UrlJson<JwtClaims>(parts[1]);
    if (!header || !claims) return null;
    if (header.alg !== 'RS256' && header.alg !== 'ES256') return null;

    // Vérification temporelle & issuer/audience
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp < nowSec - 30) return null;
    if (typeof claims.nbf === 'number' && claims.nbf > nowSec + 30) return null;

    const tokenIss = String(claims.iss ?? '').replace(/\/$/, '');
    if (tokenIss !== this.issuer) return null;

    if (this.audience) {
      const audList = Array.isArray(claims.aud)
        ? claims.aud.map(String)
        : typeof claims.aud === 'string'
          ? [claims.aud]
          : [];
      if (!audList.includes(this.audience)) return null;
    }

    let keys: Array<Record<string, unknown>>;
    try {
      keys = await this.resolveJwks();
    } catch {
      return null;
    }

    const candidates = header.kid ? keys.filter((k) => k.kid === header.kid) : keys;
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
    const signature = Buffer.from(parts[2], 'base64url');
    const verifyAlg = header.alg === 'RS256' ? 'RSA-SHA256' : 'SHA256';

    let verified = false;
    for (const jwk of candidates) {
      try {
        const pubKey = crypto.createPublicKey({
          key: jwk as unknown as crypto.JsonWebKey,
          format: 'jwk',
        });
        const ok =
          header.alg === 'ES256'
            ? crypto.verify(verifyAlg, signingInput, { key: pubKey, dsaEncoding: 'ieee-p1363' }, signature)
            : crypto.verify(verifyAlg, signingInput, pubKey, signature);
        if (ok) {
          verified = true;
          break;
        }
      } catch {
        // Essaie la clé suivante
      }
    }
    if (!verified) return null;

    const isAppToken =
      claims.idtyp === 'app' ||
      (typeof claims.sub === 'string' && claims.sub.startsWith('agent:')) ||
      (!claims.upn && !claims.email && !claims.preferred_username && Boolean(claims.azp));

    const role = this.resolveRole(claims);
    const actorType: KbActorType = isAppToken || role === 'agent_ingest' ? 'agent' : 'human';
    const id = String(
      claims.upn || claims.preferred_username || claims.email || claims.sub || 'oidc-user',
    );
    const displayName = String(claims.name || id);
    const rawTenants = claims[this.tenantsClaim];
    const allowedTenants =
      Array.isArray(rawTenants) && rawTenants.length > 0
        ? rawTenants.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
        : ['*'];

    return {
      id,
      displayName,
      actorType,
      role: actorType === 'agent' && role !== 'reader' ? 'agent_ingest' : role,
      allowedTenants,
      authSource: 'oidc',
    };
  }
}

/**
 * Combine plusieurs adaptateurs (ex. OIDC pour les humains + agent-token local pour workers M2M).
 */
export class CompositeKbAuthAdapter implements KbAuthAdapter {
  readonly kind = 'composite';
  private readonly adapters: KbAuthAdapter[];

  constructor(adapters: KbAuthAdapter[]) {
    this.adapters = adapters;
  }

  async authenticate(authorizationHeader?: string): Promise<KbActor | null> {
    for (const adapter of this.adapters) {
      const actor = await adapter.authenticate(authorizationHeader);
      if (actor) return actor;
    }
    return null;
  }

  describeProtectedResource(serverBaseUrl: string): Record<string, unknown> | null {
    for (const adapter of this.adapters) {
      const desc = adapter.describeProtectedResource?.(serverBaseUrl);
      if (desc) return desc;
    }
    return null;
  }
}
