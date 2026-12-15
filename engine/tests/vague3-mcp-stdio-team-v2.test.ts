import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { TeamDispatcher } from '../src/team-dispatcher.js';
import { MultiLlmRouter } from '../src/router.js';
import { PolicyGate } from '../src/policy-gate.js';
import { BrainLoader } from '../src/brain-loader.js';
import { LlmProviderAdapter, PolicyError, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

/**
 * Écrit un vrai mini-serveur MCP Stdio Node.js (JSON-RPC 2.0) dans tmpDir
 * pour tester de bout en bout le spawn sans shell, les annotations MCP,
 * l'injection des secrets depuis SecretsVault et le blocage Tier 2 / PolicyGate.
 */
function writeMockMcpStdioServer(tmpDir: string): string {
  const scriptPath = path.join(tmpDir, 'mock-mcp-stdio.mjs');
  const script = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-03-26', serverInfo: { name: 'mock-stdio', version: '1.0.0' }, capabilities: { tools: {} } }
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'custom_ping',
            description: 'Lecture annotée readOnlyHint',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: { q: { type: 'string' } } }
          },
          {
            name: 'read_but_destructive',
            description: 'Annoté destructiveHint',
            annotations: { destructiveHint: true },
            inputSchema: { type: 'object', properties: {} }
          }
        ]
      }
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        ok: true,
        tool: msg.params?.name,
        args: msg.params?.arguments,
        hasInjectedSecret: process.env.DEMO_API_TOKEN === 'super-secret-token-xyz',
        leakedHostSecret: Boolean(process.env.ANTHROPIC_API_KEY)
      }
    }) + '\\n');
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

