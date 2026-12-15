import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  isValidCronExpression,
  matchesCronExpression,
} from '../src/automation-engine.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  PolicyError,
  ProviderId,
} from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeProviders(replyFn: (req: LlmGenerateRequest) => string): Record<ProviderId, LlmProviderAdapter> {
  const mockClaude: LlmProviderAdapter = {
    id: 'anthropic',
    isLocal: false,
    isConfigured: () => true,
    async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      return {
        text: replyFn(req),
        provider: 'anthropic',
        model: req.model,
        usage: { inputTokens: 90, outputTokens: 30 },
      };
    },
  };
  return {
    'claude-code': { ...mockClaude, id: 'claude-code', isConfigured: () => false },
    anthropic: mockClaude,
    bedrock: { ...mockClaude, id: 'bedrock', isConfigured: () => false },
    gemini: { ...mockClaude, id: 'gemini', isConfigured: () => false },
    ollama: { ...mockClaude, id: 'ollama', isLocal: true, isConfigured: () => false },
  };
}

describe('Chantier 4a — Brad Automations (YAML, Cron 5 champs & PolicyGate PRO/PERSO)', () => {
  it('valide et évalue correctement les expressions cron 5 champs', () => {
    assert.equal(isValidCronExpression('30 8 * * 1-5'), true);
    assert.equal(isValidCronExpression('*/15 * * * *'), true);
    assert.equal(isValidCronExpression('0 9 1,15 * 1'), true);
    assert.equal(isValidCronExpression('bad cron'), false);
    assert.equal(isValidCronExpression('75 8 * * *'), false);

    // Lundi 2026-11-23 08:30 -> dow = 1
    const mon830 = new Date(2026, 10, 23, 8, 30, 0);
    const sat830 = new Date(2026, 10, 28, 8, 30, 0);
    assert.equal(matchesCronExpression('30 8 * * 1-5', mon830), true);
    assert.equal(matchesCronExpression('30 8 * * 1-5', sat830), false);
    assert.equal(matchesCronExpression('*/15 8 * * *', mon830), true);
  });

  it('charge brain/automations/*.yaml, isole PRO <-> PERSO, exécute un tick cron sans doublon et bloque auto-tier2', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-auto-'));
    try {
      let calls = 0;
      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmp,
        providers: makeProviders(() => {
          calls += 1;
          return `Brief généré (#${calls}) : 3 priorités claires.`;
        }),
      });

      const engine = orch.getAutomationEngine();

      // 1. Templates YAML chargés et strictement filtrés par mode
      const proList = engine.list('pro');
      const persoList = engine.list('perso');
      assert.ok(proList.some((a) => a.id === 'brief-matinal-pro'));
      assert.ok(!proList.some((a) => a.id === 'veille-hebdo-perso'));
      assert.ok(persoList.some((a) => a.id === 'veille-hebdo-perso'));
      assert.ok(!persoList.some((a) => a.id === 'brief-matinal-pro'));

      // 2. Étanchéité PRO/PERSO : impossible d'activer ou lancer brief-matinal-pro depuis PERSO
      assert.throws(
        () => engine.patch('brief-matinal-pro', 'perso', { enabled: true }),
        PolicyError,
      );
      await assert.rejects(
        () => engine.runNow('brief-matinal-pro', 'perso', 'manual'),
        PolicyError,
      );

      // 3. Création d'une automation PRO avec tentative executionPolicy='auto' -> forcé à 'flow' (jamais 'auto')
      const custom = engine.upsert({
        name: 'Audit quotidien PRO',
        mode: 'pro',
        enabled: true,
        trigger: { kind: 'cron', expression: '30 8 * * 1-5' },
        prompt: 'Résume les priorités du matin.',
        executionPolicy: 'auto',
        saveToMemory: true,
        maxDailyRuns: 2,
      });
      assert.equal(custom.executionPolicy, 'flow');

      // 4. Tick cron à 08:30 lundi -> exécute exactement 1 fois (anti-doublon dans la même minute)
      const mon830 = new Date(2026, 10, 23, 8, 30, 0);
      const runs1 = await engine.tick(mon830);
      assert.equal(runs1.length, 1);
      assert.equal(runs1[0].status, 'ok');
      assert.ok(runs1[0].sessionId);
      assert.equal(orch.getSession(runs1[0].sessionId!)?.mode, 'pro');

      const runsDup = await engine.tick(mon830);
      assert.equal(runsDup.length, 0, 'Anti-doublon par minute doit empêcher une 2e exécution');

      // 5. Capitalisation mémoire PRO créée (et invisible en PERSO)
      const memPro = orch.getMemoryStore().list('pro');
      assert.ok(memPro.some((m) => m.title.includes('Audit quotidien PRO')));
      assert.equal(orch.getMemoryStore().list('perso').length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
