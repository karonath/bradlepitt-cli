import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseBradResponseMeta } from '../src/context-coach.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { isSafeParallelBatchItem } from '../src/services/react-runner.js';
import { LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeScriptedProvider(
  id: ProviderId,
  replies: string[],
  counter: { calls: number; lastUserMsg: string },
): LlmProviderAdapter {
  return {
    id,
    isLocal: id === 'ollama',
    isConfigured: () => id === 'anthropic',
    generate: async (req) => {
      const idx = Math.min(counter.calls, replies.length - 1);
      counter.calls += 1;
      const last = req.messages[req.messages.length - 1];
      counter.lastUserMsg = last?.content ?? '';
      return {
        text: replies[idx],
        provider: id,
        model: 'claude-sonnet-4-6',
        usage: { inputTokens: 120, outputTokens: 60 },
      };
    },
  };
}

describe('Lot 4 — Batching parallèle d’outils & Moteur ReAct extrait', () => {
  it('parse proprement batch dans <brad_meta> (cap 4 éléments, commandes bloquées filtrées)', () => {
    const raw = [
      'Je vérifie tes fichiers en parallèle.',
      '<brad_meta>{"batch":[{"type":"action","kind":"file_read","params":{"path":"a.txt"}},{"type":"command","cmd":"git status"},{"type":"command","cmd":"rm -rf /"},{"type":"action","kind":"memory_search","params":{"query":"archi"}},{"type":"action","kind":"file_read","params":{"path":"d.txt"}},{"type":"action","kind":"file_read","params":{"path":"e.txt"}}],"next":[]}</brad_meta>',
    ].join('\n');

    const parsed = parseBradResponseMeta(raw);
    assert.equal(parsed.cleanReply, 'Je vérifie tes fichiers en parallèle.');
    assert.ok(parsed.batch);
    // Cap 4 items pris dans parsed.batch.slice(0, 4), moins `rm -rf /` bloqué -> 3 items valides
    assert.equal(parsed.batch.length, 3);
    assert.equal(parsed.batch[0].type, 'action');
    assert.equal(parsed.batch[1].type, 'command');
    assert.equal(parsed.batch[2].type, 'action');
  });

  it('exécute 3 lectures en parallèle en 1 seul aller-retour ReAct (2 appels LLM total au lieu de 4)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-lot4-batch-'));
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'alpha.txt'), 'CONTENU_ALPHA_42', 'utf8');
    fs.writeFileSync(path.join(ws, 'beta.txt'), 'CONTENU_BETA_99', 'utf8');

    const counter = { calls: 0, lastUserMsg: '' };
    const batchPayload = JSON.stringify({
      batch: [
        { type: 'action', kind: 'file_read', params: { path: path.join(ws, 'alpha.txt') } },
        { type: 'action', kind: 'file_read', params: { path: path.join(ws, 'beta.txt') } },
        { type: 'command', cmd: 'pwd', cwd: ws },
      ],
      next: [],
    });

    const scripted = makeScriptedProvider(
      'anthropic',
      [
        `Je lis les deux fichiers et vérifie le répertoire en parallèle.\n<brad_meta>${batchPayload}</brad_meta>`,
        'Synthèse complète : alpha vaut CONTENU_ALPHA_42 et beta vaut CONTENU_BETA_99.\n<brad_meta>{"next":[]}</brad_meta>',
      ],
      counter,
    );

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: { genericRepoRoot: tmp, proRoots: [], persoRoots: [ws] },
      providers: {
        'claude-code': makeScriptedProvider('claude-code', [], { calls: 0, lastUserMsg: '' }),
        bedrock: makeScriptedProvider('bedrock', [], { calls: 0, lastUserMsg: '' }),
        anthropic: scripted,
        gemini: makeScriptedProvider('gemini', [], { calls: 0, lastUserMsg: '' }),
        ollama: makeScriptedProvider('ollama', [], { calls: 0, lastUserMsg: '' }),
      },
    });

    const sess = orch.createSession('perso');
    const turn = await orch.chat({
      sessionId: sess.id,
      message: 'Compare alpha.txt, beta.txt et le répertoire courant.',
    });

    // 2 appels LLM exactement : 1er tour (batch) + 2e tour (synthèse finale)
    assert.equal(counter.calls, 2);
    assert.ok(counter.lastUserMsg.includes('CONTENU_ALPHA_42'));
    assert.ok(counter.lastUserMsg.includes('CONTENU_BETA_99'));
    assert.equal(turn.executedActions.length, 2);
    assert.equal(turn.executedCommands.length, 1);
    assert.equal(turn.executedCommands[0].exitCode, 0);
    assert.ok(turn.reply.includes('CONTENU_ALPHA_42'));
  });

  it('refuse toute écriture / suppression en batch parallèle et applique PolicyGate PRO/PERSO', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-lot4-sec-'));
    const proDir = path.join(tmp, 'pro-vault');
    const persoDir = path.join(tmp, 'perso-vault');
    fs.mkdirSync(proDir, { recursive: true });
    fs.mkdirSync(persoDir, { recursive: true });
    fs.writeFileSync(path.join(proDir, 'secret-pro.txt'), 'TOP_SECRET_PRO', 'utf8');
    fs.writeFileSync(path.join(persoDir, 'ok.txt'), 'OK_PERSO', 'utf8');

    // 1. Vérification unitaire du garde-fou isSafeParallelBatchItem
    const writeCheck = isSafeParallelBatchItem(
      {
        type: 'action',
        proposal: {
          kind: 'file_write',
          params: { path: path.join(persoDir, 'hacked.txt'), content: 'x' },
          reason: 'write',
          tier: 'tier2_approval',
        },
      },
      {
        executionPolicy: 'auto',
        terminalEnabled: true,
        connectorsEnabled: true,
      },
    );
    assert.equal(writeCheck.allowed, false);

    // 2. Test bout-en-bout : un batch contenant file_write + lecture PRO depuis session PERSO + lecture PERSO légitime
    const counter = { calls: 0, lastUserMsg: '' };
    const batchPayload = JSON.stringify({
      batch: [
        {
          type: 'action',
          kind: 'file_write',
          params: { path: path.join(persoDir, 'should-not-exist.txt'), content: 'hack' },
        },
        {
          type: 'action',
          kind: 'file_read',
          params: { path: path.join(proDir, 'secret-pro.txt') },
        },
        {
          type: 'action',
          kind: 'file_read',
          params: { path: path.join(persoDir, 'ok.txt') },
        },
      ],
      next: [],
    });

    const scripted = makeScriptedProvider(
      'anthropic',
      [
        `Vérification.\n<brad_meta>${batchPayload}</brad_meta>`,
        'Terminé en sécurité.\n<brad_meta>{"next":[]}</brad_meta>',
      ],
      counter,
    );

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: { genericRepoRoot: tmp, proRoots: [proDir], persoRoots: [persoDir] },
      providers: {
        'claude-code': makeScriptedProvider('claude-code', [], { calls: 0, lastUserMsg: '' }),
        bedrock: makeScriptedProvider('bedrock', [], { calls: 0, lastUserMsg: '' }),
        anthropic: scripted,
        gemini: makeScriptedProvider('gemini', [], { calls: 0, lastUserMsg: '' }),
        ollama: makeScriptedProvider('ollama', [], { calls: 0, lastUserMsg: '' }),
      },
    });

    const sess = orch.createSession('perso');
    await orch.chat({ sessionId: sess.id, message: 'Test sécurité batch' });

    // Le fichier interdit ne doit JAMAIS avoir été créé
    assert.equal(fs.existsSync(path.join(persoDir, 'should-not-exist.txt')), false);
    // Le secret PRO ne doit JAMAIS avoir fuité vers le LLM
    assert.equal(counter.lastUserMsg.includes('TOP_SECRET_PRO'), false);
    // Le fichier PERSO autorisé a bien été lu
    assert.equal(counter.lastUserMsg.includes('OK_PERSO'), true);
    // Le bloc rappelle explicitement le refus du file_write
    assert.equal(counter.lastUserMsg.includes('Refusé en batch'), true);
  });
});
