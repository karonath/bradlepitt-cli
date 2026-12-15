import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_DOC_FILE_BYTES = 20 * 1024 * 1024; // 20 Mo max avant lecture RAM

function assertDocSizeWithinLimit(filePath: string): void {
  const st = fs.statSync(filePath);
  if (st.size > MAX_DOC_FILE_BYTES) {
    throw new Error(
      `Document trop volumineux (${(st.size / (1024 * 1024)).toFixed(1)} Mo > 20 Mo max) : "${path.basename(filePath)}".`,
    );
  }
}

export interface PdfExtractionResult {
  text: string;
  pageCount: number;
  ocrPages: number;
  engine: 'pdfjs' | 'vision_ocr' | 'pdfkit' | 'pdftotext';
}

export const OFFICE_TEXTUTIL_EXTS = new Set(['.docx', '.doc', '.rtf', '.odt']);
export const OFFICE_XML_EXTS = new Set(['.pptx', '.xlsx']);
export const RICH_DOCUMENT_EXTS = new Set([
  '.pdf',
  ...OFFICE_TEXTUTIL_EXTS,
  ...OFFICE_XML_EXTS,
]);

export function isRichDocumentExt(ext: string): boolean {
  return RICH_DOCUMENT_EXTS.has(ext.toLowerCase());
}

const MAX_PDF_PAGES = 120;
const MAX_OCR_PAGES = 15;

interface PdfJsTextItem {
  str?: string;
  hasEOL?: boolean;
  transform?: number[];
}

/**
 * Reconstruit un texte propre et lisible depuis les items PDF.js en préservant
 * les sauts de ligne (hasEOL ou changement de coordonnée verticale Y).
 */
function reconstructPdfPageLines(items: unknown[]): string {
  const lines: string[] = [];
  let currentLine = '';
  let lastY: number | null = null;

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as PdfJsTextItem;
    const str = typeof item.str === 'string' ? item.str : '';
    const y =
      Array.isArray(item.transform) && typeof item.transform[5] === 'number'
        ? item.transform[5]
        : null;

    if (lastY !== null && y !== null && Math.abs(y - lastY) > 3.5) {
      if (currentLine.trim()) lines.push(currentLine.trim());
      currentLine = '';
    }

    if (str) {
      if (currentLine && !currentLine.endsWith(' ') && !str.startsWith(' ')) {
        currentLine += ' ';
      }
      currentLine += str;
    }

    if (item.hasEOL) {
      if (currentLine.trim()) lines.push(currentLine.trim());
      currentLine = '';
      lastY = null;
    } else if (y !== null) {
      lastY = y;
    }
  }
  if (currentLine.trim()) lines.push(currentLine.trim());
  return lines
    .join('\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extraction PDF primaire via Mozilla pdfjs-dist (100 % local Node.js, multi-plateforme,
 * gère flux compressés, accents FR, CMap/CID, tableaux et mise en page).
 */
async function extractPdfWithPdfJs(pdfPath: string): Promise<{
  text: string;
  pageCount: number;
  emptyPageIndexes: number[];
}> {
  const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as {
    getDocument: (params: Record<string, unknown>) => {
      promise: Promise<{
        numPages: number;
        getPage: (n: number) => Promise<{
          getTextContent: () => Promise<{ items: unknown[] }>;
          cleanup?: () => void;
        }>;
        destroy?: () => Promise<void>;
      }>;
    };
  };

  assertDocSizeWithinLimit(pdfPath);
  const buf = await fs.promises.readFile(pdfPath);
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });

  const doc = await loadingTask.promise;
  try {
    const totalPages = doc.numPages || 0;
    const limit = Math.min(totalPages, MAX_PDF_PAGES);
    const pageBlocks: string[] = [];
    const emptyPageIndexes: number[] = [];

    for (let i = 1; i <= limit; i += 1) {
      const page = await doc.getPage(i);
      try {
        const content = await page.getTextContent();
        const pageText = reconstructPdfPageLines(content.items ?? []);
        if (pageText.length < 20) {
          emptyPageIndexes.push(i - 1);
        }
        if (pageText) {
          pageBlocks.push(
            totalPages > 1 ? `--- Page ${i}/${totalPages} ---\n${pageText}` : pageText,
          );
        }
      } finally {
        try {
          page.cleanup?.();
        } catch {
          // Ignore cleanup errors
        }
      }
    }

    if (totalPages > limit) {
      pageBlocks.push(`[… ${totalPages - limit} page(s) supplémentaire(s) non lue(s) — plafond ${MAX_PDF_PAGES} pages]`);
    }

    return {
      text: pageBlocks.join('\n\n').trim(),
      pageCount: totalPages,
      emptyPageIndexes,
    };
  } finally {
    try {
      await doc.destroy?.();
    } catch {
      // Ignore destroy errors
    }
  }
}

