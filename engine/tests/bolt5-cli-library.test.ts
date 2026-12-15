import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { collectGitDiff } from '../src/cli-commands.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { stripThinkBlocks } from '../src/providers/ollama.js';
import { classifyCommand } from '../src/terminal-runner.js';
import { createEngineServer } from '../src/server.js';
import { LlmGenerateRequest, LlmProviderAdapter, ProviderId } from '../src/types.js';
import { ensureLocalAuthToken } from '../src/user-config.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const BRAIN_ROOT = path.join(REPO_ROOT, 'brain');
const CLI_JS = path.resolve(__dirname, '../src/cli.js');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockProviders(): Record<ProviderId, LlmProviderAdapter> {
  const mk = (id: ProviderId, isLocal = false): LlmProviderAdapter => ({
    id,
    isLocal,
    isConfigured: () => id === 'claude-code' || id === 'ollama',
    async healthCheck() {
      return { ok: this.isConfigured(), detail: 'mock', models: ['mock-model'] };
    },
    async generate(req: LlmGenerateRequest) {
      const text = `Réponse Brad (${id}) : challenge vérifié.`;
      if (typeof req.onToken === 'function') req.onToken(text);
      return { text, provider: id, model: req.model, usage: { inputTokens: 80, outputTokens: 25 } };
    },
  });
  return {
    'claude-code': mk('claude-code'),
    anthropic: mk('anthropic'),
    bedrock: mk('bedrock'),
    gemini: mk('gemini'),
    ollama: mk('ollama', true),
  };
}

