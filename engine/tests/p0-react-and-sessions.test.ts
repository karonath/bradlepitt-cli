import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmGenerateRequest, LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

describe('P0 — Boucle Agentique Multi-Étapes (ReAct), Team KB & Sessions (Search/Rename/Fork/Export)', () => {
  it('enchaîne plusieurs étapes Tier 0 autonomes (ls -> file_read -> synthèse finale) avec anti-boucle et trace live', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-react-'));
    const ws = path.join(tmp, 'repo');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'spec.txt'), 'BUDGET_MAX_VALIDATION=42000_EUR\n', 'utf8');

    let callNum = 0;
    const mk = (id: ProviderId): LlmProviderAdapter => ({
      id,
      isLocal: id === 'ollama',
      isConfigured: () => id === 'anthropic' || id === 'ollama',
      async generate(req: LlmGenerateRequest) {
        callNum += 1;
        if (callNum === 1) {
          // Étape 1 : commande terminal Tier 0 (ls)
          return {
            provider: id,
            model: req.model,
            text: `Je liste le dossier.\n<brad_meta>{"command":{"command":"ls","reason":"lister le workspace","tier":"tier0_readonly"}}</brad_meta>`,
            usage: { inputTokens: 80, outputTokens: 30 },
          };
        }
        if (callNum === 2) {
          // Vérifie que la sortie réelle de `ls` est bien dans le contexte
          const lastUser = req.messages[req.messages.length - 1]?.content ?? '';
          assert.ok(lastUser.includes('spec.txt'), 'Étape 2 doit recevoir la sortie réelle de ls');
          // Étape 2 : action autonome file_read sur spec.txt
          return {
            provider: id,
            model: req.model,
            text: `Je lis spec.txt.\n<brad_meta>{"action":{"kind":"file_read","params":{"path":"spec.txt"},"reason":"lire la spec","tier":"tier0_autonomous"}}</brad_meta>`,
            usage: { inputTokens: 100, outputTokens: 30 },
          };
        }
        // Étape 3 : synthèse finale avec la vraie valeur lue
        const lastUser = req.messages[req.messages.length - 1]?.content ?? '';
        assert.ok(lastUser.includes('BUDGET_MAX_VALIDATION=42000_EUR'), 'Étape 3 doit recevoir le contenu de spec.txt');
        return {
          provider: id,
          model: req.model,
          text: 'Le budget maximum vérifié dans spec.txt est de 42 000 EUR.',
          usage: { inputTokens: 120, outputTokens: 25 },
        };
      },
    });

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      providers: {
        'claude-code': mk('claude-code'),
        bedrock: mk('bedrock'),
        anthropic: mk('anthropic'),
        gemini: mk('gemini'),
        ollama: mk('ollama'),
      },
    });

    const folder = orch.getFolderStore().create({
      name: 'Projet ReAct',
      mode: 'pro',
      workspacePath: ws,
    });
    const sess = orch.createSession('pro', undefined, folder.id);

    const turn = await orch.chat({
      sessionId: sess.id,
      message: 'Quel est le budget max dans mon workspace ?',
    });

    assert.equal(callNum, 3, 'La boucle ReAct doit exécuter exactement 3 passes (ls -> file_read -> synthèse)');
    assert.equal(turn.executedCommands?.length, 1);
    assert.equal(turn.executedActions?.length, 1);
    assert.ok(turn.reply.includes('42 000 EUR'));
    assert.ok(
      (turn.activityTrace ?? []).some((a) => a.kind === 'terminal') &&
        (turn.activityTrace ?? []).some((a) => a.kind === 'action'),
      'La trace d’activité doit contenir à la fois le terminal et la lecture fichier',
    );
  });

  it('injecte le contexte projet et la Knowledge Base du dossier dans les prompts des sous-agents Équipe', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-team-kb-'));
    const capturedSubPrompts: string[] = [];

    const mk = (id: ProviderId): LlmProviderAdapter => ({
      id,
      isLocal: id === 'ollama',
      isConfigured: () => id === 'anthropic' || id === 'ollama',
      async generate(req: LlmGenerateRequest) {
        capturedSubPrompts.push(req.systemPrompt);
        return {
          provider: id,
          model: req.model,
          text: 'Contribution enrichie par la KB du dossier.',
          usage: { inputTokens: 60, outputTokens: 20 },
        };
      },
    });

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      providers: {
        'claude-code': mk('claude-code'),
        bedrock: mk('bedrock'),
        anthropic: mk('anthropic'),
        gemini: mk('gemini'),
        ollama: mk('ollama'),
      },
    });

    const folder = orch.getFolderStore().create({
      name: 'Offre Helios',
      mode: 'pro',
      brief: 'Migration souveraine SecNumCloud',
    });
    await orch.ingestFolderKnowledge(folder.id, {
      name: 'exigences-helios.md',
      textContent: 'Exigence clé Helios : chiffrement HSM dédié et réversibilité sous 30 jours.',
    });

    const sess = orch.createSession('pro', undefined, folder.id);
    const run = await orch.dispatchTeam({
      sessionId: sess.id,
      task: 'Audite les risques de chiffrement HSM et réversibilité pour Helios',
      archetypeIds: ['scout', 'red-team'],
    });

    assert.equal(run.status, 'completed');
    assert.ok(
      run.agents.every((a) => (a.prompt ?? '').includes('SecNumCloud') && (a.prompt ?? '').includes('HSM')),
      'Chaque sous-agent doit recevoir le brief du dossier et les extraits Knowledge Base pertinents',
    );
  });

  it('supporte Search plein-texte, Rename, Fork étanche et Export Markdown avec DLP via HTTP', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-sess-ops-'));
    const mk = (id: ProviderId): LlmProviderAdapter => ({
      id,
      isLocal: id === 'ollama',
      isConfigured: () => id === 'anthropic' || id === 'ollama',
      async generate(req: LlmGenerateRequest) {
        return {
          provider: id,
          model: req.model,
          text: 'Arbitrage validé : option Kubernetes managé avec budget 18k EUR.',
          usage: { inputTokens: 50, outputTokens: 20 },
        };
      },
    });

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      providers: {
        'claude-code': mk('claude-code'),
        bedrock: mk('bedrock'),
        anthropic: mk('anthropic'),
        gemini: mk('gemini'),
        ollama: mk('ollama'),
      },
    });

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const folder = orch.getFolderStore().create({ name: 'Cloud PRO', mode: 'pro' });
      const sess = orch.createSession('pro', undefined, folder.id);
      await orch.chat({
        sessionId: sess.id,
        message: 'Arbitrage Kubernetes managé et clé test sk-ant-api03-secret1234567890abcdef',
      });

      // 1. Rename
      const renRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sess.id)}/title`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Arbitrage K8s Souverain' }),
      });
      assert.equal(renRes.status, 200);
      assert.equal(((await renRes.json()) as { title: string }).title, 'Arbitrage K8s Souverain');

      // 2. Search plein-texte (trouve sur le contenu message ET respecte le filtre mode)
      const searchPro = await fetch(`${baseUrl}/api/sessions/search?q=${encodeURIComponent('Kubernetes')}&mode=pro`);
      const searchProData = (await searchPro.json()) as { results: Array<{ id: string; matchSnippet: string }> };
      assert.equal(searchProData.results.length, 1);
      assert.equal(searchProData.results[0].id, sess.id);

      const searchPerso = await fetch(`${baseUrl}/api/sessions/search?q=${encodeURIComponent('Kubernetes')}&mode=perso`);
      const searchPersoData = (await searchPerso.json()) as { results: Array<{ id: string }> };
      assert.equal(searchPersoData.results.length, 0, 'Une recherche PERSO ne doit jamais retourner une session PRO');

      // 3. Fork étanche (même mode PRO, même dossier, messages copiés jusqu'à index 1)
      const forkRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sess.id)}/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ upToMessageIndex: 1 }),
      });
      assert.equal(forkRes.status, 201);
      const forked = (await forkRes.json()) as { id: string; mode: string; folderId: string; customTitle: string; messages: unknown[] };
      assert.notEqual(forked.id, sess.id);
      assert.equal(forked.mode, 'pro');
      assert.equal(forked.folderId, folder.id);
      assert.ok(forked.customTitle.includes('(branche)'));
      assert.equal(forked.messages.length, 2);

      // 4. Export Markdown avec DLP redact=1
      const expRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sess.id)}/export?redact=1`);
      assert.equal(expRes.status, 200);
      const expData = (await expRes.json()) as { fileName: string; markdown: string; dlpRedactedCount: number };
      assert.ok(expData.fileName.endsWith('.md'));
      assert.ok(expData.markdown.includes('# Arbitrage K8s Souverain'));
      assert.ok(!expData.markdown.includes('sk-ant-api03-secret1234567890abcdef'), 'Le secret doit être masqué à l’export DLP');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
