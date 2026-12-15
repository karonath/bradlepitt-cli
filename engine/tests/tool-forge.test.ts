import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { ToolForgeStore } from '../src/tool-forge.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  PolicyError,
  ProviderId,
} from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

describe('Chantier 4b — Executable Tool-Forge Glass-Box (sandbox-exec + SHA-256)', () => {
  it('forge, teste en sandbox, signe SHA-256 (Node + Python), détecte toute altération disque et bloque réseau/secrets', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-toolforge-'));
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const fakeSecret = path.join(stateDir, 'secrets.json');
    fs.writeFileSync(fakeSecret, '{"token":"TOP_SECRET_TOOLFORGE"}', { mode: 0o600 });

    const prevSsh = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = '/tmp/fake-ssh.sock';

    try {
      const store = new ToolForgeStore(stateDir);

      // 1. Forge & signature d'un outil Node.js
      const jsCode = `
import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
const nums = Array.isArray(input.values) ? input.values : [];
const sum = nums.reduce((a, b) => a + Number(b || 0), 0);
console.log(JSON.stringify({ sum, count: nums.length }));
`;
      const forgedJs = await store.forgeAndSign({
        name: 'Sum Calculator',
        description: 'Calcule la somme d’une liste de nombres.',
        runtime: 'node',
        scope: 'pro',
        code: jsCode,
        testInputJson: '{"values":[10,20,12]}',
      });
      assert.equal(forgedJs.tool.id, 'sum-calculator');
      assert.equal(forgedJs.tool.integrityOk, true);
      assert.equal(forgedJs.testResult.ok, true);
      assert.deepEqual(forgedJs.testResult.parsedJson, { sum: 42, count: 3 });

      // 2. Exécution en mode PRO -> OK ; en mode PERSO -> BLOQUÉ PolicyGate !
      const runPro = await store.runSignedTool('sum-calculator', 'pro', { values: [5, 7, 8] });
      assert.equal(runPro.result.ok, true);
      assert.deepEqual(runPro.result.parsedJson, { sum: 20, count: 3 });

      await assert.rejects(
        () => store.runSignedTool('sum-calculator', 'perso', { values: [1] }),
        PolicyError,
      );

      // 3. Forge & exécution d'un outil Python3
      const pyCode = `
import sys, json
data = json.loads(sys.stdin.read() or '{}')
txt = str(data.get('text', ''))
print(json.dumps({'words': len(txt.split()), 'upper': txt.upper()}))
`;
      const forgedPy = await store.forgeAndSign({
        name: 'Word Counter Py',
        description: 'Compte les mots en Python.',
        runtime: 'python3',
        scope: 'common',
        code: pyCode,
        testInputJson: '{"text":"brad le pitt"}',
      });
      assert.equal(forgedPy.testResult.ok, true);
      assert.deepEqual(forgedPy.testResult.parsedJson, { words: 3, upper: 'BRAD LE PITT' });

      // 4. Red-Team : altération d'1 octet sur disque -> SHA-256 rompu -> exécution BLOQUÉE !
      const toolFile = path.join(stateDir, 'forged-tools', forgedJs.tool.fileName);
      fs.appendFileSync(toolFile, '\n// tampered', 'utf8');
      const listed = store.list('pro');
      assert.equal(listed.find((t) => t.id === 'sum-calculator')?.integrityOk, false);
      await assert.rejects(
        () => store.runSignedTool('sum-calculator', 'pro', { values: [1] }),
        (err: unknown) => err instanceof PolicyError && /SHA-256/i.test(err.message),
      );

      // 5. Red-Team sandbox-exec : env liste blanche + réseau coupé + state/secrets.json illisible !
      const probeCode = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
assert.equal(process.env.SSH_AUTH_SOCK, undefined);
assert.equal(process.env.BRAD_TOOL_SANDBOX, '1');
if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
  assert.throws(() => fs.readFileSync(${JSON.stringify(fakeSecret)}, 'utf8'));
  const blocked = await new Promise((resolve) => {
    const s = net.connect({ host: '1.1.1.1', port: 80 });
    s.setTimeout(1200);
    s.on('error', () => resolve(true));
    s.on('timeout', () => { s.destroy(); resolve(true); });
    s.on('connect', () => { s.destroy(); resolve(false); });
  });
  assert.equal(blocked, true);
}
console.log(JSON.stringify({ isolated: true }));
`;
      const probeRes = await store.executeCodeInSandbox({
        runtime: 'node',
        code: probeCode,
        inputJson: '{}',
      });
      assert.equal(probeRes.ok, true, `Probe failed: ${probeRes.stderr}`);
      assert.deepEqual(probeRes.parsedJson, { isolated: true });
    } finally {
      if (prevSsh === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = prevSsh;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('intègre tool_forge (Tier 2 validation obligatoire) puis tool_run (Tier 0 autonome) dans BradOrchestrator', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-toolforge-orch-'));
    try {
      const mockClaude: LlmProviderAdapter = {
        id: 'anthropic',
        isLocal: false,
        isConfigured: () => true,
        async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
          return {
            text: 'OK',
            provider: 'anthropic',
            model: req.model,
            usage: { inputTokens: 40, outputTokens: 10 },
          };
        },
      };
      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmp,
        providers: {
          'claude-code': { ...mockClaude, id: 'claude-code', isConfigured: () => false },
          anthropic: mockClaude,
          bedrock: { ...mockClaude, id: 'bedrock', isConfigured: () => false },
          gemini: { ...mockClaude, id: 'gemini', isConfigured: () => false },
          ollama: { ...mockClaude, id: 'ollama', isLocal: true, isConfigured: () => false },
        },
      });
      const sess = orch.createSession('pro');

      // 1. tool_forge sans approved=true -> bloqué Tier 2 !
      await assert.rejects(
        () =>
          orch.executeBradAction(sess.id, {
            kind: 'tool_forge',
            params: {
              name: 'Doubler',
              description: 'Double un nombre',
              runtime: 'node',
              code: "import fs from 'node:fs'; const d = JSON.parse(fs.readFileSync(0,'utf8')); console.log(JSON.stringify({ out: d.n * 2 }));",
              testInputJson: '{"n":21}',
            },
            approved: false,
            autonomous: true,
          }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_TIER2_APPROVAL_REQUIRED',
      );

      // 2. tool_forge avec approved=true -> testé, signé SHA-256 et enregistré !
      const forged = await orch.executeBradAction(sess.id, {
        kind: 'tool_forge',
        params: {
          name: 'Doubler',
          description: 'Double un nombre',
          runtime: 'node',
          code: "import fs from 'node:fs'; const d = JSON.parse(fs.readFileSync(0,'utf8')); console.log(JSON.stringify({ out: d.n * 2 }));",
          testInputJson: '{"n":21}',
        },
        approved: true,
        autonomous: false,
      });
      assert.equal(forged.summary.ok, true);

      // 3. tool_run en autonomie Tier 0 (approved=false autorisé car déjà signé SHA-256 & sandboxé !)
      const ran = await orch.executeBradAction(sess.id, {
        kind: 'tool_run',
        params: { toolId: 'doubler', input: { n: 50 } },
        approved: false,
        autonomous: true,
      });
      assert.equal(ran.summary.ok, true);
      assert.match(ran.followUpBlock ?? '', /"out":100/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
