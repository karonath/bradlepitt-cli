import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMetaTagStreamFilter } from '../src/context-coach.js';
import { DlpBlockedError, DlpShield } from '../src/dlp-shield.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmGenerateRequest, LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function createMockProviders(
  handlers: Partial<
    Record<
      ProviderId,
      {
        isLocal?: boolean;
        generate: (req: LlmGenerateRequest) => Promise<string>;
      }
    >
  >,
): Record<ProviderId, LlmProviderAdapter> {
  const mk = (id: ProviderId, isLocal: boolean): LlmProviderAdapter => {
    const h = handlers[id];
    return {
      id,
      isLocal: h?.isLocal ?? isLocal,
      isConfigured: () => Boolean(h),
      async generate(req) {
        if (!h) throw new Error(`${id} non configuré`);
        const text = await h.generate(req);
        return {
          text,
          provider: id,
          model: req.model,
          usage: { inputTokens: 120, outputTokens: 60 },
        };
      },
    };
  };
  return {
    'claude-code': mk('claude-code', false),
    anthropic: mk('anthropic', false),
    bedrock: mk('bedrock', false),
    gemini: mk('gemini', false),
    ollama: mk('ollama', true),
  };
}

describe('Étape 4A — Bouclier DLP local, Streaming SSE & MCP Tool Use Glass-Box', () => {
  it('détecte et masque secrets, IBAN mod-97, termes personnalisés pour le Cloud sans jamais toucher Ollama local', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-dlp-'));
    const shield = new DlpShield(tmpDir);
    shield.updateConfig({
      enabled: true,
      mode: 'redact',
      customTerms: ['ProjetOrion'],
    });

    const cfgPath = path.join(tmpDir, 'dlp-config.json');
    const modeBits = fs.statSync(cfgPath).mode & 0o777;
    assert.equal(modeBits, 0o600);

    const sensitiveMsg =
      'Voici la clé sk-ant-api03-1234567890abcdef123456, IBAN FR76 3000 6000 0112 3456 7890 189, faux IBAN FR00 1111 2222 3333 4444 5555 666 et ProjetOrion.';

    // 1. Appel Cloud -> masqué proprement
    const cloudRes = shield.sanitizeForProvider({
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: sensitiveMsg }],
      isLocalProvider: false,
    });
    assert.equal(cloudRes.report.findingsCount, 3);
    assert.ok(!cloudRes.messages[0].content.includes('sk-ant-api03'));
    assert.ok(!cloudRes.messages[0].content.includes('FR76 3000'));
    assert.ok(!cloudRes.messages[0].content.includes('ProjetOrion'));
    // Le faux IBAN invalide (mod-97 != 1) n'est pas un faux positif
    assert.ok(cloudRes.messages[0].content.includes('FR00 1111'));

    // 2. Appel Local (Ollama) -> intact, 0 altération
    const localRes = shield.sanitizeForProvider({
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: sensitiveMsg }],
      isLocalProvider: true,
    });
    assert.equal(localRes.report.providerIsLocal, true);
    assert.equal(localRes.report.findingsCount, 0);
    assert.equal(localRes.messages[0].content, sensitiveMsg);

    // 3. Mode "block" -> lève DlpBlockedError sur Cloud
    shield.updateConfig({ mode: 'block' });
    assert.throws(
      () =>
        shield.sanitizeForProvider({
          systemPrompt: 'Sys',
          messages: [{ role: 'user', content: sensitiveMsg }],
          isLocalProvider: false,
          ollamaAvailable: true,
        }),
      (err: unknown) =>
        err instanceof DlpBlockedError &&
        err.code === 'DLP_BLOCKED' &&
        err.details.findingsCount === 3 &&
        err.details.ollamaAvailable === true,
    );
  });

  it('stream en SSE via /chat/stream en masquant <brad_meta> même découpé entre chunks + gère DLP_BLOCKED', async () => {
    // Test unitaire du filtre de flux sur balise coupée en 3 chunks
    const emitted: string[] = [];
    const filter = createMetaTagStreamFilter((d) => emitted.push(d));
    filter.push('Réponse ');
    filter.push('claire <bra');
    filter.push('d_meta>{"next":[{"label":"A","prompt":"B"}]}</brad_meta>');
    filter.flush();
    assert.equal(emitted.join(''), 'Réponse claire ');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-stream-'));
    let lastCloudReceived = '';

    const providers = createMockProviders({
      'claude-code': {
        async generate(req) {
          lastCloudReceived = req.messages[req.messages.length - 1]?.content ?? '';
          const chunks = [
            'Analyse ',
            'en direct ',
            'sur ton sujet.\n<brad_',
            'meta>{"next":[{"label":"Suite","prompt":"Continue","recommended":true}]}</brad_meta>',
          ];
          for (const c of chunks) {
            req.onToken?.(c);
          }
          return chunks.join('');
        },
      },
      ollama: {
        isLocal: true,
        async generate() {
          return 'Réponse locale 100 % souveraine.';
        },
      },
    });

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmpDir,
      providers,
    });
    orch.getDlpShield().updateConfig({
      enabled: true,
      mode: 'block',
      customTerms: ['ClientSecretAlpha'],
    });

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const sessRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'pro' }),
      });
      const sess = (await sessRes.json()) as { id: string };

      // 1. Mode DLP "block" -> événement SSE error DLP_BLOCKED
      const blockedRes = await fetch(`${base}/api/sessions/${sess.id}/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Prépare offre pour ClientSecretAlpha' }),
      });
      const blockedText = await blockedRes.text();
      assert.ok(blockedText.includes('event: error'));
      assert.ok(blockedText.includes('DLP_BLOCKED'));
      assert.equal(lastCloudReceived, '');

      // 2. Retry avec dlpModeOverride="redact" -> stream deltas propres sans <brad_meta>, terme masqué avant Cloud
      const okRes = await fetch(`${base}/api/sessions/${sess.id}/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: 'Prépare offre pour ClientSecretAlpha',
          dlpModeOverride: 'redact',
        }),
      });
      const sseRaw = await okRes.text();
      const deltas = [...sseRaw.matchAll(/event: delta\ndata: (.+)\n/g)]
        .map((m) => (JSON.parse(m[1]) as { text: string }).text)
        .join('');
      assert.equal(deltas.trim(), 'Analyse en direct sur ton sujet.');
      assert.ok(!deltas.includes('<brad_meta'));
      assert.ok(!lastCloudReceived.includes('ClientSecretAlpha'));
      assert.ok(lastCloudReceived.includes('[DLP:CONFIDENTIEL_1]'));

      const activities = [...sseRaw.matchAll(/event: activity\ndata: (.+)\n/g)].map(
        (m) => JSON.parse(m[1]) as { id: string; kind: string; status: string },
      );
      assert.ok(activities.some((a) => a.kind === 'routing' && a.status === 'done'));
      assert.ok(activities.some((a) => a.kind === 'llm' && a.status === 'running'));
      assert.ok(activities.some((a) => a.kind === 'llm' && a.status === 'done'));
      assert.ok(activities.some((a) => a.kind === 'dlp' && a.status === 'warn'));

      const finalMatch = sseRaw.match(/event: final\ndata: (.+)\n/);
      assert.ok(finalMatch);
      const finalPayload = JSON.parse(finalMatch[1]) as {
        reply: string;
        nextSteps: unknown[];
        dlpReport: { findingsCount: number };
        activityTrace: Array<{ kind: string; status: string }>;
      };
      assert.equal(finalPayload.reply, 'Analyse en direct sur ton sujet.');
      assert.equal(finalPayload.nextSteps.length, 1);
      assert.equal(finalPayload.dlpReport.findingsCount, 1);
      assert.ok(Array.isArray(finalPayload.activityTrace) && finalPayload.activityTrace.length >= 3);
    } finally {
      server.close();
    }
  });

  it('exécute un outil MCP Tier 0 en autonomie, bloque Tier 2 sans validation et isole PRO <-> PERSO', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-mcp-'));

    // Serveur MCP Streamable HTTP mock local
    let deletedTickets: string[] = [];
    const mcpServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      if (rpc.method === 'tools/list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                { name: 'get_project_status', description: 'Lit le statut projet' },
                { name: 'delete_ticket', description: 'Supprime un ticket' },
              ],
            },
          }),
        );
        return;
      }
      if (rpc.method === 'tools/call') {
        if (rpc.params?.name === 'get_project_status') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                project: 'Alpha',
                sprint: 14,
                openBlockers: 2,
                leakedToken: 'sk-ant-should-never-persist-1234567890',
              },
            }),
          );
          return;
        }
        if (rpc.params?.name === 'delete_ticket') {
          deletedTickets.push(String(rpc.params.arguments?.ticketId ?? 'unknown'));
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { deleted: true, ticketId: rpc.params.arguments?.ticketId },
            }),
          );
          return;
        }
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ok: true } }));
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
    const mcpAddr = mcpServer.address();
    assert.ok(mcpAddr && typeof mcpAddr === 'object');
    const mcpUrl = `http://127.0.0.1:${mcpAddr.port}/mcp`;

    let callStep = 0;
    const providers = createMockProviders({
      'claude-code': {
        async generate(req) {
          callStep += 1;
          const last = req.messages[req.messages.length - 1]?.content ?? '';
          if (last.includes('statut du projet')) {
            return 'Je consulte le connecteur MCP.<brad_meta>{"connector":{"connectorId":"jira-pro","action":"mcp_tool","toolName":"get_project_status","reason":"Lire le statut du projet"}}</brad_meta>';
          }
          if (last.includes('openBlockers')) {
            return 'Le sprint 14 compte 2 bloqueurs ouverts (source MCP vérifiée).<brad_meta>{"next":[{"label":"Lister bloqueurs","prompt":"Détaille les 2 bloqueurs"}]}</brad_meta>';
          }
          if (last.includes('supprime le ticket')) {
            return 'Action destructive : merci de valider dans le Dock.<brad_meta>{"connector":{"connectorId":"jira-pro","action":"mcp_tool","toolName":"delete_ticket","args":{"ticketId":"TK-99"},"reason":"Supprimer le ticket TK-99"}}</brad_meta>';
          }
          return 'Ticket TK-99 supprimé avec succès après ta validation.<brad_meta>{"next":[]}</brad_meta>';
        },
      },
    });

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmpDir,
      providers,
    });
    orch.getConnectorManager().upsert({
      id: 'jira-pro',
      name: 'Jira MCP PRO',
      kind: 'mcp_http',
      scope: 'pro',
      accessLevel: 'read_write',
      url: mcpUrl,
      authType: 'none',
    });

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Découverte tools/list OK en PRO, bloquée en PERSO
      const toolsPro = await fetch(`${base}/api/connectors/jira-pro/tools?mode=pro`);
      assert.equal(toolsPro.status, 200);
      const toolsJson = (await toolsPro.json()) as {
        tools: Array<{ name: string; tier: string }>;
      };
      assert.equal(toolsJson.tools[0].tier, 'tier0_readonly');
      assert.equal(toolsJson.tools[1].tier, 'tier2_sensitive');

      const toolsPerso = await fetch(`${base}/api/connectors/jira-pro/tools?mode=perso`);
      assert.equal(toolsPerso.status, 403);

      const sessPro = await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'pro' }),
        })
      ).json() as { id: string };

      // 2. Boucle autonome Tier 0 MCP -> exécute get_project_status + masque le secret dans outputPreview
      const turn1 = await (
        await fetch(`${base}/api/sessions/${sessPro.id}/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'Donne-moi le statut du projet' }),
        })
      ).json() as {
        reply: string;
        executedConnectors: Array<{ label: string; autonomous: boolean; outputPreview: string }>;
      };
      assert.ok(turn1.reply.includes('2 bloqueurs'));
      assert.equal(turn1.executedConnectors.length, 1);
      assert.equal(turn1.executedConnectors[0].autonomous, true);
      assert.ok(!turn1.executedConnectors[0].outputPreview.includes('sk-ant-should-never-persist'));

      // 3. Outil Tier 2 mutating -> proposé dans coachAdvice, jamais auto-exécuté
      const turn2 = await (
        await fetch(`${base}/api/sessions/${sessPro.id}/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'Maintenant supprime le ticket TK-99' }),
        })
      ).json() as {
        coachAdvice: { kind: string; payload: { toolName: string } };
      };
      assert.equal(deletedTickets.length, 0);
      assert.equal(turn2.coachAdvice?.kind, 'connector_approval');
      assert.equal(turn2.coachAdvice?.payload?.toolName, 'delete_ticket');

      // 4. Appel sans approved=true -> HTTP 403
      const denied = await fetch(`${base}/api/sessions/${sessPro.id}/connector-call`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectorId: 'jira-pro',
          action: 'mcp_tool',
          toolName: 'delete_ticket',
          args: { ticketId: 'TK-99' },
          approved: false,
        }),
      });
      assert.equal(denied.status, 403);
      assert.equal(deletedTickets.length, 0);

      // 5. Appel avec approved=true -> exécuté et synthétisé
      const approved = await fetch(`${base}/api/sessions/${sessPro.id}/connector-call`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectorId: 'jira-pro',
          action: 'mcp_tool',
          toolName: 'delete_ticket',
          args: { ticketId: 'TK-99' },
          approved: true,
        }),
      });
      assert.equal(approved.status, 200);
      assert.deepEqual(deletedTickets, ['TK-99']);
      assert.ok(callStep >= 3);
    } finally {
      server.close();
      mcpServer.close();
    }
  });

  it('interrompt un tour /chat/stream via POST /abort sans fallback et expose prompt + travail live des sous-agents', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-abort-mindmap-'));
    let ollamaCalled = false;

    const providers = createMockProviders({
      'claude-code': {
        async generate(req) {
          if (req.messages[req.messages.length - 1]?.content.includes('LONG_TASK')) {
            return new Promise<string>((resolve, reject) => {
              req.onToken?.('Début de réponse ');
              const t = setTimeout(() => resolve('Début de réponse complet'), 5000);
              req.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  const e = new Error('Interrompu');
                  e.name = 'AbortError';
                  reject(e);
                },
                { once: true },
              );
            });
          }
          req.onToken?.('Travail agent ');
          req.onToken?.('en direct.');
          return 'Travail agent en direct.';
        },
      },
      ollama: {
        isLocal: true,
        async generate() {
          ollamaCalled = true;
          return 'Fallback';
        },
      },
    });

    const orch = new BradOrchestrator({ brainRoot: BRAIN_ROOT, stateDir: tmpDir, providers });
    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const sess = orch.createSession('pro');

      // 1. Lance un stream long puis appelle POST /api/sessions/:id/abort
      const streamPromise = fetch(`${base}/api/sessions/${sess.id}/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'LONG_TASK analyse' }),
      }).then((r) => r.text());

      await new Promise((r) => setTimeout(r, 80));
      const abortRes = await fetch(`${base}/api/sessions/${sess.id}/abort`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const abortJson = (await abortRes.json()) as { ok: boolean; aborted: boolean };
      assert.equal(abortJson.ok, true);
      assert.equal(abortJson.aborted, true);

      const sseOut = await streamPromise;
      assert.ok(sseOut.includes('event: aborted'));
      // L'interruption manuelle ne doit JAMAIS déclencher de fallback vers Ollama
      assert.equal(ollamaCalled, false);

      // 2. Dispatch équipe : chaque sous-agent expose son prompt et sa sortie
      const run = await orch.dispatchTeam({
        sessionId: sess.id,
        task: 'Audit architecture sécurité',
        archetypeIds: ['scout', 'red-team'],
        debateRound: false,
      });
      assert.equal(run.agents.length, 2);
      for (const a of run.agents) {
        assert.ok(a.prompt && a.prompt.includes('Audit architecture sécurité'));
        assert.equal(a.output, 'Travail agent en direct.');
        assert.equal(a.partialOutput, 'Travail agent en direct.');
      }
    } finally {
      server.close();
    }
  });
});
