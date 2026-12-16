import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  extractOfficeDocumentTextAsync,
  extractPdfTextAsync,
  isRichDocumentExt,
} from '../document-reader.js';
import { KbActionPermission, KbSecurityGuard } from './security-guard.js';
import { FsGitKbStorageAdapter, normalizeKbRelPath } from './storage-fs-git.js';
import {
  KbActor,
  KbAuthAdapter,
  KbEndpointProfile,
  KbError,
  KbZone,
} from './types.js';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface KbMcpToolSpec {
  name: string;
  description: string;
  requiredPermission: KbActionPermission;
  inputSchema: Record<string, unknown>;
}

const KB_MCP_TOOLS: KbMcpToolSpec[] = [
  {
    name: 'kb_list_tenants',
    description:
      'Liste les espaces Knowledge Base accessibles à l’acteur courant (`global` + tenants autorisés) avec compteurs verified/inbox/assets.',
    requiredPermission: 'read',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'kb_tree',
    description:
      'Liste l’arborescence des fichiers d’un tenant (Progressive Disclosure : commence par ici ou INDEX.md avant de lire).',
    requiredPermission: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string', description: 'Slug du tenant (ex. "global", "acme").' },
        zone: { type: 'string', enum: ['all', 'verified', 'inbox', 'assets'] },
      },
      required: ['tenant'],
    },
  },
  {
    name: 'kb_grep',
    description:
      'Recherche agentique exacte/regex côté serveur sur les documents Markdown d’un tenant (zéro copie locale, retourne fichier + ligne).',
    requiredPermission: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        pattern: { type: 'string', description: 'Mot-clé ou expression régulière.' },
        zone: { type: 'string', enum: ['all', 'verified', 'inbox'] },
        caseSensitive: { type: 'boolean' },
        maxMatches: { type: 'number' },
      },
      required: ['tenant', 'pattern'],
    },
  },
  {
    name: 'kb_search',
    description:
      'Recherche hybride BM25 (SQLite FTS5) côté serveur retournant uniquement chemins, scores et extraits courts.',
    requiredPermission: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        query: { type: 'string' },
        zone: { type: 'string', enum: ['all', 'verified', 'inbox'] },
        limit: { type: 'number' },
      },
      required: ['tenant', 'query'],
    },
  },
  {
    name: 'kb_read',
    description:
      'Lit un document Markdown d’un tenant (optionnellement par plage de lignes startLine/endLine) avec son SHA-256 pour verrouillage optimiste.',
    requiredPermission: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        path: { type: 'string', description: 'Ex. "INDEX.md", "verified/context/overview.md", "inbox/note.md".' },
        startLine: { type: 'number' },
        endLine: { type: 'number' },
      },
      required: ['tenant', 'path'],
    },
  },
  {
    name: 'kb_write',
    description:
      'Crée ou met à jour une fiche Markdown dans un tenant (soumis au DLP serveur bloquant, verrou optimiste expectedSha, et auto-commit Git audité). Les agents autonomes ne peuvent écrire que dans zone="inbox".',
    requiredPermission: 'write_inbox',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        path: { type: 'string' },
        content: { type: 'string' },
        zone: { type: 'string', enum: ['verified', 'inbox'] },
        expectedSha: {
          type: 'string',
          description: 'SHA-256 lu précédemment (ou "" pour exiger une création neuve).',
        },
        message: { type: 'string', description: 'Motif court du changement.' },
        source: { type: 'string', description: 'Origine (ex. transcript, audit, atelier).' },
      },
      required: ['tenant', 'path', 'content'],
    },
  },
  {
    name: 'kb_delete',
    description:
      'Supprime une fiche Markdown individuelle (avec commit Git audité et rollback possible via kb_rollback). Interdit aux lecteurs et aux agents autonomes sur verified/.',
    requiredPermission: 'write_verified',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        path: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['tenant', 'path'],
    },
  },
  {
    name: 'kb_promote',
    description:
      'Valide et promeut un brouillon du sas `inbox/` vers la vérité terrain `verified/` (réservé aux humains contributeurs/admins).',
    requiredPermission: 'promote',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        inboxPath: { type: 'string' },
        targetVerifiedPath: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['tenant', 'inboxPath', 'targetVerifiedPath'],
    },
  },
  {
    name: 'kb_history',
    description:
      'Consulte l’historique Git headless (auteur humain ou agent, date, motif et diff optionnel) d’un tenant ou d’un fichier.',
    requiredPermission: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        path: { type: 'string' },
        limit: { type: 'number' },
        includeDiff: { type: 'boolean' },
      },
      required: ['tenant'],
    },
  },
  {
    name: 'kb_rollback',
    description: 'Restaure une version précédente d’un document à partir de son hash de commit.',
    requiredPermission: 'rollback',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        path: { type: 'string' },
        commitHash: { type: 'string' },
      },
      required: ['tenant', 'path', 'commitHash'],
    },
  },
  {
    name: 'kb_get_download_url',
    description:
      'Génère une URL signée courte durée (Data Plane HTTP) pour télécharger un fichier binaire stocké dans `assets/` sans transiter par le JSON-RPC.',
    requiredPermission: 'download_asset',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        assetPath: { type: 'string', description: 'Ex. "assets/architecture.pdf".' },
        ttlSec: { type: 'number' },
      },
      required: ['tenant', 'assetPath'],
    },
  },
  {
    name: 'kb_tenant_manage',
    description:
      'Crée, archive (lecture seule) ou purge intégralement (RGPD, zéro résidu) un tenant (admin uniquement).',
    requiredPermission: 'manage_tenant',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['create', 'archive', 'unarchive', 'purge'] },
        tenant: { type: 'string' },
        label: { type: 'string' },
        confirmPurge: { type: 'boolean', description: 'Doit être true pour confirmer une purge RGPD.' },
      },
      required: ['op', 'tenant'],
    },
  },
  {
    name: 'kb_audit_tail',
    description:
      'Retourne les derniers événements du journal d’audit immuable (lectures, écritures, blocages DLP, alertes anti-exfiltration).',
    requiredPermission: 'read_audit',
    inputSchema: {
      type: 'object',
      properties: {
        tenant: { type: 'string' },
        status: { type: 'string', enum: ['ok', 'denied', 'blocked_dlp', 'anomaly', 'error'] },
        limit: { type: 'number' },
      },
    },
  },
];

