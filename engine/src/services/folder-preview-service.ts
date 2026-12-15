import fs from 'node:fs';
import path from 'node:path';
import { DlpShield } from '../dlp-shield.js';
import { FolderStore } from '../folder-store.js';
import {
  assertPathNotSensitive,
  expandUserPath,
  extractTextUtilLocal,
  MAX_FILE_BYTES,
  readUploadedFileAsAttachment,
} from '../input-resolver.js';
import { MemoryStore } from '../memory-store.js';
import { PolicyGate } from '../policy-gate.js';
import { FilesystemZones, MemoryNote, Mode, SessionRecord } from '../types.js';

export interface FolderPreviewServiceDeps {
  workspaceRoot: string;
  filesystemZones?: FilesystemZones;
  sessions: Map<string, SessionRecord>;
  folderStore: FolderStore;
  memoryStore: MemoryStore;
  policyGate: PolicyGate;
  dlpShield: DlpShield;
  resolveSessionWorkspaceRoot: (session: SessionRecord) => string;
}

export function chunkKnowledgeText(
  rawText: string,
  maxChunkChars = 1800,
  overlapChars = 160,
  maxChunks = 12,
): string[] {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= maxChunkChars) return [normalized];

  const paragraphs = normalized.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = '';

  const pushChunk = (val: string) => {
    const clean = val.trim();
    if (clean && chunks.length < maxChunks) chunks.push(clean);
  };

  for (const para of paragraphs) {
    if (chunks.length >= maxChunks) break;
    if (para.length > maxChunkChars) {
      if (current) {
        pushChunk(current);
        current = '';
      }
      let start = 0;
      while (start < para.length && chunks.length < maxChunks) {
        const end = Math.min(para.length, start + maxChunkChars);
        pushChunk(para.slice(start, end));
        if (end >= para.length) break;
        start = Math.max(start + 1, end - overlapChars);
      }
      continue;
    }
    if (current && current.length + para.length + 2 > maxChunkChars) {
      pushChunk(current);
      const tail = overlapChars > 0 ? current.slice(-overlapChars).trim() : '';
      current = tail ? `${tail}\n\n${para}` : para;
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }
  if (current && chunks.length < maxChunks) {
    pushChunk(current);
  }
  return chunks.length > 0 ? chunks : [normalized.slice(0, maxChunkChars)];
}

export function searchSessionsWithDeps(
  deps: Pick<FolderPreviewServiceDeps, 'sessions' | 'folderStore'>,
  rawQuery: string,
  mode?: Mode,
): Array<{
  id: string;
  mode: Mode;
  folderId: string | null;
  title: string | null;
  updatedAt: string;
  messageCount: number;
  matchSnippet: string;
}> {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
  const terms = tokens.length > 0 ? tokens : [q];

  const results: Array<{
    id: string;
    mode: Mode;
    folderId: string | null;
    title: string | null;
    updatedAt: string;
    messageCount: number;
    matchSnippet: string;
    score: number;
  }> = [];

  for (const s of deps.sessions.values()) {
    if (mode && s.mode !== mode) continue;
    const firstUser = s.messages.find((m) => m.role === 'user');
    const title =
      s.customTitle?.trim() ||
      (firstUser
        ? firstUser.content.replace(/^\[Équipe :[^\]]+\]\s*/, '').trim().slice(0, 56)
        : null);
    const folderName = s.folderId ? (deps.folderStore.get(s.folderId)?.name ?? '') : '';

    let score = 0;
    let matchSnippet = '';

    const titleHay = `${title ?? ''} ${folderName}`.toLowerCase();
    if (terms.every((t) => titleHay.includes(t))) {
      score += 10;
      matchSnippet = folderName ? `${folderName} · ${title ?? ''}` : (title ?? '');
    }

    for (const pin of s.pins ?? []) {
      if (terms.every((t) => pin.text.toLowerCase().includes(t))) {
        score += 6;
        if (!matchSnippet) matchSnippet = `Épingle : ${pin.text.slice(0, 110)}`;
      }
    }

    for (let i = s.messages.length - 1; i >= 0; i -= 1) {
      const content = s.messages[i]?.content ?? '';
      const low = content.toLowerCase();
      if (terms.every((t) => low.includes(t))) {
        score += 4;
        if (!matchSnippet) {
          const pos = Math.max(0, low.indexOf(terms[0]) - 36);
          const slice = content.slice(pos, pos + 130).replace(/\s+/g, ' ').trim();
          matchSnippet = `${pos > 0 ? '…' : ''}${slice}${pos + 130 < content.length ? '…' : ''}`;
        }
        break;
      }
    }

    if (score > 0) {
      results.push({
        id: s.id,
        mode: s.mode,
        folderId: s.folderId ?? null,
        title,
        updatedAt: s.updatedAt,
        messageCount: s.messages.length,
        matchSnippet,
        score,
      });
    }
  }

  return results
    .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 25)
    .map(({ score: _s, ...rest }) => rest);
}

