import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  ProviderId,
} from '../src/types.js';
import { UsageTracker, estimateCostUsd } from '../src/usage-tracker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const brainRoot = path.join(repoRoot, 'brain');
const uiRoot = path.join(repoRoot, 'ui');

describe('UsageTracker — Suivi tokens, coût estimé & budget local', () => {
  it('enregistre la consommation par mode/provider, calcule le reste budget et persiste en 0600', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-usage-'));
    try {
      const tracker = new UsageTracker(tmpDir);
      tracker.updateBudget({
        monthlyBudgetUsd: 10,
        dailyTokenLimit: 100_000,
        showTopbarPill: true,
      });

      tracker.record({
        sessionId: 'conv-pro',
        mode: 'pro',
        provider: 'claude-code',
        model: 'sonnet',
        usage: { inputTokens: 1000, outputTokens: 500, costUsd: 0.012 },
        source: 'direct',
      });
      tracker.record({
        sessionId: 'conv-pro',
        mode: 'pro',
        provider: 'ollama',
        model: 'qwen3:14b',
        usage: { inputTokens: 4000, outputTokens: 1000 },
        source: 'team_subagent',
      });

      assert.equal(
        estimateCostUsd('ollama', 'qwen3:14b', { inputTokens: 50_000, outputTokens: 10_000 }),
        0,
      );

      const summary = tracker.getSummary('conv-pro');
      assert.equal(summary.today.totalTokens, 6500);
      assert.equal(summary.byMode.pro.totalTokens, 6500);
      assert.equal(summary.byMode.perso.totalTokens, 0);
      assert.equal(summary.byProvider.ollama.costUsd, 0);
      assert.equal(summary.byProvider['claude-code'].costUsd, 0.012);
      assert.equal(summary.budget.monthRemainingUsd, 9.988);
      assert.equal(summary.budget.todayRemainingTokens, 93_500);

      const fileMode = fs.statSync(path.join(tmpDir, 'usage.json')).mode & 0o777;
      assert.equal(fileMode, 0o600);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('expose GET /api/usage, PUT /api/usage/budget et POST /api/usage/reset', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-usage-http-'));
    const makeMock = (id: ProviderId): LlmProviderAdapter => ({
      id,
      isLocal: id === 'ollama',
      isConfigured: () => id === 'claude-code',
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        return {
          text: 'OK',
          provider: id,
          model: req.model,
          usage: { inputTokens: 200, outputTokens: 100, costUsd: 0.005 },
        };
      },
    });

    const orchestrator = new BradOrchestrator({
      brainRoot,
      stateDir: tmpDir,
      providers: {
        'claude-code': makeMock('claude-code'),
        bedrock: makeMock('bedrock'),
        anthropic: makeMock('anthropic'),
        gemini: makeMock('gemini'),
        ollama: makeMock('ollama'),
      },
    });

    const server = createEngineServer(orchestrator, { uiRoot });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const s = (await (
        await fetch(`${baseUrl}/api/sessions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'pro' }),
        })
      ).json()) as { id: string };

      await fetch(`${baseUrl}/api/sessions/${s.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Test compteur tokens' }),
      });

      await fetch(`${baseUrl}/api/usage/budget`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ monthlyBudgetUsd: 20, showTopbarPill: false }),
      });

      const usageRes = await fetch(`${baseUrl}/api/usage?sessionId=${s.id}`);
      const usage = (await usageRes.json()) as {
        today: { totalTokens: number };
        session: { totalTokens: number };
        budget: { showTopbarPill: boolean; monthRemainingUsd: number };
      };
      assert.equal(usage.today.totalTokens, 300);
      assert.equal(usage.session.totalTokens, 300);
      assert.equal(usage.budget.showTopbarPill, false);
      assert.equal(usage.budget.monthRemainingUsd, 19.995);

      await fetch(`${baseUrl}/api/usage/reset`, { method: 'POST', body: '{}' });
      const afterReset = (await (await fetch(`${baseUrl}/api/usage`)).json()) as {
        today: { totalTokens: number };
      };
      assert.equal(afterReset.today.totalTokens, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('calcule le taux de Prompt Cache Hit et les économies réelles (Cache + Ollama 0 $)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-usage-eff-'));
    try {
      const tracker = new UsageTracker(tmpDir);
      // 1 appel Cloud avec 80 % de tokens servis depuis le Prompt Cache
      tracker.record({
        sessionId: 's1',
        mode: 'pro',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5-20250929',
        usage: {
          inputTokens: 20_000,
          outputTokens: 2_000,
          cacheReadInputTokens: 80_000,
          cacheCreationInputTokens: 0,
        },
        source: 'direct',
      });
      // 1 appel Ollama local (0 $) équivalent à 50k in + 5k out
      tracker.record({
        sessionId: 's1',
        mode: 'pro',
        provider: 'ollama',
        model: 'qwen3:14b',
        usage: { inputTokens: 50_000, outputTokens: 5_000 },
        source: 'direct',
      });

      const summary = tracker.getSummary('s1');
      assert.equal(summary.efficiency.monthCacheHitRatePct, 80);
      assert.equal(summary.efficiency.monthCacheReadTokens, 80_000);
      assert.ok(summary.efficiency.monthCacheSavedUsd > 0.2); // 80k * 3$/M * 0.9 = $0.216
      assert.equal(summary.efficiency.monthLocalCallsPct, 50);
      assert.equal(summary.efficiency.monthLocalTokens, 55_000);
      assert.ok(summary.efficiency.monthLocalSavedUsd > 0.2); // 50k*3$/M + 5k*15$/M = $0.225
      assert.ok(summary.efficiency.monthTotalSavedUsd > 0.43);
      assert.ok(summary.insights.some((i) => i.includes('Prompt Caching actif')));
      assert.ok(summary.insights.some((i) => i.includes('Ollama local (0 $)')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