/**
 * Fallback OCR 100 % local macOS via Apple PDFKit + Apple Vision (VNRecognizeTextRequest,
 * Neural Engine Apple Silicon) pour les PDF scannés / images sans couche texte.
 */
function extractPdfWithMacVisionOcr(
  pdfPath: string,
  maxPages = MAX_OCR_PAGES,
): { text: string; pageCount: number; ocrPages: number } {
  if (process.platform !== 'darwin') {
    return { text: '', pageCount: 0, ocrPages: 0 };
  }
  const jxaScript = `
ObjC.import('Foundation');
ObjC.import('PDFKit');
ObjC.import('AppKit');
ObjC.import('Vision');

function ocrPage(page) {
  try {
    var bounds = page.boundsForBox($.kPDFDisplayBoxMediaBox);
    var scale = 2.0;
    var w = Math.max(64, Math.min(2800, Math.round(bounds.size.width * scale)));
    var h = Math.max(64, Math.min(3600, Math.round(bounds.size.height * scale)));
    var img = page.thumbnailOfSizeForBox($.NSMakeSize(w, h), $.kPDFDisplayBoxMediaBox);
    if (!img || img.isNil()) return '';
    var tiff = img.TIFFRepresentation;
    if (!tiff || tiff.isNil()) return '';
    var handler = $.VNImageRequestHandler.alloc.initWithDataOptions(tiff, $.NSDictionary.dictionary);
    var req = $.VNRecognizeTextRequest.alloc.init;
    req.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
    req.usesLanguageCorrection = true;
    req.recognitionLanguages = $(['fr-FR', 'en-US']);
    var err = Ref();
    handler.performRequestsError($([req]), err);
    var results = req.results;
    if (!results || results.isNil()) return '';
    var lines = [];
    for (var i = 0; i < results.count; i++) {
      var obs = results.objectAtIndex(i);
      var cands = obs.topCandidates(1);
      if (cands && cands.count > 0) {
        var s = ObjC.unwrap(cands.objectAtIndex(0).string);
        if (s) lines.push(s);
      }
    }
    return lines.join('\\n');
  } catch (e) {
    return '';
  }
}

function run(argv) {
  var p = argv[0];
  var maxP = parseInt(argv[1] || '15', 10);
  var url = $.NSURL.fileURLWithPath(p);
  var doc = $.PDFDocument.alloc.initWithURL(url);
  if (!doc || doc.isNil()) {
    return JSON.stringify({ pageCount: 0, ocrPages: 0, text: '' });
  }
  var count = Number(doc.pageCount);
  var limit = Math.min(count, maxP);
  var chunks = [];
  var ocrPages = 0;
  for (var i = 0; i < limit; i++) {
    var page = doc.pageAtIndex(i);
    if (!page || page.isNil()) continue;
    var rawObj = page.string;
    var txt = rawObj && !rawObj.isNil() ? String(ObjC.unwrap(rawObj) || '').trim() : '';
    if (txt.length < 20) {
      var ocrTxt = ocrPage(page).trim();
      if (ocrTxt.length > txt.length) {
        txt = ocrTxt;
        ocrPages += 1;
      }
    }
    if (txt) {
      chunks.push(count > 1 ? ('--- Page ' + (i + 1) + '/' + count + ' ---\\n' + txt) : txt);
    }
  }
  return JSON.stringify({ pageCount: count, ocrPages: ocrPages, text: chunks.join('\\n\\n') });
}
`;
  try {
    const out = execFileSync(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', jxaScript, pdfPath, String(maxPages)],
      { encoding: 'utf8', maxBuffer: 25 * 1024 * 1024, timeout: 45_000 },
    ).trim();
    const jsonLine = out.slice(out.indexOf('{'));
    const parsed = JSON.parse(jsonLine) as {
      pageCount?: number;
      ocrPages?: number;
      text?: string;
    };
    return {
      pageCount: Number(parsed.pageCount) || 0,
      ocrPages: Number(parsed.ocrPages) || 0,
      text: (parsed.text ?? '').trim(),
    };
  } catch {
    return { text: '', pageCount: 0, ocrPages: 0 };
  }
}

