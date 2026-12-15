import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BrainLoader } from '../src/brain-loader.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { PolicyGate } from '../src/policy-gate.js';
import {
  buildSmartChain,
  classifyTaskTier,
  listSelectableModels,
} from '../src/smart-router.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  ProviderId,
} from '../src/types.js';
import { UsageTracker } from '../src/usage-tracker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const brainRoot = path.join(repoRoot, 'brain');

function mockProviders(configured: ProviderId[]): Record<ProviderId, LlmProviderAdapter> {
  const set = new Set(configured);
  const mk = (id: ProviderId): LlmProviderAdapter => ({
    id,
    isLocal: id === 'ollama',
    isConfigured: () => set.has(id),
    async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      return {
        text: `[${id}/${req.model}] OK`,
        provider: id,
        model: req.model,
        usage: { inputTokens: 300, outputTokens: 120 },
      };
    },
  });
  return {
    'claude-code': mk('claude-code'),
    bedrock: mk('bedrock'),
    anthropic: mk('anthropic'),
    gemini: mk('gemini'),
    ollama: mk('ollama'),
  };
}

describe('Smart Router — Sélection manuelle + Auto selon le sujet', () => {
  const { policy } = new BrainLoader(brainRoot).loadCore();

  it('classe correctement fast / standard / deep / vision', () => {
    assert.equal(classifyTaskTier({ message: 'Traduis cette phrase en anglais' }).tier, 'fast');
    assert.equal(
      classifyTaskTier({ message: 'Prépare l architecture et les risques sécurité pour le RFP' }).tier,
      'deep',
    );
    assert.equal(
      classifyTaskTier({ message: 'Regarde cet écran', hasImages: true }).tier,
      'vision',
    );
    assert.equal(
      classifyTaskTier({
        message: 'Aide-moi à structurer un email commercial de suivi pour un prospect sur nos ateliers',
      }).tier,
      'standard',
    );
  });

  it('choisit Haiku pour une tâche rapide et Opus pour un sujet complexe en PRO, sans JAMAIS exposer Gemini', () => {
    const gate = new PolicyGate(policy);
    const providers = mockProviders(['claude-code', 'bedrock', 'gemini']);

    const proModels = listSelectableModels('pro', gate, providers);
    assert.equal(proModels.some((m) => m.provider === 'gemini'), false);

    const persoModels = listSelectableModels('perso', gate, providers);
    assert.equal(persoModels.some((m) => m.provider === 'gemini'), true);

    const fastChain = buildSmartChain('pro', 'fast', gate, providers);
    assert.equal(fastChain[0].provider, 'claude-code');
    assert.equal(fastChain[0].model, 'haiku');

    const deepChain = buildSmartChain('pro', 'deep', gate, providers);
    assert.equal(deepChain[0].provider, 'claude-code');
    assert.equal(deepChain[0].model, 'opus');

    // Pour Vision en PRO : saute claude-code et choisit bedrock Vision (jamais Gemini)
    const visionChain = buildSmartChain('pro', 'vision', gate, providers);
    assert.equal(visionChain[0].provider, 'bedrock');
    assert.equal(visionChain.some((t) => t.provider === 'gemini'), false);
  });

  it('conserve et analyse la consommation entre plusieurs sessions et redémarrages', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-analytics-'));
    try {
      const orch1 = new BradOrchestrator({
        brainRoot,
        stateDir: tmpDir,
        providers: mockProviders(['claude-code']),
      });
      const s1 = orch1.createSession('pro', 'conv-a');
      const r1 = await orch1.chat({
        sessionId: s1.id,
        message: 'Traduis bonjour',
      });
      assert.equal(r1.routingDecision.strategy, 'auto');
      assert.equal(r1.routingDecision.tier, 'fast');
      assert.equal(r1.model, 'haiku');

      // Simule un redémarrage complet du moteur et une 2e session
      const orch2 = new BradOrchestrator({
        brainRoot,
        stateDir: tmpDir,
        providers: mockProviders(['claude-code']),
      });
      const s2 = orch2.createSession('pro', 'conv-b');
      const r2 = await orch2.chat({
        sessionId: s2.id,
        message: 'Conçois une architecture AI-DLC complète avec audit sécurité',
      });
      assert.equal(r2.routingDecision.tier, 'deep');
      assert.equal(r2.model, 'opus');

      const trackerReloaded = new UsageTracker(tmpDir);
      const summary = trackerReloaded.getSummary();
      assert.equal(summary.allTime.calls, 2);
      assert.equal(summary.allTime.totalTokens, 840);
      assert.equal(summary.dailySeries.length, 7);
      assert.equal(summary.topSessions.length, 2);
      assert.ok(summary.insights.length >= 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
