import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  extractOfficeDocumentTextAsync,
  extractPdfTextAsync,
  OFFICE_TEXTUTIL_EXTS,
  OFFICE_XML_EXTS,
} from './document-reader.js';
import { assertPathNotSensitive, expandUserPath } from './input-resolver.js';
import { PolicyGate } from './policy-gate.js';
import { isSensitiveFilePath } from './security-patterns.js';
import { FilesystemZones, FolderRecord, PolicyError } from './types.js';
import { VaultIndexDb, VaultIndexStats } from './vault-index-db.js';

const WATCH_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'state',
  '.next',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  '.idea',
  '.vscode',
]);

const WATCH_TEXT_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.csv',
  '.tsv',
  '.sql',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.swift',
  '.html',
  '.css',
  '.xml',
  '.log',
]);

const MAX_WATCH_DEPTH = 6;
const MAX_WATCH_FILES = 500;
const MAX_WATCH_FILE_BYTES = 20 * 1024 * 1024; // 20 Mo max
const CHUNK_SIZE = 1800;
const CHUNK_OVERLAP = 160;
const MAX_CHUNKS_PER_FILE = 80;
const WATCH_DEBOUNCE_MS = 1200;

export interface VaultFolderSyncResult {
  folderId: string;
  mode: FolderRecord['mode'];
  workspacePath: string;
  scanned: number;
  indexed: number;
  skipped: number;
  removed: number;
  errors: string[];
  durationMs: number;
  stats: VaultIndexStats;
}

function isIndexableExt(ext: string): boolean {
  const lower = ext.toLowerCase();
  return (
    lower === '.pdf' ||
    OFFICE_TEXTUTIL_EXTS.has(lower) ||
    OFFICE_XML_EXTS.has(lower) ||
    WATCH_TEXT_EXTS.has(lower)
  );
}

function splitIntoChunks(text: string): string[] {
  const clean = text.replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= CHUNK_SIZE) return [clean];
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length && chunks.length < MAX_CHUNKS_PER_FILE) {
    let end = Math.min(clean.length, start + CHUNK_SIZE);
    if (end < clean.length) {
      const lastBreak = clean.lastIndexOf('\n', end);
      if (lastBreak > start + CHUNK_SIZE * 0.55) {
        end = lastBreak;
      }
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(end - CHUNK_OVERLAP, start + 1);
  }
  return chunks;
}

async function extractFileTextForVault(absPath: string): Promise<string> {
  const ext = path.extname(absPath).toLowerCase();
  if (ext === '.pdf') {
    const res = await extractPdfTextAsync(absPath);
    return res.text;
  }
  if (OFFICE_TEXTUTIL_EXTS.has(ext) || OFFICE_XML_EXTS.has(ext)) {
    return extractOfficeDocumentTextAsync(absPath);
  }
  const buf = await fs.promises.readFile(absPath);
  // Ignore les fichiers binaires mal étiquetés (présence d'octets nuls)
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return '';
  }
  return buf.toString('utf8');
}

export interface VaultWatcherCallbacks {
  onSynced?: (res: VaultFolderSyncResult) => void;
}

/**
 * Indexeur incrémental & Live Folder Watcher sur vrais dossiers projets locaux :
 * - Respecte strictement PolicyGate (PRO vs PERSO) + blocage fichiers sensibles (.env, secrets, clés)
 * - Ignore les fichiers inchangés (comparaison mtime + taille < 1 ms)
 * - Extrait localement PDF (pdfjs + OCR Apple Vision), PPTX, XLSX, DOCX et texte/code
 * - Surveille les ajouts/modifications en temps réel via `fs.watch(..., { recursive: true })` (FSEvents macOS)
 *   uniquement sur les dossiers explicitement activés (`liveWatch: true`).
 */
