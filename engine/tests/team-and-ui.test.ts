import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { TeamStreamEvent } from '../src/team-dispatcher.js';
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

function makeMockProvider(
  id: ProviderId,
  opts: {
    isLocal?: boolean;
    failWith?: string;
    onCall?: (req: LlmGenerateRequest) => void;
  } = {},
): LlmProviderAdapter {
  return {
    id,
    isLocal: opts.isLocal ?? id === 'ollama',
    isConfigured: () => true,
    async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      opts.onCall?.(req);
      if (opts.failWith) throw new Error(opts.failWith);
      return {
        text: `[${id}/${req.model}] Contribution validée.`,
        provider: id,
        model: req.model,
        usage: { inputTokens: 100, outputTokens: 50 },
      };
    },
  };
}

describe('Bolt 3 — TeamDispatcher Live, SSE & Cockpit UI', () => {
  it('orchestre une équipe en mode PRO avec suivi SSE live, fallback local explicite et zéro appel Gemini', async () => {
    let geminiCalled = false;
    const receivedEvents: TeamStreamEvent[] = [];

    const orchestrator = new BradOrchestrator({
      brainRoot,
      providers: {
        // Claude Code non dispo + Bedrock KO -> sous-agents fast_or_local basculent sur Ollama local, jamais Gemini !
        'claude-code': makeMockProvider('claude-code', { failWith: 'CLI unavailable' }),
        bedrock: makeMockProvider('bedrock', { failWith: 'Bedrock throttled' }),
        anthropic: makeMockProvider('anthropic'),
        gemini: makeMockProvider('gemini', {
          onCall: () => {
            geminiCalled = true;
          },
        }),
        ollama: makeMockProvider('ollama', { isLocal: true }),
      },
    });

    const unsub = orchestrator.getTeamDispatcher().subscribe((ev) => {
      receivedEvents.push(ev);
    });

    const session = orchestrator.createSession('pro', 'conv-team-pro');
    const run = await orchestrator.dispatchTeam({
      sessionId: session.id,
      task: 'Évaluer les risques techniques et business de la nouvelle offre cloud.',
      archetypeIds: ['scout', 'red-team'],
      debateRound: false,
    });
    unsub();

    assert.equal(geminiCalled, false, 'Aucun sous-agent PRO ne doit toucher Gemini');
    assert.equal(run.status, 'completed');
    assert.equal(run.agents.length, 2);

    // scout (fast_or_local) a basculé de bedrock -> ollama local avec FallbackNotice visible
    const scout = run.agents.find((a) => a.archetypeId === 'scout');
    assert.ok(scout);
    assert.equal(scout.status, 'completed');
    assert.equal(scout.provider, 'ollama');
    assert.ok(scout.fallbackNotice?.isLocalFallback);

    // red-team (primary) a basculé de bedrock -> anthropic (Claude validé)
    const redTeam = run.agents.find((a) => a.archetypeId === 'red-team');
    assert.ok(redTeam);
    assert.equal(redTeam.status, 'completed');
    assert.equal(redTeam.provider, 'anthropic');

    // Consolidation finale par BradLePiTt + cumul des tokens (2 sous-agents + 1 consolidation = 3 * 150)
    assert.ok(run.consolidatedReply);
    assert.equal(run.totalUsage.inputTokens, 300);
    assert.equal(run.totalUsage.outputTokens, 150);

    // Vérifie la séquence d'événements temps réel pour l'UI
    const types = receivedEvents.map((e) => e.type);
    assert.ok(types.includes('run_started'));
    assert.ok(types.includes('agent_updated'));
    assert.ok(types.includes('consolidation_started'));
    assert.ok(types.includes('run_completed'));

    // Vérifie que l'historique de la session contient le rendu consolidé par Brad
    const updatedSession = orchestrator.getSession(session.id);
    assert.equal(updatedSession?.messages.length, 2);
  });

  it('sert le Cockpit Web UI, expose /api/events (SSE) et bloque le path traversal', async () => {
    const orchestrator = new BradOrchestrator({
      brainRoot,
      providers: {
        'claude-code': makeMockProvider('claude-code'),
        bedrock: makeMockProvider('bedrock'),
        anthropic: makeMockProvider('anthropic'),
        gemini: makeMockProvider('gemini'),
        ollama: makeMockProvider('ollama', { isLocal: true }),
      },
    });

    const tmpUi = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-cli-ui-fixture-'));
    fs.writeFileSync(path.join(tmpUi, 'index.html'), '<!doctype html><html><head></head><body>BradLePiTt Équipe Live</body></html>');
    fs.writeFileSync(path.join(tmpUi, 'styles.css'), 'body { color: #fff; }');
    fs.writeFileSync(path.join(tmpUi, 'app.js'), 'console.log("ok");');
    const server = createEngineServer(orchestrator, { uiRoot: tmpUi });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Page d'accueil Cockpit UI
      const htmlRes = await fetch(`${baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get('content-type') ?? '', /text\/html/);
      const html = await htmlRes.text();
      assert.match(html, /BradLePiTt/);
      assert.match(html, /Équipe Live/);

      // 2. Assets CSS & JS
      const cssRes = await fetch(`${baseUrl}/assets/styles.css`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/);

      const jsRes = await fetch(`${baseUrl}/assets/app.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);

      // 3. Path traversal bloqué en 403
      const traversalRes = await fetch(`${baseUrl}/assets/..%2Fbrain%2Fcore%2Fidentity.md`);
      assert.equal(traversalRes.status, 403);

      // 4. Roster exposé
      const rosterRes = await fetch(`${baseUrl}/api/team/roster`);
      assert.equal(rosterRes.status, 200);
      const roster = (await rosterRes.json()) as { archetypes: Array<{ id: string }> };
      assert.deepEqual(
        roster.archetypes.map((a) => a.id),
        ['scout', 'architect', 'red-team', 'builder'],
      );

      // 5. Flux SSE /api/events renvoie immédiatement un snapshot
      const controller = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/events`, {
        signal: controller.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);

      const reader = sseRes.body!.getReader();
      const firstChunk = await reader.read();
      const text = new TextDecoder().decode(firstChunk.value);
      assert.match(text, /event: snapshot/);
      controller.abort();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpUi, { recursive: true, force: true });
    }
  });
});
