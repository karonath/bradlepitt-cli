import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pickBestLocalModel } from '../src/auto-discovery.js';
import { analyzeInstalledOllamaModel, detectHardwareProfile } from '../src/ollama-manager.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { OllamaAdapter } from '../src/providers/ollama.js';
import { createEngineServer } from '../src/server.js';
import { LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeDisabledStub(id: ProviderId): LlmProviderAdapter {
  return {
    id,
    isLocal: false,
    isConfigured: () => false,
    generate: async () => {
      throw new Error(`stub ${id}`);
    },
  };
}

describe('Ollama Live Discovery (Qwen 4+), Analyse Brad par modèle & Test 0 $', () => {
  it('priorise Qwen 4 / ignore les embeddings et génère une analyse Brad structurée adaptée à la RAM', () => {
    const best = pickBestLocalModel([
      'nomic-embed-text:latest',
      'llama3.2:3b',
      'gemma3:12b',
      'qwen3:8b',
      'qwen4:14b',
    ]);
    assert.equal(best, 'qwen4:14b');

    const hw24 = detectHardwareProfile({
      cpuModel: 'Apple M5',
      platform: 'darwin',
      arch: 'arm64',
      totalRamGb: 24,
      freeDiskGb: 120,
    });
    const analysis = analyzeInstalledOllamaModel(
      {
        name: 'qwen4:14b',
        sizeBytes: 9.2 * 1024 ** 3,
        sizeGb: 9.2,
        parameterSize: '14B',
        quantization: 'Q4_K_M',
        isEmbedding: false,
      },
      hw24,
      {
        capabilities: ['completion', 'tools', 'thinking'],
        contextLength: 131072,
        quantization: 'Q4_K_M',
        parameterSize: '14B',
      },
    );
    assert.equal(analysis.chatReady, true);
    assert.equal(analysis.fit, 'recommended');
    assert.equal(analysis.contextLength, 131072);
    assert.ok(analysis.capabilities.includes('thinking'));
    assert.ok(analysis.capabilities.includes('tools'));
    assert.ok(analysis.summary.includes('128k'));
    assert.ok(analysis.summary.includes('24 Go RAM'));

    const embAnalysis = analyzeInstalledOllamaModel(
      {
        name: 'nomic-embed-text:latest',
        sizeBytes: 300 * 1024 ** 2,
        sizeGb: 0.3,
        isEmbedding: true,
      },
      hw24,
    );
    assert.equal(embAnalysis.chatReady, false);
    assert.ok(embAnalysis.roleBadge.includes('Mémoire RAG'));
  });

  it('expose > 4 modèles sans troncature, synchro à chaud un Qwen 4 ajouté en externe, analyse et teste en direct', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-ollama-qwen4-'));
    const stateDir = path.join(tmp, 'state');

    let currentTags: Array<{
      name: string;
      size: number;
      modified_at: string;
      details: { parameter_size: string; quantization_level: string; family: string };
    }> = [
      {
        name: 'nomic-embed-text:latest',
        size: 300 * 1024 ** 2,
        modified_at: '2026-12-01T10:00:00Z',
        details: { parameter_size: '137M', quantization_level: 'F16', family: 'nomic-bert' },
      },
      {
        name: 'llama3.2:3b',
        size: 2 * 1024 ** 3,
        modified_at: '2026-12-01T10:00:00Z',
        details: { parameter_size: '3B', quantization_level: 'Q4_K_M', family: 'llama' },
      },
      {
        name: 'gemma3:4b',
        size: 3.3 * 1024 ** 3,
        modified_at: '2026-12-01T10:00:00Z',
        details: { parameter_size: '4B', quantization_level: 'Q4_K_M', family: 'gemma3' },
      },
      {
        name: 'qwen2.5-coder:7b',
        size: 4.7 * 1024 ** 3,
        modified_at: '2026-12-01T10:00:00Z',
        details: { parameter_size: '7B', quantization_level: 'Q4_K_M', family: 'qwen2' },
      },
      {
        name: 'qwen3:8b',
        size: 5.2 * 1024 ** 3,
        modified_at: '2026-12-01T10:00:00Z',
        details: { parameter_size: '8B', quantization_level: 'Q4_K_M', family: 'qwen3' },
      },
    ];

    const ollamaMock = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: currentTags }));
        return;
      }
      if (req.url === '/api/show') {
        const body = JSON.parse(bodyStr || '{}') as { name?: string };
        const isQwen4 = (body.name ?? '').startsWith('qwen4');
        const isEmb = (body.name ?? '').includes('embed');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            capabilities: isEmb
              ? ['embedding']
              : isQwen4
                ? ['completion', 'tools', 'thinking']
                : ['completion', 'tools'],
            details: {
              parameter_size: isQwen4 ? '14B' : '8B',
              quantization_level: 'Q4_K_M',
              family: isQwen4 ? 'qwen4' : 'qwen3',
            },
            model_info: {
              'qwen4.context_length': isQwen4 ? 131072 : 32768,
            },
          }),
        );
        return;
      }
      if (req.url === '/api/chat') {
        const body = JSON.parse(bodyStr || '{}') as { model?: string; messages?: Array<{ content: string }> };
        const isThinkingOnly = (body.messages?.[body.messages.length - 1]?.content ?? '').includes(
          'THINK_ONLY',
        );
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model ?? 'qwen4:14b',
            message: isThinkingOnly
              ? { role: 'assistant', content: '', thinking: 'Réflexion Qwen 4 valide.' }
              : { role: 'assistant', content: 'OK prêt en local avec Qwen 4.' },
            prompt_eval_count: 24,
            eval_count: 16,
            eval_duration: 400_000_000, // 40 tok/s
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => ollamaMock.listen(0, '127.0.0.1', resolve));
    const ollamaPort = (ollamaMock.address() as { port: number }).port;
    const ollamaBaseUrl = `http://127.0.0.1:${ollamaPort}`;

    const ollamaAdapter = new OllamaAdapter({ baseUrl: ollamaBaseUrl });
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
      providers: {
        'claude-code': makeDisabledStub('claude-code'),
        bedrock: makeDisabledStub('bedrock'),
        anthropic: makeDisabledStub('anthropic'),
        gemini: makeDisabledStub('gemini'),
        ollama: ollamaAdapter,
      },
    });
    orch.getSecretsVault().set('llm:ollama_base_url', ollamaBaseUrl);

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Sync initiale (avant Qwen 4)
      await orch.syncInfrastructureState('Init test', { silent: true });
      assert.equal(orch.getCapabilityMatrix('pro').local.reasoningModel, 'qwen3:8b');

      // L'utilisateur installe Qwen 4 en 6e position en dehors de Brad (`ollama pull qwen4:14b`)
      currentTags = [
        ...currentTags,
        {
          name: 'qwen4:14b',
          size: 9.2 * 1024 ** 3,
          modified_at: '2026-12-07T11:50:00Z',
          details: { parameter_size: '14B', quantization_level: 'Q4_K_M', family: 'qwen4' },
        },
      ];

      // 1. GET /api/models détecte qwen4:14b (6e modèle -> plus tronqué à 4!), exclut nomic-embed-text,
      //    et recalibre la matrice Brad automatiquement
      const modelsRes = await fetch(`${baseUrl}/api/models?mode=pro`);
      assert.equal(modelsRes.status, 200);
      const modelsJson = (await modelsRes.json()) as {
        models: Array<{ id: string; provider: string; model: string; available: boolean }>;
      };
      const ollamaSelectable = modelsJson.models.filter((m) => m.provider === 'ollama');
      assert.ok(
        ollamaSelectable.some((m) => m.model === 'qwen4:14b' && m.available),
        'qwen4:14b doit apparaître disponible dans le sélecteur du chat',
      );
      assert.equal(
        ollamaSelectable.some((m) => m.model.includes('nomic-embed-text')),
        false,
        'Les modèles d’embeddings ne doivent pas polluer le sélecteur de chat',
      );
      assert.equal(
        orch.getCapabilityMatrix('pro').local.reasoningModel,
        'qwen4:14b',
        'La matrice Brad doit être automatiquement recalibrée sur qwen4:14b',
      );

      // 2. GET /api/ollama/status renvoie l'analyse Brad structurée pour qwen4:14b
      const statusRes = await fetch(`${baseUrl}/api/ollama/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as {
        installedModelsDetail: Array<{
          name: string;
          bradAnalysis?: { chatReady: boolean; contextLength: number | null; summary: string };
        }>;
      };
      const q4 = statusJson.installedModelsDetail.find((m) => m.name === 'qwen4:14b');
      assert.ok(q4?.bradAnalysis, 'qwen4:14b doit disposer d’une analyse Brad');
      assert.equal(q4.bradAnalysis.chatReady, true);
      assert.equal(q4.bradAnalysis.contextLength, 131072);
      assert.ok(q4.bradAnalysis.summary.includes('128k'));

      // 3. POST /api/ollama/models/test teste qwen4:14b en direct (0 $)
      const testRes = await fetch(`${baseUrl}/api/ollama/models/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'qwen4:14b' }),
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as {
        ok: boolean;
        tokensPerSec?: number;
        sampleReply?: string;
      };
      assert.equal(testJson.ok, true);
      assert.equal(testJson.tokensPerSec, 40);
      assert.ok(testJson.sampleReply?.includes('Qwen 4'));

      // 4. Fallback propre si un modèle thinking répond dans message.thinking
      const thinkReply = await ollamaAdapter.generate({
        model: 'qwen4:14b',
        systemPrompt: 'Test',
        messages: [{ role: 'user', content: 'THINK_ONLY' }],
      });
      assert.equal(thinkReply.text, 'Réflexion Qwen 4 valide.');

      // 5. Garde-fou RAM anti-swap : si un modèle de 33.4 Go (ex. qwen4:latest MLX) dépasse 24 Go RAM,
      //    le routage Auto conserve qwen3:8b (fluide en RAM) tout en gardant qwen4:latest sélectionnable manuellement
      currentTags = [
        {
          name: 'qwen4:latest',
          size: 35_891_786_705, // 33.43 Go
          modified_at: '2026-12-07T11:55:00Z',
          details: { parameter_size: '', quantization_level: '', family: '' },
        },
        {
          name: 'qwen3:8b',
          size: 5.2 * 1024 ** 3,
          modified_at: '2026-12-01T10:00:00Z',
          details: { parameter_size: '8B', quantization_level: 'Q4_K_M', family: 'qwen3' },
        },
      ];
      await orch.syncOllamaIfChanged(['qwen4:latest', 'qwen3:8b'], 'pro');
      const mat24 = orch
        .getModelHealthRegistry()
        .computeCapabilityMatrix(
          (orch as unknown as { providers: Record<ProviderId, LlmProviderAdapter> }).providers,
          'pro',
          orch.getPolicyGate(),
          { totalRamGbOverride: 24 },
        );
      assert.equal(
        mat24.local.reasoningModel,
        'qwen3:8b',
        'Sur un Mac 24 Go, le routage Auto ne doit PAS auto-promouvoir un modèle 33.4 Go au risque de swap',
      );
      const q4Cap = mat24.local.models.find((m) => m.name === 'qwen4:latest');
      assert.equal(q4Cap?.fitsRam, false);
      const summaryPrompt = orch
        .getModelHealthRegistry()
        .formatCompactPromptSummary(
          (orch as unknown as { providers: Record<ProviderId, LlmProviderAdapter> }).providers,
          'pro',
          orch.getPolicyGate(),
        );
      assert.ok(summaryPrompt.includes('qwen4:latest') && summaryPrompt.includes('33.43 Go'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => ollamaMock.close(() => resolve()));
      orch.getVaultWatcher().dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prouve la suppression (keep_alive:0 + re-vérif /api/tags), gère /api/ps, nettoie *-partial, persiste benchmarks et prefs Auto', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-ollama-mgmt-'));
    const stateDir = path.join(tmp, 'state');
    const fakeModelsDir = path.join(tmp, 'ollama-models');
    const blobsDir = path.join(fakeModelsDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.writeFileSync(path.join(blobsDir, 'sha256-active-model-blob'), Buffer.alloc(1024, 1));
    fs.writeFileSync(path.join(blobsDir, 'sha256-aborted-pull-partial'), Buffer.alloc(4096, 2));

    let tags = [
      { name: 'qwen4:latest', size: 35_891_786_705, details: { parameter_size: '', quantization_level: '', family: 'qwen4' } },
      { name: 'qwen3:8b', size: 5.2 * 1024 ** 3, details: { parameter_size: '8B', quantization_level: 'Q4_K_M', family: 'qwen3' } },
      { name: 'gemma3:12b', size: 8.1 * 1024 ** 3, details: { parameter_size: '12B', quantization_level: 'Q4_K_M', family: 'gemma3' } },
    ];
    let runningPs = [
      { name: 'qwen4:latest', size: 35_891_786_705, size_vram: 35_891_786_705 },
    ];
    let simulateStubbornDelete = false;
    let unloadCalls = 0;

    const ollamaMock = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: tags }));
        return;
      }
      if (req.url === '/api/ps') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: runningPs }));
        return;
      }
      if (req.url === '/api/generate') {
        const body = JSON.parse(bodyStr || '{}') as { model?: string; keep_alive?: number };
        if (body.keep_alive === 0 && body.model) {
          unloadCalls += 1;
          runningPs = runningPs.filter((r) => r.name !== body.model);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ done: true }));
        return;
      }
      if (req.url === '/api/delete' && req.method === 'DELETE') {
        const body = JSON.parse(bodyStr || '{}') as { name?: string };
        if (!simulateStubbornDelete && body.name) {
          tags = tags.filter((t) => t.name !== body.name);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/show') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
        return;
      }
      if (req.url === '/api/chat') {
        const body = JSON.parse(bodyStr || '{}') as { model?: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model ?? 'qwen3:8b',
            message: { role: 'assistant', content: '{"status":"ok","lang":"fr","note":"prêt"}' },
            eval_count: 20,
            eval_duration: 500_000_000, // 40 tok/s
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => ollamaMock.listen(0, '127.0.0.1', resolve));
    const ollamaUrl = `http://127.0.0.1:${(ollamaMock.address() as { port: number }).port}`;

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
      providers: {
        'claude-code': makeDisabledStub('claude-code'),
        bedrock: makeDisabledStub('bedrock'),
        anthropic: makeDisabledStub('anthropic'),
        gemini: makeDisabledStub('gemini'),
        ollama: new OllamaAdapter({ baseUrl: ollamaUrl }),
      },
    });
    orch.getSecretsVault().set('llm:ollama_base_url', ollamaUrl);
    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      // 1. Nettoyage blobs *-partial préserve 100 % les blobs actifs
      const usageBefore = orch.getOllamaManager().inspectDiskUsage([], fakeModelsDir);
      assert.equal(usageBefore.partialBlobsCount, 1);
      const cleaned = orch.getOllamaManager().cleanupPartialBlobs(fakeModelsDir);
      assert.equal(cleaned.removedCount, 1);
      assert.equal(fs.existsSync(path.join(blobsDir, 'sha256-active-model-blob')), true);
      assert.equal(fs.existsSync(path.join(blobsDir, 'sha256-aborted-pull-partial')), false);

      // 2. Benchmark 0 $ persisté dans state/model-benchmarks.json + visible dans status & inspectSystem
      const benchRes = await fetch(`${baseUrl}/api/ollama/models/benchmark`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'qwen3:8b' }),
      });
      assert.equal(benchRes.status, 200);
      const benchJson = (await benchRes.json()) as { ok: boolean; jsonDisciplineOk: boolean; tokensPerSec?: number };
      assert.equal(benchJson.ok, true);
      assert.equal(benchJson.jsonDisciplineOk, true);
      assert.equal(benchJson.tokensPerSec, 40);
      assert.equal(fs.existsSync(path.join(stateDir, 'model-benchmarks.json')), true);

      const inspected = await orch.inspectSystem('pro', { scope: 'ollama' });
      const ollamaInsp = inspected.ollama as {
        runningModels: Array<{ name: string }>;
        benchmarks: Record<string, { ok: boolean }>;
      };
      assert.equal(ollamaInsp.runningModels.length, 1);
      assert.equal(ollamaInsp.runningModels[0].name, 'qwen4:latest');
      assert.equal(ollamaInsp.benchmarks['qwen3:8b']?.ok, true);

      // 3. Préférences Auto (pin & exclude)
      await orch.syncOllamaIfChanged(['qwen4:latest', 'qwen3:8b', 'gemma3:12b'], 'pro');
      const pinRes = await fetch(`${baseUrl}/api/ollama/prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinnedLocalModel: 'gemma3:12b' }),
      });
      assert.equal(pinRes.status, 200);
      assert.equal(orch.getCapabilityMatrix('pro').local.reasoningModel, 'gemma3:12b');

      // 4. Suppression vérifiée avec preuve (décharge d'abord la RAM via keep_alive:0 + vérifie absence /api/tags)
      const delRes = await fetch(`${baseUrl}/api/ollama/models/${encodeURIComponent('qwen4:latest')}`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      const proof = (await delRes.json()) as {
        deleted: boolean;
        unloadedRam: boolean;
        verifiedAbsentFromTags: boolean;
        remainingModelsCount: number;
      };
      assert.equal(proof.deleted, true);
      assert.equal(proof.unloadedRam, true);
      assert.equal(proof.verifiedAbsentFromTags, true);
      assert.equal(proof.remainingModelsCount, 2);
      assert.ok(unloadCalls >= 1);

      // 5. Détection faux positif si Ollama laisse le modèle dans /api/tags malgré HTTP 200
      simulateStubbornDelete = true;
      const badDelRes = await fetch(`${baseUrl}/api/ollama/models/${encodeURIComponent('qwen3:8b')}`, {
        method: 'DELETE',
      });
      assert.equal(badDelRes.status, 502);
      const badProof = (await badDelRes.json()) as { deleted: boolean; verifiedAbsentFromTags: boolean };
      assert.equal(badProof.deleted, false);
      assert.equal(badProof.verifiedAbsentFromTags, false);

      // 6. Action Brad Tier 0 autonome `ollama_benchmark`
      const sess = orch.createSession('pro');
      const actOut = await orch.executeBradAction(sess.id, {
        kind: 'ollama_benchmark',
        params: { model: 'gemma3:12b' },
        approved: false,
        autonomous: true,
      });
      assert.equal(actOut.summary.ok, true);
      assert.equal(actOut.needsFollowUp, true);
      assert.ok(actOut.followUpBlock?.includes('40 tok/s'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => ollamaMock.close(() => resolve()));
      orch.getVaultWatcher().dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
