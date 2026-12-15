import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { estimateTokens } from './context-coach.js';
import {
  extractOfficeDocumentText,
  extractPdfTextAsync,
  extractPdfTextLocalSync,
  OFFICE_TEXTUTIL_EXTS,
  OFFICE_XML_EXTS,
} from './document-reader.js';
import { PolicyGate } from './policy-gate.js';
import {
  FilesystemZones,
  ImageAttachment,
  ImageMimeType,
  Mode,
  PolicyError,
  ResolvedAttachmentSummary,
  UserAttachmentInput,
} from './types.js';

export const MAX_ATTACHMENTS_PER_TURN = 5;
export const MAX_TEXT_CHARS_PER_ATTACHMENT = 48_000;
export const MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 Mo
export const MAX_URL_BYTES = 1_500_000; // 1.5 Mo HTML/texte

const IMAGE_EXT_TO_MIME: Record<string, ImageMimeType> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const OFFICE_EXTS = new Set([...OFFICE_TEXTUTIL_EXTS, ...OFFICE_XML_EXTS]);

const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.yaml', '.yml', '.toml', '.ini', '.conf',
  '.csv', '.tsv', '.xml', '.html', '.htm', '.css', '.scss', '.sql', '.graphql',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rb', '.go', '.rs',
  '.java', '.kt', '.swift', '.c', '.cpp', '.h', '.hpp', '.cs', '.php', '.sh',
  '.zsh', '.bash', '.dockerfile', '.tf', '.tfvars', '.hcl', '.log', '.diff',
  '.patch', '.svg',
]);

const SENSITIVE_PATH_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)secrets\.json$/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.aws\/credentials$/i,
  /(^|\/)\.gnupg(\/|$)/i,
  /(^|\/)keychains(\/|$)/i,
  /(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|jks)$/i,
];

export interface ResolvedTurnInputs {
  enrichedPrompt: string;
  images: ImageAttachment[];
  summaries: ResolvedAttachmentSummary[];
  warnings: string[];
}

export const AUTO_DEFLATE_THRESHOLD_CHARS = 2_500;

/**
 * Pièces jointes auto-dégonflantes :
 * - Au tour courant, le LLM reçoit 100 % du contenu extrait (jusqu'à 24k car.).
 * - Pour l'historique des tours suivants, si le document dépasse 2 500 car., on le
 *   remplace automatiquement par un mémo compact (métadonnées + extrait 750 car.)
 *   afin d'éviter de repayer 6 500 tokens à chaque nouveau message.
 */
export function buildAutoDeflatedHistoryContent(input: {
  originalMessage: string;
  enrichedPrompt: string;
  summaries: ResolvedAttachmentSummary[];
  imageCount: number;
}): { storedContent: string; deflated: boolean; savedChars: number } {
  const { originalMessage, enrichedPrompt, summaries, imageCount } = input;

  if (summaries.length === 0) {
    const imgPrefix =
      imageCount > 0
        ? `[${imageCount} capture(s) écran jointe(s) — non stockée(s) sur disque]\n`
        : '';
    return {
      storedContent: `${imgPrefix}${enrichedPrompt}`,
      deflated: false,
      savedChars: 0,
    };
  }

  const header = `[Pièces traitées : ${summaries
    .map((s) => `${s.label} (~${s.estimatedTokens} tok)`)
    .join(', ')}]`;

  if (enrichedPrompt.length <= AUTO_DEFLATE_THRESHOLD_CHARS) {
    return {
      storedContent: `${header}\n${enrichedPrompt}`,
      deflated: false,
      savedChars: 0,
    };
  }

  const extractedPart = enrichedPrompt.slice(originalMessage.length).trim();
  const preview = extractedPart.replace(/\s+/g, ' ').slice(0, 750);
  const sourcesList = summaries
    .filter((s) => s.source && s.source !== 'upload')
    .map((s) => s.source)
    .join(', ');

  const storedContent = [
    `${header} [auto-dégonflé pour économiser les tokens des tours suivants]`,
    originalMessage,
    `> Extrait conservé : ${preview}${extractedPart.length > 750 ? '…' : ''}`,
    ...(sourcesList ? [`> Source(s) ré-ouvrable(s) : ${sourcesList}`] : []),
  ].join('\n');

  return {
    storedContent,
    deflated: true,
    savedChars: Math.max(0, enrichedPrompt.length - storedContent.length),
  };
}

