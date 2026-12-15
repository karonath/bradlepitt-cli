import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmProviderAdapter, PolicyError, ProviderId } from '../src/types.js';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  decryptVaultBackup,
  encryptVaultBackup,
} from '../src/vault-backup.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');
const CLI_PATH = path.resolve(__dirname, '../src/cli.js');

function makeStubProvider(id: ProviderId): LlmProviderAdapter {
  return {
    id,
    isLocal: id === 'ollama',
    isConfigured: () => id === 'anthropic',
    generate: async () => ({
      text: 'OK',
      provider: id,
      model: 'claude-sonnet-4-6',
      usage: { inputTokens: 10, outputTokens: 5 },
    }),
  };
}

function makeProviders(): Record<ProviderId, LlmProviderAdapter> {
  return {
    'claude-code': makeStubProvider('claude-code'),
    bedrock: makeStubProvider('bedrock'),
    anthropic: makeStubProvider('anthropic'),
    gemini: makeStubProvider('gemini'),
    ollama: makeStubProvider('ollama'),
  };
}

describe('Chantier 6 — Sauvegarde & Migration Souveraine Chiffrée (.bradbackup AES-256-GCM)', () => {
  it('chiffre en AES-256-GCM + scrypt, masque 100 % du clair, rejette mauvais mot de passe et falsification PRO <-> PERSO', () => {
    const secretPayloadText = 'ARCHITECTURE_SECRETE_ACME_VLAN_999';
    const env = encryptVaultBackup(
      {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        mode: 'pro',
        createdAt: new Date().toISOString(),
        folders: [],
        sessions: [],
        memories: [
          {
            id: 'mem_1',
            title: 'Note PRO confidentielle',
            mode: 'pro',
            category: 'architecture',
            tags: ['infra'],
            content: secretPayloadText,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        agents: [],
        aidlcProjects: [],
      },
      'PassphraseRobuste#2026',
    );

    const serialized = JSON.stringify(env);
    assert.equal(serialized.includes(secretPayloadText), false, 'Aucun contenu en clair ne doit fuiter');
    assert.equal(env.mode, 'pro');
    assert.equal(env.counts.memories, 1);

    // Mot de passe trop court refusé
    assert.throws(() => encryptVaultBackup({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      mode: 'pro',
      createdAt: new Date().toISOString(),
      folders: [],
      sessions: [],
      memories: [],
      agents: [],
      aidlcProjects: [],
    }, 'court'));

    // Mauvais mot de passe refusé
    assert.throws(() => decryptVaultBackup(env, 'MauvaisMotDePasse!'), /Déchiffrement impossible/);

    // Falsification du ciphertext détectée par GCM
    const tamperedBytes = Buffer.from(env.ciphertextB64, 'base64');
    tamperedBytes[0] ^= 0xff;
    assert.throws(
      () => decryptVaultBackup({ ...env, ciphertextB64: tamperedBytes.toString('base64') }, 'PassphraseRobuste#2026'),
      /Déchiffrement impossible/,
    );

    // Falsification du mode PRO -> PERSO détectée par l'AAD GCM
    assert.throws(
      () =>
        decryptVaultBackup(
          { ...env, mode: 'perso', aad: 'bradlepitt:v1:perso' },
          'PassphraseRobuste#2026',
          'perso',
        ),
      /Déchiffrement impossible/,
    );

    // Import cross-mode PRO dans PERSO bloqué en dur par PolicyError
    assert.throws(
      () => decryptVaultBackup(env, 'PassphraseRobuste#2026', 'perso'),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_SCOPE',
    );

    // Déchiffrement légitime OK
    const decrypted = decryptVaultBackup(env, 'PassphraseRobuste#2026', 'pro');
    assert.equal(decrypted.memories[0].content, secretPayloadText);
  });

  it('exporte, inspecte et migre un coffre PRO via REST (0 secret API, 0 donnée PERSO, fusion idempotente) et CLI hors-ligne', async () => {
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-bkp-src-'));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-bkp-dst-'));
    const stateA = path.join(tmpA, 'state');
    const stateB = path.join(tmpB, 'state');
    const wsA = path.join(tmpA, 'ws-pro');
    fs.mkdirSync(wsA, { recursive: true });

    const orchA = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: stateA,
      filesystemZones: { genericRepoRoot: tmpA, proRoots: [wsA], persoRoots: [] },
      providers: makeProviders(),
    });
    const orchB = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: stateB,
      providers: makeProviders(),
    });

    const serverA = createEngineServer(orchA);
    const serverB = createEngineServer(orchB);
    await new Promise<void>((resolve) => serverA.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
    const portA = (serverA.address() as { port: number }).port;
    const portB = (serverB.address() as { port: number }).port;
    const urlA = `http://127.0.0.1:${portA}`;
    const urlB = `http://127.0.0.1:${portB}`;

    try {
      // Peupler orchA avec PRO + PERSO + un secret API
      orchA.getSecretsVault().set('llm:anthropic_api_key', 'sk-ant-ne-jamais-exporter-98765');
      const proFolder = orchA.getFolderStore().create({
        name: 'Programme Cloud PRO',
        mode: 'pro',
        brief: 'Migration souveraine',
        workspacePath: wsA,
      });
      orchA.getFolderStore().update(proFolder.id, { liveWatch: true });
      const persoFolder = orchA.getFolderStore().create({
        name: 'Courses Perso',
        mode: 'perso',
      });
      const proSession = orchA.createSession('pro', undefined, proFolder.id);
      proSession.customTitle = 'Revue architecture PRO';
      orchA.getMemoryStore().create({
        mode: 'pro',
        title: 'Décision KMS',
        category: 'decision',
        tags: ['kms', 'securite'],
        content: 'Rotation des clés KMS tous les 90 jours.',
        folderId: proFolder.id,
      });
      orchA.getMemoryStore().create({
        mode: 'perso',
        title: 'Recette crêpes',
        category: 'fact',
        tags: ['cuisine'],
        content: '250g farine, 3 oeufs, 50cl lait.',
        folderId: persoFolder.id,
      });
      orchA.getAgentStore().upsert({
        displayName: 'Architecte SecOps',
        role: 'Audit sécurité',
        systemPrompt: 'Tu es un auditeur SecOps exigeant.',
        scope: 'pro',
        folderId: proFolder.id,
      });
      orchA.getAidlcStore().upsertProject({
        folderId: proFolder.id,
        mode: 'pro',
        phase: 'construction',
        intent: 'Livrer module KMS certifié',
      });

      const pass = 'MigrationSouveraine!2026';

      // 1. Export PRO via REST
      const expRes = await fetch(`${urlA}/api/backup/export`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'pro', passphrase: pass }),
      });
      assert.equal(expRes.status, 200);
      const expJson = (await expRes.json()) as { fileName: string; envelope: Record<string, unknown> };
      assert.ok(expJson.fileName.startsWith('bradlepitt-pro-') && expJson.fileName.endsWith('.bradbackup'));
      assert.equal(
        JSON.stringify(expJson.envelope).includes('sk-ant-ne-jamais-exporter-98765'),
        false,
        'Zéro secret API ne doit figurer dans l’archive',
      );

      // 2. Refus import PRO dans PERSO (403 POLICY_DENIED_SCOPE)
      const crossRes = await fetch(`${urlB}/api/backup/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ envelope: expJson.envelope, passphrase: pass, targetMode: 'perso' }),
      });
      assert.equal(crossRes.status, 403);

      // 3. Inspect PRO sur orchB
      const inspRes = await fetch(`${urlB}/api/backup/inspect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ envelope: expJson.envelope, passphrase: pass, targetMode: 'pro' }),
      });
      assert.equal(inspRes.status, 200);
      const inspJson = (await inspRes.json()) as {
        mode: string;
        counts: { folders: number; sessions: number; memories: number; agents: number; aidlcProjects: number };
      };
      assert.equal(inspJson.mode, 'pro');
      assert.equal(inspJson.counts.folders, 1);
      assert.equal(inspJson.counts.memories, 1);
      assert.equal(inspJson.counts.agents, 1);
      assert.equal(inspJson.counts.aidlcProjects, 1);

      // 4. Import PRO dans orchB
      const impRes = await fetch(`${urlB}/api/backup/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ envelope: expJson.envelope, passphrase: pass, targetMode: 'pro' }),
      });
      assert.equal(impRes.status, 200);
      const impJson = (await impRes.json()) as {
        ok: boolean;
        report: {
          folders: { created: number; skipped: number };
          memories: { created: number; skipped: number };
          agents: { created: number; skipped: number };
          aidlcProjects: { created: number; skipped: number };
        };
      };
      assert.equal(impJson.ok, true);
      assert.equal(impJson.report.folders.created, 1);
      assert.equal(impJson.report.memories.created, 1);
      assert.equal(impJson.report.agents.created, 1);
      assert.equal(impJson.report.aidlcProjects.created, 1);

      // Vérifie restauration exacte + liveWatch désactivé par sûreté + 0 donnée PERSO
      const restoredFolder = orchB.getFolderStore().get(proFolder.id);
      assert.ok(restoredFolder);
      assert.equal(restoredFolder.liveWatch, false);
      assert.equal(orchB.getFolderStore().list('perso').length, 0);
      assert.equal(orchB.getMemoryStore().list('perso').length, 0);
      assert.ok(
        orchB.getMemoryStore().searchRelevant('pro', 'rotation cles KMS').length >= 1,
        'La mémoire importée doit être immédiatement recherchable',
      );
      assert.equal(orchB.getAidlcStore().get(proFolder.id)?.intent, 'Livrer module KMS certifié');

      // 5. Ré-import idempotent (conflictPolicy='skip')
      const imp2Res = await fetch(`${urlB}/api/backup/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ envelope: expJson.envelope, passphrase: pass, targetMode: 'pro' }),
      });
      assert.equal(imp2Res.status, 200);
      const imp2Json = (await imp2Res.json()) as {
        report: { folders: { created: number; skipped: number }; memories: { created: number; skipped: number } };
      };
      assert.equal(imp2Json.report.folders.created, 0);
      assert.equal(imp2Json.report.folders.skipped, 1);
      assert.equal(imp2Json.report.memories.created, 0);
      assert.equal(imp2Json.report.memories.skipped, 1);

      // 6. CLI hors-ligne `brad backup export` + `inspect`
      const cliOutPath = path.join(tmpB, 'cli-export.bradbackup');
      const { stdout: cliExpOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, 'backup', 'export', '-m', 'pro', '-o', cliOutPath],
        {
          env: {
            ...process.env,
            BRAD_BRAIN_ROOT: BRAIN_ROOT,
            BRAD_STATE_DIR: stateB,
            BRAD_BACKUP_PASSPHRASE: pass,
          },
          timeout: 15_000,
        },
      );
      const cliExpParsed = JSON.parse(cliExpOut) as { ok: boolean; counts: { memories: number } };
      assert.equal(cliExpParsed.ok, true);
      assert.equal(cliExpParsed.counts.memories, 1);
      assert.equal(fs.existsSync(cliOutPath), true);

      const { stdout: cliInspOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, 'backup', 'inspect', cliOutPath],
        {
          env: {
            ...process.env,
            BRAD_BRAIN_ROOT: BRAIN_ROOT,
            BRAD_STATE_DIR: stateB,
            BRAD_BACKUP_PASSPHRASE: pass,
          },
          timeout: 15_000,
        },
      );
      const cliInspParsed = JSON.parse(cliInspOut) as { ok: boolean; mode: string };
      assert.equal(cliInspParsed.ok, true);
      assert.equal(cliInspParsed.mode, 'pro');
    } finally {
      await new Promise<void>((resolve) => serverA.close(() => resolve()));
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
      orchA.getVaultWatcher().dispose();
      orchB.getVaultWatcher().dispose();
      fs.rmSync(tmpA, { recursive: true, force: true });
      fs.rmSync(tmpB, { recursive: true, force: true });
    }
  });
});
