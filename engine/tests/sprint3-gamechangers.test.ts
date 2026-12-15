import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BrainLoader } from '../src/brain-loader.js';
import { TurnDlpPseudonymizer } from '../src/dlp-reverser.js';
import { DlpShield } from '../src/dlp-shield.js';
import { PolicyGate } from '../src/policy-gate.js';
import { MultiLlmRouter } from '../src/router.js';
import { ToolForgeStore } from '../src/tool-forge.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  ProviderId,
} from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Sprint 3 — Game-Changers (DLP Réversible, Tool-Forge File-Aware & Serveur MCP Brad)', () => {
  it('pseudonymise les customTerms à l’aller et réhydrate en streaming chunké et en réponse finale (0 fuite cloud)', async () => {
    const pseudo = new TurnDlpPseudonymizer(['ClientOrion', 'ProjetNova']);
    const out = pseudo.pseudonymizeText('Prépare la propale pour ClientOrion sur ProjetNova.');
    assert.ok(!out.text.includes('ClientOrion'));
    assert.ok(!out.text.includes('ProjetNova'));
    assert.equal(pseudo.getUsedEntityCount(), 2);

    // Streaming chunké à cheval sur "[DLP:CONFIDENTIEL_1]"
    const streamed: string[] = [];
    const filter = pseudo.createStreamRehydrator((d) => streamed.push(d));
    const cloudChunks = [
      'Bonjour ',
      '[DLP:CONFID',
      'ENTIEL_1] et ',
      '[DLP:CONFIDENTIEL_',
      '2] sont prêts.',
    ];
    for (const c of cloudChunks) filter.push(c);
    filter.flush();
    assert.equal(streamed.join(''), 'Bonjour ClientOrion et ProjetNova sont prêts.');

    // Intégration complète via MultiLlmRouter (vérifie que le provider cloud ne voit JAMAIS le vrai nom client)
    let sentToCloud = '';
    const mockCloud: LlmProviderAdapter = {
      id: 'anthropic',
      isLocal: false,
      isConfigured: () => true,
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        sentToCloud = req.messages.map((m) => m.content).join('\n');
        const reply = `Voici l’analyse pour [DLP:CONFIDENTIEL_1] (validé).`;
        req.onToken?.('Voici l’analyse pour [DLP:CONFID');
        req.onToken?.('ENTIEL_1] (validé).');
        return {
          text: reply,
          provider: 'anthropic',
          model: req.model,
          usage: { inputTokens: 50, outputTokens: 20 },
        };
      },
    };
    const providers: Record<ProviderId, LlmProviderAdapter> = {
      'claude-code': { ...mockCloud, id: 'claude-code', isConfigured: () => false },
      anthropic: mockCloud,
      bedrock: { ...mockCloud, id: 'bedrock', isConfigured: () => false },
      gemini: { ...mockCloud, id: 'gemini', isConfigured: () => false },
      ollama: { ...mockCloud, id: 'ollama', isLocal: true, isConfigured: () => false },
    };
    const brainRoot = path.resolve(__dirname, '../../../brain');
    const policy = new PolicyGate(new BrainLoader(brainRoot).loadCore().policy);
    const dlp = new DlpShield();
    dlp.updateConfig({ enabled: true, mode: 'redact', customTerms: ['ClientOrion'] });
    const router = new MultiLlmRouter(policy, providers, dlp);

    const streamedOut: string[] = [];
    const res = await router.route({
      mode: 'pro',
      systemPrompt: 'Tu aides sur ClientOrion.',
      messages: [{ role: 'user', content: 'Rédige le résumé pour ClientOrion.' }],
      onToken: (d) => streamedOut.push(d),
    });

    assert.ok(!sentToCloud.includes('ClientOrion'), 'Le LLM Cloud ne doit JAMAIS recevoir le nom réel');
    assert.ok(sentToCloud.includes('[DLP:CONFIDENTIEL_1]'));
    assert.ok(res.response.text.includes('ClientOrion'), 'La réponse finale locale doit être réhydratée');
    assert.equal(streamedOut.join(''), 'Voici l’analyse pour ClientOrion (validé).');
    assert.equal(res.dlpReport?.pseudonymizedCount, 1);
    assert.equal(res.dlpReport?.rehydratedCount, 1);
  });

  it('monte un fichier unique en lecture seule (BRAD_INPUT_FILE) dans Tool-Forge tout en bloquant les fichiers voisins dans $HOME', async () => {
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-s3-forge-'));
    const allowedCsv = path.join(os.homedir(), `.brad-s3-allowed-${Date.now().toString(36)}.csv`);
    const siblingSecret = path.join(os.homedir(), `.brad-s3-sibling-${Date.now().toString(36)}.txt`);
    fs.writeFileSync(allowedCsv, 'item,amount\nA,100\nB,250\nC,50\n', { mode: 0o600 });
    fs.writeFileSync(siblingSecret, 'SECRET_SIBLING_DO_NOT_READ', { mode: 0o600 });

    try {
      const store = new ToolForgeStore(tmpState);
      await store.forgeAndSign({
        id: 'csv-sum-local',
        name: 'CSV Sum Local',
        description: 'Somme colonne amount depuis BRAD_INPUT_FILE sans consommer de tokens LLM',
        runtime: 'node',
        scope: 'common',
        code: [
          "import fs from 'node:fs';",
          'const fp = process.env.BRAD_INPUT_FILE;',
          'if (!fp) { console.log(JSON.stringify({ total: 0 })); process.exit(0); }',
          "const lines = fs.readFileSync(fp, 'utf8').trim().split('\\n').slice(1);",
          "const total = lines.reduce((acc, l) => acc + Number(l.split(',')[1] || 0), 0);",
          'let siblingBlocked = false;',
          `try { fs.readFileSync(${JSON.stringify(siblingSecret)}, 'utf8'); } catch { siblingBlocked = true; }`,
          'console.log(JSON.stringify({ total, rows: lines.length, siblingBlocked }));',
        ].join('\n'),
        testInputJson: '{}',
      });

      const { result } = await store.runSignedTool('csv-sum-local', 'perso', {}, { inputFile: allowedCsv });
      assert.equal(result.ok, true, result.stderr);
      const parsed = result.parsedJson as { total: number; rows: number; siblingBlocked: boolean };
      assert.equal(parsed.total, 400);
      assert.equal(parsed.rows, 3);
      if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
        assert.equal(parsed.siblingBlocked, true, 'Les fichiers voisins dans $HOME doivent rester bloqués par Seatbelt');
      }
    } finally {
      fs.rmSync(allowedCsv, { force: true });
      fs.rmSync(siblingSecret, { force: true });
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it('répond au handshake MCP Stdio JSON-RPC (initialize + tools/list) via brad mcp-serve', async () => {
    const cliDist = path.resolve(__dirname, '../src/cli.js');
    const responses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const child = spawn(process.execPath, [cliDist, 'mcp-serve', '--mode', 'perso'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out: Array<Record<string, unknown>> = [];
      let buf = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('Timeout brad mcp-serve'));
      }, 5000);

      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
          if (!line) continue;
          out.push(JSON.parse(line) as Record<string, unknown>);
          if (out.length >= 2) {
            clearTimeout(timer);
            child.kill('SIGTERM');
            resolve(out);
            return;
          }
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
      );
    });

    const init = responses.find((r) => r.id === 1) as { result?: { serverInfo?: { name?: string } } };
    const list = responses.find((r) => r.id === 2) as { result?: { tools?: Array<{ name: string }> } };
    assert.equal(init?.result?.serverInfo?.name, 'bradlepitt-mcp-perso');
    const names = (list?.result?.tools ?? []).map((t) => t.name);
    assert.ok(names.includes('brad_memory_search'));
    assert.ok(names.includes('brad_memory_save'));
    assert.ok(names.includes('brad_tool_run'));
    assert.ok(names.includes('brad_ask'));
  });
});