describe('Bolt 5 — Bibliothèque complète de commandes CLI & raccourcis réflexes', () => {
  it('classe les inventaires matériel lecture seule (system_profiler + pipe quoté, sysctl) en Tier 0, bloque sysctl -w et promeut un batch Tier 2 en HITL', async () => {
    assert.equal(
      classifyCommand("system_profiler SPHardwareDataType | grep -Ev 'Serial|UUID'").tier,
      'tier0_readonly',
    );
    assert.equal(
      classifyCommand('sysctl -n machdep.cpu.brand_string hw.memsize').tier,
      'tier0_readonly',
    );
    assert.equal(
      classifyCommand('sysctl -w kern.maxfiles=10000').tier,
      'tier2_sensitive',
    );

    // Un batch refusé (commande Tier 2) ne doit JAMAIS être abandonné en silence -> coachAdvice.kind === 'command_approval'
    const tmp = makeTempDir('brad-batch-hitl-');
    try {
      const providers = makeMockProviders();
      providers['claude-code'].generate = async () => ({
        text: 'Je propose de vérifier.\n<brad_meta>{"batch":[{"type":"command","cmd":"curl https://example.com","reason":"Test réseau"}]}</brad_meta>',
        provider: 'claude-code',
        model: 'sonnet',
        usage: { inputTokens: 50, outputTokens: 20 },
      });
      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: path.join(tmp, 'state'),
        providers,
      });
      const sess = orch.createSession('pro');
      const res = await orch.chat({
        sessionId: sess.id,
        message: 'Teste le réseau',
        preferredTarget: { provider: 'claude-code', model: 'sonnet' },
      });
      assert.equal(
        res.coachAdvice?.kind,
        'command_approval',
        'Un batch contenant une commande Tier 2 doit déclencher command_approval au lieu de disparaître en silence',
      );
      orch.getVaultWatcher().dispose();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stripThinkBlocks supprime tout bloc <think> interne et router injecte le marqueur exact du modèle actif', async () => {
    assert.equal(
      stripThinkBlocks('<think>Okay let me break this down...</think>\nRéponse propre en français.'),
      'Réponse propre en français.',
    );

    const seenSys: string[] = [];
    const tmp = makeTempDir('brad-model-aware-');
    try {
      const providers = makeMockProviders();
      const origGen = providers.ollama.generate.bind(providers.ollama);
      providers.ollama.generate = async (req) => {
        seenSys.push(req.systemPrompt);
        return origGen(req);
      };
      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: path.join(tmp, 'state'),
        providers,
      });
      const sess = orch.createSession('perso');
      await orch.chat({
        sessionId: sess.id,
        message: 'Quel modèle utilises-tu ?',
        preferredTarget: { provider: 'ollama', model: 'gemma3:12b' },
      });
      assert.ok(
        seenSys.some((s) => s.includes('[Moteur actif pour CE tour : ollama/gemma3:12b')),
        'Le prompt doit injecter le modèle exact actif pour ce tour',
      );
      orch.getVaultWatcher().dispose();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('expose une aide à 2 niveaux (brad --help concis vs brad help all complet)', async () => {
    const shortHelp = await execFileAsync(process.execPath, [CLI_JS, '--help'], {
      encoding: 'utf8',
    });
    assert.match(shortHelp.stdout, /brad pro/);
    assert.match(shortHelp.stdout, /brad review/);
    assert.match(shortHelp.stdout, /brad claude/);
    assert.match(shortHelp.stdout, /brad help all/);

    const fullHelp = await execFileAsync(process.execPath, [CLI_JS, 'help', 'all'], {
      encoding: 'utf8',
    });
    assert.match(fullHelp.stdout, /brad team/);
    assert.match(fullHelp.stdout, /brad shadow/);
    assert.match(fullHelp.stdout, /brad aidlc/);
    assert.match(fullHelp.stdout, /brad local/);
  });

  it('collectGitDiff capture un diff réel dans un dépôt Git temporaire et brad review le soumet à Brad', async () => {
    const tmp = makeTempDir('brad-bolt5-review-');
    const bradHome = path.join(tmp, '.bradlepitt');
    const stateDir = path.join(bradHome, 'state');
    const gitRepo = path.join(tmp, 'sample-repo');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(gitRepo, { recursive: true });
    fs.writeFileSync(
      path.join(bradHome, 'calibration.yaml'),
      'version: 1\nlanguage: fr\nsarcasmLevel: brad\n',
    );

    spawnSync('git', ['init'], { cwd: gitRepo });
    spawnSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: gitRepo });
    spawnSync('git', ['config', 'user.name', 'Dev'], { cwd: gitRepo });
    fs.writeFileSync(path.join(gitRepo, 'index.ts'), 'export const x = 1;\n');
    spawnSync('git', ['add', '.'], { cwd: gitRepo });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: gitRepo });
    fs.writeFileSync(path.join(gitRepo, 'index.ts'), 'export const x = 42; // changed\n');

    const diffInfo = collectGitDiff({ cwd: gitRepo });
    assert.equal(diffInfo.inGitRepo, true);
    assert.match(diffInfo.diff, /export const x = 42/);

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
      providers: makeMockProviders(),
    });
    const token = ensureLocalAuthToken(stateDir, {});
    const server = createEngineServer(orch, { authToken: token });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const env = {
      ...process.env,
      BRAD_HOME: bradHome,
      BRAD_URL: baseUrl,
      BRAD_NO_AUTOSTART: '1',
      NO_COLOR: '1',
    };

    try {
      // brad review -p
      const rev = await execFileAsync(process.execPath, [CLI_JS, 'review', '-p'], {
        cwd: gitRepo,
        env,
        encoding: 'utf8',
      });
      assert.match(rev.stdout, /Brad Review.*\[PRO\]/i);
      assert.match(rev.stdout, /challenge vérifié/);

      // Question directe sans taper "ask" : `brad -p "Mon idée"`
      const direct = await execFileAsync(process.execPath, [CLI_JS, '-p', 'Challenge mon idée'], {
        env,
        encoding: 'utf8',
      });
      assert.match(direct.stdout, /challenge vérifié/);

      // Bibliothèque complète : team, agents, shadow, mem save, search, skills, route, connect, shield
      const team = await execFileAsync(
        process.execPath,
        [CLI_JS, 'team', 'Audite cette architecture', '-p', '--agents', 'scout,red-team'],
        { env, encoding: 'utf8' },
      );
      assert.match(team.stdout, /Multi-Agents v2/);

      const agents = await execFileAsync(process.execPath, [CLI_JS, 'agents', 'list'], {
        env,
        encoding: 'utf8',
      });
      assert.match(agents.stdout, /Archétypes noyau/);

      const shadow = await execFileAsync(process.execPath, [CLI_JS, 'shadow', 'list'], {
        env,
        encoding: 'utf8',
      });
      assert.match(shadow.stdout, /Shadow Workspace/);

      await execFileAsync(
        process.execPath,
        [CLI_JS, 'mem', 'save', 'Choix Fargate', 'ECS Fargate retenu plutôt que K8s', '-p'],
        { env, encoding: 'utf8' },
      );
      const search = await execFileAsync(process.execPath, [CLI_JS, 'search', 'Fargate', '-p'], {
        env,
        encoding: 'utf8',
      });
      assert.match(search.stdout, /Choix Fargate/);

      const skills = await execFileAsync(process.execPath, [CLI_JS, 'skills', 'list'], {
        env,
        encoding: 'utf8',
      });
      assert.match(skills.stdout, /ai-dlc/);

      const routeSet = await execFileAsync(
        process.execPath,
        [CLI_JS, 'route', 'local_first', '-p'],
        { env, encoding: 'utf8' },
      );
      assert.match(routeSet.stdout, /local_first/);

      const conn = await execFileAsync(process.execPath, [CLI_JS, 'connect', 'list', '-p'], {
        env,
        encoding: 'utf8',
      });
      assert.equal(conn.stderr, '');

      const shield = await execFileAsync(
        process.execPath,
        [CLI_JS, 'shield', 'test', 'Clé sk-ant-api03-1234567890abcdef1234567890abcdef'],
        { env, encoding: 'utf8' },
      );
      assert.match(shield.stdout, /\[DLP:/);
    } finally {
      server.close();
      orch.getVaultWatcher().dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
