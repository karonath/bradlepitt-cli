import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Mode } from './types.js';

export interface IndexedVaultFileMeta {
  folderId: string;
  relPath: string;
  absPath: string;
  fileName: string;
  ext: string;
  sizeBytes: number;
  mtimeMs: number;
  sha256: string;
}

export interface VaultSearchHit {
  folderId: string;
  relPath: string;
  fileName: string;
  chunkIdx: number;
  score: number;
  excerpt: string;
}

export interface VaultIndexStats {
  mode: Mode;
  filesCount: number;
  chunksCount: number;
  dbPath: string | null;
  dbBytes: number;
  lastIndexedAt: string | null;
}

/**
 * Construit une requête FTS5 sûre à partir d'une question utilisateur en langage naturel :
 * - Supprime la ponctuation/opérateurs FTS5 dangereux (AND, OR, NOT, NEAR, ^, *, :)
 * - Garde les tokens >= 2 car. (max 10 termes) liés par OR pour tolérer les phrases longues
 *   tout en laissant bm25() favoriser les documents contenant plusieurs termes.
 */
export function buildSafeFts5Query(rawQuery: string): string {
  const cleaned = rawQuery
    .normalize('NFKC')
    .replace(/["'`()[\]{}*^:~<>|\\/?!@#$%&=+,;.]/g, ' ')
    .trim();
  const stopWords = new Set([
    'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'au', 'aux', 'et', 'ou', 'en', 'dans',
    'sur', 'pour', 'par', 'avec', 'sans', 'qui', 'que', 'quoi', 'est', 'sont', 'etre', 'avoir',
    'ce', 'cet', 'cette', 'ces', 'mon', 'ton', 'son', 'mes', 'tes', 'ses', 'nous', 'vous',
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'not', 'near', 'or',
  ]);
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !stopWords.has(t.toLowerCase()));
  const unique = Array.from(new Set(tokens)).slice(0, 10);
  if (unique.length === 0) return '';
  return unique.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
}

function buildCenteredExcerpt(content: string, query: string, maxLen = 420): string {
  const compact = content.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  const terms = query
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);
  const normCompact = compact
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  let bestPos = -1;
  for (const term of terms) {
    const idx = normCompact.indexOf(term);
    if (idx >= 0 && (bestPos < 0 || idx < bestPos)) {
      bestPos = idx;
    }
  }
  if (bestPos < 0) return `${compact.slice(0, maxLen)}…`;
  const start = Math.max(0, bestPos - Math.floor(maxLen / 3));
  const slice = compact.slice(start, start + maxLen);
  return `${start > 0 ? '…' : ''}${slice}${start + maxLen < compact.length ? '…' : ''}`;
}

/**
 * Index documentaire local SQLite + FTS5 physiquement cloisonné par mode :
 * - `state/vault-index-pro.db` (mode PRO uniquement, chmod 0600)
 * - `state/vault-index-perso.db` (mode PERSO uniquement, chmod 0600)
 *
 * Zéro dépendance externe (utilise `node:sqlite` intégré à Node.js), mode WAL crash-safe,
 * et étanchéité physique PRO <-> PERSO garantie au niveau fichier disque.
 */
export class VaultIndexDb {
  private readonly stateDir?: string;
  private readonly dbs: Partial<Record<Mode, DatabaseSync>> = {};
  private readonly dbPaths: Partial<Record<Mode, string>> = {};

  constructor(stateDir?: string) {
    this.stateDir = stateDir ? path.resolve(stateDir) : undefined;
    if (this.stateDir) {
      fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    }
  }

  private getDb(mode: Mode): DatabaseSync {
    const existing = this.dbs[mode];
    if (existing) return existing;

    const dbPath = this.stateDir
      ? path.join(this.stateDir, `vault-index-${mode}.db`)
      : ':memory:';
    const db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.dbPaths[mode] = dbPath;
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch {
        // Non bloquant
      }
    }

    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS vault_files (
        folder_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        abs_path TEXT NOT NULL,
        file_name TEXT NOT NULL,
        ext TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT NOT NULL,
        PRIMARY KEY (folder_id, rel_path)
      );

      CREATE TABLE IF NOT EXISTS vault_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        file_name TEXT NOT NULL,
        chunk_idx INTEGER NOT NULL,
        content TEXT NOT NULL,
        mtime_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_vault_chunks_folder_file
        ON vault_chunks (folder_id, rel_path);

