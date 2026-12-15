import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

describe('Archivage / Désarchivage & Suppression des Dossiers et Sessions', () => {
  it('archive et désarchive un dossier en cascade (sous-dossiers + sessions) sans détruire la mémoire', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-archive-'));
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
      const parent = orch.getFolderStore().create({ name: 'Projet Alpha', mode: 'pro' });
      const child = orch.getFolderStore().create({
        name: 'Lot 1',
        mode: 'pro',
        parentId: parent.id,
      });
      const sess = orch.createSession('pro', undefined, child.id);
      const note = orch.getMemoryStore().create({
        mode: 'pro',
        title: 'Décision Alpha',
        category: 'decision',
        tags: ['alpha'],
        content: 'Architecture validée',
        folderId: child.id,
        sourceSessionId: sess.id,
      });

      // 1. Archive le dossier parent via HTTP PATCH /api/folders/:id/archive
      const archRes = await fetch(`${baseUrl}/api/folders/${parent.id}/archive`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: true }),
      });
      assert.equal(archRes.status, 200);
      const archData = (await archRes.json()) as {
        affectedFolderIds: string[];
        affectedSessionIds: string[];
      };
      assert.equal(archData.affectedFolderIds.length, 2);
      assert.deepEqual(archData.affectedSessionIds, [sess.id]);
      assert.equal(orch.getFolderStore().get(parent.id)?.archived, true);
      assert.equal(orch.getFolderStore().get(child.id)?.archived, true);
      assert.equal(orch.getSession(sess.id)?.archived, true);
      // Non destructif : la mémoire est toujours intacte !
      assert.equal(orch.getMemoryStore().list('pro').some((n) => n.id === note.id), true);

      // 2. Désarchive la session enfant -> restaure aussi ses dossiers ancêtres pour qu'elle soit visible
      const unarchSess = await fetch(`${baseUrl}/api/sessions/${sess.id}/archive`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: false }),
      });
      assert.equal(unarchSess.status, 200);
      assert.equal(Boolean(orch.getSession(sess.id)?.archived), false);
      assert.equal(Boolean(orch.getFolderStore().get(child.id)?.archived), false);
      assert.equal(Boolean(orch.getFolderStore().get(parent.id)?.archived), false);

      // 3. Suppression en cascade du dossier -> purge dossiers, session et mémoire
      const delRes = await fetch(`${baseUrl}/api/folders/${parent.id}`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      assert.equal(orch.getFolderStore().get(parent.id), undefined);
      assert.equal(orch.getSession(sess.id), undefined);
      assert.equal(orch.getMemoryStore().list('pro').some((n) => n.id === note.id), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
