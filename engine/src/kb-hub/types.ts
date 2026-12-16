/**
 * Contrats purs du module isolé Knowledge Hub (`kb-hub`).
 * Zéro dépendance vers le cœur personnel de BradLePiTt (`orchestrator`, `session-store`, `server`, `ui`).
 */

export type KbActorType = 'human' | 'agent' | 'system';

export type KbRole = 'reader' | 'agent_ingest' | 'contributor' | 'admin';

export type KbEndpointProfile = 'dynamic' | 'readonly' | 'contributor' | 'agent_ingest' | 'admin';

export type KbZone = 'verified' | 'inbox';

export type KbDlpPolicyMode = 'block' | 'redact' | 'off';

export type KbErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'DLP_BLOCKED'
  | 'RATE_LIMITED'
  | 'INVALID_INPUT'
  | 'TENANT_ARCHIVED'
  | 'INTERNAL_ERROR';

export class KbError extends Error {
  readonly code: KbErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: KbErrorCode,
    message: string,
    statusCode?: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'KbError';
    this.code = code;
    this.statusCode =
      statusCode ??
      (code === 'UNAUTHORIZED'
        ? 401
        : code === 'FORBIDDEN'
          ? 403
          : code === 'NOT_FOUND'
            ? 404
            : code === 'CONFLICT'
              ? 409
              : code === 'DLP_BLOCKED'
                ? 422
                : code === 'RATE_LIMITED'
                  ? 429
                  : code === 'TENANT_ARCHIVED'
                    ? 423
                    : code === 'INVALID_INPUT'
                      ? 400
                      : 500);
    this.details = details;
  }
}

export interface KbActor {
  id: string;
  displayName: string;
  actorType: KbActorType;
  role: KbRole;
  /** Liste des slugs autorisés ou `['*']` pour tous les tenants */
  allowedTenants: string[];
  /** Métadonnée d'auth (ex. "local", "oidc", "agent-token") */
  authSource: string;
}

export interface KbTenantRecord {
  slug: string;
  label: string;
  kind: 'global' | 'tenant';
  archived: boolean;
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
  docCount: number;
  inboxCount: number;
  assetCount: number;
}

export interface KbTreeEntry {
  path: string;
  zone: 'verified' | 'inbox' | 'assets' | 'root';
  sizeBytes: number;
  updatedAt: string;
  sha256: string;
}

export interface KbReadResult {
  tenant: string;
  path: string;
  zone: 'verified' | 'inbox' | 'root';
  content: string;
  sha256: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  updatedAt: string;
}

export interface KbWriteInput {
  tenant: string;
  /** Chemin relatif (ex. "verified/architecture/overview.md" ou "decisions/adr-01.md" + zone) */
  path: string;
  content: string;
  zone?: KbZone;
  /** Optimistic locking : SHA-256 attendu avant modification (`""` pour exiger une création neuve) */
  expectedSha?: string;
  message?: string;
  source?: string;
}

export interface KbWriteResult {
  tenant: string;
  path: string;
  zone: KbZone;
  sha256: string;
  commitHash: string;
  created: boolean;
  dlpRedactedCount: number;
  updatedAt: string;
}

export interface KbDeleteResult {
  tenant: string;
  path: string;
  zone: KbZone;
  deletedSha256: string;
  commitHash: string;
  deletedAt: string;
}

export interface KbReindexReport {
  tenantsScanned: number;
  docsIndexed: number;
  durationMs: number;
}

export interface KbExportBundle {
  format: 'brad-kb-tenant-export';
  version: 1;
  tenant: string;
  label: string;
  exportedAt: string;
  documents: Array<{
    path: string;
    zone: KbZone;
    sha256: string;
    content: string;
  }>;
  assets: Array<{
    path: string;
    fileName: string;
    sha256: string;
    sizeBytes: number;
    base64: string;
  }>;
}

export interface KbImportReport {
  tenant: string;
  importedDocs: number;
  skippedDocs: number;
  importedAssets: number;
  dlpBlockedDocs: number;
}

export interface KbPromoteResult {
  tenant: string;
  fromPath: string;
  toPath: string;
  sha256: string;
  commitHash: string;
  promotedAt: string;
}

export interface KbGrepHit {
  tenant: string;
  path: string;
  zone: 'verified' | 'inbox' | 'root';
  line: number;
  text: string;
}

export interface KbSearchHit {
  tenant: string;
  path: string;
  zone: 'verified' | 'inbox' | 'root';
  score: number;
  excerpt: string;
}