      CREATE VIRTUAL TABLE IF NOT EXISTS vault_chunks_fts USING fts5(
        file_name,
        rel_path,
        content,
        content='vault_chunks',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS vault_chunks_ai AFTER INSERT ON vault_chunks BEGIN
        INSERT INTO vault_chunks_fts(rowid, file_name, rel_path, content)
        VALUES (new.id, new.file_name, new.rel_path, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS vault_chunks_ad AFTER DELETE ON vault_chunks BEGIN
        INSERT INTO vault_chunks_fts(vault_chunks_fts, rowid, file_name, rel_path, content)
        VALUES ('delete', old.id, old.file_name, old.rel_path, old.content);
      END;

      CREATE TRIGGER IF NOT EXISTS vault_chunks_au AFTER UPDATE ON vault_chunks BEGIN
        INSERT INTO vault_chunks_fts(vault_chunks_fts, rowid, file_name, rel_path, content)
        VALUES ('delete', old.id, old.file_name, old.rel_path, old.content);
        INSERT INTO vault_chunks_fts(rowid, file_name, rel_path, content)
        VALUES (new.id, new.file_name, new.rel_path, new.content);
      END;
    `);

    this.dbs[mode] = db;
    return db;
  }

  getExistingFileMap(
    mode: Mode,
    folderId: string,
  ): Map<string, { mtimeMs: number; sizeBytes: number; sha256: string }> {
    const db = this.getDb(mode);
    const rows = db
      .prepare(
        'SELECT rel_path, mtime_ms, size_bytes, sha256 FROM vault_files WHERE folder_id = ?',
      )
      .all(folderId) as Array<{
      rel_path: string;
      mtime_ms: number;
      size_bytes: number;
      sha256: string;
    }>;
    const map = new Map<string, { mtimeMs: number; sizeBytes: number; sha256: string }>();
    for (const r of rows) {
      map.set(r.rel_path, {
        mtimeMs: Number(r.mtime_ms),
        sizeBytes: Number(r.size_bytes),
        sha256: String(r.sha256),
      });
    }
    return map;
  }

  upsertFileChunks(mode: Mode, meta: IndexedVaultFileMeta, chunks: string[]): void {
    const db = this.getDb(mode);
    const nowIso = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM vault_chunks WHERE folder_id = ? AND rel_path = ?').run(
        meta.folderId,
        meta.relPath,
      );
      const insertChunk = db.prepare(
        `INSERT INTO vault_chunks (folder_id, rel_path, file_name, chunk_idx, content, mtime_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < chunks.length; i += 1) {
        insertChunk.run(
          meta.folderId,
          meta.relPath,
          meta.fileName,
          i,
          chunks[i],
          Math.floor(meta.mtimeMs),
        );
      }
      db.prepare(
        `INSERT INTO vault_files (folder_id, rel_path, abs_path, file_name, ext, size_bytes, mtime_ms, sha256, chunk_count, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(folder_id, rel_path) DO UPDATE SET
           abs_path = excluded.abs_path,
           file_name = excluded.file_name,
           ext = excluded.ext,
           size_bytes = excluded.size_bytes,
           mtime_ms = excluded.mtime_ms,
           sha256 = excluded.sha256,
           chunk_count = excluded.chunk_count,
           indexed_at = excluded.indexed_at`,
      ).run(
        meta.folderId,
        meta.relPath,
        meta.absPath,
        meta.fileName,
        meta.ext,
        meta.sizeBytes,
        Math.floor(meta.mtimeMs),
        meta.sha256,
        chunks.length,
        nowIso,
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  removeMissingFiles(mode: Mode, folderId: string, presentRelPaths: Set<string>): number {
    const db = this.getDb(mode);
    const existing = db
      .prepare('SELECT rel_path FROM vault_files WHERE folder_id = ?')
      .all(folderId) as Array<{ rel_path: string }>;
    const toRemove = existing
      .map((r) => r.rel_path)
      .filter((rel) => !presentRelPaths.has(rel));
    if (toRemove.length === 0) return 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      const delChunks = db.prepare(
        'DELETE FROM vault_chunks WHERE folder_id = ? AND rel_path = ?',
      );
      const delFile = db.prepare(
        'DELETE FROM vault_files WHERE folder_id = ? AND rel_path = ?',
      );
      for (const rel of toRemove) {
        delChunks.run(folderId, rel);
        delFile.run(folderId, rel);
      }
      db.exec('COMMIT');
      return toRemove.length;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  removeFolder(mode: Mode, folderId: string): number {
    const db = this.getDb(mode);
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = db
        .prepare('DELETE FROM vault_files WHERE folder_id = ?')
        .run(folderId);
      db.prepare('DELETE FROM vault_chunks WHERE folder_id = ?').run(folderId);
      db.exec('COMMIT');
      return Number(res.changes ?? 0);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  listIndexedFiles(
    mode: Mode,
    folderId?: string,
    limit = 60,
  ): Array<{
    folderId: string;
    relPath: string;
    fileName: string;
    ext: string;
    sizeBytes: number;
    chunkCount: number;
    indexedAt: string;
  }> {
    const db = this.getDb(mode);
    const rows = folderId
      ? (db
          .prepare(
            `SELECT folder_id, rel_path, file_name, ext, size_bytes, chunk_count, indexed_at
             FROM vault_files WHERE folder_id = ? ORDER BY indexed_at DESC LIMIT ?`,
          )
          .all(folderId, limit) as Array<Record<string, unknown>>)
      : (db
          .prepare(
            `SELECT folder_id, rel_path, file_name, ext, size_bytes, chunk_count, indexed_at
             FROM vault_files ORDER BY indexed_at DESC LIMIT ?`,
          )
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      folderId: String(r.folder_id),
      relPath: String(r.rel_path),
      fileName: String(r.file_name),
      ext: String(r.ext),
      sizeBytes: Number(r.size_bytes),
      chunkCount: Number(r.chunk_count),
      indexedAt: String(r.indexed_at),
    }));
  }

  search(
    mode: Mode,
    query: string,
    options: { folderIds?: string[]; limit?: number } = {},
  ): VaultSearchHit[] {
    const ftsQuery = buildSafeFts5Query(query);
    if (!ftsQuery) return [];
    const db = this.getDb(mode);
    const limit = Math.max(1, Math.min(20, options.limit ?? 5));
    const folderIds = (options.folderIds ?? []).filter(Boolean);

    let rows: Array<Record<string, unknown>> = [];
    try {
      if (folderIds.length > 0) {
        const placeholders = folderIds.map(() => '?').join(', ');
        rows = db
          .prepare(
            `SELECT c.folder_id, c.rel_path, c.file_name, c.chunk_idx, c.content,
                    bm25(vault_chunks_fts, 3.0, 1.5, 1.0) AS rank_score
             FROM vault_chunks_fts
             JOIN vault_chunks c ON c.id = vault_chunks_fts.rowid
             WHERE vault_chunks_fts MATCH ?
               AND c.folder_id IN (${placeholders})
             ORDER BY rank_score ASC
             LIMIT ?`,
          )
          .all(ftsQuery, ...folderIds, limit * 2) as Array<Record<string, unknown>>;
      } else {
        rows = db
          .prepare(
            `SELECT c.folder_id, c.rel_path, c.file_name, c.chunk_idx, c.content,
                    bm25(vault_chunks_fts, 3.0, 1.5, 1.0) AS rank_score
             FROM vault_chunks_fts
             JOIN vault_chunks c ON c.id = vault_chunks_fts.rowid
             WHERE vault_chunks_fts MATCH ?
             ORDER BY rank_score ASC
             LIMIT ?`,
          )
          .all(ftsQuery, limit * 2) as Array<Record<string, unknown>>;
      }
    } catch {
      return [];
    }

    // Déduplique au plus 2 chunks par fichier pour maximiser la diversité documentaire
    const perFileCount = new Map<string, number>();
    const hits: VaultSearchHit[] = [];
    for (const r of rows) {
      if (hits.length >= limit) break;
      const folderId = String(r.folder_id);
      const relPath = String(r.rel_path);
      const key = `${folderId}::${relPath}`;
      const seen = perFileCount.get(key) ?? 0;
      if (seen >= 2) continue;
      perFileCount.set(key, seen + 1);
      const rawRank = Number(r.rank_score ?? 0);
      // bm25() dans SQLite FTS5 est négatif (plus proche de -∞ = meilleur match) -> score positif lisible
      const score = Number((1 / (1 + Math.exp(rawRank * 0.25))).toFixed(3));
      hits.push({
        folderId,
        relPath,
        fileName: String(r.file_name),
        chunkIdx: Number(r.chunk_idx),
        score,
        excerpt: buildCenteredExcerpt(String(r.content ?? ''), query),
      });
    }
    return hits;
  }

  getStats(mode: Mode, folderId?: string): VaultIndexStats {
    const db = this.getDb(mode);
    const fileAgg = (folderId
      ? db
          .prepare(
            'SELECT COUNT(*) AS cnt, MAX(indexed_at) AS last_at FROM vault_files WHERE folder_id = ?',
          )
          .get(folderId)
      : db
          .prepare('SELECT COUNT(*) AS cnt, MAX(indexed_at) AS last_at FROM vault_files')
          .get()) as { cnt?: number; last_at?: string | null } | undefined;

    const chunkAgg = (folderId
      ? db
          .prepare('SELECT COUNT(*) AS cnt FROM vault_chunks WHERE folder_id = ?')
          .get(folderId)
      : db.prepare('SELECT COUNT(*) AS cnt FROM vault_chunks').get()) as
      | { cnt?: number }
      | undefined;

    const dbPath = this.dbPaths[mode] ?? null;
    let dbBytes = 0;
    if (dbPath && fs.existsSync(dbPath)) {
      try {
        dbBytes = fs.statSync(dbPath).size;
      } catch {
        dbBytes = 0;
      }
    }
    return {
      mode,
      filesCount: Number(fileAgg?.cnt ?? 0),
      chunksCount: Number(chunkAgg?.cnt ?? 0),
      dbPath,
      dbBytes,
      lastIndexedAt: fileAgg?.last_at ?? null,
    };
  }

  close(): void {
    for (const mode of ['pro', 'perso'] as const) {
      const db = this.dbs[mode];
      if (db) {
        try {
          db.close();
        } catch {
          // Non bloquant
        }
        delete this.dbs[mode];
      }
    }
  }
}
