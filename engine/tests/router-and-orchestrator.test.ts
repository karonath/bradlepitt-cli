import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BrainLoader } from '../src/brain-loader.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { PolicyGate } from '../src/policy-gate.js';
import { MultiLlmRouter } from '../src/router.js';
import { createEngineServer } from '../src/server.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  PolicyError,
  ProviderId,
} from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const brainRoot = path.join(repoRoot, 'brain');

function makeMockProvider(
  id: ProviderId,
  opts: {
    isLocal?: boolean;
    configured?: boolean;
    failWith?: string;
    replyPrefix?: string;
    onCall?: (req: LlmGenerateRequest) => void;
  } = {},
): LlmProviderAdapter {
  return {
    id,
    isLocal: opts.isLocal ?? id === 'ollama',
    isConfigured: () => opts.configured ?? true,
    async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      opts.onCall?.(req);
      if (opts.failWith) {
        throw new Error(opts.failWith);
      }
      return {
        text: `${opts.replyPrefix ?? `[${id}]`} Réponse de test.`,
        provider: id,
        model: req.model,
        usage: { inputTokens: 120, outputTokens: 45 },
      };
    },
  };
}

describe('BrainLoader — Progressive Disclosure & intégrité du Cerveau', () => {
  it('charge le noyau et découvre les 5 skills fondateurs sans charger leurs corps par défaut', () => {
    const loader = new BrainLoader(brainRoot);
    const core = loader.loadCore();

    assert.match(core.identityPrompt, /BradLePiTt/);
    assert.deepEqual(
      core.skills.map((s) => s.name),
      ['ai-dlc', 'capitalisation', 'diagnostic-connecteurs', 'knowledge-hub', 'skill-forge'],
    );

    const skillDoc = loader.loadSkillContent('ai-dlc');
    assert.ok(skillDoc);
    assert.match(skillDoc.body, /Phase 1 : Inception/);
  });
});

