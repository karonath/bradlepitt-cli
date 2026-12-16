import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../atomic-fs.js';
import {
  KbActor,
  KbAssetRecord,
  KbDeleteResult,
  KbDownloadTokenPayload,
  KbError,
  KbExportBundle,
  KbGrepHit,
  KbHistoryEntry,
  KbHubManifest,
  KbPromoteResult,
  KbPurgeReport,
  KbReadResult,
  KbReindexReport,
  KbRollbackResult,
  KbSearchHit,
  KbStorageAdapter,
  KbTenantRecord,
  KbTreeEntry,
  KbWriteInput,
  KbWriteResult,
  KbZone,
} from './types.js';
import { DEFAULT_ANTI_EXFILTRATION } from './security-guard.js';

const TENANT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const MAX_ASSET_BYTES = 25 * 1024 * 1024; // 25 Mo

interface TenantMetaFile {
  slug: string;
  label: string;
  kind: 'global' | 'tenant';
  archived: boolean;
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
}

function sha256Buf(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function validateTenantSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!TENANT_SLUG_RE.test(slug)) {
    throw new KbError(
      'INVALID_INPUT',
      `Slug tenant invalide : "${raw}" (attendu : minuscules, chiffres, "-" ou "_", max 49 car.).`,
    );
  }
  return slug;
}

export function normalizeKbRelPath(rawPath: string, forcedZone?: KbZone): {
  relPath: string;
  zone: KbZone;
} {
  let clean = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean || clean.includes('\0') || clean.includes('..')) {
    throw new KbError('INVALID_INPUT', `Chemin document invalide : "${rawPath}".`);
  }
  if (clean.startsWith('.git') || clean.startsWith('.tenant-meta') || clean.startsWith('assets/')) {
    throw new KbError('INVALID_INPUT', `Chemin réservé interdit à l'écriture Markdown : "${rawPath}".`);
  }

  let zone: KbZone;
  if (clean.startsWith('verified/')) {
    zone = 'verified';
    if (forcedZone && forcedZone !== 'verified') {
      throw new KbError(
        'FORBIDDEN',
        `Zone incohérente : chemin "${clean}" vs zone exigée "${forcedZone}".`,
        403,
      );
    }
  } else if (clean.startsWith('inbox/')) {
    zone = 'inbox';
    if (forcedZone && forcedZone !== 'inbox') {
      throw new KbError(
        'FORBIDDEN',
        `Zone incohérente : chemin "${clean}" vs zone exigée "${forcedZone}".`,
        403,
      );
    }
  } else {
    zone = forcedZone ?? 'verified';
    clean = `${zone}/${clean}`;
  }

  if (!clean.toLowerCase().endsWith('.md')) {
    clean = `${clean}.md`;
  }

  const segments = clean.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) {
    throw new KbError('INVALID_INPUT', `Segment de chemin invalide dans "${rawPath}".`);
  }

  return { relPath: clean, zone };
}

function normalizeReadableRelPath(rawPath: string): {
  relPath: string;
  zone: 'verified' | 'inbox' | 'root';
} {
  const clean = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean || clean.includes('\0') || clean.includes('..')) {
    throw new KbError('INVALID_INPUT', `Chemin invalide : "${rawPath}".`);
  }
  if (clean === 'INDEX.md') {
    return { relPath: 'INDEX.md', zone: 'root' };
  }
  if (clean.startsWith('verified/')) {
    return { relPath: clean, zone: 'verified' };
  }
  if (clean.startsWith('inbox/')) {
    return { relPath: clean, zone: 'inbox' };
  }
  throw new KbError(
    'INVALID_INPUT',
    `Chemin hors zone lisible : "${rawPath}" (attendu : INDEX.md, verified/... ou inbox/...).`,
  );
}

function buildSafeFtsQuery(rawQuery: string): string {
  const cleaned = rawQuery
    .normalize('NFKC')
    .replace(/["'`()[\]{}*^:~<>|\\/?!@#$%&=+,;.]/g, ' ')
    .trim();
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const unique = Array.from(new Set(tokens)).slice(0, 10);
  if (unique.length === 0) return '';
  return unique.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
}

/**
 * Groupes de concepts métier/cloud génériques (0 dépendance, 0 $) permettant à la couche hybride
 * de rapprocher une requête conceptuelle/synonyme (ex. "facture" <-> "finops" / "cost" / "budget")
 * même sans moteur d'embeddings externe.
 */
const CONCEPT_GROUPS: readonly string[][] = [
  ['facture', 'facturation', 'cout', 'couts', 'cost', 'finops', 'budget', 'prix', 'depense', 'abonnement', 'billing'],
  ['auth', 'authentification', 'oidc', 'oauth', 'sso', 'iam', 'identite', 'jwt', 'token', 'entra', 'okta'],
  ['securite', 'security', 'dlp', 'secret', 'fuite', 'rgpd', 'gdpr', 'conformite', 'audit', 'iso', 'chiffrement', 'kms'],
  ['reunion', 'meeting', 'transcript', 'compte', 'rendu', 'synchro', 'atelier', 'decision'],
  ['deploiement', 'deploy', 'docker', 'conteneur', 'container', 'lambda', 'ecs', 'fargate', 'kubernetes', 'terraform', 'infra', 'cloud'],
  ['architecture', 'archi', 'schema', 'design', 'migration', 'multi', 'tenant', 'distribue', 'ha', 'resilience'],
  ['recherche', 'search', 'grep', 'rag', 'index', 'fts', 'vector', 'semantique', 'connaissance', 'knowledge'],
];

const TOKEN_TO_CONCEPTS = new Map<string, string[]>();
CONCEPT_GROUPS.forEach((group, idx) => {
  const conceptTag = `c:${idx}`;
  for (const term of group) {
    const existing = TOKEN_TO_CONCEPTS.get(term) ?? [];
    existing.push(conceptTag);
    TOKEN_TO_CONCEPTS.set(term, existing);
  }
});

function normalizeTokensForHybrid(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function buildHybridSparseVector(text: string): Record<string, number> {
  const tokens = normalizeTokensForHybrid(text);
  const counts: Record<string, number> = {};
  const add = (k: string, w: number) => {
    counts[k] = (counts[k] ?? 0) + w;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    add(`w:${tok}`, 2.0);
    // Trigrammes de caractères (capte les racines morphologiques : chiffrer <-> chiffrage, facture <-> facturation)
    if (tok.length >= 4) {
      const padded = `_${tok}_`;
      for (let j = 0; j <= padded.length - 3; j += 1) {
        add(`g:${padded.slice(j, j + 3)}`, 0.65);
      }
    }
    const concepts = TOKEN_TO_CONCEPTS.get(tok);
    if (concepts) {
      for (const c of concepts) add(c, 2.2);
    }
  }
  let normSq = 0;
  for (const v of Object.values(counts)) normSq += v * v;
  const norm = Math.sqrt(normSq);
  if (norm === 0) return {};
  const top = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 220);
  const out: Record<string, number> = {};
  for (const [k, v] of top) out[k] = v / norm;
  return out;
}

function cosineSparseVec(a: Record<string, number>, b: Record<string, number>): number {
  let dot = 0;
  for (const k of Object.keys(a)) {
    if (b[k] !== undefined) dot += a[k] * b[k];
  }
  return dot;
}

function buildExcerpt(content: string, query: string, maxLen = 320): string {
  const compact = content.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  const terms = query
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  const norm = compact
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  let best = -1;
  for (const term of terms) {
    const idx = norm.indexOf(term);
    if (idx >= 0 && (best < 0 || idx < best)) best = idx;
  }
  if (best < 0) return `${compact.slice(0, maxLen)}…`;
  const start = Math.max(0, best - Math.floor(maxLen / 3));
  return `${start > 0 ? '…' : ''}${compact.slice(start, start + maxLen)}${start + maxLen < compact.length ? '…' : ''}`;
}

function runGit(cwd: string, args: string[], envExtra?: Record<string, string>): string {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ...(envExtra ?? {}),
    },
  });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new KbError('INTERNAL_ERROR', `Erreur Git headless (${args[0]}): ${detail || 'exit ' + res.status}`);
  }
  return (res.stdout || '').trim();
}

