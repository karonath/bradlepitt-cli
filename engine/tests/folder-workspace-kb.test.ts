import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmGenerateRequest, LlmProviderAdapter, PolicyError, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeStubProviders(capturedPrompts: string[]): Record<ProviderId, LlmProviderAdapter> {
  const mk = (id: ProviderId): LlmProviderAdapter => ({
    id,
    isLocal: id === 'ollama',
    isConfigured: () => id === 'ollama' || id === 'anthropic',
    async generate(req: LlmGenerateRequest) {
      capturedPrompts.push(req.systemPrompt);
      return {
        provider: id,
        model: req.model,
        text: 'Réponse synthétique basée sur le workspace et la Knowledge Base.',
        usage: { inputTokens: 120, outputTokens: 40 },
      };
    },
  });
  return {
    'claude-code': mk('claude-code'),
    bedrock: mk('bedrock'),
    anthropic: mk('anthropic'),
    gemini: mk('gemini'),
    ollama: mk('ollama'),
  };
}

describe('Workspace dédié par dossier & Knowledge Base locale (RAG + PolicyGate)', () => {
  it('hérite le workspacePath en cascade, l’injecte au prompt + terminal et bloque les chemins sensibles ou inter-modes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-ws-kb-'));
    const proWs = path.join(tmp, 'pro-workspace');
    const persoWs = path.join(tmp, 'perso-workspace');
    fs.mkdirSync(proWs, { recursive: true });
    fs.mkdirSync(persoWs, { recursive: true });

    const capturedPrompts: string[] = [];
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: {
        genericRepoRoot: path.join(tmp, 'generic'),
        proRoots: [proWs],
        persoRoots: [persoWs],
      },
      providers: makeStubProviders(capturedPrompts),
    });

    // 1. Blocage dur PolicyGate : dossier PERSO ne peut PAS pointer sur proWs ni sur ~/.ssh
    assert.throws(
      () => orch.validateFolderWorkspacePath('perso', proWs),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_PATH',
      'Un dossier PERSO ne doit jamais pouvoir cibler un répertoire PRO',
    );
    assert.throws(
      () => orch.validateFolderWorkspacePath('pro', path.join(os.homedir(), '.ssh')),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_PATH',
      'Les répertoires sensibles (.ssh) doivent être bloqués en dur',
    );

    // 2. Héritage en cascade parent PRO -> sous-dossier PRO -> session
    const parent = orch.getFolderStore().create({
      name: 'Projet Alpha',
      mode: 'pro',
      brief: 'Migration plateforme critique',
      workspacePath: orch.validateFolderWorkspacePath('pro', proWs),
    });
    const child = orch.getFolderStore().create({
      name: '01 - Infra',
      mode: 'pro',
      parentId: parent.id,
    });
    assert.equal(
      orch.getFolderStore().getEffectiveWorkspacePath(child.id),
      fs.realpathSync(proWs).startsWith('/private') && !proWs.startsWith('/private')
        ? path.resolve(proWs)
        : path.resolve(proWs),
    );

    const sess = orch.createSession('pro');
    orch.assignSessionToFolder(sess.id, child.id);

    // 3. runAuthorizedCommand hérite automatiquement du workspacePath du dossier parent !
    const cmdOut = await orch.runAuthorizedCommand({
      sessionId: sess.id,
      command: 'pwd',
      approved: true,
    });
    assert.equal(cmdOut.exec.exitCode, 0);
    assert.equal(fs.realpathSync(cmdOut.exec.cwd), fs.realpathSync(proWs));
    assert.ok(
      capturedPrompts.some((p) => p.includes('Workspace local du projet') && p.includes(path.resolve(proWs))),
      'Le workspacePath hérité doit être injecté dans le prompt système',
    );
  });

  it('ingère un document dans la Knowledge Base du dossier via HTTP, le rappelle en RAG dans le sous-dossier et le purge en cascade', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-kb-http-'));
    const capturedPrompts: string[] = [];
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      providers: makeStubProviders(capturedPrompts),
    });
    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Crée un dossier PRO + sous-dossier
      const fRes = await fetch(`${baseUrl}/api/folders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Dossier KB', mode: 'pro', brief: 'Offre technique' }),
      });
      assert.equal(fRes.status, 201);
      const parent = (await fRes.json()) as { id: string };

      const childRes = await fetch(`${baseUrl}/api/folders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Specs', mode: 'pro', parentId: parent.id }),
      });
      const child = (await childRes.json()) as { id: string };

      // Ingère un document Markdown multi-paragraphes (> 1800 car. pour tester le chunking)
      const longDoc = [
        '# Architecture Souveraine QuantumGrid',
        'Le SLA contractuel exigé sur QuantumGrid est de 99,99 % avec RPO 5 minutes et RTO 15 minutes en région eu-central-1.',
        'A'.repeat(1750),
        'La pénalité de retard convenue dans l’annexe 4 est plafonnée à 7,5 % du montant forfaitaire.',
      ].join('\n\n');

      const kbRes = await fetch(`${baseUrl}/api/folders/${encodeURIComponent(parent.id)}/knowledge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'cctp-quantumgrid.md',
          base64: Buffer.from(longDoc, 'utf8').toString('base64'),
          mimeType: 'text/markdown',
        }),
      });
      assert.equal(kbRes.status, 201);
      const kbData = (await kbRes.json()) as { chunksCount: number; mode: string; notes: Array<{ id: string }> };
      assert.equal(kbData.mode, 'pro');
      assert.ok(kbData.chunksCount >= 2, `Le document long doit être découpé en >=2 chunks (reçu: ${kbData.chunksCount})`);

      // Lecture GET /api/folders/:id/knowledge
      const listRes = await fetch(`${baseUrl}/api/folders/${encodeURIComponent(parent.id)}/knowledge`);
      assert.equal(listRes.status, 200);
      const listData = (await listRes.json()) as { notes: Array<{ title: string }> };
      assert.equal(listData.notes.length, kbData.chunksCount);

      // Étanchéité : ZERO visibilité dans la mémoire PERSO
      assert.equal(
        orch.getMemoryStore().searchRelevant('perso', 'QuantumGrid SLA RPO').length,
        0,
        'La Knowledge Base PRO ne doit JAMAIS fuiter en mode PERSO',
      );

      // RAG automatique dans une session du sous-dossier PRO
      const sess = orch.createSession('pro');
      orch.assignSessionToFolder(sess.id, child.id);
      const turn = await orch.chat({
        sessionId: sess.id,
        message: 'Quel est le SLA et RPO exigé sur QuantumGrid ?',
      });
      assert.ok(
        (turn.recalledMemories ?? []).some((m) => m.title.includes('cctp-quantumgrid.md')),
        'La Knowledge Base du dossier parent doit être rappelée automatiquement en RAG',
      );

      // Suppression en cascade du dossier parent -> purge totale des fiches KB
      const delRes = await fetch(`${baseUrl}/api/folders/${encodeURIComponent(parent.id)}`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      const delData = (await delRes.json()) as { removedMemories: number };
      assert.ok(delData.removedMemories >= kbData.chunksCount);
      assert.equal(
        orch.getMemoryStore().searchRelevant('pro', 'QuantumGrid').length,
        0,
        'Supprimer le dossier doit purger 100 % de sa Knowledge Base et de ses vecteurs',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('expose GET /api/files/preview avec PolicyGate PRO/PERSO et protection anti-XSS (refus raw HTML/SVG)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-preview-'));
    const proDir = path.join(tmp, 'pro-docs');
    const persoDir = path.join(tmp, 'perso-docs');
    fs.mkdirSync(proDir, { recursive: true });
    fs.mkdirSync(persoDir, { recursive: true });

    const mdFile = path.join(proDir, 'notes.md');
    const pdfFile = path.join(proDir, 'contrat.pdf');
    const htmlFile = path.join(proDir, 'page.html');
    const envFile = path.join(proDir, '.env');

    fs.writeFileSync(mdFile, '# Note PRO\nContenu confidentiel', 'utf8');
    fs.writeFileSync(pdfFile, '%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n', 'utf8');
    fs.writeFileSync(htmlFile, '<html><script>alert(1)</script></html>', 'utf8');
    fs.writeFileSync(envFile, 'API_KEY=secret', 'utf8');

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: {
        genericRepoRoot: path.join(tmp, 'generic'),
        proRoots: [proDir],
        persoRoots: [persoDir],
      },
      providers: makeStubProviders([]),
    });
    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Markdown PRO -> JSON OK
      const mdRes = await fetch(
        `${baseUrl}/api/files/preview?mode=pro&path=${encodeURIComponent(mdFile)}`,
      );
      assert.equal(mdRes.status, 200);
      const mdJson = (await mdRes.json()) as { kind: string; textContent: string };
      assert.equal(mdJson.kind, 'markdown');
      assert.ok(mdJson.textContent.includes('Note PRO'));

      // 2. PDF PRO en ?raw=1 -> 200 application/pdf + nosniff
      const pdfRes = await fetch(
        `${baseUrl}/api/files/preview?mode=pro&path=${encodeURIComponent(pdfFile)}&raw=1`,
      );
      assert.equal(pdfRes.status, 200);
      assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
      assert.equal(pdfRes.headers.get('x-content-type-options'), 'nosniff');

      // 3. Anti-XSS : HTML en ?raw=1 -> 415 bloqué (jamais exécuté inline!)
      const htmlRawRes = await fetch(
        `${baseUrl}/api/files/preview?mode=pro&path=${encodeURIComponent(htmlFile)}&raw=1`,
      );
      assert.equal(htmlRawRes.status, 415);

      // 4. PolicyGate : PERSO ne peut PAS prévisualiser un fichier PRO -> 403
      const crossRes = await fetch(
        `${baseUrl}/api/files/preview?mode=perso&path=${encodeURIComponent(mdFile)}`,
      );
      assert.equal(crossRes.status, 403);

      // 5. Fichier sensible .env -> 403 bloqué
      const envRes = await fetch(
        `${baseUrl}/api/files/preview?mode=pro&path=${encodeURIComponent(envFile)}`,
      );
      assert.equal(envRes.status, 403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