export class VaultFolderWatcher {
  private readonly db: VaultIndexDb;
  private readonly policyGate: PolicyGate;
  private readonly zones?: FilesystemZones;
  private readonly callbacks: VaultWatcherCallbacks;
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly syncingFolders = new Set<string>();

  constructor(options: {
    db: VaultIndexDb;
    policyGate: PolicyGate;
    zones?: FilesystemZones;
    callbacks?: VaultWatcherCallbacks;
  }) {
    this.db = options.db;
    this.policyGate = options.policyGate;
    this.zones = options.zones;
    this.callbacks = options.callbacks ?? {};
  }

  isWatching(folderId: string): boolean {
    return this.watchers.has(folderId);
  }

  listWatchedFolderIds(): string[] {
    return Array.from(this.watchers.keys());
  }

  private resolveValidatedWorkspace(folder: FolderRecord): string {
    const raw = folder.workspacePath?.trim();
    if (!raw) {
      throw new Error(
        `Le dossier "${folder.name}" n’a pas de workspace local configuré (workspacePath).`,
      );
    }
    const expanded = expandUserPath(raw);
    assertPathNotSensitive(expanded);
    if (!fs.existsSync(expanded)) {
      throw new Error(`Répertoire introuvable : "${expanded}".`);
    }
    const realDir = fs.realpathSync(expanded);
    assertPathNotSensitive(realDir);
    if (!fs.statSync(realDir).isDirectory()) {
      throw new Error(`Le chemin n’est pas un répertoire : "${realDir}".`);
    }
    if (this.zones) {
      this.policyGate.assertFileAccessAllowed(folder.mode, 'read', realDir, this.zones);
    }
    return realDir;
  }

  async syncFolder(folder: FolderRecord): Promise<VaultFolderSyncResult> {
    const realRoot = this.resolveValidatedWorkspace(folder);
    if (this.syncingFolders.has(folder.id)) {
      return {
        folderId: folder.id,
        mode: folder.mode,
        workspacePath: realRoot,
        scanned: 0,
        indexed: 0,
        skipped: 0,
        removed: 0,
        errors: [],
        durationMs: 0,
        stats: this.db.getStats(folder.mode, folder.id),
      };
    }

    this.syncingFolders.add(folder.id);
    const t0 = Date.now();
    let scanned = 0;
    let indexed = 0;
    let skipped = 0;
    const errors: string[] = [];
    const presentRelPaths = new Set<string>();

    try {
      const existingMap = this.db.getExistingFileMap(folder.mode, folder.id);
      const candidates: Array<{
        relPath: string;
        absPath: string;
        fileName: string;
        ext: string;
        sizeBytes: number;
        mtimeMs: number;
      }> = [];

      const walk = (dir: string, depth: number) => {
        if (depth > MAX_WATCH_DEPTH || candidates.length >= MAX_WATCH_FILES) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (candidates.length >= MAX_WATCH_FILES) break;
          if (entry.name.startsWith('.') && entry.name !== '.well-known') {
            if (WATCH_SKIP_DIRS.has(entry.name) || entry.isDirectory()) continue;
          }
          if (entry.name === '.DS_Store') continue;
          const abs = path.join(dir, entry.name);
          const relPosix = path.relative(realRoot, abs).replace(/\\/g, '/');
          if (isSensitiveFilePath(relPosix) || isSensitiveFilePath(abs)) continue;

          if (entry.isDirectory()) {
            if (WATCH_SKIP_DIRS.has(entry.name)) continue;
            walk(abs, depth + 1);
          } else if (entry.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            if (!isIndexableExt(ext)) continue;
            try {
              const realFile = fs.realpathSync(abs);
              if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) continue;
              if (isSensitiveFilePath(realFile)) continue;
              if (this.zones) {
                this.policyGate.assertFileAccessAllowed(folder.mode, 'read', realFile, this.zones);
              }
              const st = fs.statSync(realFile);
              if (!st.isFile() || st.size === 0 || st.size > MAX_WATCH_FILE_BYTES) continue;
              candidates.push({
                relPath: relPosix,
                absPath: realFile,
                fileName: entry.name,
                ext,
                sizeBytes: st.size,
                mtimeMs: Math.floor(st.mtimeMs),
              });
            } catch (err) {
              if (err instanceof PolicyError) continue;
            }
          }
        }
      };