export function exportSessionMarkdownWithDeps(
  deps: Pick<FolderPreviewServiceDeps, 'sessions' | 'folderStore' | 'dlpShield'>,
  sessionId: string,
  options: { redactDlp?: boolean } = {},
): {
  sessionId: string;
  mode: Mode;
  title: string;
  fileName: string;
  markdown: string;
  dlpRedactedCount: number;
} {
  const session = deps.sessions.get(sessionId);
  if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);

  const firstUser = session.messages.find((m) => m.role === 'user');
  const title =
    session.customTitle?.trim() ||
    (firstUser
      ? firstUser.content.replace(/^\[Équipe :[^\]]+\]\s*/, '').trim().slice(0, 64)
      : `Session ${session.mode.toUpperCase()}`);
  const folderAncestors = deps.folderStore.getAncestorChain(session.folderId);
  const folderPath = folderAncestors.map((f) => f.name).join(' / ');

  const lines: string[] = [
    `# ${title}`,
    '',
    `- **Mode verrouillé :** ${session.mode.toUpperCase()}`,
    ...(folderPath ? [`- **Dossier projet :** ${folderPath}`] : []),
    `- **Exporté le :** ${new Date().toLocaleString('fr-FR')}`,
    `- **Échanges :** ${session.messages.length} message(s)`,
    '',
  ];

  if (session.pins && session.pins.length > 0) {
    lines.push('## Décisions & Épingles clés', '');
    for (const p of session.pins) {
      lines.push(`- **[${p.kind.toUpperCase()}]** ${p.text}`);
    }
    lines.push('');
  }

  if (session.compactedSummary) {
    lines.push('## Résumé des échanges précédents', '', session.compactedSummary, '');
  }

  lines.push('---', '', '## Fil de la conversation', '');
  for (const msg of session.messages) {
    if (msg.excluded) continue;
    const author = msg.role === 'user' ? 'Utilisateur' : 'BradLePiTt';
    const ts = msg.timestamp
      ? new Date(msg.timestamp).toLocaleTimeString('fr-FR', {
          hour: '2-digit',
          minute: '2-digit',
        })
      : '';
    lines.push(`### ${author}${ts ? ` · ${ts}` : ''}`, '', msg.content.trim(), '');
  }

  let markdown = lines.join('\n').trim() + '\n';
  let dlpRedactedCount = 0;
  if (options.redactDlp) {
    const scan = deps.dlpShield.scanText(markdown);
    markdown = scan.redacted;
    dlpRedactedCount = Array.from(scan.findings.values()).reduce(
      (sum, f) => sum + f.count,
      0,
    );
  }

  const slug =
    title
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || session.id;

  return {
    sessionId: session.id,
    mode: session.mode,
    title,
    fileName: `${slug}.md`,
    markdown,
    dlpRedactedCount,
  };
}

