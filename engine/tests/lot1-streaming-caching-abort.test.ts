import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { AnthropicAdapter } from '../src/providers/anthropic.js';
import { createEngineServer } from '../src/server.js';
import { runLocalTerminalCommand } from '../src/terminal-runner.js';
import { LlmGenerateRequest, LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

describe('Lot 1 — Prompt Caching, Terminal AbortSignal, SSE Dock & Verrou Concurrence', () => {
  it('envoie cache_control ephemeral sur staticSystemPrompt et parse cacheReadInputTokens (Anthropic)', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'Réponse cachée OK' }],
            usage: {
              input_tokens: 120,
              output_tokens: 30,
              cache_read_input_tokens: 2400,
              cache_creation_input_tokens: 300,
            },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const adapter = new AnthropicAdapter({
        apiKey: 'sk-ant-test-key',
        baseUrl: `http://127.0.0.1:${port}`,
      });
      const out = await adapter.generate({
        model: 'claude-sonnet-4-5',
        systemPrompt: 'STATIC\n\nDYNAMIC',
        staticSystemPrompt: 'STATIC_PREFIX',
        dynamicSystemPrompt: 'DYNAMIC_TAIL',
        messages: [{ role: 'user', content: 'Salut' }],
      });

      assert.equal(out.text, 'Réponse cachée OK');
      assert.equal(out.usage.cacheReadInputTokens, 2400);
      assert.equal(out.usage.cacheCreationInputTokens, 300);

      const sysBlocks = (capturedBody as { system?: Array<Record<string, unknown>> } | null)?.system;
      assert.ok(Array.isArray(sysBlocks) && sysBlocks.length === 2);
      assert.equal(sysBlocks[0].text, 'STATIC_PREFIX');
      assert.deepEqual(sysBlocks[0].cache_control, { type: 'ephemeral' });
      assert.equal(sysBlocks[1].text, 'DYNAMIC_TAIL');
      assert.equal(sysBlocks[1].cache_control, undefined);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('interrompt immédiatement une commande terminal longue via AbortSignal', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-term-abort-'));
    const ctrl = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ctrl.abort(), 90);

    await assert.rejects(
      () =>
        runLocalTerminalCommand({
          command: 'sleep 8',
          cwd: tmp,
          approved: true,
          signal: ctrl.signal,
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1200, `La commande aurait dû être tuée rapidement (durée: ${elapsed}ms)`);
  });

  it('streame en SSE POST /api/sessions/:id/command?stream=1 et rejette un tour concurrent en HTTP 409', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-lot1-sse-'));
    const persoDir = path.join(tmp, 'perso');
    fs.mkdirSync(persoDir, { recursive: true });

    let releaseSlowTurn: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => {
      releaseSlowTurn = resolve;
    });
    let callIdx = 0;

    const scripted: LlmProviderAdapter = {
      id: 'anthropic',
      isLocal: false,
      isConfigured: () => true,
      async generate(req: LlmGenerateRequest) {
        callIdx += 1;
        if (callIdx === 1) {
          req.onToken?.('Commande ');
          req.onToken?.('validée OK.');
          return {
            provider: 'anthropic',
            model: 'claude-sonnet-4-5',
            text: 'Commande validée OK.\n<brad_meta>{"next":[]}</brad_meta>',
            usage: { inputTokens: 60, outputTokens: 20 },
          };
        }
        await slowGate;
        return {
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          text: 'Tour lent fini.\n<brad_meta>{"next":[]}</brad_meta>',
          usage: { inputTokens: 60, outputTokens: 20 },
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

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: {
        genericRepoRoot: path.join(tmp, 'generic'),
        proRoots: [path.join(tmp, 'pro')],
        persoRoots: [persoDir],
      },
      providers: {
        'claude-code': disabled('claude-code'),
        bedrock: disabled('bedrock'),
        anthropic: scripted,
        gemini: disabled('gemini'),
        ollama: disabled('ollama', true),
      },
    });

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const session = orch.createSession('perso');

      // 1. Streaming SSE sur POST /api/sessions/:id/command?stream=1
      const cmdRes = await fetch(`${baseUrl}/api/sessions/${session.id}/command?stream=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          command: 'node -e "console.log(123)"',
          cwd: persoDir,
          approved: true,
        }),
      });
      assert.equal(cmdRes.status, 200);
      assert.match(cmdRes.headers.get('content-type') ?? '', /text\/event-stream/);
      const sseRaw = await cmdRes.text();
      assert.match(sseRaw, /event: activity/);
      assert.match(sseRaw, /event: delta/);
      assert.match(sseRaw, /event: final/);
      assert.match(sseRaw, /Commande validée OK/);

      // 2. Verrou de concurrence sur la même session (HTTP 409)
      const firstReq = fetch(`${baseUrl}/api/sessions/${session.id}/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Tour lent' }),
      });
      await new Promise((r) => setTimeout(r, 60));

      const secondReq = await fetch(`${baseUrl}/api/sessions/${session.id}/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Tour concurrent' }),
      });
      assert.equal(secondReq.status, 409);

      releaseSlowTurn?.();
      const firstRes = await firstReq;
      await firstRes.text();
    } finally {
      releaseSlowTurn?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