function resolveProfileFromPath(pathname: string): KbEndpointProfile | null {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (clean === '/mcp') return 'dynamic';
  if (clean === '/mcp/readonly') return 'readonly';
  if (clean === '/mcp/contributor') return 'contributor';
  if (clean === '/mcp/agent-ingest') return 'agent_ingest';
  if (clean === '/mcp/admin') return 'admin';
  return null;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

async function readBodyBuffer(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new KbError('INVALID_INPUT', `Payload trop volumineux (> ${maxBytes} octets).`, 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function extractTextFromUploadedAsset(fileName: string, mimeType: string, bytes: Buffer): Promise<string> {
  const ext = path.extname(fileName).toLowerCase();
  if (
    ext === '.md' ||
    ext === '.txt' ||
    ext === '.json' ||
    ext === '.yaml' ||
    ext === '.yml' ||
    ext === '.csv' ||
    mimeType.startsWith('text/')
  ) {
    return bytes.toString('utf8').slice(0, 120_000);
  }
  if (isRichDocumentExt(ext)) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-kb-asset-'));
    const tmpFile = path.join(tmpDir, `${crypto.randomBytes(4).toString('hex')}${ext}`);
    try {
      fs.writeFileSync(tmpFile, bytes, { mode: 0o600 });
      if (ext === '.pdf') {
        const extracted = await extractPdfTextAsync(tmpFile);
        return extracted.text.slice(0, 120_000);
      }
      const extracted = await extractOfficeDocumentTextAsync(tmpFile);
      return extracted.slice(0, 120_000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return '';
}

export interface KbHubHttpServerOptions {
  storage: FsGitKbStorageAdapter;
  security: KbSecurityGuard;
  auth: KbAuthAdapter;
  host?: string;
  port?: number;
  publicBaseUrl?: string;
}

export interface RunningKbHubServer {
  server: http.Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

/**
 * Serveur MCP Streamable HTTP + Data Plane HTTP du module isolé Knowledge Hub.
 * - Endpoints MCP profilés (`/mcp`, `/mcp/readonly`, `/mcp/contributor`, `/mcp/agent-ingest`, `/mcp/admin`).
 * - Data Plane séparé (`POST /assets/upload`, `GET /assets/download?token=...`) sans transit base64 dans JSON-RPC.
 * - Métadonnées OAuth 2.1 MCP (`GET /.well-known/oauth-protected-resource`).
 */
export class KbHubHttpServer {
  private readonly storage: FsGitKbStorageAdapter;
  private readonly security: KbSecurityGuard;
  private readonly auth: KbAuthAdapter;
  private readonly host: string;
  private readonly port: number;
  private publicBaseUrl?: string;

  constructor(options: KbHubHttpServerOptions) {
    this.storage = options.storage;
    this.security = options.security;
    this.auth = options.auth;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 4320;
    this.publicBaseUrl = options.publicBaseUrl?.replace(/\/$/, '');
  }

  private getBaseUrl(req?: http.IncomingMessage): string {
    if (this.publicBaseUrl) return this.publicBaseUrl;
    const hostHeader = req?.headers.host;
    if (hostHeader) return `http://${hostHeader}`;
    return `http://${this.host}:${this.port}`;
  }

  private listToolsForActor(actor: KbActor, profile: KbEndpointProfile) {
    return KB_MCP_TOOLS.filter((tool) =>
      this.security.canPerform(actor, tool.requiredPermission, profile),
    ).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  async handleMcpRequest(
    req: JsonRpcRequest,
    actor: KbActor,
    profile: KbEndpointProfile,
    baseUrl: string,
  ): Promise<Record<string, unknown> | null> {
    const id = req.id;
    const method = req.method ?? '';
    if (id === undefined) return null; // Notification JSON-RPC

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: {
              name: `brad-kb-hub-${profile}`,
              version: '1.0.0',
            },
          },
        };
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: this.listToolsForActor(actor, profile),
          },
        };
      }

      if (method !== 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Méthode MCP non supportée : "${method}"` },
        };
      }

      const params = req.params ?? {};
      const name = String(params.name ?? '').trim();
      const args =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};

      const payload = await this.dispatchToolCall(name, args, actor, profile, baseUrl);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        },
      };
    } catch (err) {
      const kbErr =
        err instanceof KbError
          ? err
          : new KbError('INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: kbErr.message,
                code: kbErr.code,
                ...(kbErr.details ? { details: kbErr.details } : {}),
              }),
            },
          ],
        },
      };
    }
  }

  private async dispatchToolCall(
    name: string,
    args: Record<string, unknown>,
    actor: KbActor,
    profile: KbEndpointProfile,
    baseUrl: string,
  ): Promise<unknown> {
    if (name === 'kb_list_tenants') {
      this.security.assertAuthorized(actor, 'read', { profile, actionLabel: 'kb_list_tenants' });
      const all = await this.storage.listTenants();
      const visible = all.filter(
        (t) => actor.allowedTenants.includes('*') || actor.allowedTenants.includes(t.slug),
      );
      return { count: visible.length, tenants: visible };
    }

    if (name === 'kb_tree') {
      const tenant = String(args.tenant ?? '').trim();
      this.security.assertAuthorized(actor, 'read', { profile, tenant, actionLabel: 'kb_tree' });
      const zone =
        args.zone === 'verified' || args.zone === 'inbox' || args.zone === 'assets'
          ? args.zone
          : 'all';
      const entries = await this.storage.listTree(tenant, { zone });
      return { tenant, zone, count: entries.length, entries };
    }

    if (name === 'kb_grep') {
      const tenant = String(args.tenant ?? '').trim();
      const pattern = String(args.pattern ?? '').trim();
      this.security.assertAuthorized(actor, 'read', { profile, tenant, actionLabel: 'kb_grep' });
      const zone = args.zone === 'verified' || args.zone === 'inbox' ? args.zone : 'all';
      const hits = await this.storage.grep(tenant, pattern, {
        zone,
        caseSensitive: Boolean(args.caseSensitive),
        maxMatches: typeof args.maxMatches === 'number' ? args.maxMatches : undefined,
      });
      this.security.recordAudit({
        actorId: actor.id,
        actorType: actor.actorType,
        role: actor.role,
        action: 'kb_grep',
        tenant,
        status: 'ok',
        detail: `pattern="${pattern.slice(0, 80)}" hits=${hits.length}`,
      });
      return { tenant, pattern, count: hits.length, hits };
    }

    if (name === 'kb_search') {
      const tenant = String(args.tenant ?? '').trim();
      const query = String(args.query ?? '').trim();
      this.security.assertAuthorized(actor, 'read', { profile, tenant, actionLabel: 'kb_search' });
      const zone = args.zone === 'verified' || args.zone === 'inbox' ? args.zone : 'all';
      const hits = await this.storage.search(tenant, query, {
        zone,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      });
      this.security.recordAudit({
        actorId: actor.id,
        actorType: actor.actorType,
        role: actor.role,
        action: 'kb_search',
        tenant,
        status: 'ok',
        detail: `query="${query.slice(0, 80)}" hits=${hits.length}`,
      });
      return { tenant, query, count: hits.length, hits };
    }

    if (name === 'kb_read') {
      const tenant = String(args.tenant ?? '').trim();
      const docPath = String(args.path ?? '').trim();
      this.security.assertAuthorized(actor, 'read', {
        profile,
        tenant,
        actionLabel: 'kb_read',
        path: docPath,
      });
      const result = await this.storage.readDocument(tenant, docPath, {
        startLine: typeof args.startLine === 'number' ? args.startLine : undefined,
        endLine: typeof args.endLine === 'number' ? args.endLine : undefined,
      });
      this.security.checkReadQuota(actor, tenant, Buffer.byteLength(result.content, 'utf8'), {
        kind: 'read',
        path: result.path,
      });
      this.security.recordAudit({
        actorId: actor.id,
        actorType: actor.actorType,
        role: actor.role,
        action: 'kb_read',
        tenant,
        path: result.path,
        sha256: result.sha256,
        status: 'ok',
        detail: `lines=${result.startLine}-${result.endLine}/${result.totalLines}`,
      });
      return result;
    }

    if (name === 'kb_write') {
      const tenant = String(args.tenant ?? '').trim();
      const rawPath = String(args.path ?? '').trim();
      const content = String(args.content ?? '');
      const requestedZone: KbZone | undefined =
        args.zone === 'verified' || args.zone === 'inbox' ? args.zone : undefined;
      const defaultZone: KbZone | undefined =
        requestedZone ?? (actor.actorType === 'agent' || profile === 'agent_ingest' ? 'inbox' : undefined);
      const normalized = normalizeKbRelPath(rawPath, defaultZone);

      this.security.assertCanWriteZone(actor, normalized.zone, {
        profile,
        tenant,
        path: normalized.relPath,
      });

      const sanitized = this.security.inspectAndSanitizeContent(content, {
        actor,
        tenant,
        path: normalized.relPath,
        action: 'kb_write',
      });

      const writeRes = await this.storage.writeDocument(
        {
          tenant,
          path: normalized.relPath,
          zone: normalized.zone,
          content: sanitized.content,
          expectedSha: typeof args.expectedSha === 'string' ? args.expectedSha : undefined,
          message: typeof args.message === 'string' ? args.message : undefined,
          source: typeof args.source === 'string' ? args.source : undefined,
        },
        actor,
        sanitized.redactedCount,
      );

      this.security.recordAudit({
        actorId: actor.id,
        actorType: actor.actorType,
        role: actor.role,
        action: 'kb_write',
        tenant,
        path: writeRes.path,
        sha256: writeRes.sha256,
        commitHash: writeRes.commitHash,
        status: 'ok',
        detail: `${writeRes.created ? 'created' : 'updated'} zone=${writeRes.zone} dlpRedacted=${writeRes.dlpRedactedCount}`,
      });
      return writeRes;
    }

    if (name === 'kb_delete') {
      const tenant = String(args.tenant ?? '').trim();
      const rawPath = String(args.path ?? '').trim();
      const normalized = normalizeKbRelPath(rawPath);
      this.security.assertCanWriteZone(actor, normalized.zone, {
        profile,
        tenant,
        path: normalized.relPath,
      });
      if (actor.actorType === 'agent' && normalized.zone !== 'inbox') {
        throw new KbError('FORBIDDEN', 'Un agent autonome ne peut pas supprimer dans verified/.', 403);
      }
      const delRes = await this.storage.deleteDocument(
        tenant,
        normalized.relPath,
        actor,
        typeof args.reason === 'string' ? args.reason : undefined,
      );
      this.security.recordAudit({
        actorId: actor.id,
        actorType: actor.actorType,
        role: actor.role,
        action: 'kb_delete',
        tenant,
        path: delRes.path,
        sha256: delRes.deletedSha256,
        commitHash: delRes.commitHash,
        status: 'ok',
      });
      return delRes;
    }

    if (name === 'kb_promote') {
      const tenant = String(args.tenant ?? '').trim();
      const inboxPath = String(args.inboxPath ?? '').trim();
      const targetVerifiedPath = String(args.targetVerifiedPath ?? '').trim();
      this.security.assertAuthorized(actor, 'promote', {
        profile,
        tenant,
        actionLabel: 'kb_promote',
        path: inboxPath,
      });
      const res = await this.storage.promoteDocument(
        tenant,
        inboxPath,
        targetVerifiedPath,
        actor,
        typeof args.note === 'string' ? args.note : undefined,
      );
      this.security.recordAudit({
        actorId: actor.id,
        actorType: actor.actorType,
        role: actor.role,
        action: 'kb_promote',
        tenant,
        path: `${res.fromPath} -> ${res.toPath}`,
        sha256: res.sha256,
        commitHash: res.commitHash,
        status: 'ok',
      });
      return res;
    }

    if (name === 'kb_history') {
      const tenant = String(args.tenant ?? '').trim();
      this.security.assertAuthorized(actor, 'read', { profile, tenant, actionLabel: 'kb_history' });
      const entries = await this.storage.history(tenant, {
        path: typeof args.path === 'string' ? args.path : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        includeDiff: Boolean(args.includeDiff),
      });
      return { tenant, count: entries.length, entries };
    }

    if (name === 'kb_rollback') {
      const tenant = String(args.tenant ?? '').trim();
      const docPath = String(args.path ?? '').trim();
      const commitHash = String(args.commitHash ?? '').trim();
      this.security.assertAuthorized(actor, 'rollback', {
        profile,
        tenant,
        actionLabel: 'kb_rollback',
        path: docPath,
      });
      const res = await this.storage.rollback(tenant, docPath, commitHash, actor);
      this.security.recordAudit({
        actorId: actor.id,
        actorType: actor.actorType,
        role: actor.role,
        action: 'kb_rollback',
        tenant,
        path: res.path,
        sha256: res.sha256,
        commitHash: res.newCommitHash,
        status: 'ok',
        detail: `restoredFrom=${res.restoredFromCommit}`,
      });
      return res;
    }

    if (name === 'kb_get_download_url') {
      const tenant = String(args.tenant ?? '').trim();
      const assetPath = String(args.assetPath ?? '').trim();
      this.security.assertAuthorized(actor, 'download_asset', {
        profile,
        tenant,
        actionLabel: 'kb_get_download_url',
        path: assetPath,
      });
      // Vérifie que l'asset existe avant d'émettre un lien signé
      await this.storage.readAssetBytes(tenant, assetPath);
      this.security.checkReadQuota(actor, tenant, 0, {
        kind: 'download_url',
        path: assetPath,
      });
      const ttlSec = typeof args.ttlSec === 'number' ? args.ttlSec : undefined;
      const token = this.storage.createDownloadToken(tenant, assetPath, actor.id, ttlSec);
      const downloadUrl = `${baseUrl}/assets/download?token=${encodeURIComponent(token)}`;
      this.security.recordAudit({
        actorId: actor.id,
        actorType: actor.actorType,
        role: actor.role,
        action: 'kb_get_download_url',
        tenant,
        path: assetPath,
        status: 'ok',
        detail: `ttlSec=${ttlSec ?? this.storage.getManifest().assetDownloadTtlSec}`,
      });
      return {
        tenant,
        assetPath,
        downloadUrl,
        expiresInSec: ttlSec ?? this.storage.getManifest().assetDownloadTtlSec,
      };
    }

    if (name === 'kb_tenant_manage') {
      const op = String(args.op ?? '').trim();
      const tenant = String(args.tenant ?? '').trim();
      this.security.assertAuthorized(actor, 'manage_tenant', {
        profile,
        tenant: op === 'create' ? undefined : tenant,
        actionLabel: `kb_tenant_${op}`,
      });
      if (op === 'create') {
        const rec = await this.storage.createTenant(
          tenant,
          typeof args.label === 'string' ? args.label : undefined,
          actor,
        );
        this.security.recordAudit({
          actorId: actor.id,
          actorType: actor.actorType,
          role: actor.role,
          action: 'kb_tenant_create',
          tenant: rec.slug,
          status: 'ok',
        });
        return rec;
      }
      if (op === 'archive' || op === 'unarchive') {
        const rec = await this.storage.archiveTenant(tenant, op === 'archive', actor);
        this.security.recordAudit({
          actorId: actor.id,
          actorType: actor.actorType,
          role: actor.role,
          action: `kb_tenant_${op}`,
          tenant: rec.slug,
          status: 'ok',
        });
        return rec;
      }
      if (op === 'purge') {
        if (args.confirmPurge !== true) {
          throw new KbError(
            'INVALID_INPUT',
            'Purge RGPD refusée : confirmPurge=true est obligatoire.',
          );
        }
        const report = await this.storage.purgeTenant(tenant, actor);
        this.security.recordAudit({
          actorId: actor.id,
          actorType: actor.actorType,
          role: actor.role,
          action: 'kb_tenant_purge',
          tenant: report.tenant,
          status: 'ok',
          detail: `files=${report.removedFiles} assets=${report.removedAssets} index=${report.removedIndexEntries}`,
        });
        return report;
      }
      throw new KbError('INVALID_INPUT', `Opération tenant inconnue : "${op}".`);
    }

    if (name === 'kb_audit_tail') {
      this.security.assertAuthorized(actor, 'read_audit', {
        profile,
        actionLabel: 'kb_audit_tail',
      });
      const entries = this.security.listAudit({
        tenant: typeof args.tenant === 'string' ? args.tenant : undefined,
        status:
          args.status === 'ok' ||
          args.status === 'denied' ||
          args.status === 'blocked_dlp' ||
          args.status === 'anomaly' ||
          args.status === 'error'
            ? args.status
            : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      });
      return { count: entries.length, entries };
    }

    throw new KbError('INVALID_INPUT', `Outil MCP inconnu : "${name}".`);
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const baseUrl = this.getBaseUrl(req);
    const parsedUrl = new URL(req.url || '/', baseUrl);
    const pathname = parsedUrl.pathname;

    try {
      // 1. Health & OAuth 2.1 Protected Resource Metadata (RFC 9728)
      if (req.method === 'GET' && pathname === '/health') {
        const tenants = await this.storage.listTenants();
        sendJson(res, 200, {
          ok: true,
          service: 'brad-kb-hub',
          storage: this.storage.kind,
          auth: this.auth.kind,
          dlpMode: this.storage.getManifest().dlpMode,
          tenantsCount: tenants.length,
          endpoints: ['/mcp', '/mcp/readonly', '/mcp/contributor', '/mcp/agent-ingest', '/mcp/admin'],
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/.well-known/oauth-protected-resource') {
        const meta = this.auth.describeProtectedResource?.(baseUrl) ?? {
          resource: baseUrl,
          bearer_methods_supported: ['header'],
        };
        sendJson(res, 200, meta);
        return;
      }

      // 2. Data Plane Download (authentifié par token HMAC-SHA256 courte durée)
      if (req.method === 'GET' && pathname === '/assets/download') {
        const token = parsedUrl.searchParams.get('token') ?? '';
        const payload = this.storage.verifyDownloadToken(token);
        const asset = await this.storage.readAssetBytes(payload.tenant, payload.assetPath);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename="${asset.fileName.replace(/"/g, '')}"`,
          'content-length': asset.bytes.length,
          'x-kb-sha256': asset.sha256,
          'cache-control': 'no-store',
        });
        res.end(asset.bytes);
        return;
      }

      // Authentification obligatoire pour MCP & Upload Data Plane
      const actor = await this.auth.authenticate(req.headers.authorization);
      if (!actor) {
        const wwwAuth = this.auth.describeProtectedResource?.(baseUrl)
          ? `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`
          : 'Bearer realm="brad-kb-hub"';
        sendJson(
          res,
          401,
          { error: 'Authentification Bearer requise.', code: 'UNAUTHORIZED' },
          { 'www-authenticate': wwwAuth },
        );
        return;
      }

      // 3. Data Plane Upload (binaire brut via headers X-KB-Tenant / X-KB-Filename / X-KB-Zone)
      if (req.method === 'POST' && pathname === '/assets/upload') {
        const tenant = String(
          req.headers['x-kb-tenant'] || parsedUrl.searchParams.get('tenant') || '',
        ).trim();
        const fileName = String(
          req.headers['x-kb-filename'] || parsedUrl.searchParams.get('filename') || '',
        ).trim();
        const requestedZone = String(
          req.headers['x-kb-zone'] || parsedUrl.searchParams.get('zone') || 'inbox',
        ).trim();
        const companionZone: KbZone =
          requestedZone === 'verified' && actor.actorType !== 'agent' ? 'verified' : 'inbox';

        if (!tenant || !fileName) {
          throw new KbError(
            'INVALID_INPUT',
            'En-têtes ou paramètres `tenant` et `filename` requis pour POST /assets/upload.',
          );
        }

        this.security.assertAuthorized(actor, 'upload_asset', {
          tenant,
          actionLabel: 'asset_upload',
          path: `assets/${fileName}`,
        });

        const mimeType = String(req.headers['content-type'] || 'application/octet-stream');
        const bytes = await readBodyBuffer(req, 25 * 1024 * 1024);

        // Extraction texte + scan DLP obligatoire AVANT persistance
        const rawExtracted = await extractTextFromUploadedAsset(fileName, mimeType, bytes);
        let safeExtracted = rawExtracted;
        if (rawExtracted) {
          const dlpRes = this.security.inspectAndSanitizeContent(rawExtracted, {
            actor,
            tenant,
            path: `assets/${fileName}`,
            action: 'asset_upload',
          });
          safeExtracted = dlpRes.content;
        }

        const record = await this.storage.storeAsset({
          tenant,
          fileName,
          mimeType,
          bytes,
          extractedMarkdown: safeExtracted || undefined,
          companionZone,
          actor,
        });

        this.security.recordAudit({
          actorId: actor.id,
          actorType: actor.actorType,
          role: actor.role,
          action: 'asset_upload',
          tenant,
          path: record.assetPath,
          sha256: record.sha256,
          commitHash: record.commitHash,
          status: 'ok',
          detail: `size=${record.sizeBytes} companion=${record.companionNotePath ?? 'none'}`,
        });
        sendJson(res, 201, { ok: true, asset: record });
        return;
      }

      // 4. Endpoints MCP Streamable HTTP profilés
      const profile = resolveProfileFromPath(pathname);
      if (profile && req.method === 'POST') {
        const rawBody = (await readBodyBuffer(req, 2 * 1024 * 1024)).toString('utf8');
        let rpc: JsonRpcRequest;
        try {
          rpc = JSON.parse(rawBody) as JsonRpcRequest;
        } catch {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'JSON-RPC invalide.' },
          });
          return;
        }
        const reply = await this.handleMcpRequest(rpc, actor, profile, baseUrl);
        if (!reply) {
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(res, 200, reply);
        return;
      }

      sendJson(res, 404, { error: `Route introuvable : ${req.method} ${pathname}` });
    } catch (err) {
      const kbErr =
        err instanceof KbError
          ? err
          : new KbError('INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
      sendJson(res, kbErr.statusCode, {
        error: kbErr.message,
        code: kbErr.code,
        ...(kbErr.details ? { details: kbErr.details } : {}),
      });
    }
  }

  async start(): Promise<RunningKbHubServer> {
    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : this.port;
    const url = `http://${this.host}:${actualPort}`;
    if (!this.publicBaseUrl) {
      this.publicBaseUrl = url;
    }

    return {
      server,
      url,
      port: actualPort,
      close: () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        }),
    };
  }
}