export function resolveLocalFileForPreviewWithDeps(
  deps: Pick<
    FolderPreviewServiceDeps,
    'workspaceRoot' | 'filesystemZones' | 'sessions' | 'policyGate' | 'resolveSessionWorkspaceRoot'
  >,
  mode: Mode,
  rawPath: string,
  sessionId?: string,
): {
  resolvedPath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  kind: 'image' | 'pdf' | 'markdown' | 'csv' | 'code' | 'text';
  inlineMime: string | null;
  textContent?: string;
  truncated?: boolean;
} {
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) {
    throw new Error('Le paramètre "path" est requis.');
  }

  let resolved: string;
  if (trimmed.startsWith('~/') || trimmed.startsWith('file://') || path.isAbsolute(trimmed)) {
    resolved = expandUserPath(trimmed);
  } else {
    const session = sessionId ? deps.sessions.get(sessionId) : undefined;
    const baseRoot = session ? deps.resolveSessionWorkspaceRoot(session) : deps.workspaceRoot;
    resolved = path.resolve(baseRoot, trimmed);
  }

  assertPathNotSensitive(resolved);
  if (deps.filesystemZones) {
    deps.policyGate.assertFileAccessAllowed(mode, 'read', resolved, deps.filesystemZones);
  }

  if (!fs.existsSync(resolved)) {
    throw new Error(`Fichier introuvable : "${path.basename(resolved)}"`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Le chemin n’est pas un fichier : "${path.basename(resolved)}"`);
  }
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`Fichier trop volumineux (> 20 Mo max) : "${path.basename(resolved)}"`);
  }

  const name = path.basename(resolved);
  const ext = path.extname(name).toLowerCase();

  const SAFE_INLINE_MIMES: Record<string, { kind: 'image' | 'pdf'; mime: string }> = {
    '.pdf': { kind: 'pdf', mime: 'application/pdf' },
    '.png': { kind: 'image', mime: 'image/png' },
    '.jpg': { kind: 'image', mime: 'image/jpeg' },
    '.jpeg': { kind: 'image', mime: 'image/jpeg' },
    '.webp': { kind: 'image', mime: 'image/webp' },
  };

  const safeBinary = SAFE_INLINE_MIMES[ext];
  if (safeBinary) {
    return {
      resolvedPath: resolved,
      name,
      ext,
      sizeBytes: stat.size,
      kind: safeBinary.kind,
      inlineMime: safeBinary.mime,
    };
  }

  const MAX_PREVIEW_TEXT = 180_000;
  if (['.docx', '.doc', '.rtf', '.odt', '.pptx', '.xlsx'].includes(ext)) {
    const extracted = extractTextUtilLocal(resolved);
    const truncated = extracted.length > MAX_PREVIEW_TEXT;
    return {
      resolvedPath: resolved,
      name,
      ext,
      sizeBytes: stat.size,
      kind: 'text',
      inlineMime: null,
      textContent: truncated ? extracted.slice(0, MAX_PREVIEW_TEXT) : extracted,
      truncated,
    };
  }

  const buf = fs.readFileSync(resolved);
  const sample = Math.min(buf.length, 4096);
  let nulls = 0;
  for (let i = 0; i < sample; i += 1) {
    if (buf[i] === 0) nulls += 1;
  }
  if (nulls > 2) {
    throw new Error(`Aperçu non supporté pour ce fichier binaire (${ext || 'inconnu'}).`);
  }

  const rawText = buf.toString('utf8');
  const truncated = rawText.length > MAX_PREVIEW_TEXT;
  const textContent = truncated ? rawText.slice(0, MAX_PREVIEW_TEXT) : rawText;
  const kind: 'markdown' | 'csv' | 'code' | 'text' =
    ext === '.md' || ext === '.markdown'
      ? 'markdown'
      : ext === '.csv' || ext === '.tsv'
        ? 'csv'
        : [
              '.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '.json', '.py', '.go', '.rs',
              '.java', '.swift', '.sh', '.zsh', '.sql', '.yaml', '.yml', '.css', '.html',
              '.xml', '.svg', '.tf', '.diff',
            ].includes(ext)
          ? 'code'
          : 'text';

  return {
    resolvedPath: resolved,
    name,
    ext,
    sizeBytes: stat.size,
    kind,
    inlineMime: null,
    textContent,
    truncated,
  };
}

export async function ingestFolderKnowledgeWithDeps(
  deps: Pick<FolderPreviewServiceDeps, 'folderStore' | 'memoryStore'>,
  folderId: string,
  input: { name: string; base64?: string; textContent?: string; mimeType?: string },
): Promise<{
  folderId: string;
  mode: Mode;
  fileName: string;
  chunksCount: number;
  notes: MemoryNote[];
  stats: ReturnType<MemoryStore['getStats']>;
}> {
  const folder = deps.folderStore.get(folderId);
  if (!folder) {
    throw new Error(`Dossier introuvable : "${folderId}".`);
  }

  const extracted = await readUploadedFileAsAttachment({
    kind: 'file',
    name: input.name,
    base64: input.base64,
    textContent: input.textContent,
    mimeType: input.mimeType,
  });

  if (!extracted.textBlock) {
    throw new Error(
      `Le fichier "${input.name}" ne contient pas de texte indexable pour la Knowledge Base.`,
    );
  }

  const cleaned = extracted.textBlock
    .replace(/^### [^\n]+\n/, '')
    .replace(/^```\n?/, '')
    .replace(/\n?```$/, '')
    .trim();

  if (!cleaned) {
    throw new Error(`Aucun texte exploitable extrait de "${input.name}".`);
  }

  const chunks = chunkKnowledgeText(cleaned, 1800, 160, 80);
  const baseName = path.basename(input.name).slice(0, 90);
  const extTag = path.extname(baseName).replace(/^\./, '').toLowerCase() || 'doc';
  const created: MemoryNote[] = [];

  for (let i = 0; i < chunks.length; i += 1) {
    const title =
      chunks.length > 1 ? `KB · ${baseName} (${i + 1}/${chunks.length})` : `KB · ${baseName}`;
    const note = deps.memoryStore.create({
      mode: folder.mode,
      title,
      category: 'fact',
      tags: ['kb', extTag, folder.name.toLowerCase().slice(0, 24)],
      content: chunks[i],
      folderId: folder.id,
      permanent: true,
      allowDuplicate: true,
    });
    created.push(note);
  }

  return {
    folderId: folder.id,
    mode: folder.mode,
    fileName: baseName,
    chunksCount: created.length,
    notes: created,
    stats: deps.memoryStore.getStats(folder.mode),
  };
}
