import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BradOrchestrator,
  canAutoExecuteAction,
  canAutoExecuteCommand,
  canAutoExecuteConnector,
  isProtectedBradPath,
} from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmGenerateRequest, LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeScriptedProviders(replies: string[]): Record<ProviderId, LlmProviderAdapter> {
  let idx = 0;
  const scripted: LlmProviderAdapter = {
    id: 'anthropic',
    isLocal: false,
    isConfigured: () => true,
    async generate(_req: LlmGenerateRequest) {
      const text = replies[Math.min(idx, replies.length - 1)];
      idx += 1;
      return {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        text,
        usage: { inputTokens: 80, outputTokens: 40, costUsd: 0.001 },
      };
    },
  };
  const disabled = (id: ProviderId, isLocal = false): LlmProviderAdapter => ({
    id,
    isLocal,
    isConfigured: () => false,
    async generate() {
      throw new Error(`${id} disabled`);
    },
  });
  return {
    'claude-code': disabled('claude-code'),
    bedrock: disabled('bedrock'),
    anthropic: scripted,
    gemini: disabled('gemini'),
    ollama: disabled('ollama', true),
  };
}

describe('Flux Continu & Mode Autonome (ExecutionPolicy multi-étapes)', () => {
  it('applique la matrice de sécurité (ask / flow / auto) et ne contourne JAMAIS blocked ni les suppressions destructives', () => {
    // Terminal (Tier 2 destructif/réseau et blocked JAMAIS auto même en mode auto)
    assert.equal(canAutoExecuteCommand('ask', 'tier0_readonly'), true);
    assert.equal(canAutoExecuteCommand('ask', 'tier1_local'), false);
    assert.equal(canAutoExecuteCommand('flow', 'tier1_local'), true);
    assert.equal(canAutoExecuteCommand('flow', 'tier2_sensitive'), false);
    assert.equal(canAutoExecuteCommand('auto', 'tier2_sensitive'), false, 'Tier 2 sensible toujours confirmé');
    assert.equal(canAutoExecuteCommand('auto', 'blocked'), false, 'blocked ne doit JAMAIS passer en auto');

    // Actions Cockpit (garde-fous sécurité & suppressions toujours confirmés)
    assert.equal(canAutoExecuteAction('ask', 'file_edit', 'tier2_approval'), false);
    assert.equal(canAutoExecuteAction('flow', 'file_edit', 'tier2_approval'), true);
    assert.equal(canAutoExecuteAction('flow', 'file_write', 'tier2_approval'), true);
    assert.equal(canAutoExecuteAction('flow', 'skill_forge', 'tier2_approval'), false);
    assert.equal(canAutoExecuteAction('auto', 'skill_forge', 'tier2_approval'), false, 'skill_forge toujours confirmé');
    assert.equal(canAutoExecuteAction('auto', 'dlp_update', 'tier2_approval'), false, 'dlp_update toujours confirmé');
    assert.equal(canAutoExecuteAction('auto', 'feature_toggle', 'tier2_approval'), false, 'feature_toggle toujours confirmé');
    assert.equal(canAutoExecuteAction('auto', 'folder_delete', 'tier2_approval'), false, 'folder_delete toujours confirmé');
    assert.equal(canAutoExecuteAction('auto', 'memory_delete', 'tier2_approval'), false, 'memory_delete toujours confirmé');
    assert.equal(canAutoExecuteAction('auto', 'meeting_start', 'tier2_approval'), false, 'meeting_start (RGPD) toujours confirmé');

    // Connecteurs (Tier 2 bloqué si le tour est contaminé par du contenu externe)
    assert.equal(canAutoExecuteConnector('flow', 'tier0_readonly'), true);
    assert.equal(canAutoExecuteConnector('flow', 'tier2_sensitive'), false);
    assert.equal(canAutoExecuteConnector('auto', 'tier2_sensitive', false), true);
    assert.equal(canAutoExecuteConnector('auto', 'tier2_sensitive', true), false, 'anti-exfiltration si tainted');

    // Auto-modification du cœur de Brad toujours protégée
    assert.equal(isProtectedBradPath('/repo/engine/src/server.ts', '/repo'), true);
    assert.equal(isProtectedBradPath('/repo/brain/policy.json', '/repo'), true);
    assert.equal(isProtectedBradPath('/other/project/app.ts', '/repo'), false);
  });

  it('enchaîne file_write -> commande Tier 1 (node) -> synthèse finale sans arrêt en mode Flux continu', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-flow-'));
    const persoDir = path.join(tmp, 'perso-ws');
    fs.mkdirSync(persoDir, { recursive: true });
    const scriptPath = path.join(persoDir, 'hello.mjs');

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: {
        genericRepoRoot: path.join(tmp, 'generic'),
        proRoots: [path.join(tmp, 'pro-ws')],
        persoRoots: [persoDir],
      },
      providers: makeScriptedProviders([
        // Étape 1 : crée le fichier via file_write (normalement Tier 2 en mode ask -> auto en mode flow!)
        `Je crée le script.\n<brad_meta>{"action":{"kind":"file_write","params":{"path":"${scriptPath}","content":"import test from 'node:test'; test('FLOW_OK_42', () => {});\\n"},"reason":"Créer le script de test"}}</brad_meta>`,
        // Étape 2 : lance node --test hello.mjs (commande Tier 1 local -> auto en mode flow!)
        `Je lance le script pour vérifier.\n<brad_meta>{"command":{"cmd":"node --test --test-reporter=spec ${scriptPath}","cwd":"${persoDir}","reason":"Vérifier l'exécution"}}</brad_meta>`,
        // Étape 3 : synthèse finale
        `Tout est créé et vérifié : sortie FLOW_OK_42.\n<brad_meta>{"next":[]}</brad_meta>`,
      ]),
    });

    const folder = orch.getFolderStore().create({
      name: 'Atelier Flow',
      mode: 'perso',
      workspacePath: persoDir,
    });
    const session = orch.createSession('perso', undefined, folder.id);
    orch.setSessionExecutionPolicy(session.id, 'flow');

    const turn = await orch.chat({
      sessionId: session.id,
      message: 'Crée hello.mjs et exécute-le',
    });

    assert.equal(turn.executionPolicy, 'flow');
    assert.equal(fs.existsSync(scriptPath), true);
    assert.equal(turn.executedActions.length, 1);
    assert.equal(turn.executedActions[0].kind, 'file_write');
    assert.equal(turn.executedActions[0].autonomous, true);
    assert.equal(turn.executedCommands.length, 1);
    assert.equal(turn.executedCommands[0].exitCode, 0);
    assert.match(turn.executedCommands[0].stdout, /FLOW_OK_42/);
    assert.equal(turn.coachAdvice, null, 'Aucune pause inutile une fois le flux terminé');
    assert.match(turn.reply, /FLOW_OK_42/);
  });

  it('expose PATCH /api/sessions/:id/policy et bloque toujours les commandes HARD_BLOCKED même en mode auto', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-auto-sec-'));
    const persoDir = path.join(tmp, 'perso-ws');
    fs.mkdirSync(persoDir, { recursive: true });

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: {
        genericRepoRoot: path.join(tmp, 'generic'),
        proRoots: [path.join(tmp, 'pro-ws')],
        persoRoots: [persoDir],
      },
      providers: makeScriptedProviders([
        `Tentative interdite.\n<brad_meta>{"command":{"cmd":"rm -rf /","cwd":"${persoDir}","reason":"test"}}</brad_meta>`,
      ]),
    });

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const session = orch.createSession('perso');
      const patchRes = await fetch(`${baseUrl}/api/sessions/${session.id}/policy`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ executionPolicy: 'auto' }),
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as { executionPolicy: string };
      assert.equal(patched.executionPolicy, 'auto');

      // Vérifie que rm -rf / n'est JAMAIS exécuté même en mode auto
      const turn = await orch.chat({
        sessionId: session.id,
        message: 'Test garde-fou dur',
      });
      assert.equal(turn.executedCommands.length, 0);

      // Politique invalide -> HTTP 400
      const badRes = await fetch(`${baseUrl}/api/sessions/${session.id}/policy`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ executionPolicy: 'yolo' }),
      });
      assert.equal(badRes.status, 400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