async function extractPdfWithMacVisionOcrAsync(
  pdfPath: string,
  maxPages = MAX_OCR_PAGES,
): Promise<{ text: string; pageCount: number; ocrPages: number }> {
  if (process.platform !== 'darwin') {
    return { text: '', pageCount: 0, ocrPages: 0 };
  }
  const jxaScript = buildMacVisionOcrJxaScript();
  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', jxaScript, pdfPath, String(maxPages)],
      { encoding: 'utf8', maxBuffer: 25 * 1024 * 1024, timeout: 45_000 },
    );
    const out = stdout.trim();
    const jsonLine = out.slice(out.indexOf('{'));
    const parsed = JSON.parse(jsonLine) as {
      pageCount?: number;
      ocrPages?: number;
      text?: string;
    };
    return {
      pageCount: Number(parsed.pageCount) || 0,
      ocrPages: Number(parsed.ocrPages) || 0,
      text: (parsed.text ?? '').trim(),
    };
  } catch {
    return { text: '', pageCount: 0, ocrPages: 0 };
  }
}

function buildMacVisionOcrJxaScript(): string {
  return `
ObjC.import('Foundation');
ObjC.import('PDFKit');
ObjC.import('Quartz');
ObjC.import('Vision');
ObjC.import('AppKit');

function ocrPage(page) {
  try {
    var rect = page.boundsForBox($.kPDFDisplayBoxMediaBox);
    var scale = 2.0;
    var w = Math.max(100, Math.min(2600, Math.round(rect.size.width * scale)));
    var h = Math.max(100, Math.min(3400, Math.round(rect.size.height * scale)));
    var img = page.thumbnailOfSizeForBox($.NSMakeSize(w, h), $.kPDFDisplayBoxMediaBox);
    if (!img || img.isNil()) return '';
    var tiff = img.TIFFRepresentation;
    if (!tiff || tiff.isNil()) return '';
    var bmp = $.NSBitmapImageRep.imageRepWithData(tiff);
    if (!bmp || bmp.isNil()) return '';
    var cgImg = bmp.CGImage;
    if (!cgImg) return '';

    var req = $.VNRecognizeTextRequest.alloc.init;
    req.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
    req.usesLanguageCorrection = true;
    req.recognitionLanguages = $(['fr-FR', 'en-US']);
    var handler = $.VNImageRequestHandler.alloc.initWithCGImageOptions(cgImg, $({}));
    var errPtr = Ref();
    var ok = handler.performRequestsError($([req]), errPtr);
    if (!ok) return '';
    var results = req.results;
    if (!results || results.isNil()) return '';
    var lines = [];
    var n = Number(results.count);
    for (var k = 0; k < n; k++) {
      var obs = results.objectAtIndex(k);
      var cands = obs.topCandidates(1);
      if (cands && Number(cands.count) > 0) {
        var s = String(ObjC.unwrap(cands.objectAtIndex(0).string) || '').trim();
        if (s) lines.push(s);
      }
    }
    return lines.join('\\n');
  } catch (e) {
    return '';
  }
}

function run(argv) {
  var p = argv[0];
  var maxP = Number(argv[1] || '15');
  var url = $.NSURL.fileURLWithPath(p);
  var doc = $.PDFDocument.alloc.initWithURL(url);
  if (!doc || doc.isNil()) {
    return JSON.stringify({ pageCount: 0, ocrPages: 0, text: '' });
  }
  var count = Number(doc.pageCount);
  var limit = Math.min(count, maxP);
  var chunks = [];
  var ocrPages = 0;
  for (var i = 0; i < limit; i++) {
    var page = doc.pageAtIndex(i);
    if (!page || page.isNil()) continue;
    var rawObj = page.string;
    var txt = rawObj && !rawObj.isNil() ? String(ObjC.unwrap(rawObj) || '').trim() : '';
    if (txt.length < 20) {
      var ocrTxt = ocrPage(page).trim();
      if (ocrTxt.length > txt.length) {
        txt = ocrTxt;
        ocrPages += 1;
      }
    }
    if (txt) {
      chunks.push(count > 1 ? ('--- Page ' + (i + 1) + '/' + count + ' ---\\n' + txt) : txt);
    }
  }
  return JSON.stringify({ pageCount: count, ocrPages: ocrPages, text: chunks.join('\\n\\n') });
}
`;
}

