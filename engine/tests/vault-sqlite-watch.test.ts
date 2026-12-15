import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmProviderAdapter, PolicyError, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeStubProvider(
  id: ProviderId,
  capturedSystemPrompts: string[],
  enabled: boolean,
): LlmProviderAdapter {
  return {
    id,
    isLocal: id === 'ollama',
    isConfigured: () => enabled,
    generate: async (req) => {
      capturedSystemPrompts.push(req.systemPrompt);
      return {
        text: 'Réponse synthétique OK.',
        provider: id,
        model: id === 'anthropic' ? 'claude-sonnet-4-6' : 'stub-model',
        usage: { inputTokens: 80, outputTokens: 25 },
      };
    },
  };
}

describe('Chantier 5 — Vault Live Folder Watch + SQLite FTS5 (pro.db / perso.db)', () => {
  it('cloisonne physiquement vault-index-pro.db et vault-index-perso.db (chmod 0600) avec FTS5 sans diacritiques', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-vault-iso-'));
    const stateDir = path.join(tmp, 'state');
    const proDir = path.join(tmp, 'pro-vault');
    const persoDir = path.join(tmp, 'perso-vault');
    fs.mkdirSync(proDir, { recursive: true });
    fs.mkdirSync(persoDir, { recursive: true });

    fs.writeFileSync(
      path.join(proDir, 'architecture-reseau.md'),
      '# Topologie Réseau Sécurisée\nLe pare-feu zéro-confiance isole la passerelle Kubernetes interne sur le VLAN 42.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(proDir, '.env'),
      'SECRET_API_KEY=sk-live-ne-jamais-indexer-9999\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(proDir, 'secrets.json'),
      '{"token":"super-secret-token-xyz"}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(persoDir, 'vacances-montagne.md'),
      '# Séjour Chamonix\nRéservation refuge alpine avec randonnée lac Blanc prévue en août.\n',
      'utf8',
    );

    const capturedPrompts: string[] = [];
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
      filesystemZones: {
        genericRepoRoot: tmp,
        proRoots: [proDir],
        persoRoots: [persoDir],
      },
      providers: {
        'claude-code': makeStubProvider('claude-code', capturedPrompts, false),
        bedrock: makeStubProvider('bedrock', capturedPrompts, false),
        anthropic: makeStubProvider('anthropic', capturedPrompts, true),
        gemini: makeStubProvider('gemini', capturedPrompts, false),
        ollama: makeStubProvider('ollama', capturedPrompts, false),
      },
    });

    try {
      const proFolder = orch.getFolderStore().create({
        name: 'Infra PRO',
        mode: 'pro',
        workspacePath: proDir,
      });
      const persoFolder = orch.getFolderStore().create({
        name: 'Perso Vacances',
        mode: 'perso',
        workspacePath: persoDir,
      });

      const proSync = await orch.syncFolderVaultIndex(proFolder.id);
      const persoSync = await orch.syncFolderVaultIndex(persoFolder.id);

      // Seuls les fichiers non sensibles doivent être indexés (.env et secrets.json bloqués)
      assert.equal(proSync.indexed, 1);
      assert.equal(proSync.stats.filesCount, 1);
      assert.equal(persoSync.indexed, 1);
      assert.equal(persoSync.stats.filesCount, 1);

      // Fichiers SQLite physiquement séparés en chmod 0600
      const proDbPath = path.join(stateDir, 'vault-index-pro.db');
      const persoDbPath = path.join(stateDir, 'vault-index-perso.db');
      assert.equal(fs.existsSync(proDbPath), true);
      assert.equal(fs.existsSync(persoDbPath), true);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(proDbPath).mode & 0o777, 0o600);
        assert.equal(fs.statSync(persoDbPath).mode & 0o777, 0o600);
      }

      const db = orch.getVaultIndexDb();
      // FTS5 insensible aux accents : "reseau securisee" retrouve "Réseau Sécurisée"
      const proHits = db.search('pro', 'topologie reseau securisee');
      assert.equal(proHits.length, 1);
      assert.equal(proHits[0].fileName, 'architecture-reseau.md');

      // Zéro fuite de .env / secrets.json
      assert.equal(db.search('pro', 'SECRET_API_KEY').length, 0);
      assert.equal(db.search('pro', 'super-secret-token').length, 0);

      // Étanchéité stricte PRO <-> PERSO
      assert.equal(db.search('perso', 'pare-feu Kubernetes VLAN').length, 0);
      assert.equal(db.search('pro', 'Chamonix randonnee').length, 0);

      // 2e synchro incrémentale : fichiers inchangés ignorés (0 réindexation)
      const secondSync = await orch.syncFolderVaultIndex(proFolder.id);
      assert.equal(secondSync.indexed, 0);
      assert.equal(secondSync.skipped, 1);

      // Suppression fichier -> purgé automatiquement à la synchro suivante
      fs.unlinkSync(path.join(proDir, 'architecture-reseau.md'));
      const thirdSync = await orch.syncFolderVaultIndex(proFolder.id);
      assert.equal(thirdSync.removed, 1);
      assert.equal(thirdSync.stats.filesCount, 0);
      assert.equal(db.search('pro', 'Kubernetes').length, 0);
    } finally {
      orch.getVaultWatcher().dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('injecte automatiquement le RAG SQLite FTS5 dans chat(), expose vault_search Tier 0, les routes REST et purge en cascade', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-vault-e2e-'));
    const stateDir = path.join(tmp, 'state');
    const ws = path.join(tmp, 'projet-alpha');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'spec-facturation.md'),
      '# Spécification Facturation\nLe calcul de pénalité de retard applique un plafond strict de 15 pourcent après 45 jours calendaires.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(ws, 'tarifs.csv'),
      'tier,prix_eur,quota\nstandard,29,1000\nentreprise,199,50000\n',
      'utf8',
    );

    const capturedPrompts: string[] = [];
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
      filesystemZones: { genericRepoRoot: tmp, proRoots: [ws], persoRoots: [] },
      providers: {
        'claude-code': makeStubProvider('claude-code', capturedPrompts, false),
        bedrock: makeStubProvider('bedrock', capturedPrompts, false),
        anthropic: makeStubProvider('anthropic', capturedPrompts, true),
        gemini: makeStubProvider('gemini', capturedPrompts, false),
        ollama: makeStubProvider('ollama', capturedPrompts, false),
      },
    });

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const proFolder = orch.getFolderStore().create({
        name: 'Projet Facturation',
        mode: 'pro',
        workspacePath: ws,
      });
      const persoFolder = orch.getFolderStore().create({
        name: 'Dossier Perso',
        mode: 'perso',
      });

      // 1. POST /api/folders/:id/vault-index/sync
      const syncRes = await fetch(
        `${baseUrl}/api/folders/${encodeURIComponent(proFolder.id)}/vault-index/sync`,
        { method: 'POST' },
      );
      assert.equal(syncRes.status, 200);
      const syncJson = (await syncRes.json()) as { indexed: number; stats: { filesCount: number } };
      assert.equal(syncJson.indexed, 2);
      assert.equal(syncJson.stats.filesCount, 2);

      // 2. PATCH /api/folders/:id/vault-index/watch (opt-in ON puis OFF)
      const watchOnRes = await fetch(
        `${baseUrl}/api/folders/${encodeURIComponent(proFolder.id)}/vault-index/watch`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        },
      );
      assert.equal(watchOnRes.status, 200);
      const watchOnJson = (await watchOnRes.json()) as { watching: boolean; folder: { liveWatch?: boolean } };
      assert.equal(watchOnJson.folder.liveWatch, true);
      assert.equal(watchOnJson.watching, true);

      // 3. GET /api/folders/:id/vault-index?q=penalite+retard
      const searchRes = await fetch(
        `${baseUrl}/api/folders/${encodeURIComponent(proFolder.id)}/vault-index?q=penalite+retard`,
      );
      assert.equal(searchRes.status, 200);
      const searchJson = (await searchRes.json()) as {
        watching: boolean;
        hits: Array<{ relPath: string; excerpt: string }>;
      };
      assert.equal(searchJson.watching, true);
      assert.ok(searchJson.hits.some((h) => h.relPath === 'spec-facturation.md'));

      // 4. Injection RAG automatique dans orchestrator.chat()
      const session = orch.createSession('pro', undefined, proFolder.id);
      await orch.chat({
        sessionId: session.id,
        message: 'Quel est le plafond de pénalité de retard dans notre spécification facturation ?',
      });
      assert.ok(capturedPrompts.length >= 1);
      const lastPrompt = capturedPrompts[capturedPrompts.length - 1];
      assert.ok(
        lastPrompt.includes('Documents locaux indexés du dossier (SQLite FTS5 PRO'),
        'Le prompt système doit injecter la section SQLite FTS5 PRO',
      );
      assert.ok(
        lastPrompt.includes('spec-facturation.md') && lastPrompt.includes('45 jours'),
        'Le prompt système doit contenir l’extrait pertinent du fichier indexé',
      );

      // 5. Action Brad Tier 0 autonome : vault_search + refus cross-mode
      const toolOut = await orch.executeBradAction(session.id, {
        kind: 'vault_search',
        params: { query: 'tarifs entreprise quota' },
        approved: false,
        autonomous: true,
      });
      assert.equal(toolOut.summary.ok, true);
      assert.equal(toolOut.needsFollowUp, true);
      assert.ok(toolOut.followUpBlock?.includes('tarifs.csv'));

      await assert.rejects(
        () =>
          orch.executeBradAction(session.id, {
            kind: 'vault_search',
            params: { query: 'test', folderId: persoFolder.id },
            approved: false,
            autonomous: true,
          }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_SCOPE',
      );

      // 6. Désactivation watch + purge complète lors de deleteFolderCascade
      const watchOffRes = await fetch(
        `${baseUrl}/api/folders/${encodeURIComponent(proFolder.id)}/vault-index/watch`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        },
      );
      assert.equal(watchOffRes.status, 200);
      assert.equal(orch.getVaultWatcher().isWatching(proFolder.id), false);

      orch.deleteFolderCascade(proFolder.id);
      assert.equal(orch.getVaultIndexDb().getStats('pro', proFolder.id).filesCount, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      orch.getVaultWatcher().dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
