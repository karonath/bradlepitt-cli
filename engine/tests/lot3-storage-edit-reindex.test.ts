import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { MemoryStore } from '../src/memory-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

describe('Lot 3 — Stockage 1 fichier/session, Édition & renvoi, Réindexation Ollama', () => {
  it('migre automatiquement state/sessions.json vers state/sessions/<id>.json + sessions-index.json et nettoie à la suppression', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-lot3-store-'));
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });

    const now = new Date().toISOString();
    const legacySessions = [
      {
        id: 'conv_legacy_1',
        mode: 'perso',
        locked: true,
        createdAt: now,
        updatedAt: now,
        crisisMode: false,
        messages: [{ role: 'user', content: 'Ancienne session 1', timestamp: now }],
        folderId: null,
      },
      {
        id: 'conv_legacy_2',
        mode: 'pro',
        locked: true,
        createdAt: now,
        updatedAt: now,
        crisisMode: false,
        messages: [{ role: 'user', content: 'Ancienne session PRO', timestamp: now }],
        folderId: null,
      },
    ];
    fs.writeFileSync(
      path.join(stateDir, 'sessions.json'),
      JSON.stringify(legacySessions, null, 2),
      'utf8',
    );

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
    });

    // 1. Les deux sessions sont chargées et migrées individuellement
    assert.ok(orch.getSession('conv_legacy_1'));
    assert.ok(orch.getSession('conv_legacy_2'));
    assert.equal(fs.existsSync(path.join(stateDir, 'sessions.json')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'sessions.json.migrated')), true);
    assert.equal(
      fs.existsSync(path.join(stateDir, 'sessions', 'conv_legacy_1.json')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(stateDir, 'sessions', 'conv_legacy_2.json')),
      true,
    );
    assert.equal(fs.existsSync(path.join(stateDir, 'sessions-index.json')), true);

    // 2. Modifier une seule session ne réécrit pas l'autre fichier
    const p2 = path.join(stateDir, 'sessions', 'conv_legacy_2.json');
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(p2, oldTime, oldTime);
    const beforeMtime2 = fs.statSync(p2).mtimeMs;

    orch.renameSession('conv_legacy_1', 'Nouveau titre');
    const afterMtime2 = fs.statSync(p2).mtimeMs;
    assert.equal(afterMtime2, beforeMtime2);

    // 3. Supprimer une session supprime son fichier <id>.json sur disque
    orch.deleteSession('conv_legacy_1');
    assert.equal(
      fs.existsSync(path.join(stateDir, 'sessions', 'conv_legacy_1.json')),
      false,
    );
    assert.equal(fs.existsSync(p2), true);

    // 4. Rechargement propre depuis le nouveau format
    const orch2 = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
    });
    assert.equal(orch2.getSession('conv_legacy_1'), undefined);
    assert.equal(orch2.getSession('conv_legacy_2')?.mode, 'pro');
  });

  it('tronque proprement une session via POST /api/sessions/:id/truncate pour éditer et renvoyer un message', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-lot3-trunc-'));
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
    });
    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const sess = orch.createSession('perso');
      const now = new Date().toISOString();
      sess.messages.push(
        { role: 'user', content: 'Question 1', timestamp: now },
        { role: 'assistant', content: 'Réponse 1', timestamp: now },
        { role: 'user', content: 'Question 2 erronée', timestamp: now },
        { role: 'assistant', content: 'Réponse 2', timestamp: now },
      );
      sess.compactedSummary = 'Résumé ancien';
      sess.compactedUpToIndex = 3;
      orch.addPin(sess.id, 'Décision importante conservée', 'decision');

      const res = await fetch(`${baseUrl}/api/sessions/${sess.id}/truncate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fromIndex: 2 }),
      });
      assert.equal(res.status, 200);
      const updated = (await res.json()) as {
        messages: Array<{ role: string; content: string }>;
        pins?: Array<{ text: string }>;
        compactedUpToIndex?: number;
      };
      assert.equal(updated.messages.length, 2);
      assert.equal(updated.messages[0].content, 'Question 1');
      assert.equal(updated.messages[1].content, 'Réponse 1');
      assert.equal(updated.pins?.length, 1);
      assert.equal(updated.compactedUpToIndex, 2);

      // Requête invalide refusée proprement en 400
      const badRes = await fetch(`${baseUrl}/api/sessions/${sess.id}/truncate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fromIndex: -1 }),
      });
      assert.equal(badRes.status, 400);
    } finally {
      server.close();
    }
  });

  it('réindexe les embeddings denses locaux par mode sans casser l’étanchéité PRO/PERSO', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-lot3-reindex-'));
    const stateDir = path.join(tmp, 'state');
    let calls = 0;
    const mockEmbedder = async (text: string) => {
      calls += 1;
      return {
        vector: [text.length % 10, 0.5, 0.25],
        model: 'nomic-embed-text:mock',
      };
    };

    // Crée deux notes sans embedder (comme si créées avant installation d'Ollama)
    const offlineStore = new MemoryStore({ stateDir });
    const n1 = offlineStore.create({
      mode: 'perso',
      title: 'Note Perso 1',
      category: 'decision',
      tags: ['test'],
      content: 'Architecture perso souveraine',
    });
    offlineStore.create({
      mode: 'pro',
      title: 'Note Pro 1',
      category: 'architecture',
      tags: ['pro'],
      content: 'Architecture pro confidentielle',
    });

    // Recharge avec embedder dense actif
    const store2 = new MemoryStore({ stateDir, denseEmbedder: mockEmbedder });
    calls = 0;

    // 1. Premier reindex PERSO : indexe n1 (et ne touche pas PRO)
    const r1 = await store2.reindexDenseEmbeddings('perso');
    assert.equal(r1.ollamaAvailable, true);
    assert.equal(r1.total, 1);
    assert.equal(r1.indexed, 1);
    assert.equal(r1.skipped, 0);
    assert.equal(r1.model, 'nomic-embed-text:mock');
    assert.equal(calls, 1);

    // 2. Deuxième reindex sans force : skippe la note déjà indexée
    const r2 = await store2.reindexDenseEmbeddings('perso');
    assert.equal(r2.indexed, 0);
    assert.equal(r2.skipped, 1);
    assert.equal(calls, 1);

    // 3. Reindex avec force=true : recalcule bien
    const r3 = await store2.reindexDenseEmbeddings('perso', { force: true });
    assert.equal(r3.indexed, 1);
    assert.equal(r3.skipped, 0);
    assert.equal(calls, 2);

    // 4. Vérifie que la note PERSO a bien son vecteur et que PRO est toujours isolé
    assert.equal(store2.list('perso').length, 1);
    assert.equal(store2.list('perso')[0].id, n1.id);
    assert.equal(store2.list('pro').length, 1);
  });
});
