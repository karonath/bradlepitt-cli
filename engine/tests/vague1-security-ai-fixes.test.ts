import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { OllamaAdapter } from '../src/providers/ollama.js';
import {
  canAutoExecuteAction,
  canAutoExecuteCommand,
  isSafeParallelBatchItem,
} from '../src/services/react-runner.js';
import { classifyTaskTier } from '../src/smart-router.js';
import { estimateCostUsd } from '../src/usage-tracker.js';

describe('Vague 1 — Sécurité taint, num_ctx Ollama, cache billing & smart-router', () => {
  it('bloque tier1_local et file_write/file_edit en mode flow/auto dès que taintedByExternalContent=true', () => {
    // Sans taint : autorisé en flow/auto
    assert.equal(canAutoExecuteCommand('flow', 'tier1_local', false), true);
    assert.equal(canAutoExecuteAction('flow', 'file_write', 'tier2_approval', false), true);
    assert.equal(canAutoExecuteAction('auto', 'file_edit', 'tier2_approval', false), true);

    // Avec taint (URL / Web / Connecteur) : BLOQUÉ pour tout shell Tier 1 et toute écriture fichier !
    assert.equal(canAutoExecuteCommand('flow', 'tier1_local', true), false);
    assert.equal(canAutoExecuteCommand('auto', 'tier1_local', true), false);
    assert.equal(canAutoExecuteAction('flow', 'file_write', 'tier2_approval', true), false);
    assert.equal(canAutoExecuteAction('auto', 'file_edit', 'tier2_approval', true), false);

    // Tier 0 lecture seule reste autorisé même sous taint
    assert.equal(canAutoExecuteCommand('auto', 'tier0_readonly', true), true);
    assert.equal(canAutoExecuteAction('auto', 'file_read', 'tier0_autonomous', true), true);

    // Batch parallèle refuse aussi Tier 1 sous taint
    const batchCheck = isSafeParallelBatchItem(
      {
        type: 'command',
        proposal: { command: 'node -e "1+1"', reason: 'test', tier: 'tier1_local' },
      },
      {
        executionPolicy: 'flow',
        terminalEnabled: true,
        connectorsEnabled: true,
        taintedByExternalContent: true,
      },
    );
    assert.equal(batchCheck.allowed, false);
  });

  it('envoie explicitement num_ctx dans options /api/chat sur OllamaAdapter', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const srv = http.createServer((req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3:latest' }] }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'qwen3:latest',
            message: { content: 'OK' },
            prompt_eval_count: 10,
            eval_count: 5,
          }),
        );
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const adapter = new OllamaAdapter({ baseUrl: `http://127.0.0.1:${port}` });
      await adapter.generate({
        model: 'qwen3:latest',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      });
      assert.ok(capturedBody);
      const opts = (capturedBody as { options?: { num_ctx?: number } }).options;
      assert.ok(opts && typeof opts.num_ctx === 'number' && opts.num_ctx >= 4096);
    } finally {
      srv.close();
    }
  });

  it('comptabilise cacheReadInputTokens (0.1x) et cacheCreationInputTokens (1.25x) dans estimateCostUsd', () => {
    // Sonnet : 3 $/M in, 15 $/M out
    const base = estimateCostUsd('anthropic', 'claude-sonnet-4-6', {
      inputTokens: 1_000_000,
      outputTokens: 0,
    });
    assert.equal(base, 3);

    const withCache = estimateCostUsd('anthropic', 'claude-sonnet-4-6', {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
    });
    // 0.30 (read 0.1x) + 3.75 (creation 1.25x) = 4.05 $
    assert.equal(withCache, 4.05);
  });

  it('ne surclasse pas en deep les demandes quotidiennes contenant conseil, système ou décision', () => {
    const r1 = classifyTaskTier({
      message:
        'Peux-tu me donner un conseil rapide sur la meilleure façon de structurer ce paragraphe pour un email interne ?',
    });
    assert.equal(r1.tier, 'standard');

    const r2 = classifyTaskTier({
      message:
        'Quelle est la bonne décision pour renommer cette variable TypeScript dans un composant React simple ?',
    });
    assert.equal(r2.tier, 'standard');

    // Les vrais sujets stratégiques / archi restent bien en deep
    const r3 = classifyTaskTier({
      message: 'Propose une architecture microservices AWS avec arbitrage coûts/latence.',
    });
    assert.equal(r3.tier, 'deep');
  });
});
