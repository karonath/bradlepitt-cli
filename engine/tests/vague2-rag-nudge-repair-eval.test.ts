import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  getBradMetaParseStats,
  parseBradResponseMeta,
  resetBradMetaParseStats,
} from '../src/context-coach.js';
import { MemoryStore } from '../src/memory-store.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeMockProvider(
  id: ProviderId,
  onGenerate: (callIndex: number, lastUserMsg: string) => Promise<string> | string,
  enabled = false,
): LlmProviderAdapter {
  let calls = 0;
  return {
    id,
    isLocal: id === 'ollama',
    isConfigured: () => enabled,
    generate: async (req) => {
      const idx = calls;
      calls += 1;
      const last = req.messages[req.messages.length - 1]?.content ?? '';
      const text = await onGenerate(idx, last);
      return {
        text,
        provider: id,
        model: 'claude-sonnet-4-6',
        usage: { inputTokens: 100, outputTokens: 50 },
      };
    },
  };
}

describe('Vague 2 — RAG v2 (RRF + dédup + solution), JSON repair, Nudge en vol & Checkpoints ReAct', () => {
  it('RAG v2 : déduplique par cosinus, classe via RRF + décroissance temporelle et centre l’extrait sur le match', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-v2-rag-'));
    const store = new MemoryStore({ stateDir: tmp });

    const longPrefix = 'Introduction générique sans lien direct. '.repeat(20);
    const n1 = store.create({
      mode: 'perso',
      title: 'Fix OAuth PKCE',
      category: 'solution',
      tags: ['oauth'],
      content: `${longPrefix}La vraie cause était code_verifier mal encodé en base64url sans padding.`,
    });
    // Doublon quasi-identique -> fusionné sur n1 avec nouveaux tags
    const n2 = store.create({
      mode: 'perso',
      title: 'Fix OAuth PKCE',
      category: 'solution',
      tags: ['security'],
      content: `${longPrefix}La vraie cause était code_verifier mal encodé en base64url sans padding.`,
    });
    assert.equal(n1.id, n2.id);
    assert.equal(store.list('perso').length, 1);
    assert.ok(n2.tags.includes('oauth') && n2.tags.includes('security'));

    // Note ancienne vs note récente sur le même sujet -> la récente doit scorer plus haut
    const oldNote = store.create({
      mode: 'perso',
      title: 'Note Kubernetes Ancienne',
      category: 'fact',
      tags: ['k8s'],
      content: 'Cluster Kubernetes ingress nginx configuration standard.',
    });
    // Vieillit artificiellement oldNote de 200 jours sur disque + recharge un nouveau store
    const oldFile = path.join(tmp, 'knowledge', 'perso', `${oldNote.id}.md`);
    const oldDate = new Date(Date.now() - 200 * 86_400_000).toISOString();
    fs.writeFileSync(
      oldFile,
      fs.readFileSync(oldFile, 'utf8').replace(/updatedAt: .+/, `updatedAt: ${oldDate}`),
      'utf8',
    );
    const freshStore = new MemoryStore({ stateDir: tmp });
    const recentNote = freshStore.create({
      mode: 'perso',
      title: 'Note Kubernetes Récente',
      category: 'fact',
      tags: ['k8s'],
      content: 'Cluster Kubernetes ingress nginx configuration standard mise à jour.',
    });

    const k8sHits = freshStore.searchRelevant('perso', 'kubernetes ingress nginx', { limit: 2 });
    assert.equal(k8sHits.length, 2);
    assert.equal(k8sHits[0].id, recentNote.id);
    assert.ok(k8sHits[0].score > k8sHits[1].score);

    // Extrait centré sur le match lointain
    const oauthHits = freshStore.searchRelevant('perso', 'base64url code_verifier');
    assert.equal(oauthHits.length, 1);
    assert.equal(oauthHits[0].category, 'solution');
    assert.ok(oauthHits[0].excerpt.includes('base64url'));
  });

  it('répare les JSON <brad_meta> cassés/tronqués et met à jour les stats de télémétrie', () => {
    resetBradMetaParseStats();

    const ok = parseBradResponseMeta('OK\n<brad_meta>{"next":[]}</brad_meta>');
    assert.equal(ok.metaParseStatus, 'ok');

    // Virgule finale + guillemets courbes + balise fermante tronquée
    const broken =
      'Voici le plan.\n<brad_meta>{"next":[{"label":“Valider”,"prompt":"Lance la suite",}],"pin":{"text":"Garder SQLite","kind":"decision"';
    const repaired = parseBradResponseMeta(broken);
    assert.equal(repaired.cleanReply, 'Voici le plan.');
    assert.equal(repaired.metaParseStatus, 'repaired');
    assert.equal(repaired.nextSteps.length, 1);
    assert.equal(repaired.nextSteps[0].label, 'Valider');
    assert.equal(repaired.suggestedPin?.text, 'Garder SQLite');

    const stats = getBradMetaParseStats();
    assert.equal(stats.totalParsed, 2);
    assert.equal(stats.cleanOk, 1);
    assert.equal(stats.repairedOk, 1);
    assert.equal(stats.failed, 0);
  });

  it('injecte un Nudge humain en plein vol (POST /api/sessions/:id/nudge) entre deux étapes ReAct sans interrompre', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-v2-nudge-'));
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'info.txt'), 'DONNEE_LOCALE', 'utf8');

    let step2SawNudge = false;
    let triggerNudge!: () => Promise<void>;

    const anthropic = makeMockProvider(
      'anthropic',
      async (callIdx, lastUserMsg) => {
        if (callIdx === 0) {
          // Déclenche le nudge HTTP pendant que Brad est en plein tour SSE !
          await triggerNudge();
          return `Je lis le fichier.\n<brad_meta>{"action":{"kind":"file_read","params":{"path":"${path.join(ws, 'info.txt')}"}},"next":[]}</brad_meta>`;
        }
        step2SawNudge = lastUserMsg.includes('PRIORITE_BULLET_POINTS');
        return 'Synthèse finale adaptée à ta consigne en vol.\n<brad_meta>{"next":[]}</brad_meta>';
      },
      true,
    );

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: { genericRepoRoot: tmp, proRoots: [], persoRoots: [ws] },
      providers: {
        'claude-code': makeMockProvider('claude-code', () => '', false),
        bedrock: makeMockProvider('bedrock', () => '', false),
        anthropic,
        gemini: makeMockProvider('gemini', () => '', false),
        ollama: makeMockProvider('ollama', () => '', false),
      },
    });

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const sess = orch.createSession('perso');
      triggerNudge = async () => {
        const nr = await fetch(`${baseUrl}/api/sessions/${sess.id}/nudge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'PRIORITE_BULLET_POINTS : réponds en 3 puces.' }),
        });
        assert.equal(nr.status, 200);
        const nd = (await nr.json()) as { queued: boolean; count: number };
        assert.equal(nd.queued, true);
        assert.equal(nd.count, 1);
      };

      const res = await fetch(`${baseUrl}/api/sessions/${sess.id}/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Lis info.txt et résume.' }),
      });
      assert.equal(res.status, 200);
      const sseBody = await res.text();
      assert.ok(sseBody.includes('event: final'));
      assert.equal(step2SawNudge, true);
    } finally {
      server.close();
    }
  });

  it('persiste le checkpoint ReAct (taint + seenToolKeys) sur la session et le restaure après reprise HITL', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-v2-cp-'));
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'target.txt'), 'init', 'utf8');

    const anthropic = makeMockProvider(
      'anthropic',
      () => 'OK.\n<brad_meta>{"next":[]}</brad_meta>',
      true,
    );
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: { genericRepoRoot: tmp, proRoots: [], persoRoots: [ws] },
      providers: {
        'claude-code': makeMockProvider('claude-code', () => '', false),
        bedrock: makeMockProvider('bedrock', () => '', false),
        anthropic,
        gemini: makeMockProvider('gemini', () => '', false),
        ollama: makeMockProvider('ollama', () => '', false),
      },
    });

    const sess = orch.createSession('perso');
    // Simule un tour précédent contaminé (taintedSeed=true)
    await orch.chat({
      sessionId: sess.id,
      message: 'Premier tour externe',
      taintedSeed: true,
      seedSeenToolKeys: ['term:/tmp:ls'],
    });

    const cp1 = orch.getSession(sess.id)?.lastReActCheckpoint;
    assert.ok(cp1);
    assert.equal(cp1.taintedByExternalContent, true);
    assert.ok(cp1.seenToolKeys.includes('term:/tmp:ls'));

    // Reprise HITL via runAuthorizedAction -> doit conserver taintedByExternalContent=true et seenToolKeys !
    await orch.runAuthorizedAction({
      sessionId: sess.id,
      kind: 'file_write',
      params: { path: path.join(ws, 'target.txt'), content: 'updated' },
      approved: true,
    });
    const cp2 = orch.getSession(sess.id)?.lastReActCheckpoint;
    assert.ok(cp2);
    assert.equal(cp2.taintedByExternalContent, true);
    assert.ok(cp2.seenToolKeys.includes('term:/tmp:ls'));
  });
});