export interface KbHistoryEntry {
  commitHash: string;
  shortHash: string;
  authorName: string;
  authorEmail: string;
  date: string;
  subject: string;
  diff?: string;
}

export interface KbRollbackResult {
  tenant: string;
  path: string;
  restoredFromCommit: string;
  newCommitHash: string;
  sha256: string;
}

export interface KbAssetRecord {
  tenant: string;
  assetPath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  companionNotePath?: string;
  commitHash: string;
  uploadedAt: string;
}

export interface KbDownloadTokenPayload {
  tenant: string;
  assetPath: string;
  actorId: string;
  exp: number;
  nonce: string;
}

export interface KbPurgeReport {
  tenant: string;
  purgedAt: string;
  removedFiles: number;
  removedIndexEntries: number;
  removedAssets: number;
}

export interface KbAuditEntry {
  timestamp: string;
  eventId: string;
  actorId: string;
  actorType: KbActorType;
  role: KbRole;
  action: string;
  tenant?: string;
  path?: string;
  sha256?: string;
  commitHash?: string;
  status: 'ok' | 'denied' | 'blocked_dlp' | 'anomaly' | 'error';
  detail?: string;
}

export interface KbAntiExfiltrationPolicy {
  windowMs: number;
  maxReadsPerWindow: number;
  maxBytesPerWindow: number;
  maxDownloadUrlsPerWindow: number;
}

export interface KbHubManifest {
  version: 1;
  hubId: string;
  createdAt: string;
  dlpMode: KbDlpPolicyMode;
  customDlpTerms: string[];
  antiExfiltration: KbAntiExfiltrationPolicy;
  assetDownloadTtlSec: number;
  /** Secret HMAC local (stocké chmod 0600 hors dépôt Git) pour signer les URLs de téléchargement */
  downloadSigningSecret: string;
}

export interface KbStorageAdapter {
  readonly kind: string;
  listTenants(): Promise<KbTenantRecord[]>;
  getTenant(slug: string): Promise<KbTenantRecord | null>;
  createTenant(slug: string, label: string | undefined, actor: KbActor): Promise<KbTenantRecord>;
  archiveTenant(slug: string, archived: boolean, actor: KbActor): Promise<KbTenantRecord>;
  purgeTenant(slug: string, actor: KbActor): Promise<KbPurgeReport>;

  listTree(tenant: string, options?: { zone?: 'verified' | 'inbox' | 'assets' | 'all' }): Promise<KbTreeEntry[]>;
  readDocument(
    tenant: string,
    relPath: string,
    options?: { startLine?: number; endLine?: number },
  ): Promise<KbReadResult>;
  writeDocument(input: KbWriteInput, actor: KbActor, dlpRedactedCount?: number): Promise<KbWriteResult>;
  deleteDocument(
    tenant: string,
    relPath: string,
    actor: KbActor,
    reason?: string,
  ): Promise<KbDeleteResult>;
  promoteDocument(
    tenant: string,
    inboxPath: string,
    targetVerifiedPath: string,
    actor: KbActor,
    note?: string,
  ): Promise<KbPromoteResult>;
  grep(
    tenant: string,
    pattern: string,
    options?: { zone?: 'verified' | 'inbox' | 'all'; caseSensitive?: boolean; maxMatches?: number },
  ): Promise<KbGrepHit[]>;
  search(
    tenant: string,
    query: string,
    options?: { zone?: 'verified' | 'inbox' | 'all'; limit?: number },
  ): Promise<KbSearchHit[]>;
  history(
    tenant: string,
    options?: { path?: string; limit?: number; includeDiff?: boolean },
  ): Promise<KbHistoryEntry[]>;
  rollback(
    tenant: string,
    relPath: string,
    commitHash: string,
    actor: KbActor,
  ): Promise<KbRollbackResult>;

  storeAsset(input: {
    tenant: string;
    fileName: string;
    mimeType: string;
    bytes: Buffer;
    extractedMarkdown?: string;
    companionZone?: KbZone;
    actor: KbActor;
  }): Promise<KbAssetRecord>;
  readAssetBytes(tenant: string, assetPath: string): Promise<{ bytes: Buffer; fileName: string; sha256: string }>;
  reindexAll(): Promise<KbReindexReport>;
  exportTenantBundle(tenant: string, options?: { includeAssets?: boolean }): Promise<KbExportBundle>;
  close(): void;
}

export interface KbAuthAdapter {
  readonly kind: string;
  authenticate(authorizationHeader?: string): Promise<KbActor | null>;
  describeProtectedResource?(serverBaseUrl: string): Record<string, unknown> | null;
}
