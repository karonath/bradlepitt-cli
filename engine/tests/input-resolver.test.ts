import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readLocalFileSmartAsync } from '../src/brad-actions.js';
import { extractOfficeDocumentText, extractPdfTextAsync } from '../src/document-reader.js';
import {
  assertPathNotSensitive,
  assertSafeExternalUrl,
  extractInlineReferences,
  extractPdfTextLocal,
  resolveTurnInputs,
} from '../src/input-resolver.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { PolicyGate } from '../src/policy-gate.js';
import { BrainLoader } from '../src/brain-loader.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  PolicyError,
  ProviderId,
} from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

/**
 * Construit un vrai PDF minimal 1 page conforme PDF 1.4 contenant du texte extractible.
 */
function buildMinimalPdfBuffer(text: string): Buffer {
  const safe = text.replace(/[()\\]/g, '');
  const stream = `BT\n/F1 14 Tf\n72 720 Td\n(${safe}) Tj\nET\n`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objs.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i <= objs.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

describe('Résolveur universel d’entrées (Fichiers, PDF, Images, Liens Web & Locaux)', () => {
  it('extrait le texte d’un vrai PDF 100 % en local via PDFKit macOS', () => {
    if (process.platform !== 'darwin') return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-pdf-'));
    const pdfPath = path.join(tmp, 'rapport-test.pdf');
    fs.writeFileSync(pdfPath, buildMinimalPdfBuffer('BradLePiTt PDF Local Extraction OK'));

    const res = extractPdfTextLocal(pdfPath);
    assert.equal(res.pageCount, 1);
    assert.match(res.text, /BradLePiTt PDF Local Extraction OK/);
  });

  it('bloque en dur les fichiers sensibles (.env, secrets.json, .ssh, .pem) et les URLs SSRF', async () => {
    assert.throws(() => assertPathNotSensitive('/tmp/project/.env'), PolicyError);
    assert.throws(() => assertPathNotSensitive('/tmp/state/secrets.json'), PolicyError);
    assert.throws(() => assertPathNotSensitive('/Users/alice/.ssh/id_ed25519'), PolicyError);
    assert.throws(() => assertPathNotSensitive('/tmp/cert.pem'), PolicyError);

    await assert.rejects(() => assertSafeExternalUrl('http://127.0.0.1:4317/api/secrets'), PolicyError);
    await assert.rejects(() => assertSafeExternalUrl('http://169.254.169.254/latest/meta-data/'), PolicyError);
    await assert.rejects(() => assertSafeExternalUrl('http://localhost:8080/admin'), PolicyError);
    await assert.rejects(() => assertSafeExternalUrl('file:///etc/passwd'), PolicyError);
  });

  it('détecte et résout @/chemin, file://, PDF uploadé et applique PolicyGate PRO <-> PERSO', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-inputs-'));
    const proDir = path.join(tmp, 'vault-pro');
    const persoDir = path.join(tmp, 'vault-perso');
    fs.mkdirSync(proDir, { recursive: true });
    fs.mkdirSync(persoDir, { recursive: true });

    const proFile = path.join(proDir, 'notes-offre.md');
    fs.writeFileSync(proFile, '# Offre fictive\nMarge cible 32%.', 'utf8');

    const persoFile = path.join(persoDir, 'todo.txt');
    fs.writeFileSync(persoFile, 'Acheter du café en grains.', 'utf8');

    const brain = new BrainLoader(BRAIN_ROOT).loadCore();
    const policyGate = new PolicyGate(brain.policy);
    const zones = {
      genericRepoRoot: path.join(tmp, 'generic-repo'),
      proRoots: [proDir],
      persoRoots: [persoDir],
    };

    // 1. Extraction inline : @/chemin et file://
    const refs = extractInlineReferences(
      `Regarde @"${proFile}" et aussi file://${encodeURI(persoFile)} puis https://example.com/doc`,
    );
    assert.equal(refs.localPaths.length, 2);
    assert.equal(refs.urls.length, 1);

    // 2. En mode PRO : lecture d'un fichier PRO autorisée
    const proResolved = await resolveTurnInputs({
      message: `Synthétise @${proFile}`,
      mode: 'pro',
      policyGate,
      zones,
    });
    assert.equal(proResolved.summaries.length, 1);
    assert.match(proResolved.enrichedPrompt, /Marge cible 32%/);

    // 3. En mode PERSO : lecture d'un fichier PRO BLOQUÉE par PolicyGate !
    await assert.rejects(
      () =>
        resolveTurnInputs({
          message: `Lis @${proFile}`,
          mode: 'perso',
          policyGate,
          zones,
        }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_PATH',
    );

    // 4. Upload PDF en base64 via BradOrchestrator.chat (nettoyage fichier temp garanti)
    if (process.platform === 'darwin') {
      const captured: LlmGenerateRequest[] = [];
      const mockClaude: LlmProviderAdapter = {
        id: 'claude-code',
        isLocal: false,
        isConfigured: () => true,
        async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
          captured.push(req);
          return {
            text: 'PDF lu avec succès.',
            model: req.model,
            provider: 'claude-code',
            usage: { inputTokens: 300, outputTokens: 40 },
          };
        },
      };
      const providers: Record<ProviderId, LlmProviderAdapter> = {
        'claude-code': mockClaude,
        anthropic: { ...mockClaude, id: 'anthropic', isConfigured: () => false },
        bedrock: { ...mockClaude, id: 'bedrock', isConfigured: () => false },
        gemini: { ...mockClaude, id: 'gemini', isConfigured: () => false },
        ollama: { ...mockClaude, id: 'ollama', isLocal: true, isConfigured: () => false },
      };

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: path.join(tmp, 'state'),
        providers,
      });
      const sess = orch.createSession('pro');
      const pdfB64 = buildMinimalPdfBuffer('Synthese Contrat Fictif 2026').toString('base64');

      const res = await orch.chat({
        sessionId: sess.id,
        message: 'Résume ce PDF',
        attachments: [
          {
            kind: 'file',
            name: 'contrat.pdf',
            mimeType: 'application/pdf',
            base64: pdfB64,
          },
        ],
      });

      assert.equal(res.resolvedAttachments.length, 1);
      assert.equal(res.resolvedAttachments[0].kind, 'pdf');
      assert.match(captured[0].messages[0].content, /Synthese Contrat Fictif 2026/);
    }
  });

  it('lit PDF via pdfjs-dist (y compris file_read / brad_file) + extrait PPTX et XLSX 100 % en local', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-rich-docs-'));
    try {
      // 1. PDF lu via extractPdfTextAsync (pdfjs-dist) ET via readLocalFileSmartAsync (brad_file read)
      const pdfPath = path.join(tmp, 'architecture.pdf');
      fs.writeFileSync(pdfPath, buildMinimalPdfBuffer('Architecture Souveraine BradLePiTt 2026'));

      const pdfRes = await extractPdfTextAsync(pdfPath);
      assert.equal(pdfRes.engine, 'pdfjs');
      assert.equal(pdfRes.pageCount, 1);
      assert.match(pdfRes.text, /Architecture Souveraine BradLePiTt 2026/);

      const policyGate = new PolicyGate(new BrainLoader(BRAIN_ROOT).loadCore().policy);
      const smartRead = await readLocalFileSmartAsync({
        filePath: pdfPath,
        workspaceRoot: tmp,
        mode: 'pro',
        policyGate,
      });
      assert.match(smartRead.content, /Architecture Souveraine BradLePiTt 2026/);
      assert.ok(!smartRead.content.includes('%PDF-1.4'), 'file_read ne doit jamais renvoyer de binaire brut PDF');

      // 2. PPTX & XLSX générés proprement en ZIP XML
      const pptxPath = path.join(tmp, 'deck.pptx');
      const xlsxPath = path.join(tmp, 'budget.xlsx');
      execFileSync('python3', [
        '-c',
        `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('ppt/slides/slide1.xml', '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Roadmap Q4 Cloud</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
    z.writestr('ppt/notesSlides/notesSlide1.xml', '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><a:t>Insister sur le ROI</a:t></p:notes>')
with zipfile.ZipFile(sys.argv[2], 'w') as z:
    z.writestr('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="FinOps" sheetId="1"/></sheets></workbook>')
    z.writestr('xl/sharedStrings.xml', '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Poste</t></si><si><t>AWS Bedrock</t></si></sst>')
    z.writestr('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c t="s"><v>0</v></c><c><v>4200</v></c></row><row r="2"><c t="s"><v>1</v></c><c><v>1850</v></c></row></sheetData></worksheet>')
`,
        pptxPath,
        xlsxPath,
      ]);

      const pptTxt = extractOfficeDocumentText(pptxPath);
      assert.match(pptTxt, /Slide 1\/1/);
      assert.match(pptTxt, /Roadmap Q4 Cloud/);
      assert.match(pptTxt, /Insister sur le ROI/);

      const xlsTxt = extractOfficeDocumentText(xlsxPath);
      assert.match(xlsTxt, /Feuille : FinOps/);
      assert.match(xlsTxt, /AWS Bedrock \| 1850/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