function resolveRealPathForCheck(filePath: string): string {
  try {
    if (fs.existsSync(filePath)) return fs.realpathSync(filePath);
    const parent = path.dirname(filePath);
    if (fs.existsSync(parent)) {
      return path.join(fs.realpathSync(parent), path.basename(filePath));
    }
  } catch {
    // Fallback lexical
  }
  return path.resolve(filePath);
}

export function assertPathNotSensitive(filePath: string): void {
  const candidates = [
    path.resolve(filePath).replace(/\\/g, '/'),
    resolveRealPathForCheck(filePath).replace(/\\/g, '/'),
  ];
  for (const normalized of candidates) {
    for (const re of SENSITIVE_PATH_PATTERNS) {
      if (re.test(normalized)) {
        throw new PolicyError(
          'POLICY_DENIED_PATH',
          `Lecture bloquée par sécurité sur un fichier sensible (${path.basename(filePath)}). Utilise le coffre sécurisé de Brad pour les clés/tokens.`,
          { filePath: path.basename(filePath) },
        );
      }
    }
  }
}

export function expandUserPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, '');
  if (trimmed.startsWith('file://')) {
    try {
      const u = new URL(trimmed);
      return decodeURIComponent(u.pathname);
    } catch {
      return decodeURIComponent(trimmed.replace(/^file:\/\//, ''));
    }
  }
  if (trimmed.startsWith('~/')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function isPrivateOrBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (
      lower === '::1' ||
      lower === '::' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe80:')
    ) {
      return true;
    }
    // IPv4-mapped IPv6 (décimal ::ffff:a.b.c.d ou hex ::ffff:xxxx:yyyy)
    const v4Dec = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (v4Dec && isPrivateOrBlockedIp(v4Dec[1])) return true;
    const v4Hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (v4Hex) {
      const hi = parseInt(v4Hex[1], 16);
      const lo = parseInt(v4Hex[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isPrivateOrBlockedIp(dotted)) return true;
    }
  }
  return false;
}

export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`URL invalide : "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PolicyError(
      'POLICY_DENIED_PATH',
      `Protocole URL refusé (${parsed.protocol}) : seuls http:// et https:// sont autorisés.`,
      { url: rawUrl },
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new PolicyError(
      'POLICY_DENIED_PATH',
      `Accès SSRF bloqué vers un hôte local/interne (${host}).`,
      { host },
    );
  }
  if (net.isIP(host) && isPrivateOrBlockedIp(host)) {
    throw new PolicyError(
      'POLICY_DENIED_PATH',
      `Accès SSRF bloqué vers une adresse IP privée ou locale (${host}).`,
      { host },
    );
  }
  try {
    const records = await dns.lookup(host, { all: true });
    for (const r of records) {
      if (isPrivateOrBlockedIp(r.address)) {
        throw new PolicyError(
          'POLICY_DENIED_PATH',
          `Accès SSRF bloqué : "${host}" résout vers une IP privée (${r.address}).`,
          { host },
        );
      }
    }
  } catch (err) {
    if (err instanceof PolicyError) throw err;
    // Si la résolution échoue, fetch échouera proprement juste après
  }
  return parsed;
}

export function extractPdfTextLocal(pdfPath: string): { text: string; pageCount: number } {
  return extractPdfTextLocalSync(pdfPath);
}

export function extractTextUtilLocal(docPath: string): string {
  return extractOfficeDocumentText(docPath);
}

function stripHtmlToReadableText(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? titleMatch[1].replace(/\s+/g, ' ').trim()
    : '';

  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(?:br|p|div|li|h[1-6]|tr|section|article)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  return { title, text: cleaned };
}

