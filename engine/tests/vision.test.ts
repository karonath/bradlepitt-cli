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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const brainRoot = path.join(repoRoot, 'brain');
const uiRoot = path.join(repoRoot, 'ui');

// 1x1 PNG transparent factice
const FAKE_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('Bolt 4.5 — Vision à la demande (multimodal + confidentialité disque)', () => {
  it('transmet la capture au provider autorisé en mode PRO, bloque Gemini, et ne stocke JAMAIS le base64 sur disque', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-vision-'));
    const capturedRequests: LlmGenerateRequest[] = [];

    const makeMock = (id: ProviderId): LlmProviderAdapter => ({
      id,
      isLocal: id === 'ollama',
      isConfigured: () => true,
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        capturedRequests.push(req);
        return {
          text: 'Je vois ta capture — voici mon analyse.',
          provider: id,
          model: req.model,
          usage: { inputTokens: 250, outputTokens: 40 },
        };
      },
    });

    const orchestrator = new BradOrchestrator({
      brainRoot,
      stateDir: tmpDir,
      providers: {
        'claude-code': {
          id: 'claude-code',
          isLocal: false,
          isConfigured: () => false,
          generate: async () => {
            throw new Error('not configured');
          },
        },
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
      const createRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'pro' }),
      });
      const session = (await createRes.json()) as { id: string };

      // 1. Envoi d'une capture en mode PRO -> transmise à Bedrock (Claude Vision)
      const okRes = await fetch(`${baseUrl}/api/sessions/${session.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: 'Analyse cet écran',
          images: [{ mimeType: 'image/png', base64: FAKE_PNG_B64, label: 'Fenêtre test' }],
        }),
      });
      assert.equal(okRes.status, 200);
      assert.equal(capturedRequests.length, 1);
      const lastMsg =
        capturedRequests[0].messages[capturedRequests[0].messages.length - 1];
      assert.equal(lastMsg.images?.length, 1);
      assert.equal(lastMsg.images?.[0].base64, FAKE_PNG_B64);

      // 2. Zéro base64 persisté dans state/sessions/<id>.json sur disque !
      const sessionsFile = fs.readFileSync(
        path.join(tmpDir, 'sessions', `${session.id}.json`),
        'utf8',
      );
      assert.equal(sessionsFile.includes(FAKE_PNG_B64), false);

      // 3. Même avec une image, forcer Gemini en mode PRO reste bloqué en 403
      const blockedRes = await fetch(`${baseUrl}/api/sessions/${session.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: 'Test fuite capture vers Gemini',
          images: [{ mimeType: 'image/png', base64: FAKE_PNG_B64 }],
          preferredTarget: { provider: 'gemini', model: 'gemini-2.5-pro' },
        }),
      });
      assert.equal(blockedRes.status, 403);

      // 4. MIME type invalide rejeté en 400
      const badMimeRes = await fetch(`${baseUrl}/api/sessions/${session.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: 'Test mauvais format',
          images: [{ mimeType: 'image/svg+xml', base64: FAKE_PNG_B64 }],
        }),
      });
      assert.equal(badMimeRes.status, 400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
