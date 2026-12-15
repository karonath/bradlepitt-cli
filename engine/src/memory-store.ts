import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, atomicWriteJsonSync } from './atomic-fs.js';
import {
  AutonomyTier,
  ConnectorScope,
  MemoryCategory,
  MemoryNote,
  MemoryRecallHit,
  Mode,
  PolicyError,
} from './types.js';

export interface CreateMemoryInput {
  mode: Mode;
  title: string;
  category: MemoryCategory;
  tags?: string[];
  content: string;
  sourceSessionId?: string;
  folderId?: string;
  permanent?: boolean;
  allowDuplicate?: boolean;
}

export interface ForgeSkillInput {
  name: string;
  description: string;
  scope: ConnectorScope;
  tier: AutonomyTier;
  body: string;
}

interface VectorIndexEntry {
  id: string;
  updatedAt: string;
  folderId?: string;
  sourceSessionId?: string;
  permanent?: boolean;
  /** Vecteur creux L2-normalisé (trigrammes de caractères + bi-grammes) — 0 dépendance, 100 % local */
  sparseVec: Record<string, number>;
  /** Vecteur dense optionnel (calculé localement par Ollama nomic-embed-text si dispo, 0 $) */
  denseVec?: number[];
  denseModel?: string;
}

interface VectorIndexFile {
  version: 1;
  mode: Mode;
  entries: Record<string, VectorIndexEntry>;
}

const STOPWORDS = new Set([
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'd', 'au', 'aux', 'et', 'ou',
  'mais', 'donc', 'car', 'ni', 'or', 'pour', 'par', 'sur', 'sous', 'dans', 'avec',
  'sans', 'chez', 'vers', 'ce', 'cet', 'cette', 'ces', 'mon', 'ton', 'son', 'ma',
  'ta', 'sa', 'mes', 'tes', 'ses', 'notre', 'votre', 'leur', 'je', 'tu', 'il',
  'elle', 'on', 'nous', 'vous', 'ils', 'elles', 'qui', 'que', 'quoi', 'dont', 'est',
  'sont', 'etre', 'avoir', 'fait', 'faire', 'plus', 'moins', 'tres', 'bien', 'pas',
  'ne', 'se', 'si', 'en', 'y', 'the', 'and', 'for', 'with', 'that', 'this', 'from',
  'are', 'was', 'were', 'how', 'what', 'when', 'where', 'can', 'will', 'should',
]);

export function tokenizeForSearch(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
}

/**
 * Construit un vecteur creux local L2-normalisé (trigrammes de caractères + mots + bi-grammes)
 * permettant une recherche par similarité cosinus locale (capte racines, variantes et fautes légères
 * : chiffrer <-> chiffrage, facture <-> facturation, architectural <-> architecture).
 */
export function buildLocalSparseVector(text: string): Record<string, number> {
  const tokens = tokenizeForSearch(text);
  const counts: Record<string, number> = {};

  const add = (key: string, weight = 1) => {
    counts[key] = (counts[key] ?? 0) + weight;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    add(`w:${tok}`, 2.0);
    // Trigrammes de caractères sur les mots >= 4 lettres (capte les familles morphologiques)
    if (tok.length >= 4) {
      const padded = `_${tok}_`;
      for (let j = 0; j <= padded.length - 3; j += 1) {
        add(`g:${padded.slice(j, j + 3)}`, 0.7);
      }
    }
    if (i + 1 < tokens.length) {
      add(`b:${tok}_${tokens[i + 1]}`, 1.4);
    }
  }

  let normSq = 0;
  for (const v of Object.values(counts)) normSq += v * v;
  const norm = Math.sqrt(normSq);
  if (norm === 0) return {};

  // Conserve les 180 composantes les plus informatives pour un fichier .vector-index.json ultra-léger
  const entries = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 180);

  const normalized: Record<string, number> = {};
  for (const [k, v] of entries) {
    normalized[k] = Number((v / norm).toFixed(4));
  }
  return normalized;
}

export type DenseEmbedderFn = (text: string) => Promise<{ vector: number[]; model: string } | null>;

export function cosineSparse(
  a: Record<string, number>,
  b: Record<string, number>,
): number {
  let dot = 0;
  const keys = Object.keys(a);
  for (const k of keys) {
    if (b[k] !== undefined) {
      dot += a[k] * b[k];
    }
  }
  return dot;
}

