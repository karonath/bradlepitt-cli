import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { canAutoExecuteAction } from '../src/services/react-runner.js';
import { LlmGenerateRequest, LlmGenerateResponse, LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeProviders(replyFn: (req: LlmGenerateRequest) => string): Record<ProviderId, LlmProviderAdapter> {
  const mock: LlmProviderAdapter = {
    id: 'anthropic',
    isLocal: false,
    isConfigured: () => true,
    async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      return {
        text: replyFn(req),
        provider: 'anthropic',
        model: req.model,
        usage: { inputTokens: 80, outputTokens: 25 },
      };
    },
  };
  return {
    'claude-code': { ...mock, id: 'claude-code', isConfigured: () => false },
    anthropic: mock,
    bedrock: { ...mock, id: 'bedrock', isConfigured: () => false },
    gemini: { ...mock, id: 'gemini', isConfigured: () => false },
    ollama: { ...mock, id: 'ollama', isLocal: true, isConfigured: () => false },
  };
}

describe('Sprint 2 — Dernier Kilomètre (Automations v2, AI-DLC outils, CLI daemon)', () => {
  it('réutilise un fil dédié (reuseSession) et expose automation_list / automation_create (Tier 2) / automation_run', async () => {
    assert.equal(canAutoExecuteAction('auto', 'automation_create', 'tier2_approval', false), false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-s2-auto-'));
    try {
      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmp,
        providers: makeProviders(() => 'Synthèse matinale OK.\n<brad_meta>{"next":[]}</brad_meta>'),
      });
      const sess = orch.createSession('perso');

      // Refus sans approved=true sur automation_create
      await assert.rejects(
        () =>
          orch.executeBradAction(sess.id, {
            kind: 'automation_create',
            params: { name: 'Routine Test', prompt: 'Résume', cron: '30 8 * * 1-5' },
            approved: false,
            autonomous: false,
          }),
        /POLICY_TIER2_APPROVAL_REQUIRED|Validation explicite/,
      );

      // Création validée + réutilisation du même fil sur 2 runs successifs
      const created = await orch.executeBradAction(sess.id, {
        kind: 'automation_create',
        params: {
          name: 'Routine Fil Unique',
          prompt: 'Fais un point rapide.',
          cron: '30 8 * * 1-5',
          reuseSession: true,
          allowReadOnlyWebSearch: true,
        },
        approved: true,
        autonomous: false,
      });
      assert.equal(created.summary.ok, true);

      const listRes = await orch.executeBradAction(sess.id, {
        kind: 'automation_list',
        params: {},
        approved: false,
        autonomous: true,
      });
      assert.ok(listRes.followUpBlock?.includes('Routine Fil Unique'));
      assert.ok(listRes.followUpBlock?.includes('web=opt-in'));

      const run1 = await orch.getAutomationEngine().runNow('routine-fil-unique', 'perso', 'manual');
      const run2 = await orch.getAutomationEngine().runNow('routine-fil-unique', 'perso', 'manual');
      assert.equal(run1.status, 'ok');
      assert.equal(run2.status, 'ok');
      assert.equal(run1.sessionId, run2.sessionId, 'reuseSession=true doit réutiliser la même session');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pilote AI-DLC bout-en-bout via les outils Brad (aidlc_upsert, aidlc_add_bolt, aidlc_verify_bolt, aidlc_close_bolt)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-s2-aidlc-'));
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'sample.test.mjs'),
      "import test from 'node:test'; test('AIDLC_OK', () => {});\n",
    );
    try {
      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: path.join(tmp, 'state'),
        providers: makeProviders(() => 'OK'),
      });
      const folder = orch.getFolderStore().create({
        name: 'Projet AI-DLC',
        mode: 'perso',
        workspacePath: wsDir,
      });
      const sess = orch.createSession('perso', undefined, folder.id);

      const up = await orch.executeBradAction(sess.id, {
        kind: 'aidlc_upsert',
        params: { phase: 'construction', intent: 'Livrer module sécurisé' },
        approved: false,
        autonomous: true,
      });
      assert.equal(up.summary.ok, true);

      const added = await orch.executeBradAction(sess.id, {
        kind: 'aidlc_add_bolt',
        params: {
          title: 'Bolt 1 — Test unitaire',
          verifyCommand: 'node --test sample.test.mjs',
        },
        approved: false,
        autonomous: true,
      });
      const boltId = (added.data as { bolt: { id: string } }).bolt.id;

      // Clôture prématurée bloquée
      await assert.rejects(
        () =>
          orch.executeBradAction(sess.id, {
            kind: 'aidlc_close_bolt',
            params: { boltId },
            approved: false,
            autonomous: true,
          }),
        /BOLT_PROOF_REQUIRED|preuve/i,
      );

      // Vérification verte (commande whitelistée) puis clôture OK
      const verified = await orch.executeBradAction(sess.id, {
        kind: 'aidlc_verify_bolt',
        params: { boltId },
        approved: false,
        autonomous: true,
      });
      assert.equal(verified.summary.ok, true);

      const closed = await orch.executeBradAction(sess.id, {
        kind: 'aidlc_close_bolt',
        params: { boltId },
        approved: false,
        autonomous: true,
      });
      assert.equal(closed.summary.ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('expose brad daemon status en JSON propre dans le CLI', () => {
    const cliDist = path.resolve(__dirname, '../src/cli.js');
    const out = execFileSync(process.execPath, [cliDist, 'daemon', 'status'], {
      encoding: 'utf8',
      env: { ...process.env, BRAD_URL: 'http://127.0.0.1:1' },
      timeout: 5000,
    });
    const parsed = JSON.parse(out) as { label: string; plistPath: string; engineReachable: boolean };
    assert.equal(parsed.label, 'com.bradlepitt.engine');
    assert.ok(parsed.plistPath.includes('com.bradlepitt.engine.plist'));
    assert.equal(parsed.engineReachable, false);
  });
});