/**
 * Extraction PDF résiliente en 3 étages (100 % asynchrone — ne bloque jamais l'event loop) :
 * 1) pdfjs-dist (rapide, fidèle, multi-OS)
 * 2) OCR local Apple Vision sur macOS si PDF scanné, hybride (>= 50 % pages vides) ou échec pdfjs
 * 3) Fallback pdftotext (Linux/CLI si présent)
 */
export async function extractPdfTextAsync(pdfPath: string): Promise<PdfExtractionResult> {
  assertDocSizeWithinLimit(pdfPath);
  let pdfjsPageCount = 0;
  let pdfjsText = '';
  let pdfjsEmptyCount = 0;
  let pdfjsFailed = false;

  try {
    const res = await extractPdfWithPdfJs(pdfPath);
    pdfjsPageCount = res.pageCount;
    pdfjsText = res.text;
    pdfjsEmptyCount = res.emptyPageIndexes.length;
    const mostlyScanned =
      pdfjsPageCount > 1 && pdfjsEmptyCount >= Math.ceil(Math.min(pdfjsPageCount, MAX_PDF_PAGES) / 2);
    // Si pdfjs a extrait du texte exploitable et que le document n'est pas majoritairement scanné
    if (!mostlyScanned && (pdfjsText.length >= 30 || (pdfjsText.length > 0 && pdfjsEmptyCount === 0))) {
      return {
        text: pdfjsText,
        pageCount: pdfjsPageCount,
        ocrPages: 0,
        engine: 'pdfjs',
      };
    }
  } catch {
    pdfjsFailed = true;
  }

  // Étage 2 : PDF scanné/hybride ou échec pdfjs -> Apple PDFKit + Apple Vision OCR local async (0 $)
  if (process.platform === 'darwin') {
    const ocr = await extractPdfWithMacVisionOcrAsync(pdfPath, MAX_OCR_PAGES);
    if (ocr.text.length > pdfjsText.length) {
      const totalP = ocr.pageCount || pdfjsPageCount;
      const truncatedNote =
        totalP > MAX_OCR_PAGES
          ? ` · ⚠️ OCR plafonné aux ${MAX_OCR_PAGES} premières pages sur ${totalP}`
          : '';
      const prefix =
        ocr.ocrPages > 0
          ? `[OCR local Apple Vision · ${ocr.ocrPages} page(s)${truncatedNote}]\n\n`
          : '';
      return {
        text: `${prefix}${ocr.text}`,
        pageCount: totalP,
        ocrPages: ocr.ocrPages,
        engine: ocr.ocrPages > 0 ? 'vision_ocr' : 'pdfkit',
      };
    }
  }

  // Si pdfjs avait quand même un petit texte, on le renvoie plutôt que rien
  if (pdfjsText) {
    return {
      text: pdfjsText,
      pageCount: pdfjsPageCount,
      ocrPages: 0,
      engine: 'pdfjs',
    };
  }

  // Étage 3 : fallback pdftotext async si présent sur le système
  try {
    const { stdout } = await execFileAsync('pdftotext', [pdfPath, '-'], {
      encoding: 'utf8',
      maxBuffer: 25 * 1024 * 1024,
      timeout: 20_000,
    });
    const out = stdout.trim();
    if (out) {
      return { text: out, pageCount: pdfjsPageCount, ocrPages: 0, engine: 'pdftotext' };
    }
  } catch {
    // Non disponible
  }

  if (pdfjsFailed && pdfjsPageCount === 0) {
    throw new Error(
      `Impossible de décoder le PDF "${path.basename(pdfPath)}" (fichier corrompu ou chiffré par mot de passe).`,
    );
  }

  return { text: '', pageCount: pdfjsPageCount, ocrPages: 0, engine: 'pdfjs' };
}

/**
 * Wrapper synchrone rétrocompatible (utilisé par les tests/appelants sync historiques).
 */