      walk(realRoot, 0);
      scanned = candidates.length;

      for (const file of candidates) {
        presentRelPaths.add(file.relPath);
        const prev = existingMap.get(file.relPath);
        if (prev && prev.mtimeMs === file.mtimeMs && prev.sizeBytes === file.sizeBytes) {
          skipped += 1;
          continue;
        }
        try {
          const text = await extractFileTextForVault(file.absPath);
          const chunks = splitIntoChunks(text);
          if (chunks.length === 0) {
            skipped += 1;
            continue;
          }
          const sha256 = crypto
            .createHash('sha256')
            .update(text.slice(0, 64_000), 'utf8')
            .digest('hex')
            .slice(0, 24);
          this.db.upsertFileChunks(
            folder.mode,
            {
              folderId: folder.id,
              relPath: file.relPath,
              absPath: file.absPath,
              fileName: file.fileName,
              ext: file.ext,
              sizeBytes: file.sizeBytes,
              mtimeMs: file.mtimeMs,
              sha256,
            },
            chunks,
          );
          indexed += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (errors.length < 10) {
            errors.push(`${file.relPath}: ${msg.slice(0, 120)}`);
          }
        }
      }

      const removed = this.db.removeMissingFiles(folder.mode, folder.id, presentRelPaths);
      const result: VaultFolderSyncResult = {
        folderId: folder.id,
        mode: folder.mode,
        workspacePath: realRoot,
        scanned,
        indexed,
        skipped,
        removed,
        errors,
        durationMs: Date.now() - t0,
        stats: this.db.getStats(folder.mode, folder.id),
      };
      if (indexed > 0 || removed > 0) {
        this.callbacks.onSynced?.(result);
      }
      return result;
    } finally {
      this.syncingFolders.delete(folder.id);
    }
  }

  watchFolder(folder: FolderRecord): void {
    const realRoot = this.resolveValidatedWorkspace(folder);
    this.unwatchFolder(folder.id);
    try {
      const watcher = fs.watch(
        realRoot,
        { recursive: process.platform === 'darwin' || process.platform === 'win32' },
        (_eventType, fileName) => {
          if (fileName) {
            const nameStr = String(fileName).replace(/\\/g, '/');
            if (
              nameStr.split('/').some((seg) => WATCH_SKIP_DIRS.has(seg)) ||
              isSensitiveFilePath(nameStr)
            ) {
              return;
            }
          }
          const prevTimer = this.debounceTimers.get(folder.id);
          if (prevTimer) clearTimeout(prevTimer);
          const t = setTimeout(() => {
            this.debounceTimers.delete(folder.id);
            void this.syncFolder(folder).catch(() => {
              // Non bloquant en arrière-plan
            });
          }, WATCH_DEBOUNCE_MS);
          t.unref?.();
          this.debounceTimers.set(folder.id, t);
        },
      );
      watcher.on('error', () => {
        this.unwatchFolder(folder.id);
      });
      this.watchers.set(folder.id, watcher);
    } catch {
      // Non bloquant si fs.watch échoue sur ce volume
    }
  }

  unwatchFolder(folderId: string): void {
    const t = this.debounceTimers.get(folderId);
    if (t) {
      clearTimeout(t);
      this.debounceTimers.delete(folderId);
    }
    const w = this.watchers.get(folderId);
    if (w) {
      try {
        w.close();
      } catch {
        // Ignore
      }
      this.watchers.delete(folderId);
    }
  }

  dispose(): void {
    for (const id of Array.from(this.watchers.keys())) {
      this.unwatchFolder(id);
    }
    this.db.close();
  }
}