/**
 * Adaptateur de stockage Knowledge Hub `fs-git` (mono-nœud, zéro dépendance npm) :
 * - 1 répertoire isolé par tenant (`global` + `tenants/<slug>`) avec Git headless invisible.
 * - Verrou asynchrone sérialisé par tenant (`TenantWriteLock`) + verrou optimiste `expectedSha`.
 * - Index SQLite FTS5 strictement local au nœud + `grep` serveur + `INDEX.md` auto-maintenu.
 * - Data Plane binaire séparé dans `assets/` avec tokens HMAC-SHA256 courte durée.
 * - Purge RGPD intégrale (fichiers + .git + assets + index FTS5).
 */
export class FsGitKbStorageAdapter implements KbStorageAdapter {
  readonly kind = 'fs-git';
  readonly rootDir: string;
  private readonly tenantsDir: string;
  private readonly globalDir: string;
  private readonly manifestPath: string;
  private readonly indexDbPath: string;
  private db: DatabaseSync | null = null;
  private readonly tenantLocks = new Map<string, Promise<void>>();
  private manifest: KbHubManifest;

  constructor(rootDir: string, options: { dlpMode?: KbHubManifest['dlpMode']; customDlpTerms?: string[] } = {}) {
    this.rootDir = path.resolve(rootDir);
    this.globalDir = path.join(this.rootDir, 'global');
    this.tenantsDir = path.join(this.rootDir, 'tenants');
    this.manifestPath = path.join(this.rootDir, 'kb-hub.manifest.json');
    this.indexDbPath = path.join(this.rootDir, '.kb-index.db');

    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.tenantsDir, { recursive: true, mode: 0o700 });
    this.manifest = this.loadOrCreateManifest(options);
    this.ensureGlobalTenant();
  }

  getManifest(): KbHubManifest {
    return {
      ...this.manifest,
      customDlpTerms: [...this.manifest.customDlpTerms],
      antiExfiltration: { ...this.manifest.antiExfiltration },
    };
  }

  private loadOrCreateManifest(options: {
    dlpMode?: KbHubManifest['dlpMode'];
    customDlpTerms?: string[];
  }): KbHubManifest {
    if (fs.existsSync(this.manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8')) as KbHubManifest;
        if (parsed?.hubId && parsed?.downloadSigningSecret) {
          return parsed;
        }
      } catch {
        // Reconstruit si corrompu
      }
    }
    const created: KbHubManifest = {
      version: 1,
      hubId: `kbhub_${crypto.randomBytes(4).toString('hex')}`,
      createdAt: new Date().toISOString(),
      dlpMode: options.dlpMode ?? 'block',
      customDlpTerms: options.customDlpTerms ?? [],
      antiExfiltration: { ...DEFAULT_ANTI_EXFILTRATION },
      assetDownloadTtlSec: 180,
      downloadSigningSecret: crypto.randomBytes(32).toString('hex'),
    };
    atomicWriteJsonSync(this.manifestPath, created);
    return created;
  }

  private ensureGlobalTenant(): void {
    if (!fs.existsSync(path.join(this.globalDir, '.tenant-meta.json'))) {
      this.initializeTenantDirSync('global', 'Global Knowledge Base', 'global', {
        id: 'system@kb-hub',
        displayName: 'KB Hub System',
        actorType: 'system',
        role: 'admin',
        allowedTenants: ['*'],
        authSource: 'system',
      });
    }
  }

  private getDb(): DatabaseSync {
    if (this.db) return this.db;
    const db = new DatabaseSync(this.indexDbPath);
    try {
      fs.chmodSync(this.indexDbPath, 0o600);
    } catch {
      // Non bloquant
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS kb_docs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        zone TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        content TEXT NOT NULL,
        UNIQUE(tenant, rel_path)
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS kb_docs_fts USING fts5(
        rel_path,
        content,
        content='kb_docs',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS kb_docs_ai AFTER INSERT ON kb_docs BEGIN
        INSERT INTO kb_docs_fts(rowid, rel_path, content)
        VALUES (new.id, new.rel_path, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS kb_docs_ad AFTER DELETE ON kb_docs BEGIN
        INSERT INTO kb_docs_fts(kb_docs_fts, rowid, rel_path, content)
        VALUES ('delete', old.id, old.rel_path, old.content);
      END;

      CREATE TRIGGER IF NOT EXISTS kb_docs_au AFTER UPDATE ON kb_docs BEGIN
        INSERT INTO kb_docs_fts(kb_docs_fts, rowid, rel_path, content)
        VALUES ('delete', old.id, old.rel_path, old.content);
        INSERT INTO kb_docs_fts(rowid, rel_path, content)
        VALUES (new.id, new.rel_path, new.content);
      END;
    `);
    this.db = db;
    return db;
  }

  private upsertIndex(tenant: string, relPath: string, zone: string, sha256: string, content: string): void {
    const db = this.getDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO kb_docs (tenant, rel_path, zone, sha256, updated_at, content)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant, rel_path) DO UPDATE SET
         zone = excluded.zone,
         sha256 = excluded.sha256,
         updated_at = excluded.updated_at,
         content = excluded.content`,
    ).run(tenant, relPath, zone, sha256, now, content);
  }

  private removeFromIndex(tenant: string, relPath?: string): number {
    const db = this.getDb();
    if (relPath) {
      const info = db.prepare('DELETE FROM kb_docs WHERE tenant = ? AND rel_path = ?').run(tenant, relPath);
      return Number(info.changes ?? 0);
    }
    const info = db.prepare('DELETE FROM kb_docs WHERE tenant = ?').run(tenant);
    return Number(info.changes ?? 0);
  }

  /**
   * Sérialise toutes les mutations par tenant (supprime tout conflit `.git/index.lock`
   * en concurrence multi-agents sur un même nœud).
   */
  private async withTenantLock<T>(tenant: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.tenantLocks.get(tenant) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    this.tenantLocks.set(tenant, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tenantLocks.get(tenant) === next) {
        this.tenantLocks.delete(tenant);
      }
    }
  }

  private getTenantDir(slug: string): string {
    return slug === 'global' ? this.globalDir : path.join(this.tenantsDir, slug);
  }

  private readTenantMeta(slug: string): TenantMetaFile | null {
    const metaFile = path.join(this.getTenantDir(slug), '.tenant-meta.json');
    if (!fs.existsSync(metaFile)) return null;
    try {
      return JSON.parse(fs.readFileSync(metaFile, 'utf8')) as TenantMetaFile;
    } catch {
      return null;
    }
  }

  private countFilesInDir(dir: string): number {
    if (!fs.existsSync(dir)) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) total += this.countFilesInDir(abs);
      else if (entry.isFile()) total += 1;
    }
    return total;
  }

  private buildTenantRecord(meta: TenantMetaFile): KbTenantRecord {
    const dir = this.getTenantDir(meta.slug);
    return {
      slug: meta.slug,
      label: meta.label,
      kind: meta.kind,
      archived: Boolean(meta.archived),
      ...(meta.archivedAt ? { archivedAt: meta.archivedAt } : {}),
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      docCount: this.countFilesInDir(path.join(dir, 'verified')),
      inboxCount: this.countFilesInDir(path.join(dir, 'inbox')),
      assetCount: this.countFilesInDir(path.join(dir, 'assets')),
    };
  }

  private walkZoneFiles(tenantDir: string, zoneDirName: 'verified' | 'inbox' | 'assets'): KbTreeEntry[] {
    const startDir = path.join(tenantDir, zoneDirName);
    if (!fs.existsSync(startDir)) return [];
    const results: KbTreeEntry[] = [];
    const walk = (absDir: string, relPrefix: string) => {
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const abs = path.join(absDir, entry.name);
        const rel = `${relPrefix}/${entry.name}`;
        if (entry.isDirectory()) {
          walk(abs, rel);
        } else if (entry.isFile()) {
          const st = fs.statSync(abs);
          const buf = fs.readFileSync(abs);
          results.push({
            path: rel,
            zone: zoneDirName,
            sizeBytes: st.size,
            updatedAt: st.mtime.toISOString(),
            sha256: sha256Buf(buf),
          });
        }
      }
    };
    walk(startDir, zoneDirName);
    return results.sort((a, b) => a.path.localeCompare(b.path));
  }

  private regenerateIndexMd(slug: string, label: string): void {
    const dir = this.getTenantDir(slug);
    const verified = this.walkZoneFiles(dir, 'verified');
    const inbox = this.walkZoneFiles(dir, 'inbox');
    const assets = this.walkZoneFiles(dir, 'assets');

    const lines = [
      `# Knowledge Base — ${label} (\`${slug}\`)`,
      '',
      `> Sommaire auto-maintenu. Utilise \`kb_grep\`, \`kb_search\` puis \`kb_read\` (par lignes) pour naviguer sans surcoût.`,
      '',
      `## Verified (${verified.length})`,
      ...(verified.length > 0
        ? verified.map((f) => `- \`${f.path}\` (${f.sizeBytes} o · maj ${f.updatedAt.slice(0, 10)})`)
        : ['- _(aucune fiche validée pour l’instant)_']),
      '',
      `## Inbox / En attente de revue (${inbox.length})`,
      ...(inbox.length > 0
        ? inbox.map((f) => `- \`${f.path}\` (${f.sizeBytes} o · maj ${f.updatedAt.slice(0, 10)})`)
        : ['- _(vide)_']),
      '',
      `## Assets binaires (${assets.length})`,
      ...(assets.length > 0
        ? assets.map((f) => `- \`${f.path}\` (${f.sizeBytes} o)`)
        : ['- _(aucune pièce jointe)_']),
      '',
    ];
    const content = lines.join('\n');
    atomicWriteFileSync(path.join(dir, 'INDEX.md'), content);
    this.upsertIndex(slug, 'INDEX.md', 'root', sha256Buf(content), content);
  }

  private gitCommitTenant(tenantDir: string, actor: KbActor, message: string): string {
    runGit(tenantDir, ['add', '-A']);
    const status = runGit(tenantDir, ['status', '--porcelain']);
    if (!status) {
      return runGit(tenantDir, ['rev-parse', 'HEAD']);
    }
    const safeName = (actor.displayName || actor.id).replace(/[<>"]/g, '').trim() || 'kb-actor';
    const safeEmail = actor.id.includes('@') ? actor.id : `${actor.id.replace(/[^a-zA-Z0-9._-]/g, '_')}@kb.local`;
    runGit(
      tenantDir,
      ['commit', '-m', message, '--author', `${safeName} <${safeEmail}>`],
      {
        GIT_COMMITTER_NAME: 'Brad KB Hub',
        GIT_COMMITTER_EMAIL: 'kb-hub@local',
      },
    );
    return runGit(tenantDir, ['rev-parse', 'HEAD']);
  }

  private initializeTenantDirSync(
    slug: string,
    label: string,
    kind: 'global' | 'tenant',
    actor: KbActor,
  ): TenantMetaFile {
    const dir = this.getTenantDir(slug);
    fs.mkdirSync(path.join(dir, 'verified', 'architecture'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, 'verified', 'decisions'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, 'verified', 'context'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true, mode: 0o700 });

    const now = new Date().toISOString();
    const meta: TenantMetaFile = {
      slug,
      label,
      kind,
      archived: false,
      createdAt: now,
      updatedAt: now,
    };
    atomicWriteJsonSync(path.join(dir, '.tenant-meta.json'), meta);

    // Fichier contextuel minimal de démarrage
    const overviewPath = path.join(dir, 'verified', 'context', 'overview.md');
    if (!fs.existsSync(overviewPath)) {
      const starter = [
        `# ${label}`,
        '',
        `- **Tenant :** \`${slug}\``,
        `- **Type :** ${kind}`,
        `- **Créé le :** ${now.slice(0, 10)}`,
        '',
        '## Contexte & Périmètre',
        '_À compléter avec les faits vérifiés, contacts clés et liens de référence._',
        '',
      ].join('\n');
      atomicWriteFileSync(overviewPath, starter);
      this.upsertIndex(slug, 'verified/context/overview.md', 'verified', sha256Buf(starter), starter);
    }

    this.regenerateIndexMd(slug, label);

    if (!fs.existsSync(path.join(dir, '.git'))) {
      runGit(dir, ['init']);
      runGit(dir, ['config', 'user.name', 'Brad KB Hub']);
      runGit(dir, ['config', 'user.email', 'kb-hub@local']);
    }
    this.gitCommitTenant(dir, actor, `init(${slug}): initialize tenant structure`);
    return meta;
  }

  async listTenants(): Promise<KbTenantRecord[]> {
    const records: KbTenantRecord[] = [];
    const globalMeta = this.readTenantMeta('global');
    if (globalMeta) records.push(this.buildTenantRecord(globalMeta));

    if (fs.existsSync(this.tenantsDir)) {
      for (const entry of fs.readdirSync(this.tenantsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const meta = this.readTenantMeta(entry.name);
        if (meta) records.push(this.buildTenantRecord(meta));
      }
    }
    return records.sort((a, b) => {
      if (a.slug === 'global') return -1;
      if (b.slug === 'global') return 1;
      return a.slug.localeCompare(b.slug);
    });
  }

  async getTenant(slug: string): Promise<KbTenantRecord | null> {
    const clean = validateTenantSlug(slug);
    const meta = this.readTenantMeta(clean);
    return meta ? this.buildTenantRecord(meta) : null;
  }

  async createTenant(slugRaw: string, label: string | undefined, actor: KbActor): Promise<KbTenantRecord> {
    const slug = validateTenantSlug(slugRaw);
    if (slug === 'global') {
      const existing = await this.getTenant('global');
      if (existing) return existing;
    }
    return this.withTenantLock(slug, () => {
      const existing = this.readTenantMeta(slug);
      if (existing) {
        throw new KbError('CONFLICT', `Le tenant "${slug}" existe déjà.`);
      }
      const meta = this.initializeTenantDirSync(slug, (label || slug).trim(), 'tenant', actor);
      return this.buildTenantRecord(meta);
    });
  }

  async archiveTenant(slugRaw: string, archived: boolean, actor: KbActor): Promise<KbTenantRecord> {
    const slug = validateTenantSlug(slugRaw);
    if (slug === 'global' && archived) {
      throw new KbError('INVALID_INPUT', 'Le tenant "global" ne peut pas être archivé.');
    }
    return this.withTenantLock(slug, () => {
      const meta = this.readTenantMeta(slug);
      if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
      const now = new Date().toISOString();
      meta.archived = archived;
      meta.updatedAt = now;
      if (archived) meta.archivedAt = now;
      else delete meta.archivedAt;
      const dir = this.getTenantDir(slug);
      atomicWriteJsonSync(path.join(dir, '.tenant-meta.json'), meta);
      this.gitCommitTenant(dir, actor, `${archived ? 'archive' : 'unarchive'}(${slug})`);
      return this.buildTenantRecord(meta);
    });
  }

  async purgeTenant(slugRaw: string, actor: KbActor): Promise<KbPurgeReport> {
    const slug = validateTenantSlug(slugRaw);
    if (slug === 'global') {
      throw new KbError('INVALID_INPUT', 'Le tenant "global" ne peut pas être purgé.');
    }
    void actor;
    return this.withTenantLock(slug, () => {
      const dir = this.getTenantDir(slug);
      const meta = this.readTenantMeta(slug);
      if (!meta || !fs.existsSync(dir)) {
        throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
      }
      const removedFiles =
        this.countFilesInDir(path.join(dir, 'verified')) +
        this.countFilesInDir(path.join(dir, 'inbox')) +
        1; // INDEX.md
      const removedAssets = this.countFilesInDir(path.join(dir, 'assets'));
      const removedIndexEntries = this.removeFromIndex(slug);
      fs.rmSync(dir, { recursive: true, force: true });
      return {
        tenant: slug,
        purgedAt: new Date().toISOString(),
        removedFiles,
        removedIndexEntries,
        removedAssets,
      };
    });
  }

  async listTree(
    slugRaw: string,
    options: { zone?: 'verified' | 'inbox' | 'assets' | 'all' } = {},
  ): Promise<KbTreeEntry[]> {
    const slug = validateTenantSlug(slugRaw);
    const meta = this.readTenantMeta(slug);
    if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
    const dir = this.getTenantDir(slug);
    const zone = options.zone ?? 'all';
    const entries: KbTreeEntry[] = [];

    if (zone === 'all') {
      const idxFile = path.join(dir, 'INDEX.md');
      if (fs.existsSync(idxFile)) {
        const st = fs.statSync(idxFile);
        entries.push({
          path: 'INDEX.md',
          zone: 'root',
          sizeBytes: st.size,
          updatedAt: st.mtime.toISOString(),
          sha256: sha256Buf(fs.readFileSync(idxFile)),
        });
      }
      entries.push(...this.walkZoneFiles(dir, 'verified'));
      entries.push(...this.walkZoneFiles(dir, 'inbox'));
      entries.push(...this.walkZoneFiles(dir, 'assets'));
      return entries;
    }
    return this.walkZoneFiles(dir, zone);
  }

  async readDocument(
    slugRaw: string,
    rawPath: string,
    options: { startLine?: number; endLine?: number } = {},
  ): Promise<KbReadResult> {
    const slug = validateTenantSlug(slugRaw);
    const meta = this.readTenantMeta(slug);
    if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
    const { relPath, zone } = normalizeReadableRelPath(rawPath);
    const abs = path.join(this.getTenantDir(slug), relPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new KbError('NOT_FOUND', `Document introuvable : "${slug}/${relPath}".`);
    }
    const raw = fs.readFileSync(abs, 'utf8');
    const st = fs.statSync(abs);
    const lines = raw.split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = Math.max(1, Math.min(totalLines, options.startLine ?? 1));
    const endLine = Math.max(startLine, Math.min(totalLines, options.endLine ?? totalLines));
    const content = lines.slice(startLine - 1, endLine).join('\n');

    return {
      tenant: slug,
      path: relPath,
      zone,
      content,
      sha256: sha256Buf(raw),
      totalLines,
      startLine,
      endLine,
      updatedAt: st.mtime.toISOString(),
    };
  }

  async writeDocument(
    input: KbWriteInput,
    actor: KbActor,
    dlpRedactedCount = 0,
  ): Promise<KbWriteResult> {
    const slug = validateTenantSlug(input.tenant);
    const { relPath, zone } = normalizeKbRelPath(input.path, input.zone);

    return this.withTenantLock(slug, () => {
      const meta = this.readTenantMeta(slug);
      if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
      if (meta.archived) {
        throw new KbError('TENANT_ARCHIVED', `Tenant "${slug}" archivé (lecture seule).`);
      }

      const dir = this.getTenantDir(slug);
      const abs = path.join(dir, relPath);
      const existed = fs.existsSync(abs);

      // Verrouillage optimiste (`expectedSha`) contre les écrasements concurrents
      if (input.expectedSha !== undefined) {
        const currentSha = existed ? sha256Buf(fs.readFileSync(abs, 'utf8')) : '';
        if (input.expectedSha !== currentSha) {
          throw new KbError(
            'CONFLICT',
            `Conflit de version sur "${slug}/${relPath}" : SHA attendu "${input.expectedSha || '(création)'}", SHA actuel "${currentSha || '(absent)'}". Relis le document avant d'écrire.`,
            409,
            { expectedSha: input.expectedSha, actualSha: currentSha },
          );
        }
      }

      const body = input.content.endsWith('\n') ? input.content : `${input.content}\n`;
      atomicWriteFileSync(abs, body);
      const sha256 = sha256Buf(body);
      this.upsertIndex(slug, relPath, zone, sha256, body);

      meta.updatedAt = new Date().toISOString();
      atomicWriteJsonSync(path.join(dir, '.tenant-meta.json'), meta);
      this.regenerateIndexMd(slug, meta.label);

      const commitMsg =
        (input.message?.trim() || `${existed ? 'update' : 'create'}(${slug}): ${relPath}`) +
        (input.source ? ` [source: ${input.source}]` : '') +
        ` [actor:${actor.actorType}:${actor.id}]`;
      const commitHash = this.gitCommitTenant(dir, actor, commitMsg);

      return {
        tenant: slug,
        path: relPath,
        zone,
        sha256,
        commitHash,
        created: !existed,
        dlpRedactedCount,
        updatedAt: meta.updatedAt,
      };
    });
  }

  async deleteDocument(
    slugRaw: string,
    rawPath: string,
    actor: KbActor,
    reason?: string,
  ): Promise<KbDeleteResult> {
    const slug = validateTenantSlug(slugRaw);
    const { relPath, zone } = normalizeKbRelPath(rawPath);

    return this.withTenantLock(slug, () => {
      const meta = this.readTenantMeta(slug);
      if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
      if (meta.archived) {
        throw new KbError('TENANT_ARCHIVED', `Tenant "${slug}" archivé (lecture seule).`);
      }

      const dir = this.getTenantDir(slug);
      const abs = path.join(dir, relPath);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        throw new KbError('NOT_FOUND', `Document introuvable : "${slug}/${relPath}".`);
      }
      const deletedSha256 = sha256Buf(fs.readFileSync(abs, 'utf8'));
      fs.unlinkSync(abs);
      this.removeFromIndex(slug, relPath);

      meta.updatedAt = new Date().toISOString();
      atomicWriteJsonSync(path.join(dir, '.tenant-meta.json'), meta);
      this.regenerateIndexMd(slug, meta.label);

      const commitHash = this.gitCommitTenant(
        dir,
        actor,
        `delete(${slug}): ${relPath}${reason ? ` (${reason.trim()})` : ''} [actor:${actor.actorType}:${actor.id}]`,
      );
      return {
        tenant: slug,
        path: relPath,
        zone,
        deletedSha256,
        commitHash,
        deletedAt: meta.updatedAt,
      };
    });
  }

  async promoteDocument(
    slugRaw: string,
    inboxPathRaw: string,
    targetVerifiedPathRaw: string,
    actor: KbActor,
    note?: string,
  ): Promise<KbPromoteResult> {
    const slug = validateTenantSlug(slugRaw);
    const { relPath: fromPath } = normalizeKbRelPath(inboxPathRaw, 'inbox');
    const { relPath: toPath } = normalizeKbRelPath(targetVerifiedPathRaw, 'verified');

    return this.withTenantLock(slug, () => {
      const meta = this.readTenantMeta(slug);
      if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
      if (meta.archived) {
        throw new KbError('TENANT_ARCHIVED', `Tenant "${slug}" archivé (lecture seule).`);
      }

      const dir = this.getTenantDir(slug);
      const absFrom = path.join(dir, fromPath);
      if (!fs.existsSync(absFrom)) {
        throw new KbError('NOT_FOUND', `Brouillon inbox introuvable : "${slug}/${fromPath}".`);
      }
      const content = fs.readFileSync(absFrom, 'utf8');
      const absTo = path.join(dir, toPath);
      atomicWriteFileSync(absTo, content);
      fs.unlinkSync(absFrom);

      const sha256 = sha256Buf(content);
      this.removeFromIndex(slug, fromPath);
      this.upsertIndex(slug, toPath, 'verified', sha256, content);

      meta.updatedAt = new Date().toISOString();
      atomicWriteJsonSync(path.join(dir, '.tenant-meta.json'), meta);
      this.regenerateIndexMd(slug, meta.label);

      const commitHash = this.gitCommitTenant(
        dir,
        actor,
        `promote(${slug}): ${fromPath} -> ${toPath}${note ? ` (${note.trim()})` : ''} [actor:${actor.actorType}:${actor.id}]`,
      );

      return {
        tenant: slug,
        fromPath,
        toPath,
        sha256,
        commitHash,
        promotedAt: meta.updatedAt,
      };
    });
  }

  async grep(
    slugRaw: string,
    pattern: string,
    options: { zone?: 'verified' | 'inbox' | 'all'; caseSensitive?: boolean; maxMatches?: number } = {},
  ): Promise<KbGrepHit[]> {
    const slug = validateTenantSlug(slugRaw);
    const meta = this.readTenantMeta(slug);
    if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
    const cleanPattern = pattern.trim();
    if (!cleanPattern) return [];

    let regex: RegExp;
    try {
      regex = new RegExp(cleanPattern, options.caseSensitive ? '' : 'i');
    } catch {
      const escaped = cleanPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      regex = new RegExp(escaped, options.caseSensitive ? '' : 'i');
    }

    const dir = this.getTenantDir(slug);
    const zone = options.zone ?? 'all';
    const maxMatches = Math.max(1, Math.min(100, options.maxMatches ?? 30));
    const files: Array<{ relPath: string; zone: 'verified' | 'inbox' | 'root' }> = [];

    if (zone === 'all' || zone === 'verified') {
      for (const f of this.walkZoneFiles(dir, 'verified')) {
        files.push({ relPath: f.path, zone: 'verified' });
      }
    }
    if (zone === 'all' || zone === 'inbox') {
      for (const f of this.walkZoneFiles(dir, 'inbox')) {
        files.push({ relPath: f.path, zone: 'inbox' });
      }
    }

    const hits: KbGrepHit[] = [];
    for (const file of files) {
      if (hits.length >= maxMatches) break;
      const raw = fs.readFileSync(path.join(dir, file.relPath), 'utf8');
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (regex.test(lines[i])) {
          hits.push({
            tenant: slug,
            path: file.relPath,
            zone: file.zone,
            line: i + 1,
            text: lines[i].slice(0, 300),
          });
          if (hits.length >= maxMatches) break;
        }
      }
    }
    return hits;
  }

  async search(
    slugRaw: string,
    query: string,
    options: { zone?: 'verified' | 'inbox' | 'all'; limit?: number } = {},
  ): Promise<KbSearchHit[]> {
    const slug = validateTenantSlug(slugRaw);
    const meta = this.readTenantMeta(slug);
    if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);

    const ftsQuery = buildSafeFtsQuery(query);
    if (!ftsQuery) return [];

    const db = this.getDb();
    const limit = Math.max(1, Math.min(30, options.limit ?? 8));
    const zone = options.zone ?? 'all';

    // 1. Score lexical FTS5 BM25
    const ftsRows =
      zone === 'all'
        ? (db
            .prepare(
              `SELECT d.tenant, d.rel_path, d.zone, d.content, bm25(kb_docs_fts, 2.0, 1.0) AS rank
               FROM kb_docs_fts
               JOIN kb_docs d ON d.id = kb_docs_fts.rowid
               WHERE kb_docs_fts MATCH ? AND d.tenant = ?
               ORDER BY rank ASC
               LIMIT ?`,
            )
            .all(ftsQuery, slug, limit * 2) as Array<{
            tenant: string;
            rel_path: string;
            zone: 'verified' | 'inbox' | 'root';
            content: string;
            rank: number;
          }>)
        : (db
            .prepare(
              `SELECT d.tenant, d.rel_path, d.zone, d.content, bm25(kb_docs_fts, 2.0, 1.0) AS rank
               FROM kb_docs_fts
               JOIN kb_docs d ON d.id = kb_docs_fts.rowid
               WHERE kb_docs_fts MATCH ? AND d.tenant = ? AND d.zone = ?
               ORDER BY rank ASC
               LIMIT ?`,
            )
            .all(ftsQuery, slug, zone, limit * 2) as Array<{
            tenant: string;
            rel_path: string;
            zone: 'verified' | 'inbox' | 'root';
            content: string;
            rank: number;
          }>);

    const bm25Scores = new Map<string, { row: (typeof ftsRows)[number]; score: number }>();
    for (const r of ftsRows) {
      bm25Scores.set(r.rel_path, {
        row: r,
        score: 1 / (1 + Math.abs(Number(r.rank) || 0)),
      });
    }

    // 2. Score hybride (trigrammes morphologiques + concepts métier) pour rattraper synonymes & variantes
    const queryVec = buildHybridSparseVector(query);
    const allTenantRows =
      zone === 'all'
        ? (db
            .prepare(
              `SELECT tenant, rel_path, zone, content FROM kb_docs WHERE tenant = ?`,
            )
            .all(slug) as Array<{
            tenant: string;
            rel_path: string;
            zone: 'verified' | 'inbox' | 'root';
            content: string;
          }>)
        : (db
            .prepare(
              `SELECT tenant, rel_path, zone, content FROM kb_docs WHERE tenant = ? AND zone = ?`,
            )
            .all(slug, zone) as Array<{
            tenant: string;
            rel_path: string;
            zone: 'verified' | 'inbox' | 'root';
            content: string;
          }>);

    const merged: KbSearchHit[] = [];
    for (const doc of allTenantRows) {
      const bm25 = bm25Scores.get(doc.rel_path)?.score ?? 0;
      const docVec = buildHybridSparseVector(`${doc.rel_path} ${doc.content.slice(0, 12_000)}`);
      const sim = cosineSparseVec(queryVec, docVec);
      // Ignore les documents sans match lexical ni proximité sémantique/morphologique suffisante
      if (bm25 === 0 && sim < 0.14) continue;
      const combined = bm25 > 0 ? 0.65 * bm25 + 0.35 * sim : sim * 0.85;
      merged.push({
        tenant: doc.tenant,
        path: doc.rel_path,
        zone: doc.zone,
        score: Number(combined.toFixed(4)),
        excerpt: buildExcerpt(doc.content, query),
      });
    }

    return merged.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  async history(
    slugRaw: string,
    options: { path?: string; limit?: number; includeDiff?: boolean } = {},
  ): Promise<KbHistoryEntry[]> {
    const slug = validateTenantSlug(slugRaw);
    const meta = this.readTenantMeta(slug);
    if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);

    const dir = this.getTenantDir(slug);
    const limit = Math.max(1, Math.min(50, options.limit ?? 15));
    const gitArgs = [
      'log',
      `-n`,
      String(limit),
      '--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s',
    ];
    let targetPath: string | undefined;
    if (options.path?.trim()) {
      targetPath = normalizeReadableRelPath(options.path).relPath;
      gitArgs.push('--', targetPath);
    }

    const out = runGit(dir, gitArgs);
    if (!out) return [];
    const entries: KbHistoryEntry[] = [];
    for (const line of out.split(/\r?\n/)) {
      const parts = line.split('\x1f');
      if (parts.length < 6) continue;
      const entry: KbHistoryEntry = {
        commitHash: parts[0],
        shortHash: parts[1],
        authorName: parts[2],
        authorEmail: parts[3],
        date: parts[4],
        subject: parts[5],
      };
      if (options.includeDiff) {
        const diffArgs = ['show', '--format=', '--unified=2', entry.commitHash];
        if (targetPath) diffArgs.push('--', targetPath);
        entry.diff = runGit(dir, diffArgs).slice(0, 4000);
      }
      entries.push(entry);
    }
    return entries;
  }

  async rollback(
    slugRaw: string,
    rawPath: string,
    commitHash: string,
    actor: KbActor,
  ): Promise<KbRollbackResult> {
    const slug = validateTenantSlug(slugRaw);
    if (!/^[a-f0-9]{7,40}$/i.test(commitHash.trim())) {
      throw new KbError('INVALID_INPUT', `Hash de commit invalide : "${commitHash}".`);
    }
    const { relPath, zone } = normalizeKbRelPath(rawPath);

    return this.withTenantLock(slug, () => {
      const meta = this.readTenantMeta(slug);
      if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
      if (meta.archived) {
        throw new KbError('TENANT_ARCHIVED', `Tenant "${slug}" archivé (lecture seule).`);
      }

      const dir = this.getTenantDir(slug);
      const content = runGit(dir, ['show', `${commitHash.trim()}:${relPath}`]);
      const abs = path.join(dir, relPath);
      const body = content.endsWith('\n') ? content : `${content}\n`;
      atomicWriteFileSync(abs, body);
      const sha256 = sha256Buf(body);
      this.upsertIndex(slug, relPath, zone, sha256, body);

      meta.updatedAt = new Date().toISOString();
      atomicWriteJsonSync(path.join(dir, '.tenant-meta.json'), meta);
      this.regenerateIndexMd(slug, meta.label);

      const newCommitHash = this.gitCommitTenant(
        dir,
        actor,
        `rollback(${slug}): restore ${relPath} from ${commitHash.trim().slice(0, 7)} [actor:${actor.actorType}:${actor.id}]`,
      );
      return {
        tenant: slug,
        path: relPath,
        restoredFromCommit: commitHash.trim(),
        newCommitHash,
        sha256,
      };
    });
  }

  async storeAsset(input: {
    tenant: string;
    fileName: string;
    mimeType: string;
    bytes: Buffer;
    extractedMarkdown?: string;
    companionZone?: KbZone;
    actor: KbActor;
  }): Promise<KbAssetRecord> {
    const slug = validateTenantSlug(input.tenant);
    if (input.bytes.length === 0 || input.bytes.length > MAX_ASSET_BYTES) {
      throw new KbError(
        'INVALID_INPUT',
        `Taille de pièce jointe invalide (${input.bytes.length} octets, max ${MAX_ASSET_BYTES}).`,
      );
    }
    const safeName = path
      .basename(input.fileName)
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 120);
    if (!safeName || safeName.startsWith('.')) {
      throw new KbError('INVALID_INPUT', `Nom de fichier asset invalide : "${input.fileName}".`);
    }

    return this.withTenantLock(slug, () => {
      const meta = this.readTenantMeta(slug);
      if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
      if (meta.archived) {
        throw new KbError('TENANT_ARCHIVED', `Tenant "${slug}" archivé (lecture seule).`);
      }

      const dir = this.getTenantDir(slug);
      const assetRelPath = `assets/${safeName}`;
      const absAsset = path.join(dir, assetRelPath);
      fs.mkdirSync(path.dirname(absAsset), { recursive: true, mode: 0o700 });
      fs.writeFileSync(absAsset, input.bytes, { mode: 0o600 });
      const sha256 = sha256Buf(input.bytes);

      let companionNotePath: string | undefined;
      if (input.extractedMarkdown?.trim()) {
        const zone: KbZone = input.companionZone ?? 'inbox';
        const baseNoExt = safeName.replace(/\.[^.]+$/, '');
        companionNotePath = `${zone}/asset-${baseNoExt}.md`;
        const noteBody = [
          `# Asset : ${safeName}`,
          '',
          `- **Asset path :** \`${assetRelPath}\``,
          `- **MIME :** \`${input.mimeType}\``,
          `- **SHA-256 :** \`${sha256}\``,
          `- **Taille :** ${input.bytes.length} octets`,
          `- **Importé par :** ${input.actor.id} (${input.actor.actorType})`,
          '',
          '## Contenu extrait',
          '',
          input.extractedMarkdown.trim(),
          '',
        ].join('\n');
        atomicWriteFileSync(path.join(dir, companionNotePath), noteBody);
        this.upsertIndex(slug, companionNotePath, zone, sha256Buf(noteBody), noteBody);
      }

      meta.updatedAt = new Date().toISOString();
      atomicWriteJsonSync(path.join(dir, '.tenant-meta.json'), meta);
      this.regenerateIndexMd(slug, meta.label);

      const commitHash = this.gitCommitTenant(
        dir,
        input.actor,
        `asset(${slug}): upload ${safeName} [actor:${input.actor.actorType}:${input.actor.id}]`,
      );

      return {
        tenant: slug,
        assetPath: assetRelPath,
        fileName: safeName,
        mimeType: input.mimeType,
        sizeBytes: input.bytes.length,
        sha256,
        ...(companionNotePath ? { companionNotePath } : {}),
        commitHash,
        uploadedAt: meta.updatedAt,
      };
    });
  }

  async readAssetBytes(
    slugRaw: string,
    assetPathRaw: string,
  ): Promise<{ bytes: Buffer; fileName: string; sha256: string }> {
    const slug = validateTenantSlug(slugRaw);
    const clean = assetPathRaw.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!clean.startsWith('assets/') || clean.includes('..') || clean.includes('\0')) {
      throw new KbError('INVALID_INPUT', `Chemin asset invalide : "${assetPathRaw}".`);
    }
    const abs = path.join(this.getTenantDir(slug), clean);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new KbError('NOT_FOUND', `Asset introuvable : "${slug}/${clean}".`);
    }
    const bytes = fs.readFileSync(abs);
    return {
      bytes,
      fileName: path.basename(abs),
      sha256: sha256Buf(bytes),
    };
  }

  /**
   * Reconstruit intégralement l'index SQLite FTS5 depuis les fichiers Markdown sur disque
   * (garantit l'auto-réparation si `.kb-index.db` est supprimé ou corrompu).
   */
  async reindexAll(): Promise<KbReindexReport> {
    const t0 = Date.now();
    // Ferme et recrée proprement l'index SQLite FTS5 si corrompu ou obsolète
    this.close();
    for (const suffix of ['', '-wal', '-shm']) {
      const f = `${this.indexDbPath}${suffix}`;
      if (fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
        } catch {
          // Non bloquant
        }
      }
    }
    const db = this.getDb();
    db.exec('DELETE FROM kb_docs');

    const tenants = await this.listTenants();
    let docsIndexed = 0;
    for (const t of tenants) {
      const dir = this.getTenantDir(t.slug);
      const idxPath = path.join(dir, 'INDEX.md');
      if (fs.existsSync(idxPath)) {
        const raw = fs.readFileSync(idxPath, 'utf8');
        this.upsertIndex(t.slug, 'INDEX.md', 'root', sha256Buf(raw), raw);
        docsIndexed += 1;
      }
      for (const zone of ['verified', 'inbox'] as const) {
        for (const entry of this.walkZoneFiles(dir, zone)) {
          if (!entry.path.toLowerCase().endsWith('.md')) continue;
          const raw = fs.readFileSync(path.join(dir, entry.path), 'utf8');
          this.upsertIndex(t.slug, entry.path, zone, sha256Buf(raw), raw);
          docsIndexed += 1;
        }
      }
    }
    return {
      tenantsScanned: tenants.length,
      docsIndexed,
      durationMs: Date.now() - t0,
    };
  }

  /**
   * Exporte un tenant complet en bundle portable vérifié SHA-256 (réversibilité / migration stockage).
   */
  async exportTenantBundle(
    slugRaw: string,
    options: { includeAssets?: boolean } = {},
  ): Promise<KbExportBundle> {
    const slug = validateTenantSlug(slugRaw);
    const meta = this.readTenantMeta(slug);
    if (!meta) throw new KbError('NOT_FOUND', `Tenant introuvable : "${slug}".`);
    const dir = this.getTenantDir(slug);
    const documents: KbExportBundle['documents'] = [];
    for (const zone of ['verified', 'inbox'] as const) {
      for (const entry of this.walkZoneFiles(dir, zone)) {
        if (!entry.path.toLowerCase().endsWith('.md')) continue;
        const content = fs.readFileSync(path.join(dir, entry.path), 'utf8');
        documents.push({
          path: entry.path,
          zone,
          sha256: sha256Buf(content),
          content,
        });
      }
    }
    const assets: KbExportBundle['assets'] = [];
    if (options.includeAssets !== false) {
      for (const entry of this.walkZoneFiles(dir, 'assets')) {
        const bytes = fs.readFileSync(path.join(dir, entry.path));
        assets.push({
          path: entry.path,
          fileName: path.basename(entry.path),
          sha256: sha256Buf(bytes),
          sizeBytes: bytes.length,
          base64: bytes.toString('base64'),
        });
      }
    }
    return {
      format: 'brad-kb-tenant-export',
      version: 1,
      tenant: slug,
      label: meta.label,
      exportedAt: new Date().toISOString(),
      documents,
      assets,
    };
  }

  createDownloadToken(tenant: string, assetPath: string, actorId: string, ttlSec?: number): string {
    const ttl = Math.max(15, Math.min(600, ttlSec ?? this.manifest.assetDownloadTtlSec));
    const payload: KbDownloadTokenPayload = {
      tenant: validateTenantSlug(tenant),
      assetPath: assetPath.replace(/\\/g, '/').replace(/^\/+/, ''),
      actorId,
      exp: Math.floor(Date.now() / 1000) + ttl,
      nonce: crypto.randomBytes(6).toString('hex'),
    };
    const bodyB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.manifest.downloadSigningSecret)
      .update(bodyB64)
      .digest('base64url');
    return `${bodyB64}.${sig}`;
  }

  verifyDownloadToken(token: string): KbDownloadTokenPayload {
    const parts = token.trim().split('.');
    if (parts.length !== 2) {
      throw new KbError('UNAUTHORIZED', 'Token de téléchargement malformé.');
    }
    const [bodyB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.manifest.downloadSigningSecret)
      .update(bodyB64)
      .digest('base64url');
    const a = Buffer.from(sigB64, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new KbError('UNAUTHORIZED', 'Signature de token de téléchargement invalide.');
    }
    let payload: KbDownloadTokenPayload;
    try {
      payload = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8')) as KbDownloadTokenPayload;
    } catch {
      throw new KbError('UNAUTHORIZED', 'Payload de token de téléchargement illisible.');
    }
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
      throw new KbError('UNAUTHORIZED', 'Lien de téléchargement expiré.');
    }
    return payload;
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore
      }
      this.db = null;
    }
  }
}