export function extractPdfTextLocalSync(pdfPath: string): { text: string; pageCount: number } {
  const inlineScript = `
import fs from 'node:fs';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
const p = process.argv[1];
const buf = fs.readFileSync(p);
const doc = await pdfjs.getDocument({ data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), useSystemFonts: true, isEvalSupported: false, disableFontFace: true, verbosity: 0 }).promise;
const pages = [];
for (let i = 1; i <= Math.min(doc.numPages, 120); i++) {
  const page = await doc.getPage(i);
  const c = await page.getTextContent();
  const txt = c.items.map((it) => ('str' in it ? it.str : '')).join(' ').replace(/\\s+/g, ' ').trim();
  if (txt) pages.push(doc.numPages > 1 ? '--- Page ' + i + '/' + doc.numPages + ' ---\\n' + txt : txt);
}
process.stdout.write(JSON.stringify({ pageCount: doc.numPages, text: pages.join('\\n\\n') }));
`;
  try {
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', inlineScript, pdfPath],
      {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
        encoding: 'utf8',
        maxBuffer: 25 * 1024 * 1024,
        timeout: 20_000,
      },
    ).trim();
    const parsed = JSON.parse(out) as { pageCount?: number; text?: string };
    if (parsed.text && parsed.text.trim()) {
      return { pageCount: Number(parsed.pageCount) || 0, text: parsed.text.trim() };
    }
  } catch {
    // Fallback macOS Vision OCR
  }

  if (process.platform === 'darwin') {
    const ocr = extractPdfWithMacVisionOcr(pdfPath, MAX_OCR_PAGES);
    return { pageCount: ocr.pageCount, text: ocr.text };
  }
  return { pageCount: 0, text: '' };
}

function buildOfficeXmlPyScript(): string {
  return `
import sys, zipfile, re, xml.etree.ElementTree as ET

p = sys.argv[1]
ext = sys.argv[2]
MAX_ENTRY_BYTES = 15 * 1024 * 1024
MAX_TOTAL_BYTES = 40 * 1024 * 1024
total_read = 0

def clean(s):
    return re.sub(r'\\s+', ' ', s or '').strip()

def safe_read(z, name):
    global total_read
    info = z.getinfo(name)
    if info.file_size > MAX_ENTRY_BYTES or (total_read + info.file_size) > MAX_TOTAL_BYTES:
        raise RuntimeError('Archive Office trop volumineuse après décompression (protection Zip-Bomb).')
    data = z.read(name)
    total_read += len(data)
    if len(data) > MAX_ENTRY_BYTES or total_read > MAX_TOTAL_BYTES:
        raise RuntimeError('Archive Office trop volumineuse après décompression (protection Zip-Bomb).')
    return data

with zipfile.ZipFile(p, 'r') as z:
    names = z.namelist()
    if ext == '.pptx':
        slides = sorted(
            [n for n in names if re.match(r'^ppt/slides/slide\\d+\\.xml$', n)],
            key=lambda n: int(re.search(r'(\\d+)', n).group(1))
        )
        out = []
        for idx, sname in enumerate(slides, 1):
            root = ET.fromstring(safe_read(z, sname))
            texts = [clean(el.text) for el in root.iter() if el.tag.endswith('}t') and el.text and clean(el.text)]
            note_name = f'ppt/notesSlides/notesSlide{idx}.xml'
            notes = []
            if note_name in names:
                nroot = ET.fromstring(safe_read(z, note_name))
                notes = [clean(el.text) for el in nroot.iter() if el.tag.endswith('}t') and el.text and clean(el.text)]
            block = f'--- Slide {idx}/{len(slides)} ---\\n' + '\\n'.join(texts)
            if notes:
                block += '\\n[Notes] ' + ' '.join(notes)
            out.append(block)
        sys.stdout.write('\\n\\n'.join(out))
    elif ext == '.xlsx':
        shared = []
        if 'xl/sharedStrings.xml' in names:
            sroot = ET.fromstring(safe_read(z, 'xl/sharedStrings.xml'))
            for si in sroot.iter():
                if si.tag.endswith('}si'):
                    parts = [el.text or '' for el in si.iter() if el.tag.endswith('}t')]
                    shared.append(clean(''.join(parts)))
        sheet_names = []
        if 'xl/workbook.xml' in names:
            wroot = ET.fromstring(safe_read(z, 'xl/workbook.xml'))
            for sh in wroot.iter():
                if sh.tag.endswith('}sheet') and sh.attrib.get('name'):
                    sheet_names.append(sh.attrib['name'])
        sheets = sorted(
            [n for n in names if re.match(r'^xl/worksheets/sheet\\d+\\.xml$', n)],
            key=lambda n: int(re.search(r'(\\d+)', n).group(1))
        )
        out = []
        for idx, sh_path in enumerate(sheets):
            label = sheet_names[idx] if idx < len(sheet_names) else f'Feuille {idx + 1}'
            root = ET.fromstring(safe_read(z, sh_path))
            rows = []
            for row in root.iter():
                if not row.tag.endswith('}row'):
                    continue
                vals = []
                for c in row:
                    if not c.tag.endswith('}c'):
                        continue
                    ctype = c.attrib.get('t', '')
                    v = ''
                    for child in c:
                        if child.tag.endswith('}v') and child.text:
                            v = child.text
                        elif child.tag.endswith('}is'):
                            v = ''.join(el.text or '' for el in child.iter() if el.tag.endswith('}t'))
                    if ctype == 's' and v.isdigit() and int(v) < len(shared):
                        v = shared[int(v)]
                    vals.append(clean(v))
                if any(vals):
                    rows.append(' | '.join(vals))
                if len(rows) >= 250:
                    rows.append('… (lignes supplémentaires tronquées)')
                    break
            out.append(f'--- Feuille : {label} ---\\n' + '\\n'.join(rows))
        sys.stdout.write('\\n\\n'.join(out))
    elif ext == '.docx':
        if 'word/document.xml' in names:
            root = ET.fromstring(safe_read(z, 'word/document.xml'))
            paras = []
            for p_el in root.iter():
                if p_el.tag.endswith('}p'):
                    txt = clean(''.join(el.text or '' for el in p_el.iter() if el.tag.endswith('}t')))
                    if txt:
                        paras.append(txt)
            sys.stdout.write('\\n'.join(paras))
`;
}