function truncateText(
  text: string,
  maxChars = MAX_TEXT_CHARS_PER_ATTACHMENT,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n\n[… contenu tronqué à ${maxChars} caractères pour protéger le budget tokens]`,
    truncated: true,
  };
}

function isLikelyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  let nullCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) nullCount += 1;
  }
  return nullCount > 2;
}

export async function readLocalFileAsAttachment(
  rawPath: string,
  mode: Mode,
  policyGate: PolicyGate,
  zones?: FilesystemZones,
): Promise<{
  image?: ImageAttachment;
  textBlock?: string;
  summary: ResolvedAttachmentSummary;
}> {
  const resolved = expandUserPath(rawPath);
  assertPathNotSensitive(resolved);

  if (zones) {
    policyGate.assertFileAccessAllowed(mode, 'read', resolved, zones);
  }

  if (!fs.existsSync(resolved)) {
    throw new Error(`Fichier local introuvable : "${resolved}"`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Le chemin n'est pas un fichier : "${resolved}"`);
  }
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(
      `Fichier trop volumineux (${(stat.size / (1024 * 1024)).toFixed(1)} Mo > 20 Mo max) : "${path.basename(resolved)}"`,
    );
  }

  const ext = path.extname(resolved).toLowerCase();
  const name = path.basename(resolved);

  // 1. Image locale
  const imgMime = IMAGE_EXT_TO_MIME[ext];
  if (imgMime) {
    const buf = fs.readFileSync(resolved);
    return {
      image: {
        mimeType: imgMime,
        base64: buf.toString('base64'),
        label: name.slice(0, 60),
      },
      summary: {
        kind: 'image',
        label: name,
        source: resolved,
        estimatedTokens: 1200,
        truncated: false,
      },
    };
  }

  // 2. PDF local (pdfjs-dist natif + fallback OCR Apple Vision 100 % local pour PDF scannés)
  if (ext === '.pdf') {
    const { text, pageCount, ocrPages } = await extractPdfTextAsync(resolved);
    if (!text) {
      throw new Error(
        `Le PDF "${name}" ne contient aucun texte lisible même après OCR local (document protégé par mot de passe ou vide).`,
      );
    }
    const { text: bounded, truncated } = truncateText(text);
    const est = estimateTokens(bounded);
    const ocrNote = ocrPages > 0 ? ` · OCR Vision ${ocrPages}p` : '';
    return {
      textBlock: [
        `### 📄 Fichier PDF local : ${name}${pageCount ? ` (${pageCount} page(s)${ocrNote})` : ''}`,
        `Chemin : ${resolved}`,
        bounded,
      ].join('\n'),
      summary: {
        kind: 'pdf',
        label: `${name}${pageCount ? ` (${pageCount}p${ocrPages > 0 ? ' OCR' : ''})` : ''}`,
        source: resolved,
        estimatedTokens: est,
        truncated,
        pageCount,
      },
    };
  }

  // 3. Documents Office/RTF/PowerPoint/Excel (100 % local)
  if (OFFICE_EXTS.has(ext)) {
    const text = extractOfficeDocumentText(resolved);
    const { text: bounded, truncated } = truncateText(text);
    const est = estimateTokens(bounded);
    return {
      textBlock: [`### 📝 Document local : ${name}`, `Chemin : ${resolved}`, bounded].join('\n'),
      summary: {
        kind: 'document',
        label: name,
        source: resolved,
        estimatedTokens: est,
        truncated,
      },
    };
  }

  // 4. Texte / Code / Données
  const buf = fs.readFileSync(resolved);
  if (!TEXT_EXTS.has(ext) && isLikelyBinary(buf)) {
    throw new Error(
      `Format binaire non supporté pour "${name}". Formats pris en charge : texte/code, PDF, DOCX/PPTX/XLSX/RTF, PNG/JPEG/WebP.`,
    );
  }
  const rawText = buf.toString('utf8');
  const { text: bounded, truncated } = truncateText(rawText);
  const est = estimateTokens(bounded);
  return {
    textBlock: [`### 📎 Fichier local : ${name}`, `Chemin : ${resolved}`, '```', bounded, '```'].join('\n'),
    summary: {
      kind: 'file',
      label: name,
      source: resolved,
      estimatedTokens: est,
      truncated,
    },
  };
}

