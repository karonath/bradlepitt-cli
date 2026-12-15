import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NativeMacAudioTranscriber } from '../src/native-audio-transcriber.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmGenerateRequest, LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function createMockProviders(
  fn: (req: LlmGenerateRequest) => Promise<string>,
): Record<ProviderId, LlmProviderAdapter> {
  const mk = (id: ProviderId, isLocal: boolean): LlmProviderAdapter => ({
    id,
    isLocal,
    isConfigured: () => id === 'claude-code' || id === 'ollama',
    async generate(req) {
      const text = await fn(req);
      return {
        text,
        provider: id,
        model: req.model,
        usage: { inputTokens: 90, outputTokens: 45 },
      };
    },
  });
  return {
    'claude-code': mk('claude-code', false),
    anthropic: mk('anthropic', false),
    bedrock: mk('bedrock', false),
    gemini: mk('gemini', false),
    ollama: mk('ollama', true),
  };
}

describe('Ollama Manager, Feature Flags (ON/OFF), Module Audio macOS & Réunion Inline dans le Chat', () => {
  it('compile et désinstalle proprement le helper natif macOS (AVAudioEngine + ScreenCaptureKit + SFSpeechRecognizer)', () => {
    if (process.platform !== 'darwin') return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-native-audio-'));
    const helper = new NativeMacAudioTranscriber(tmpDir);
    assert.equal(helper.isInstalled(), false);

    const binPath = helper.ensureCompiled();
    assert.ok(fs.existsSync(binPath));
    assert.equal(helper.isInstalled(), true);
    assert.ok(
      fs.existsSync(path.join(tmpDir, 'native/BradAudioHelper.app/Contents/Info.plist')),
    );

    const un = helper.uninstall();
    assert.equal(un.removed, true);
    assert.equal(helper.isInstalled(), false);
  });

  it('gère les Feature Flags en dur (ON/OFF), Ollama pull/delete en streaming, et la Réunion inline dans la fenêtre de Chat', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-inline-mtg-'));

    // Serveur mock Ollama local (/api/tags, /api/pull NDJSON streaming, /api/delete)
    const installedModels = new Set<string>(['qwen3:8b']);
    const ollamaServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            models: Array.from(installedModels).map((name) => ({ name })),
          }),
        );
        return;
      }
      if (req.url === '/api/pull' && req.method === 'POST') {
        const parsed = JSON.parse(bodyStr) as { name: string };
        installedModels.add(parsed.name);
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(JSON.stringify({ status: 'downloading', completed: 50, total: 100 }) + '\n');
        res.write(JSON.stringify({ status: 'success', completed: 100, total: 100 }) + '\n');
        res.end();
        return;
      }
      if (req.url === '/api/delete' && req.method === 'DELETE') {
        const parsed = JSON.parse(bodyStr) as { name: string };
        installedModels.delete(parsed.name);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => ollamaServer.listen(0, '127.0.0.1', resolve));
    const oAddr = ollamaServer.address();
    assert.ok(oAddr && typeof oAddr === 'object');
    const mockOllamaUrl = `http://127.0.0.1:${oAddr.port}`;

    let sawLiveTranscriptInChatPrompt = false;
    const providers = createMockProviders(async (req) => {
      if (req.systemPrompt.includes('On retient AWS eu-central-1')) {
        sawLiveTranscriptInChatPrompt = true;
      }
      return 'Réponse basée sur la réunion en cours : valide bien le budget AWS eu-central-1.';
    });

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmpDir,
      providers,
    });
    orch.getSecretsVault().set('llm:ollama_base_url', mockOllamaUrl);

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Ollama status + pull + delete via API
      const st1 = (await (await fetch(`${base}/api/ollama/status`)).json()) as {
        running: boolean;
        installedModels: string[];
        freeDiskGb: number;
      };
      assert.equal(st1.running, true);
      assert.ok(st1.freeDiskGb > 0);
      assert.deepEqual(st1.installedModels, ['qwen3:8b']);

      const pullRes = await fetch(`${base}/api/ollama/pull`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemma3:12b' }),
      });
      assert.equal(pullRes.status, 202);
      await new Promise((r) => setTimeout(r, 150));
      assert.ok(installedModels.has('gemma3:12b'));

      const delRes = await fetch(`${base}/api/ollama/models/gemma3%3A12b`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      assert.equal(installedModels.has('gemma3:12b'), false);

      // 2. Feature Flags : désactiver terminalAccess & meetingMode bloque en dur (403)
      const sess = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'pro' }),
        })
      ).json()) as { id: string };

      const offRes = await fetch(`${base}/api/features`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ terminalAccess: false, meetingMode: false }),
      });
      assert.equal(offRes.status, 200);

      const cmdBlocked = await fetch(`${base}/api/sessions/${sess.id}/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'pwd', approved: true }),
      });
      assert.equal(cmdBlocked.status, 403);

      const mtgBlocked = await fetch(`${base}/api/sessions/${sess.id}/meeting/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ consentConfirmed: true, startNativeCapture: false }),
      });
      assert.equal(mtgBlocked.status, 403);

      // 3. Réactive meetingMode -> démarrage Réunion INLINE dans la session Chat
      await fetch(`${base}/api/features`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ meetingMode: true }),
      });

      const startMtg = await fetch(`${base}/api/sessions/${sess.id}/meeting/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Point Teams Architecture',
          consentConfirmed: true,
          sourceMode: 'both',
          startNativeCapture: false,
        }),
      });
      assert.equal(startMtg.status, 201);
      const started = (await startMtg.json()) as { meeting: { id: string } };

      // Ajoute un segment transcrit (ex. Interlocuteurs Teams)
      await fetch(`${base}/api/meetings/${started.meeting.id}/segment`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          speaker: 'Interlocuteurs (Teams/Meet)',
          text: 'On retient AWS eu-central-1 avec livraison juin.',
        }),
      });

      // Parle directement à Brad dans la fenêtre de Chat -> Brad reçoit la transcription live !
      const chatRes = await fetch(`${base}/api/sessions/${sess.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Que dois-je répondre maintenant ?' }),
      });
      assert.equal(chatRes.status, 200);
      assert.equal(sawLiveTranscriptInChatPrompt, true);

      // Clôture inline -> ajoute le CR directement dans le Chat + capitalise en Mémoire PRO !
      const stopRes = await fetch(`${base}/api/sessions/${sess.id}/meeting/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capitalizeToMemory: true }),
      });
      assert.equal(stopRes.status, 200);
      const stopped = (await stopRes.json()) as {
        chatMessageAppended: boolean;
        note?: { id: string };
      };
      assert.equal(stopped.chatMessageAppended, true);
      assert.ok(stopped.note?.id);
      assert.equal(orch.getMemoryStore().list('pro').length, 1);
    } finally {
      server.close();
      ollamaServer.close();
    }
  });
});