describe('MultiLlmRouter — Fallback explicite & blocage dur PRO -> Gemini', () => {
  const { policy } = new BrainLoader(brainRoot).loadCore();

  it('bascule de Claude (panne) vers Ollama local (Qwen 3) en mode PRO sans JAMAIS appeler Gemini', async () => {
    let geminiCalled = false;
    const gate = new PolicyGate(policy);
    const router = new MultiLlmRouter(gate, {
      'claude-code': makeMockProvider('claude-code', { configured: false }),
      bedrock: makeMockProvider('bedrock', { failWith: 'Bedrock 503 outage' }),
      anthropic: makeMockProvider('anthropic', { failWith: 'Anthropic 429 rate limit' }),
      gemini: makeMockProvider('gemini', {
        onCall: () => {
          geminiCalled = true;
        },
      }),
      ollama: makeMockProvider('ollama', { isLocal: true, replyPrefix: '[Qwen3-Local]' }),
    });

    const result = await router.route({
      mode: 'pro',
      systemPrompt: 'Test PRO',
      messages: [{ role: 'user', content: 'Analyse architecture' }],
      // Même si une config malveillante/erronée injecte gemini dans la chaîne PRO :
      customChain: [
        { provider: 'bedrock', model: 'claude-bedrock' },
        { provider: 'gemini', model: 'gemini-2.5-pro' },
        { provider: 'anthropic', model: 'claude-api' },
        { provider: 'ollama', model: 'qwen3:30b-a3b' },
      ],
    });

    assert.equal(geminiCalled, false, 'Gemini ne doit JAMAIS être appelé en mode PRO');
    assert.equal(result.response.provider, 'ollama');
    assert.equal(result.response.model, 'qwen3:30b-a3b');
    assert.ok(result.fallbackNotice, 'Le fallback ne doit jamais être silencieux');
    assert.equal(result.fallbackNotice.isLocalFallback, true);
    assert.match(result.fallbackNotice.badge, /Fallback local actif/);
  });

  it('refuse immédiatement si preferredTarget = gemini en mode PRO', async () => {
    const gate = new PolicyGate(policy);
    const router = new MultiLlmRouter(gate, {
      'claude-code': makeMockProvider('claude-code'),
      bedrock: makeMockProvider('bedrock'),
      anthropic: makeMockProvider('anthropic'),
      gemini: makeMockProvider('gemini'),
      ollama: makeMockProvider('ollama', { isLocal: true }),
    });

    await assert.rejects(
      () =>
        router.route({
          mode: 'pro',
          systemPrompt: 'Test',
          messages: [{ role: 'user', content: 'Salut' }],
          preferredTarget: { provider: 'gemini', model: 'gemini-2.5-pro' },
        }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === 'POLICY_DENIED_PROVIDER',
    );
  });

  it('utilise Gemini en mode PERSO et bascule sur Ollama si Gemini et Claude échouent', async () => {
    const gate = new PolicyGate(policy);
    const router = new MultiLlmRouter(gate, {
      'claude-code': makeMockProvider('claude-code', { configured: false }),
      bedrock: makeMockProvider('bedrock', { configured: false }),
      anthropic: makeMockProvider('anthropic', { failWith: 'Anthropic down' }),
      gemini: makeMockProvider('gemini', { failWith: 'Gemini timeout' }),
      ollama: makeMockProvider('ollama', { isLocal: true }),
    });

    const result = await router.route({
      mode: 'perso',
      systemPrompt: 'Test PERSO',
      messages: [{ role: 'user', content: 'Idée week-end' }],
    });

    assert.equal(result.response.provider, 'ollama');
    assert.ok(result.fallbackNotice);
    assert.equal(result.fallbackNotice.from.provider, 'gemini');
    assert.equal(result.fallbackNotice.to.provider, 'ollama');
  });
});

describe('BradOrchestrator & HTTP API — Session lock, Mode Crise & Skills à la demande', () => {
  it('injecte le Mode Crise et le Skill ai-dlc uniquement à la demande, et bloque le switch de mode via HTTP 403', async () => {
    let capturedSystemPrompt = '';
    const orchestrator = new BradOrchestrator({
      brainRoot,
      providers: {
        'claude-code': makeMockProvider('claude-code', { configured: false }),
        bedrock: makeMockProvider('bedrock', {
          onCall: (req) => {
            capturedSystemPrompt = req.systemPrompt;
          },
        }),
        anthropic: makeMockProvider('anthropic'),
        gemini: makeMockProvider('gemini'),
        ollama: makeMockProvider('ollama', { isLocal: true }),
      },
    });

    const server = createEngineServer(orchestrator);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      // 1. Créer une session PRO verrouillée
      const createRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'pro' }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { id: string; mode: string; locked: boolean };
      assert.equal(created.mode, 'pro');
      assert.equal(created.locked, true);

      // 2. Tenter de basculer la conversation PRO en PERSO -> HTTP 403 POLICY_SESSION_MODE_LOCKED
      const switchRes = await fetch(`${baseUrl}/api/sessions/${created.id}/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'perso' }),
      });
      assert.equal(switchRes.status, 403);
      const switchErr = (await switchRes.json()) as { code: string };
      assert.equal(switchErr.code, 'POLICY_SESSION_MODE_LOCKED');

      // 3. Tenter de forcer Gemini sur cette conversation PRO -> HTTP 403 POLICY_DENIED_PROVIDER
      const geminiRes = await fetch(`${baseUrl}/api/sessions/${created.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: 'Test fuite Gemini',
          preferredTarget: { provider: 'gemini', model: 'gemini-2.5-pro' },
        }),
      });
      assert.equal(geminiRes.status, 403);
      const geminiErr = (await geminiRes.json()) as { code: string };
      assert.equal(geminiErr.code, 'POLICY_DENIED_PROVIDER');

      // 4. Appel PRO valide avec Mode Crise + Skill ai-dlc chargé à la demande
      const okRes = await fetch(`${baseUrl}/api/sessions/${created.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: 'Architecture microservice urgente',
          crisisMode: true,
          activateSkills: ['ai-dlc'],
        }),
      });
      assert.equal(okRes.status, 200);
      const okData = (await okRes.json()) as {
        provider: string;
        loadedSkills: string[];
        crisisMode: boolean;
      };
      assert.equal(okData.provider, 'bedrock');
      assert.deepEqual(okData.loadedSkills, ['ai-dlc']);
      assert.equal(okData.crisisMode, true);
      assert.match(capturedSystemPrompt, /Mode Crise.*ACTIF/);
      assert.match(capturedSystemPrompt, /Compétence activée : ai-dlc/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
