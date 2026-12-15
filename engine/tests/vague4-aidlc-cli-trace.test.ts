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
import { LlmProviderAdapter, ProviderId } from '../src/types.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');
const CLI_PATH = path.resolve(__dirname, '../src/cli.js');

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
      const last = req.messages[req.messages.length - 1]?.content ?? '';
      return {
        text: `CLI_OK :: ${last.slice(0, 80)}`,
        provider: id,
        model: 'claude-sonnet-4-6',
        usage: { inputTokens: 60, outputTokens: 30 },
      };
    },
  };
}

describe('Vague 4 — AI-DLC Proof-Carrying Bolt, Observabilité /api/trace & CLI Unix brad', () => {
  it('bloque la clôture d’un Bolt tant que bolt_verify n’a pas produit une preuve verte, puis injecte le contexte AI-DLC au prompt', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-v4-aidlc-'));
    const ws = path.join(tmp, 'repo');
    fs.mkdirSync(ws, { recursive: true });
    const capturedPrompts: string[] = [];

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: { genericRepoRoot: tmp, proRoots: [], persoRoots: [ws] },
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
      const folder = orch.getFolderStore().create({
        name: 'Projet AI-DLC',
        mode: 'perso',
        workspacePath: ws,
      });

      // 1. Crée le projet AI-DLC (Intent + Unit + ADR)
      const putRes = await fetch(`${baseUrl}/api/folders/${folder.id}/aidlc`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          phase: 'inception',
          intent: 'Construire un moteur de facturation déterministe',
          units: [{ name: 'BillingCore', description: 'Calcul HT/TTC' }],
          adrs: [{ title: 'ADR-01', decision: 'Montants stockés en centimes entiers' }],
        }),
      });
      assert.equal(putRes.status, 200);

      // 2. Ajoute un Bolt
      const boltRes = await fetch(`${baseUrl}/api/folders/${folder.id}/aidlc/bolts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Bolt 1 — Calcul TVA',
          acceptanceCriteria: ['Zéro erreur d’arrondi'],
          verifyCommand: 'node -e "process.exit(1)"',
        }),
      });
      assert.equal(boltRes.status, 201);
      const { bolt } = (await boltRes.json()) as { bolt: { id: string } };

      // 3. Tentative de clôture AVANT vérification -> 409 BOLT_PROOF_REQUIRED !
      const prematureClose = await fetch(
        `${baseUrl}/api/folders/${folder.id}/aidlc/bolts/${bolt.id}/close`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      );
      assert.equal(prematureClose.status, 409);

      // 4. Vérification rouge (exit 1) -> nécessite approved: true pour commande arbitraire hors liste blanche
      const unapprovedVerify = await fetch(
        `${baseUrl}/api/folders/${folder.id}/aidlc/bolts/${bolt.id}/verify`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      );
      assert.equal(unapprovedVerify.status, 403);

      const failVerify = await fetch(
        `${baseUrl}/api/folders/${folder.id}/aidlc/bolts/${bolt.id}/verify`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approved: true }),
        },
      );
      assert.equal(failVerify.status, 200);
      const failData = (await failVerify.json()) as { proof: { ok: boolean } };
      assert.equal(failData.proof.ok, false);

      const stillBlocked = await fetch(
        `${baseUrl}/api/folders/${folder.id}/aidlc/bolts/${bolt.id}/close`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      );
      assert.equal(stillBlocked.status, 409);

      // 5. Vérification verte (exit 0) -> status verified -> clôture autorisée !
      const okVerify = await fetch(
        `${baseUrl}/api/folders/${folder.id}/aidlc/bolts/${bolt.id}/verify`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            command: 'node -e "console.log(\'ALL_GREEN\')"',
            approved: true,
          }),
        },
      );
      assert.equal(okVerify.status, 200);
      const okData = (await okVerify.json()) as { proof: { ok: boolean; outputPreview: string } };
      assert.equal(okData.proof.ok, true);
      assert.ok(okData.proof.outputPreview.includes('ALL_GREEN'));

      const closedRes = await fetch(
        `${baseUrl}/api/folders/${folder.id}/aidlc/bolts/${bolt.id}/close`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      );
      assert.equal(closedRes.status, 200);

      // 6. Vérifie que le contexte AI-DLC est injecté dans le prompt système de Brad et tracé dans /api/trace
      const sess = orch.createSession('perso', undefined, folder.id);
      await orch.chat({ sessionId: sess.id, message: 'Où en est le projet ?' });
      assert.ok(capturedPrompts.some((p) => p.includes('Projet AI-DLC actif')));
      assert.ok(capturedPrompts.some((p) => p.includes('ADR-01')));
      assert.ok(capturedPrompts.some((p) => p.includes('Bolt 1 — Calcul TVA')));

      const traceNdjson = await fetch(`${baseUrl}/api/trace?format=ndjson&limit=10`);
      assert.equal(traceNdjson.status, 200);
      const lines = (await traceNdjson.text()).trim().split('\n').filter(Boolean);
      assert.ok(lines.length >= 2);
      const parsedFirst = JSON.parse(lines[0]) as { traceId: string; kind: string };
      assert.ok(parsedFirst.traceId && parsedFirst.kind);
    } finally {
      server.close();
    }
  });

  it('exécute le CLI Unix brad (health, ask avec stdin pipé, sessions, trace) contre le serveur local', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-v4-cli-'));
    const capturedPrompts: string[] = [];
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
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
    const env = { ...process.env, BRAD_URL: `http://127.0.0.1:${port}` };

    try {
      const h = await execFileAsync(process.execPath, [CLI_PATH, 'health'], { env });
      assert.ok(h.stdout.includes('"ok": true'));

      // brad ask avec prompt direct
      const ask = await execFileAsync(
        process.execPath,
        [CLI_PATH, 'ask', '-m', 'pro', 'Vérifie ce diff'],
        { env },
      );
      assert.ok(ask.stdout.includes('CLI_OK :: Vérifie ce diff'));

      // brad sessions -m pro
      const sessOut = await execFileAsync(
        process.execPath,
        [CLI_PATH, 'sessions', '-m', 'pro'],
        { env },
      );
      assert.ok(sessOut.stdout.includes('[PRO]'));

      // brad trace
      const traceOut = await execFileAsync(
        process.execPath,
        [CLI_PATH, 'trace', '--limit', '5'],
        { env },
      );
      assert.ok(traceOut.stdout.includes('"kind":"chat_turn"'));
    } finally {
      server.close();
    }
  });
});