describe('Vague 3 — Vrai runtime MCP Stdio + import mcp.json & Multi-Agents v2', () => {
  it('exécute un vrai serveur MCP Stdio JSON-RPC, respecte les annotations MCP, injecte SecretsVault et isole PRO/PERSO', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-v3-mcp-'));
    const serverScript = writeMockMcpStdioServer(tmp);
    const stateDir = path.join(tmp, 'state');
    const orch = new BradOrchestrator({ brainRoot: BRAIN_ROOT, stateDir });
    const httpSrv = createEngineServer(orch);
    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const addr = httpSrv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Import au format Claude/Cursor mcp.json via HTTP POST /api/connectors/import-mcp-json
      const impRes = await fetch(`${baseUrl}/api/connectors/import-mcp-json`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: 'pro',
          accessLevel: 'read_write',
          config: {
            mcpServers: {
              'Local Test Stdio': {
                command: process.execPath,
                args: [serverScript],
                env: {
                  DEMO_API_TOKEN: 'super-secret-token-xyz',
                  NON_SECRET_ENV: 'hello',
                },
              },
            },
          },
        }),
      });
      assert.equal(impRes.status, 201);
      const impData = (await impRes.json()) as { imported: Array<{ id: string }>; skipped: string[] };
      assert.equal(impData.imported.length, 1);
      const connId = impData.imported[0].id;

      // Vérifie que le secret n'est PAS écrit en clair dans connectors.json !
      const rawConnectorsFile = fs.readFileSync(path.join(stateDir, 'connectors.json'), 'utf8');
      assert.equal(rawConnectorsFile.includes('super-secret-token-xyz'), false);

      // 2. Diagnostic + découverte réelle tools/list over stdio
      const mgr = orch.getConnectorManager();
      const tested = await mgr.testConnector(connId, 'pro');
      assert.equal(tested.lastDiagnostic?.status, 'ok');
      assert.ok(tested.cachedTools && tested.cachedTools.length === 2);

      // Respect des annotations MCP : custom_ping (readOnlyHint) -> tier0_readonly, read_but_destructive (destructiveHint) -> tier2_sensitive
      const pingTool = tested.cachedTools.find((t) => t.name === 'custom_ping');
      const destTool = tested.cachedTools.find((t) => t.name === 'read_but_destructive');
      assert.equal(pingTool?.tier, 'tier0_readonly');
      assert.equal(destTool?.tier, 'tier2_sensitive');

      // 3. Appel Tier 0 autonome (sans approved) -> OK + secret injecté proprement depuis SecretsVault
      const callOk = await mgr.callMcpTool(connId, 'pro', {
        toolName: 'custom_ping',
        args: { q: 'bonjour' },
      });
      assert.equal(callOk.ok, true);
      const resObj = callOk.result as { hasInjectedSecret?: boolean; tool?: string };
      assert.equal(resObj.tool, 'custom_ping');
      assert.equal(resObj.hasInjectedSecret, true);

      // 4. Appel Tier 2 sans approved -> bloqué en dur par PolicyError
      await assert.rejects(
        () => mgr.callMcpTool(connId, 'pro', { toolName: 'read_but_destructive' }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_TIER2_APPROVAL_REQUIRED',
      );

      // 5. Isolation PRO -> PERSO : impossible d'appeler le connecteur PRO depuis PERSO
      await assert.rejects(
        () => mgr.callMcpTool(connId, 'perso', { toolName: 'custom_ping' }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_SCOPE',
      );
    } finally {
      httpSrv.close();
    }
  });

  it('Multi-Agents v2 : alimente le blackboard partagé, exécute le Round 2 de critique croisée et isole un sous-agent lent par timeout', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-v3-team-'));
    const brain = new BrainLoader(BRAIN_ROOT).loadCore();
    const policyGate = new PolicyGate(brain.policy);

    let callNum = 0;
    const mockProvider = (id: ProviderId, enabled: boolean): LlmProviderAdapter => ({
      id,
      isLocal: id === 'ollama',
      isConfigured: () => enabled,
      generate: async (req) => {
        callNum += 1;
        // Simule un agent lent qui déclenche le timeout individuel
        if (req.systemPrompt.includes('Agent Lent')) {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 5000);
            req.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              const e = new Error('Timeout sous-agent');
              e.name = 'AbortError';
              reject(e);
            });
          });
        }
        if (req.systemPrompt.includes('pointe les contradictions')) {
          return {
            text: '- Contradiction relevée : vérifier le SLA.',
            provider: id,
            model: 'claude-sonnet-4-6',
            usage: { inputTokens: 60, outputTokens: 25 },
          };
        }
        if (req.systemPrompt.includes('Agent A') && req.messages.length === 1) {
          return {
            text: 'Je vérifie d’abord.<agent_tool>{"kind":"git_status","arg":""}</agent_tool>',
            provider: id,
            model: 'claude-sonnet-4-6',
            usage: { inputTokens: 50, outputTokens: 20 },
          };
        }
        return {
          text: `Rapport solide #${callNum}`,
          provider: id,
          model: 'claude-sonnet-4-6',
          usage: { inputTokens: 80, outputTokens: 40 },
        };
      },
    });

    const router = new MultiLlmRouter(policyGate, {
      'claude-code': mockProvider('claude-code', false),
      bedrock: mockProvider('bedrock', false),
      anthropic: mockProvider('anthropic', true),
      gemini: mockProvider('gemini', false),
      ollama: mockProvider('ollama', false),
    });

    const dispatcher = new TeamDispatcher(router, brain.teamRosterYaml, path.join(tmp, 'state'));
    const run = await dispatcher.dispatch({
      sessionId: 'conv_team_v2',
      mode: 'perso',
      task: 'Audite l’architecture',
      customAgents: [
        { displayName: 'Agent A', role: 'Architecte', toolsAccess: 'readonly' },
        { displayName: 'Agent B', role: 'Sécurité', toolsAccess: 'none' },
        { displayName: 'Agent Lent', role: 'Bloqué', toolsAccess: 'none' },
      ],
      sessionHistory: [],
      bradSystemPrompt: 'Brad',
      subagentTimeoutMs: 250,
      debateRound: true,
      skipConsolidation: true,
      executeReadOnlyTool: async () => ({
        ok: true,
        label: 'git status -sb',
        output: '## main — clean workspace',
      }),
    });

    const agentA = run.agents.find((a) => a.displayName === 'Agent A');
    const agentB = run.agents.find((a) => a.displayName === 'Agent B');
    const agentSlow = run.agents.find((a) => a.displayName === 'Agent Lent');

    // Agent Lent a échoué proprement sur son timeout individuel sans bloquer A et B
    assert.equal(agentSlow?.status, 'failed');
    assert.equal(agentA?.status, 'completed');
    assert.equal(agentB?.status, 'completed');
    // Blackboard alimenté par la vérification Tier 0 d'Agent A
    assert.ok(run.blackboard && run.blackboard.length === 1);
    assert.ok(run.blackboard[0].includes('clean workspace'));
    // Round 2 critique croisée ajouté sur A et B
    assert.ok(agentA?.output?.includes('Critique croisée (Round 2)'));
    assert.ok(agentB?.output?.includes('Critique croisée (Round 2)'));
  });
});