export function cosineDense(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

function serializeNoteMarkdown(note: MemoryNote): string {
  const tagsYaml = note.tags
    .map((t) => t.replace(/[\[\],]/g, '').trim())
    .filter(Boolean)
    .join(', ');
  return [
    '---',
    `id: ${note.id}`,
    `title: ${note.title.replace(/\r?\n/g, ' ').trim()}`,
    `mode: ${note.mode}`,
    `category: ${note.category}`,
    `tags: [${tagsYaml}]`,
    `createdAt: ${note.createdAt}`,
    `updatedAt: ${note.updatedAt}`,
    ...(note.sourceSessionId ? [`sourceSessionId: ${note.sourceSessionId}`] : []),
    ...(note.folderId ? [`folderId: ${note.folderId}`] : []),
    ...(note.permanent ? ['permanent: true'] : []),
    '---',
    '',
    note.content.trim(),
    '',
  ].join('\n');
}

function parseNoteMarkdown(raw: string, fallbackMode: Mode): MemoryNote | null {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return null;

  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }

  const id = meta.id;
  const title = meta.title;
  if (!id || !title) return null;

  const rawTags = (meta.tags ?? '').replace(/^\[|\]$/g, '');
  const tags = rawTags
    ? rawTags.split(',').map((t) => t.trim()).filter(Boolean)
    : [];

  const category = (
    meta.category === 'architecture' ||
    meta.category === 'rex' ||
    meta.category === 'process' ||
    meta.category === 'fact' ||
    meta.category === 'solution'
      ? meta.category
      : 'decision'
  ) as MemoryCategory;

  const mode: Mode =
    meta.mode === 'pro' || meta.mode === 'perso' ? meta.mode : fallbackMode;

  return {
    id,
    title,
    mode,
    category,
    tags,
    content: match[2].trim(),
    createdAt: meta.createdAt ?? new Date().toISOString(),
    updatedAt: meta.updatedAt ?? meta.createdAt ?? new Date().toISOString(),
    sourceSessionId: meta.sourceSessionId || undefined,
    folderId: meta.folderId || undefined,
    permanent: meta.permanent === 'true' ? true : undefined,
  };
}

/**
 * Mémoire Active Hybride 100 % locale (Markdown lisible + Index Vectoriel Local séparé PRO / PERSO) :
 * - Source de vérité : fichiers Markdown lisibles & auditables (chmod 0600, hors Git).
 * - Index vectoriel séparé par mode : `.vector-index.json` (vecteurs locaux L2-normalisés + fusion BM25/Cosinus).
 * - Suppression en cascade stricte : supprimer une session ou un dossier purge ses fiches ET leurs vecteurs.
 */
const PREFERRED_EMBED_MODELS = ['nomic-embed-text', 'bge-m3', 'mxbai-embed-large', 'all-minilm'];

/**
 * Crée un embedder dense 100 % local via Ollama (0 $).
 * Auto-détecte avec cache (60 s) si Ollama tourne et possède un modèle d'embedding installé ;
 * retourne silencieusement `null` si indisponible (zéro blocage, zéro erreur).
 */