export async function readUploadedFileAsAttachment(
  input: UserAttachmentInput,
): Promise<{
  image?: ImageAttachment;
  textBlock?: string;
  summary: ResolvedAttachmentSummary;
}> {
  const name = (input.name || 'fichier').replace(/[/\\]/g, '_').slice(0, 120);
  const ext = path.extname(name).toLowerCase();

  // Image uploadée
  const imgMime =
    (input.mimeType &&
    (input.mimeType === 'image/png' ||
      input.mimeType === 'image/jpeg' ||
      input.mimeType === 'image/webp')
      ? (input.mimeType as ImageMimeType)
      : IMAGE_EXT_TO_MIME[ext]);

  if (imgMime && input.base64) {
    return {
      image: {
        mimeType: imgMime,
        base64: input.base64,
        label: name.slice(0, 60),
      },
      summary: {
        kind: 'image',
        label: name,
        source: 'upload',
        estimatedTokens: 1200,
        truncated: false,
      },
    };
  }

  // PDF ou Office (DOCX/PPTX/XLSX/RTF/ODT) uploadé en base64 -> extraction locale temporaire (chmod 0600 + unlink immédiat)
  const isPdfMime = input.mimeType === 'application/pdf';
  if ((ext === '.pdf' || isPdfMime || OFFICE_EXTS.has(ext)) && input.base64) {
    const buf = Buffer.from(input.base64, 'base64');
    if (buf.length > MAX_FILE_BYTES) {
      throw new Error(`Fichier "${name}" trop volumineux (> 20 Mo max).`);
    }
    const effectiveExt = ext || (isPdfMime ? '.pdf' : '');
    const tmpFile = path.join(
      os.tmpdir(),
      `brad_attach_${crypto.randomBytes(8).toString('hex')}${effectiveExt}`,
    );
    fs.writeFileSync(tmpFile, buf, { mode: 0o600 });
    try {
      if (effectiveExt === '.pdf') {
        const { text, pageCount, ocrPages } = await extractPdfTextAsync(tmpFile);
        if (!text) {
          throw new Error(
            `Le PDF "${name}" ne contient aucun texte lisible même après OCR local (PDF protégé par mot de passe ou vide).`,
          );
        }
        const { text: bounded, truncated } = truncateText(text);
        const est = estimateTokens(bounded);
        const ocrNote = ocrPages > 0 ? ` · OCR Vision ${ocrPages}p` : '';
        return {
          textBlock: [
            `### 📄 Pièce jointe PDF : ${name}${pageCount ? ` (${pageCount} page(s)${ocrNote})` : ''}`,
            bounded,
          ].join('\n'),
          summary: {
            kind: 'pdf',
            label: `${name}${pageCount ? ` (${pageCount}p${ocrPages > 0 ? ' OCR' : ''})` : ''}`,
            source: 'upload',
            estimatedTokens: est,
            truncated,
            pageCount,
          },
        };
      }
      const text = extractOfficeDocumentText(tmpFile);
      const { text: bounded, truncated } = truncateText(text);
      const est = estimateTokens(bounded);
      return {
        textBlock: [`### 📝 Document joint : ${name}`, bounded].join('\n'),
        summary: {
          kind: 'document',
          label: name,
          source: 'upload',
          estimatedTokens: est,
          truncated,
        },
      };
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // Nettoyage best-effort
      }
    }
  }

  // Texte / Code uploadé
  let rawText = input.textContent ?? '';
  if (!rawText && input.base64) {
    const buf = Buffer.from(input.base64, 'base64');
    if (buf.length > MAX_FILE_BYTES) {
      throw new Error(`Fichier "${name}" trop volumineux (> 20 Mo max).`);
    }
    if (!TEXT_EXTS.has(ext) && isLikelyBinary(buf)) {
      throw new Error(`Format binaire non supporté pour "${name}".`);
    }
    rawText = buf.toString('utf8');
  }

  const { text: bounded, truncated } = truncateText(rawText);
  const est = estimateTokens(bounded);
  return {
    textBlock: [`### 📎 Fichier joint : ${name}`, '```', bounded, '```'].join('\n'),
    summary: {
      kind: 'file',
      label: name,
      source: 'upload',
      estimatedTokens: est,
      truncated,
    },
  };
}