/**
 * Extraction 100 % locale de présentations PowerPoint (.pptx) et classeurs Excel (.xlsx)
 * via Python stdlib (zipfile + xml.etree.ElementTree — protection anti-Zip Bomb incluse).
 */
export function extractOfficeXmlLocal(filePath: string): string {
  assertDocSizeWithinLimit(filePath);
  const ext = path.extname(filePath).toLowerCase();
  return execFileSync('python3', ['-c', buildOfficeXmlPyScript(), filePath, ext], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 15_000,
  }).trim();
}

export async function extractOfficeXmlLocalAsync(filePath: string): Promise<string> {
  assertDocSizeWithinLimit(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const { stdout } = await execFileAsync('python3', ['-c', buildOfficeXmlPyScript(), filePath, ext], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 15_000,
  });
  return stdout.trim();
}

export async function extractOfficeDocumentTextAsync(filePath: string): Promise<string> {
  assertDocSizeWithinLimit(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (OFFICE_XML_EXTS.has(ext)) {
    return extractOfficeXmlLocalAsync(filePath);
  }
  if (OFFICE_TEXTUTIL_EXTS.has(ext)) {
    if (process.platform === 'darwin') {
      try {
        const { stdout } = await execFileAsync(
          '/usr/bin/textutil',
          ['-convert', 'txt', '-stdout', filePath],
          { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 15_000 },
        );
        const out = stdout.trim();
        if (out) return out;
      } catch {
        // Fallback XML pour .docx
      }
    }
    if (ext === '.docx') {
      return extractOfficeXmlLocalAsync(filePath);
    }
  }
  throw new Error(`Impossible d’extraire le texte du document "${path.basename(filePath)}".`);
}

export function extractOfficeDocumentText(filePath: string): string {
  assertDocSizeWithinLimit(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (OFFICE_XML_EXTS.has(ext)) {
    return extractOfficeXmlLocal(filePath);
  }
  if (OFFICE_TEXTUTIL_EXTS.has(ext)) {
    if (process.platform === 'darwin') {
      try {
        const out = execFileSync('/usr/bin/textutil', ['-convert', 'txt', '-stdout', filePath], {
          encoding: 'utf8',
          maxBuffer: 20 * 1024 * 1024,
          timeout: 15_000,
        }).trim();
        if (out) return out;
      } catch {
        // Fallback XML pour .docx
      }
    }
    if (ext === '.docx') {
      return extractOfficeXmlLocal(filePath);
    }
  }
  throw new Error(`Impossible d’extraire le texte du document "${path.basename(filePath)}".`);
}
