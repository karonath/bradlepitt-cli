import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { LlmGenerateRequest, LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeStubProviders(): Record<ProviderId, LlmProviderAdapter> {
  const mk = (id: ProviderId): LlmProviderAdapter => ({
    id,
    isLocal: id === 'ollama',
    isConfigured: () => id === 'anthropic' || id === 'ollama',
    async generate(req: LlmGenerateRequest) {
      return {
        provider: id,
        model: req.model,
        text: 'Réponse équipe synthétisée.',
        usage: { inputTokens: 60, outputTokens: 25 },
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

describe('P1 — Persistance Team Mindmap, Catalogue MCP auto-caché & RAG Dense Embeddings', () => {
  it('persiste les runs TeamDispatcher dans team-runs.json entre redémarrages et purge à la suppression de session', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-p1-team-'));
    const stateDir = path.join(tmp, 'state');

    const orch1 = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
      providers: makeStubProviders(),
    });
    const sess = orch1.createSession('pro');
    const run = await orch1.dispatchTeam({
      sessionId: sess.id,
      task: 'Analyse souveraine de la persistance',
      archetypeIds: ['scout'],
    });
    assert.equal(run.status, 'completed');
    assert.ok(fs.existsSync(path.join(stateDir, 'team-runs.json')), 'team-runs.json doit être créé sur disque');

    // Simule un redémarrage complet du moteur sur le même stateDir
    const orch2 = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
      providers: makeStubProviders(),
    });
    const reloaded = orch2.getTeamDispatcher().listRuns(sess.id);
    assert.equal(reloaded.length, 1, 'Le run d’équipe doit survivre au redémarrage');
    assert.equal(reloaded[0].runId, run.runId);
    assert.equal(reloaded[0].agents[0]?.prompt?.includes('Analyse souveraine'), true);

    // Supprimer la session purge aussi ses runs d'équipe (zéro résidu)
    orch2.deleteSession(sess.id);
    assert.equal(orch2.getTeamDispatcher().listRuns(sess.id).length, 0);
  });

  it('découvre et cache automatiquement tools/list lors du test MCP et injecte le catalogue compact dans le prompt', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-p1-mcp-'));
    const stateDir = path.join(tmp, 'state');

    // Mini serveur MCP Streamable HTTP réel local
    const mcpServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += String(c);
      });
      req.on('end', () => {
        const rpc = JSON.parse(raw) as { id: number; method: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        if (rpc.method === 'initialize') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }));
          return;
        }
        if (rpc.method === 'tools/list') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: 'list_tickets',
                    description: 'Liste les tickets du projet',
                    inputSchema: { type: 'object', properties: { project_id: { type: 'string' } } },
                  },
                  {
                    name: 'create_ticket',
                    description: 'Crée un nouveau ticket',
                    inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
                  },
                ],
              },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} }));
      });
    });

    await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
    const addr = mcpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir,
        providers: makeStubProviders(),
      });
      const created = orch.getConnectorManager().upsert({
        name: 'Jira MCP Test',
        kind: 'mcp_http',
        scope: 'pro',
        accessLevel: 'read_write',
        url: `http://127.0.0.1:${port}/mcp`,
        authType: 'none',
      });

      const tested = await orch.getConnectorManager().testConnector(created.id, 'pro');
      assert.equal(tested.effectiveStatus, 'ok');
      assert.equal(tested.cachedTools?.length, 2);
      assert.ok(tested.lastDiagnostic?.detail.includes('2 outil(s) MCP'));

      // Vérifie que le prompt système PRO injecte le catalogue compact (et JAMAIS en PERSO !)
      const proPrompt = orch.buildSystemPrompt('pro', false, []).systemPrompt;
      assert.ok(proPrompt.includes('list_tickets(project_id)[T0]'), 'Le prompt PRO doit exposer list_tickets[T0]');
      assert.ok(proPrompt.includes('create_ticket(title)[T2]'), 'Le prompt PRO doit exposer create_ticket[T2]');

      const persoPrompt = orch.buildSystemPrompt('perso', false, []).systemPrompt;
      assert.ok(!persoPrompt.includes('list_tickets'), 'Un outil MCP PRO ne doit JAMAIS apparaître dans le prompt PERSO');
    } finally {
      await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
    }
  });

  it('enrichit la mémoire avec des embeddings denses et retrouve une fiche par similarité sémantique pure (0 chevauchement lexical)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-p1-rag-'));
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      providers: makeStubProviders(),
    });

    // Embedder sémantique de test : rapproche "continuité / PRA" et "résilience / bascule" (0 mot commun !)
    orch.getMemoryStore().setDenseEmbedder(async (text: string) => {
      const low = text.toLowerCase();
      if (low.includes('bascule') || low.includes('resilience') || low.includes('résilience') || low.includes('pra') || low.includes('continuite') || low.includes('continuité')) {
        return { vector: [0.95, 0.31, 0.0], model: 'nomic-embed-text' };
      }
      return { vector: [0.0, 0.0, 1.0], model: 'nomic-embed-text' };
    });

    const note = orch.getMemoryStore().create({
      mode: 'pro',
      title: 'Architecture Datacenter Actif-Actif',
      category: 'architecture',
      tags: ['infra'],
      content: 'Bascule automatique inter-zones en moins de 90 secondes pour garantir la résilience.',
    });
    const ok = await orch.getMemoryStore().enrichNoteDenseEmbedding(note);
    assert.equal(ok, true);

    const stats = orch.getMemoryStore().getStats('pro');
    assert.ok(stats.vectorEngine.includes('Ollama Dense Embeddings'));

    // Requête sans AUCUN mot commun avec la fiche ("Plan de continuité PRA")
    const hits = await orch.getMemoryStore().searchRelevantHybrid('pro', 'Plan de continuité PRA', {
      limit: 3,
      minScore: 0.4,
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, note.id);
  });
});