export async function fetchUrlAsAttachment(
  rawUrl: string,
): Promise<{
  textBlock: string;
  summary: ResolvedAttachmentSummary;
}> {
  let currentUrl = await assertSafeExternalUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    let res: Response | null = null;
    const MAX_REDIRECTS = 3;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      res = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': 'BradLePiTt-Local-Reader/1.0',
          accept: 'text/html,application/xhtml+xml,text/plain,application/json,text/markdown;q=0.9',
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location || hop === MAX_REDIRECTS) {
          throw new Error(`Trop de redirections HTTP (${res.status}) sur ${currentUrl.hostname}`);
        }
        const nextUrl = new URL(location, currentUrl).toString();
        currentUrl = await assertSafeExternalUrl(nextUrl);
        continue;
      }
      break;
    }
    if (!res || !res.ok) {
      throw new Error(`HTTP ${res?.status ?? 0} en lisant ${currentUrl.hostname}`);
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    // Lecture en streaming bornée pour éviter tout OOM sur une réponse HTTP géante
    let rawBody = '';
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      while (received < MAX_URL_BYTES) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const remaining = MAX_URL_BYTES - received;
        chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
        received += Math.min(value.byteLength, remaining);
        if (received >= MAX_URL_BYTES) {
          reader.cancel().catch(() => {});
          break;
        }
      }
      rawBody = Buffer.concat(chunks).toString('utf8');
    } else {
      rawBody = (await res.text()).slice(0, MAX_URL_BYTES);
    }
    const safeUrl = currentUrl;

    let title = safeUrl.hostname;
    let bodyText = rawBody;
    if (contentType.includes('html') || /<html[\s>]/i.test(rawBody)) {
      const parsed = stripHtmlToReadableText(rawBody);
      if (parsed.title) title = parsed.title;
      bodyText = parsed.text;
    }

    const { text: bounded, truncated } = truncateText(bodyText);
    const est = estimateTokens(bounded);
    return {
      textBlock: [
        `### 🌐 Lien Web lu : ${title}`,
        `URL : ${safeUrl.toString()}`,
        bounded,
      ].join('\n'),
      summary: {
        kind: 'url',
        label: title.slice(0, 60),
        source: safeUrl.toString(),
        estimatedTokens: est,
        truncated,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Détecte automatiquement les références dans le prompt utilisateur :
 * - file:///Users/...
 * - @"/chemin/avec espaces.pdf" ou @/chemin/fichier.ts ou @~/doc.md
 * - Chemins locaux absolus existants (/Users/... ou ~/...)
 * - Liens Web http:// ou https://
 */
export function extractInlineReferences(message: string): {
  localPaths: string[];
  urls: string[];
} {
  const localPaths = new Set<string>();
  const urls = new Set<string>();

  // 1. file:// URLs
  for (const m of message.matchAll(/file:\/\/[^\s"'<>]+/gi)) {
    localPaths.add(m[0]);
  }

  // 2. @"/path with spaces" ou @/path ou @~/path
  for (const m of message.matchAll(/@(?:"([^"]+)"|'([^']+)'|((?:\/|~\/)[^\s,;)"'<>]+))/g)) {
    const candidate = m[1] ?? m[2] ?? m[3];
    if (candidate) localPaths.add(candidate);
  }

  // 3. Chemins locaux directs (/Users/... ou ~/...) qui existent réellement sur disque
  for (const m of message.matchAll(/(?:^|[\s(])((?:\/Users\/|~\/)[^\s,;)"'<>]+)/g)) {
    const raw = m[1].replace(/[.,!?:]+$/, '');
    const expanded = expandUserPath(raw);
    try {
      if (fs.existsSync(expanded) && fs.statSync(expanded).isFile()) {
        localPaths.add(raw);
      }
    } catch {
      // Ignore les chemins inaccessibles lors du scan passif
    }
  }

  // 4. URLs Web http(s)://
  for (const m of message.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) {
    const clean = m[0].replace(/[.,!?;:]+$/, '');
    urls.add(clean);
  }

  return {
    localPaths: Array.from(localPaths).slice(0, MAX_ATTACHMENTS_PER_TURN),
    urls: Array.from(urls).slice(0, 3),
  };
}

export async function resolveTurnInputs(input: {
  message: string;
  mode: Mode;
  policyGate: PolicyGate;
  zones?: FilesystemZones;
  attachments?: UserAttachmentInput[];
  images?: ImageAttachment[];
  preResolved?: Array<{ textBlock: string; summary: ResolvedAttachmentSummary }>;
  skipInlineUrlScan?: boolean;
}): Promise<ResolvedTurnInputs> {
  const images: ImageAttachment[] = [...(input.images ?? [])];
  const textBlocks: string[] = [];
  const summaries: ResolvedAttachmentSummary[] = [];
  const warnings: string[] = [];

  for (const pre of input.preResolved ?? []) {
    textBlocks.push(pre.textBlock);
    summaries.push(pre.summary);
  }

  const seenPaths = new Set<string>();
  const seenUrls = new Set<string>();

  // 1. Pièces jointes explicites (UI)
  for (const att of (input.attachments ?? []).slice(0, MAX_ATTACHMENTS_PER_TURN)) {
    if (att.kind === 'local_path' && att.path) {
      const expanded = expandUserPath(att.path);
      if (seenPaths.has(expanded)) continue;
      seenPaths.add(expanded);
      const res = await readLocalFileAsAttachment(
        expanded,
        input.mode,
        input.policyGate,
        input.zones,
      );
      if (res.image) images.push(res.image);
      if (res.textBlock) textBlocks.push(res.textBlock);
      summaries.push(res.summary);
    } else if (att.kind === 'url' && att.url) {
      if (seenUrls.has(att.url)) continue;
      seenUrls.add(att.url);
      const res = await fetchUrlAsAttachment(att.url);
      textBlocks.push(res.textBlock);
      summaries.push(res.summary);
    } else if (att.kind === 'file') {
      const res = await readUploadedFileAsAttachment(att);
      if (res.image) images.push(res.image);
      if (res.textBlock) textBlocks.push(res.textBlock);
      summaries.push(res.summary);
    }
  }

  // 2. Références détectées directement dans le prompt (@/chemin, file://, /Users/..., https://...)
  const inline = extractInlineReferences(input.message);

  for (const rawPath of inline.localPaths) {
    if (summaries.length >= MAX_ATTACHMENTS_PER_TURN) break;
    const expanded = expandUserPath(rawPath);
    if (seenPaths.has(expanded)) continue;
    seenPaths.add(expanded);
    try {
      const res = await readLocalFileAsAttachment(
        expanded,
        input.mode,
        input.policyGate,
        input.zones,
      );
      if (res.image) images.push(res.image);
      if (res.textBlock) textBlocks.push(res.textBlock);
      summaries.push(res.summary);
    } catch (err) {
      if (err instanceof PolicyError) throw err;
      warnings.push(
        `Chemin ignoré (${rawPath}) : ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!input.skipInlineUrlScan) {
    for (const url of inline.urls) {
      if (summaries.length >= MAX_ATTACHMENTS_PER_TURN) break;
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      try {
        const res = await fetchUrlAsAttachment(url);
        textBlocks.push(res.textBlock);
        summaries.push(res.summary);
      } catch (err) {
        if (err instanceof PolicyError) throw err;
        warnings.push(
          `Lien non lisible (${url}) : ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  let enrichedPrompt = input.message;
  if (textBlocks.length > 0) {
    enrichedPrompt = [
      input.message,
      '',
      '---',
      '## Pièces jointes & références résolues pour ce tour',
      ...textBlocks,
    ].join('\n\n');
  }
  if (warnings.length > 0) {
    enrichedPrompt += `\n\n[Note système : ${warnings.join(' | ')}]`;
  }

  return {
    enrichedPrompt,
    images: images.slice(0, 3),
    summaries,
    warnings,
  };
}