export function createOllamaDenseEmbedder(getBaseUrl: () => string): DenseEmbedderFn {
  let cachedModel: string | null = null;
  let lastProbeMs = 0;

  const resolveEmbedModel = async (): Promise<string | null> => {
    const now = Date.now();
    if (now - lastProbeMs < 60_000) return cachedModel;
    lastProbeMs = now;
    try {
      const base = getBaseUrl().replace(/\/$/, '');
      const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(800) });
      if (!res.ok) {
        cachedModel = null;
        return null;
      }
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      const names = (data.models ?? []).map((m) => String(m.name ?? ''));
      for (const pref of PREFERRED_EMBED_MODELS) {
        const hit = names.find((n) => n === pref || n.startsWith(`${pref}:`));
        if (hit) {
          cachedModel = hit;
          return hit;
        }
      }
      cachedModel = null;
      return null;
    } catch {
      cachedModel = null;
      return null;
    }
  };

  return async (text: string) => {
    const model = await resolveEmbedModel();
    if (!model) return null;
    try {
      const base = getBaseUrl().replace(/\/$/, '');
      const res = await fetch(`${base}/api/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, prompt: text.slice(0, 2400) }),
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { embedding?: number[] };
      if (Array.isArray(data.embedding) && data.embedding.length > 0) {
        return { vector: data.embedding, model };
      }
      return null;
    } catch {
      return null;
    }
  };
}

export class MemoryStore {
  private readonly roots: Record<Mode, string>;
  private readonly forgedSkillsRoot: string;
  private denseEmbedder?: DenseEmbedderFn;
  private vectorIndexCache: Partial<Record<Mode, VectorIndexFile>> = {};
  private notesCache: Partial<Record<Mode, MemoryNote[]>> = {};

  constructor(options: {
    stateDir?: string;
    vaultPaths?: Partial<Record<Mode, string>>;
    denseEmbedder?: DenseEmbedderFn;
  }) {
    this.denseEmbedder = options.denseEmbedder;
    const baseState = options.stateDir
      ? path.resolve(options.stateDir)
      : path.join(process.cwd(), 'state');

    this.roots = {
      pro: options.vaultPaths?.pro
        ? path.join(path.resolve(options.vaultPaths.pro), 'knowledge')
        : path.join(baseState, 'knowledge', 'pro'),
      perso: options.vaultPaths?.perso
        ? path.join(path.resolve(options.vaultPaths.perso), 'knowledge')
        : path.join(baseState, 'knowledge', 'perso'),
    };
    this.forgedSkillsRoot = path.join(baseState, 'skills');
  }

  getForgedSkillsDir(): string {
    return this.forgedSkillsRoot;
  }

  getRootForMode(mode: Mode): string {
    return this.roots[mode];
  }

  private getVectorIndexPath(mode: Mode): string {
    return path.join(this.roots[mode], '.vector-index.json');
  }

  private loadVectorIndex(mode: Mode): VectorIndexFile {
    const cached = this.vectorIndexCache[mode];
    if (cached) return cached;
    const file = this.getVectorIndexPath(mode);
    if (!fs.existsSync(file)) {
      const empty: VectorIndexFile = { version: 1, mode, entries: {} };
      this.vectorIndexCache[mode] = empty;
      return empty;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as VectorIndexFile;
      if (parsed && parsed.entries && typeof parsed.entries === 'object') {
        this.vectorIndexCache[mode] = parsed;
        return parsed;
      }
    } catch {
      // Reconstruit proprement
    }
    const empty: VectorIndexFile = { version: 1, mode, entries: {} };
    this.vectorIndexCache[mode] = empty;
    return empty;
  }

  private saveVectorIndex(mode: Mode, idx: VectorIndexFile): void {
    this.vectorIndexCache[mode] = idx;
    atomicWriteJsonSync(this.getVectorIndexPath(mode), idx);
  }

  private invalidateNotesCache(mode: Mode): void {
    delete this.notesCache[mode];
  }

  private indexNote(note: MemoryNote): void {
    const idx = this.loadVectorIndex(note.mode);
    const fullText = `${note.title} ${note.title} ${note.tags.join(' ')} ${note.content}`;
    idx.entries[note.id] = {
      id: note.id,
      updatedAt: note.updatedAt,
      folderId: note.folderId,
      sourceSessionId: note.sourceSessionId,
      permanent: note.permanent,
      sparseVec: buildLocalSparseVector(fullText),
    };
    this.saveVectorIndex(note.mode, idx);
  }

  list(mode: Mode, options: { query?: string; folderIds?: string[] } = {}): MemoryNote[] {
    let notes: MemoryNote[];
    if (this.notesCache[mode]) {
      notes = [...this.notesCache[mode]!];
    } else {
      const dir = this.roots[mode];
      if (!fs.existsSync(dir)) {
        this.notesCache[mode] = [];
        return [];
      }
      notes = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const raw = fs.readFileSync(path.join(dir, entry.name), 'utf8');
        const parsed = parseNoteMarkdown(raw, mode);
        if (parsed && parsed.mode === mode) {
          notes.push(parsed);
        }
      }
      notes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      this.notesCache[mode] = [...notes];
    }

    if (options.folderIds && options.folderIds.length > 0) {
      const allowed = new Set(options.folderIds);
      notes = notes.filter((n) => n.folderId && allowed.has(n.folderId));
    }

    if (!options.query || !options.query.trim()) {
      return notes;
    }

    const hits = this.searchRelevant(mode, options.query, {
      limit: 25,
      minScore: 0.12,
      boostFolderIds: options.folderIds,
    });
    const byId = new Map(notes.map((n) => [n.id, n]));
    return hits
      .map((h) => byId.get(h.id))
      .filter((n): n is MemoryNote => Boolean(n));
  }

  getStats(mode: Mode): {
    mode: Mode;
    notesCount: number;
    indexedVectors: number;
    vectorEngine: string;
    indexPath: string;
  } {
    const notes = this.list(mode);
    const idx = this.loadVectorIndex(mode);
    const hasDense = Object.values(idx.entries).some(
      (e) => Array.isArray(e.denseVec) && e.denseVec.length > 0,
    );
    return {
      mode,
      notesCount: notes.length,
      indexedVectors: Object.keys(idx.entries).length,
      vectorEngine: hasDense
        ? 'Hybride BM25 + Ollama Dense Embeddings (0 $)'
        : 'Hybride BM25 + Vecteurs locaux n-grammes (0 $)',
      indexPath: this.getVectorIndexPath(mode),
    };
  }

  create(input: CreateMemoryInput): MemoryNote {
    const title = input.title.trim().slice(0, 140);
    const content = input.content.trim().slice(0, 8000);
    if (!title || !content) {
      throw new Error('Le titre et le contenu de la fiche mémoire sont requis.');
    }

    const dir = this.roots[input.mode];
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const now = new Date().toISOString();
    const dateStamp = now.slice(0, 10).replace(/-/g, '');
    const id = `kb_${dateStamp}_${crypto.randomBytes(3).toString('hex')}`;
    const tags = (input.tags ?? [])
      .map((t) => t.trim().toLowerCase().slice(0, 32))
      .filter(Boolean)
      .slice(0, 8);

    // Déduplication cosinus à l'écriture (évite d'empiler des fiches quasi-identiques dans le même mode/dossier)
    const duplicate = input.allowDuplicate
      ? undefined
      : (() => {
          const candidateVec = buildLocalSparseVector(
            `${title} ${title} ${tags.join(' ')} ${content}`,
          );
          const existingNotes = this.list(input.mode);
          const idx = this.loadVectorIndex(input.mode);
          return existingNotes.find((n) => {
            if ((n.folderId ?? undefined) !== (input.folderId ?? undefined)) return false;
            const entry = idx.entries[n.id];
            const sim = entry ? cosineSparse(candidateVec, entry.sparseVec) : 0;
            if (sim >= 0.94) return true;
            return sim >= 0.88 && n.title.trim().toLowerCase() === title.toLowerCase();
          });
        })();

    if (duplicate) {
      const mergedTags = Array.from(new Set([...duplicate.tags, ...tags])).slice(0, 8);
      const updatedNote: MemoryNote = {
        ...duplicate,
        title,
        category: input.category,
        tags: mergedTags,
        content,
        updatedAt: now,
        sourceSessionId: input.sourceSessionId ?? duplicate.sourceSessionId,
        permanent: input.permanent ?? duplicate.permanent,
      };
      const filePath = path.join(dir, `${duplicate.id}.md`);
      atomicWriteFileSync(filePath, serializeNoteMarkdown(updatedNote));
      this.invalidateNotesCache(input.mode);
      this.indexNote(updatedNote);
      if (this.denseEmbedder) {
        void this.enrichNoteDenseEmbedding(updatedNote);
      }
      return updatedNote;
    }

    const note: MemoryNote = {
      id,
      title,
      mode: input.mode,
      category: input.category,
      tags,
      content,
      createdAt: now,
      updatedAt: now,
      sourceSessionId: input.sourceSessionId,
      folderId: input.folderId,
      permanent: input.permanent,
    };

    const filePath = path.join(dir, `${id}.md`);
    atomicWriteFileSync(filePath, serializeNoteMarkdown(note));
    this.invalidateNotesCache(input.mode);
    this.indexNote(note);
    if (this.denseEmbedder) {
      void this.enrichNoteDenseEmbedding(note);
    }
    return note;
  }

  importNote(note: MemoryNote, overwrite = false): 'created' | 'updated' | 'skipped' {
    const safeId = note.id.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!safeId || safeId === '.' || safeId === '..') {
      return 'skipped';
    }
    const dir = this.roots[note.mode];
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const filePath = path.join(dir, `${safeId}.md`);
    const existed = fs.existsSync(filePath);
    if (existed && !overwrite) {
      return 'skipped';
    }
    const cleanNote: MemoryNote = {
      id: safeId,
      title: (note.title || 'Fiche importée').trim().slice(0, 140),
      mode: note.mode,
      category: note.category || 'fact',
      tags: Array.isArray(note.tags) ? note.tags.slice(0, 8).map(String) : [],
      content: (note.content || '').slice(0, 12_000),
      createdAt: note.createdAt || new Date().toISOString(),
      updatedAt: note.updatedAt || new Date().toISOString(),
      ...(note.sourceSessionId ? { sourceSessionId: note.sourceSessionId } : {}),
      ...(note.folderId ? { folderId: note.folderId } : {}),
      ...(note.permanent ? { permanent: true } : {}),
    };
    atomicWriteFileSync(filePath, serializeNoteMarkdown(cleanNote));
    this.invalidateNotesCache(cleanNote.mode);
    this.indexNote(cleanNote);
    return existed ? 'updated' : 'created';
  }

  setDenseEmbedder(embedder: DenseEmbedderFn | undefined): void {
    this.denseEmbedder = embedder;
  }

  /**
   * Calcule et persiste de façon asynchrone l'embedding dense local (ex. Ollama nomic-embed-text, 0 $)
   * pour une fiche mémoire déjà indexée, sans jamais bloquer la réponse utilisateur.
   */
  async enrichNoteDenseEmbedding(note: MemoryNote): Promise<boolean> {
    if (!this.denseEmbedder) return false;
    try {
      const res = await this.denseEmbedder(`${note.title}\n${note.tags.join(' ')}\n${note.content.slice(0, 2400)}`);
      if (!res || !Array.isArray(res.vector) || res.vector.length === 0) return false;
      const idx = this.loadVectorIndex(note.mode);
      const entry = idx.entries[note.id];
      if (!entry) return false;
      entry.denseVec = res.vector.map((v) => Number(v.toFixed(5)));
      entry.denseModel = res.model;
      this.saveVectorIndex(note.mode, idx);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Réindexe en vecteurs denses locaux (Ollama) toutes les fiches du mode verrouillé
   * qui n'ont pas encore de denseVec (ou toutes si force=true).
   */
  async reindexDenseEmbeddings(
    mode: Mode,
    options: { force?: boolean } = {},
  ): Promise<{
    mode: Mode;
    total: number;
    indexed: number;
    skipped: number;
    failed: number;
    model: string | null;
    ollamaAvailable: boolean;
  }> {
    const notes = this.list(mode);
    if (!this.denseEmbedder) {
      return {
        mode,
        total: notes.length,
        indexed: 0,
        skipped: notes.length,
        failed: 0,
        model: null,
        ollamaAvailable: false,
      };
    }

    const idx = this.loadVectorIndex(mode);
    let indexed = 0;
    let skipped = 0;
    let failed = 0;
    let model: string | null = null;
    let dirty = false;

    for (const note of notes) {
      const entry = idx.entries[note.id];
      if (!options.force && entry?.denseVec && entry.denseVec.length > 0) {
        skipped += 1;
        if (!model && entry.denseModel) model = entry.denseModel;
        continue;
      }
      try {
        const res = await this.denseEmbedder(
          `${note.title}\n${note.tags.join(' ')}\n${note.content.slice(0, 2400)}`,
        );
        if (!res || !Array.isArray(res.vector) || res.vector.length === 0) {
          failed += 1;
          // Si Ollama est indisponible dès la 1re tentative, inutile d'attendre toutes les fiches
          if (indexed === 0 && failed >= 1) {
            return {
              mode,
              total: notes.length,
              indexed: 0,
              skipped,
              failed: notes.length - skipped,
              model: null,
              ollamaAvailable: false,
            };
          }
          continue;
        }
        if (entry) {
          entry.denseVec = res.vector.map((v) => Number(v.toFixed(5)));
          entry.denseModel = res.model;
          model = res.model;
          indexed += 1;
          dirty = true;
        }
      } catch {
        failed += 1;
      }
    }

    if (dirty) {
      this.saveVectorIndex(mode, idx);
    }

    return {
      mode,
      total: notes.length,
      indexed,
      skipped,
      failed,
      model,
      ollamaAvailable: indexed > 0 || skipped > 0 || failed === 0,
    };
  }

  remove(mode: Mode, id: string): boolean {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
      throw new PolicyError('POLICY_DENIED_PATH', `Identifiant de fiche invalide : "${id}".`);
    }
    const filePath = path.join(this.roots[mode], `${id}.md`);
    let deleted = false;
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      deleted = true;
    }
    if (deleted) this.invalidateNotesCache(mode);
    const idx = this.loadVectorIndex(mode);
    if (idx.entries[id]) {
      delete idx.entries[id];
      this.saveVectorIndex(mode, idx);
    }
    return deleted;
  }

  /**
   * Suppression en cascade : purge toutes les fiches ET vecteurs rattachés à une session supprimée
   * (sauf celles explicitement marquées `permanent: true`).
   */
  removeBySession(mode: Mode, sessionId: string): number {
    const notes = this.list(mode);
    let removed = 0;
    const idx = this.loadVectorIndex(mode);
    let idxDirty = false;

    for (const n of notes) {
      if (n.sourceSessionId === sessionId && !n.permanent) {
        const filePath = path.join(this.roots[mode], `${n.id}.md`);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        if (idx.entries[n.id]) {
          delete idx.entries[n.id];
          idxDirty = true;
        }
        removed += 1;
      }
    }
    if (removed > 0) this.invalidateNotesCache(mode);
    if (idxDirty) this.saveVectorIndex(mode, idx);
    return removed;
  }

  /**
   * Suppression en cascade : purge toutes les fiches ET vecteurs rattachés à un dossier
   * et tous ses sous-dossiers supprimés (zéro résidu fantôme sur disque ni dans l'index).
   */
  removeByFolders(mode: Mode, folderIds: string[]): number {
    if (folderIds.length === 0) return 0;
    const targetSet = new Set(folderIds);
    const notes = this.list(mode);
    let removed = 0;
    const idx = this.loadVectorIndex(mode);
    let idxDirty = false;

    for (const n of notes) {
      if (n.folderId && targetSet.has(n.folderId)) {
        const filePath = path.join(this.roots[mode], `${n.id}.md`);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        if (idx.entries[n.id]) {
          delete idx.entries[n.id];
          idxDirty = true;
        }
        removed += 1;
      }
    }
    if (removed > 0) this.invalidateNotesCache(mode);
    if (idxDirty) this.saveVectorIndex(mode, idx);
    return removed;
  }

  /**
   * Recherche Hybride locale (BM25 + Similarité Cosinus sur l'index vectoriel local) :
   * - 100 % cloisonnée dans le mode verrouillé (`pro` ou `perso`)
   * - Booste les fiches appartenant au dossier actif / ses ancêtres (`boostFolderIds`)
   */
  searchRelevant(
    mode: Mode,
    query: string,
    options: {
      limit?: number;
      minScore?: number;
      boostFolderIds?: string[];
      queryDenseVec?: number[];
    } = {},
  ): MemoryRecallHit[] {
    const queryTokens = tokenizeForSearch(query);
    if (queryTokens.length === 0 && !options.queryDenseVec?.length) return [];

    const notes = this.list(mode);
    if (notes.length === 0) return [];

    const limit = options.limit ?? 3;
    const minScore = options.minScore ?? 0.32;
    const boostSet = new Set(options.boostFolderIds ?? []);

    const idx = this.loadVectorIndex(mode);
    let idxUpdated = false;
    const queryVec = buildLocalSparseVector(query);

    const docs = notes.map((n) => {
      let vecEntry = idx.entries[n.id];
      if (!vecEntry || vecEntry.updatedAt !== n.updatedAt) {
        vecEntry = {
          id: n.id,
          updatedAt: n.updatedAt,
          folderId: n.folderId,
          sourceSessionId: n.sourceSessionId,
          permanent: n.permanent,
          sparseVec: buildLocalSparseVector(`${n.title} ${n.title} ${n.tags.join(' ')} ${n.content}`),
        };
        idx.entries[n.id] = vecEntry;
        idxUpdated = true;
      }
      const titleTokens = tokenizeForSearch(n.title);
      const tagTokens = tokenizeForSearch(n.tags.join(' '));
      const bodyTokens = tokenizeForSearch(n.content);
      const allTokens = [...titleTokens, ...titleTokens, ...tagTokens, ...tagTokens, ...bodyTokens];
      const tf = new Map<string, number>();
      for (const tok of allTokens) tf.set(tok, (tf.get(tok) ?? 0) + 1);
      return {
        note: n,
        tf,
        len: Math.max(1, allTokens.length),
        vec: vecEntry.sparseVec,
        denseVec: vecEntry.denseVec,
      };
    });

    if (idxUpdated) this.saveVectorIndex(mode, idx);

    const N = docs.length;
    const avgdl = docs.reduce((s, d) => s + d.len, 0) / N;
    const k1 = 1.5;
    const b = 0.75;

    const df = new Map<string, number>();
    const uniqueQuery = Array.from(new Set(queryTokens));
    for (const q of uniqueQuery) {
      let count = 0;
      for (const d of docs) if (d.tf.has(q)) count += 1;
      df.set(q, count);
    }

    const rawScores = docs.map((d) => {
      // 1. Score BM25 lexical
      let bm25 = 0;
      for (const q of uniqueQuery) {
        const freq = d.tf.get(q) ?? 0;
        if (freq === 0) continue;
        const docFreq = df.get(q) ?? 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        bm25 += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (d.len / avgdl))));
      }
      // 2. Score Vectoriel Cosinus Creux (morphologie / racines)
      const cosSparse = cosineSparse(queryVec, d.vec);
      // 3. Score Vectoriel Cosinus Dense optionnel (synonymes sémantiques via Ollama 0 $)
      const cosDense =
        options.queryDenseVec && d.denseVec
          ? cosineDense(options.queryDenseVec, d.denseVec)
          : 0;
      return { doc: d, bm25, cosSparse, cosDense };
    });

    // Reciprocal Rank Fusion (RRF) calibrée : chaque signal ne vote que s'il franchit son seuil de qualité
    const RRF_K = 20;
    const bm25Rank = new Map<string, number>();
    rawScores
      .filter((r) => r.bm25 > 0)
      .sort((a, b) => b.bm25 - a.bm25)
      .forEach((r, i) => bm25Rank.set(r.doc.note.id, i + 1));

    const sparseRank = new Map<string, number>();
    rawScores
      .filter((r) => r.cosSparse >= 0.08)
      .sort((a, b) => b.cosSparse - a.cosSparse)
      .forEach((r, i) => sparseRank.set(r.doc.note.id, i + 1));

    const denseRank = new Map<string, number>();
    rawScores
      .filter((r) => r.cosDense >= 0.35)
      .sort((a, b) => b.cosDense - a.cosDense)
      .forEach((r, i) => denseRank.set(r.doc.note.id, i + 1));

    const buildMatchExcerpt = (content: string, maxLen = 650): string => {
      if (content.length <= maxLen || uniqueQuery.length === 0) {
        return content.slice(0, maxLen);
      }
      const low = content.toLowerCase();
      let bestPos = -1;
      for (const tok of uniqueQuery) {
        const pos = low.indexOf(tok);
        if (pos >= 0 && (bestPos < 0 || pos < bestPos)) {
          bestPos = pos;
        }
      }
      if (bestPos < 0 || bestPos < 160) return content.slice(0, maxLen);
      const start = Math.max(0, bestPos - 140);
      const end = Math.min(content.length, start + maxLen);
      return `${start > 0 ? '…' : ''}${content.slice(start, end).trim()}${end < content.length ? '…' : ''}`;
    };

    const nowMs = Date.now();
    const scored: MemoryRecallHit[] = [];
    for (const r of rawScores) {
      const id = r.doc.note.id;
      const rBm25 = bm25Rank.get(id);
      const rSparse = sparseRank.get(id);
      const rDense = denseRank.get(id);
      if (!rBm25 && !rSparse && !rDense) continue;

      let rrf = 0;
      if (rBm25) rrf += (1.0 * (RRF_K + 1)) / (RRF_K + rBm25);
      if (rSparse) rrf += (0.9 * (RRF_K + 1)) / (RRF_K + rSparse);
      if (rDense) rrf += (1.3 * (RRF_K + 1)) / (RRF_K + rDense);

      // Décroissance temporelle douce (demi-vie ~90 jours ; les notes permanentes gardent 1.0)
      let recencyFactor = 1.0;
      if (!r.doc.note.permanent) {
        const updatedMs = Date.parse(r.doc.note.updatedAt);
        if (Number.isFinite(updatedMs)) {
          const ageDays = Math.max(0, (nowMs - updatedMs) / 86_400_000);
          recencyFactor = 0.72 + 0.28 * Math.exp(-ageDays / 90);
        }
      }

      let finalScore = rrf * recencyFactor;
      if (r.doc.note.category === 'solution') {
        finalScore *= 1.1;
      }
      if (r.doc.note.folderId && boostSet.has(r.doc.note.folderId)) {
        finalScore *= 1.35;
      }

      if (finalScore >= minScore) {
        scored.push({
          id: r.doc.note.id,
          title: r.doc.note.title,
          category: r.doc.note.category,
          tags: r.doc.note.tags,
          excerpt: buildMatchExcerpt(r.doc.note.content, 650),
          score: Number(finalScore.toFixed(3)),
          updatedAt: r.doc.note.updatedAt,
          sourceKind: 'note',
          folderId: r.doc.note.folderId,
          sessionId: r.doc.note.sourceSessionId,
        });
      }
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /**
   * Variante asynchrone : calcule l'embedding dense de la requête si au moins une fiche du mode
   * dispose d'un vecteur dense, puis délègue à searchRelevant().
   */
  async searchRelevantHybrid(
    mode: Mode,
    query: string,
    options: {
      limit?: number;
      minScore?: number;
      boostFolderIds?: string[];
    } = {},
  ): Promise<MemoryRecallHit[]> {
    let queryDenseVec: number[] | undefined;
    if (this.denseEmbedder) {
      const idx = this.loadVectorIndex(mode);
      const hasAnyDense = Object.values(idx.entries).some(
        (e) => Array.isArray(e.denseVec) && e.denseVec.length > 0,
      );
      if (hasAnyDense) {
        try {
          const emb = await this.denseEmbedder(query.slice(0, 1500));
          if (emb?.vector?.length) queryDenseVec = emb.vector;
        } catch {
          // Fallback silencieux sur BM25 + Sparse
        }
      }
    }
    return this.searchRelevant(mode, query, { ...options, queryDenseVec });
  }

  /**
   * skill-forge réel : crée un nouveau fichier SKILL.md valide dans state/skills/<name>/SKILL.md
   */
  forgeSkill(input: ForgeSkillInput): { name: string; filePath: string } {
    const slug = input.name
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);

    if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
      throw new Error('Nom de Skill invalide (lettres minuscules, chiffres et tirets uniquement).');
    }
    const description = input.description.trim().slice(0, 220);
    const body = input.body.trim().slice(0, 12_000);
    if (!description || !body) {
      throw new Error('Description et instructions du Skill sont requises.');
    }

    const root = this.forgedSkillsRoot;
    const resolved = path.resolve(path.join(root, slug));
    if (!resolved.startsWith(path.resolve(root) + path.sep)) {
      throw new PolicyError('POLICY_DENIED_PATH', 'Chemin de Skill non autorisé.');
    }

    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    const filePath = path.join(resolved, 'SKILL.md');
    const safeDescription = JSON.stringify(description.replace(/\r?\n/g, ' '));
    const md = [
      '---',
      `name: ${slug}`,
      `description: ${safeDescription}`,
      `scope: ${input.scope}`,
      `tier: ${input.tier}`,
      '---',
      '',
      body,
      '',
    ].join('\n');

    atomicWriteFileSync(filePath, md);
    return { name: slug, filePath };
  }

  /**
   * Lit un skill forgé local (uniquement dans forgedSkillsRoot, jamais brain/skills).
   */
  readForgedSkill(name: string): {
    name: string;
    description: string;
    scope: ConnectorScope;
    tier: AutonomyTier;
    body: string;
  } | null {
    const slug = name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!slug) return null;
    const root = path.resolve(this.forgedSkillsRoot);
    const resolved = path.resolve(path.join(root, slug));
    if (!resolved.startsWith(root + path.sep)) return null;
    const filePath = path.join(resolved, 'SKILL.md');
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
      if (!m) return null;
      const meta: Record<string, string> = {};
      for (const line of m[1].split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          let val = line.slice(idx + 1).trim();
          if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
            try {
              const dec = JSON.parse(val);
              if (typeof dec === 'string') val = dec;
            } catch {
              val = val.slice(1, -1);
            }
          }
          meta[line.slice(0, idx).trim()] = val;
        }
      }
      const scope: ConnectorScope =
        meta.scope === 'pro' || meta.scope === 'perso' || meta.scope === 'common'
          ? meta.scope
          : 'perso';
      const tier: AutonomyTier =
        meta.tier === 'tier0_autonomous' ||
        meta.tier === 'tier1_batch_approval' ||
        meta.tier === 'tier2_strict_approval'
          ? meta.tier
          : 'tier0_autonomous';
      return {
        name: slug,
        description: meta.description ?? slug,
        scope,
        tier,
        body: m[2].trim(),
      };
    } catch {
      return null;
    }
  }

  deleteForgedSkill(name: string): boolean {
    const slug = name.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!slug) return false;
    const root = path.resolve(this.forgedSkillsRoot);
    const targetDir = path.resolve(path.join(root, slug));
    if (!targetDir.startsWith(root + path.sep) || !fs.existsSync(targetDir)) {
      return false;
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
    return true;
  }
}
