import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import {
  completeChatSlashInput,
  createCliApiClient,
  ensureFolderPathViaApi,
  executeSessionCloseChoice,
  fetchModeModelsForCli,
  formatFolderTreeForTerminal,
  formatMarkdownForTerminal,
  formatModelPickerLines,
  parseChatSlashCommand,
  renderSlashPalette,
  resolveModelPickerSelection,
  streamChatTurnOverSse,
} from '../src/cli-chat.js';
import { installBradMcpClient } from '../src/cli-mcp-install.js';
import { createBradMcpRequestHandler } from '../src/mcp-server.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmGenerateRequest, LlmProviderAdapter, ProviderId } from '../src/types.js';
import { ensureLocalAuthToken, resolveBradPaths } from '../src/user-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const BRAIN_ROOT = path.join(REPO_ROOT, 'brain');
const CLI_JS = path.resolve(__dirname, '../src/cli.js');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockProviders(replyFn?: (req: LlmGenerateRequest) => string): Record<ProviderId, LlmProviderAdapter> {
  const mk = (id: ProviderId, isLocal = false): LlmProviderAdapter => ({
    id,
    isLocal,
    isConfigured: () => id === 'claude-code' || id === 'ollama',
    async healthCheck() {
      return { ok: this.isConfigured(), detail: 'mock', models: ['mock-model'] };
    },
    async generate(req: LlmGenerateRequest) {
      const text = replyFn
        ? replyFn(req)
        : 'Belle idée bancale. Voici plus solide.\n\n**Faille / Contre-argument :** à challenger.';
      if (typeof req.onToken === 'function') {
        const mid = Math.floor(text.length / 2);
        req.onToken(text.slice(0, mid));
        req.onToken(text.slice(mid));
      }
      return {
        text,
        provider: id,
        model: req.model,
        usage: { inputTokens: 120, outputTokens: 45 },
      };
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

describe('Bolt 3 — Full-Terminal Chat Streaming, Slash Commands & Dossiers CLI', () => {
  it('parseChatSlashCommand et formatMarkdownForTerminal fonctionnent proprement', () => {
    assert.deepEqual(parseChatSlashCommand('/folder Acme/Cloud'), { cmd: 'folder', arg: 'Acme/Cloud' });
    assert.deepEqual(parseChatSlashCommand('/pin -f Choix ECS'), {
      cmd: 'pin',
      arg: 'Choix ECS',
      toFolder: true,
    });
    assert.deepEqual(parseChatSlashCommand('/pin Décision session'), {
      cmd: 'pin',
      arg: 'Décision session',
      toFolder: false,
    });
    assert.deepEqual(parseChatSlashCommand('/pro'), { cmd: 'pro' });
    assert.deepEqual(parseChatSlashCommand('/crisis'), { cmd: 'crisis' });
    assert.deepEqual(parseChatSlashCommand('/cost'), { cmd: 'cost' });
    assert.deepEqual(parseChatSlashCommand('/handover'), { cmd: 'handover' });
    assert.deepEqual(parseChatSlashCommand('/done'), { cmd: 'exit', force: false });
    assert.deepEqual(parseChatSlashCommand('/exit!'), { cmd: 'exit', force: true });
    assert.deepEqual(parseChatSlashCommand('/model ollama/qwen3:14b'), {
      cmd: 'model',
      arg: 'ollama/qwen3:14b',
    });
    assert.deepEqual(parseChatSlashCommand('/'), { cmd: 'help' });
    assert.deepEqual(parseChatSlashCommand('/sh'), { cmd: 'help', filter: '/sh' });
    assert.deepEqual(parseChatSlashCommand('/team Audite API'), { cmd: 'team', arg: 'Audite API' });
    assert.deepEqual(parseChatSlashCommand('/shadow diff'), { cmd: 'shadow', arg: 'diff' });
    assert.deepEqual(parseChatSlashCommand('/review --staged'), { cmd: 'review', arg: '--staged' });
    assert.deepEqual(parseChatSlashCommand('/search Fargate'), { cmd: 'search', arg: 'Fargate' });
    assert.equal(parseChatSlashCommand('Question normale'), null);

    // Autocomplétion Tab + Palette "/"
    const [tabHits] = completeChatSlashInput('/sh');
    assert.ok(tabHits.includes('/shadow'));
    assert.ok(tabHits.includes('/shield'));
    const palette = renderSlashPalette('', false);
    assert.ok(palette.includes('/team'));
    assert.ok(palette.includes('/shadow'));
    assert.ok(palette.includes('/done'));

    // Sélecteur de modèle pré-session
    const sampleModels = [
      { id: '1', provider: 'claude-code', model: 'sonnet', available: true, isLocal: false },
      { id: '2', provider: 'ollama', model: 'qwen3:14b', available: true, isLocal: true },
    ];
    assert.equal(resolveModelPickerSelection('', 'balanced', sampleModels).kind, 'auto');
    assert.deepEqual(resolveModelPickerSelection('2', 'balanced', sampleModels).preferredTarget, {
      provider: 'ollama',
      model: 'qwen3:14b',
    });
    assert.deepEqual(
      resolveModelPickerSelection('claude-code/sonnet', 'balanced', sampleModels).preferredTarget,
      { provider: 'claude-code', model: 'sonnet' },
    );
    const lines = formatModelPickerLines(
      { mode: 'pro', routingPolicy: 'balanced', availableModels: sampleModels, unavailableModels: [] },
      false,
    );
    assert.ok(lines.some((l) => l.includes('Auto intelligent')));
    assert.ok(lines.some((l) => l.includes('ollama/qwen3:14b')));

    const md = formatMarkdownForTerminal('# Titre\n```ts\nconst x = 1;\n```\n> Note', false);
    assert.ok(md.includes('Titre'));
    assert.ok(md.includes('┌── ts'));
    assert.ok(md.includes('const x = 1;'));
    assert.ok(md.includes('▎ Note'));
  });

  it('ensureFolderPathViaApi crée un arbre 3 niveaux, rejette 4 niveaux, et streamChatTurnOverSse streame avec auth locale', async () => {
    const tmp = makeTempDir('brad-bolt3-test-');
    const stateDir = path.join(tmp, 'state');
    const seenSysPrompts: string[] = [];
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
      providers: makeMockProviders((req) => {
        seenSysPrompts.push(req.systemPrompt);
        return 'Pique sèche.\nPlan solide pour Acme/API.';
      }),
    });
    const token = ensureLocalAuthToken(stateDir, {});
    const server = createEngineServer(orch, { authToken: token });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const client = createCliApiClient(baseUrl, stateDir);

      // Vérifie fetchModeModelsForCli (respecte le mode verrouillé)
      const modSnap = await fetchModeModelsForCli(client, 'pro');
      assert.equal(modSnap.mode, 'pro');
      assert.ok(modSnap.availableModels.length >= 1);
      assert.equal(
        modSnap.availableModels.some((m) => m.provider === 'gemini'),
        false,
        'Gemini ne doit jamais apparaître disponible en mode PRO',
      );

      // Création arbre 3 niveaux PRO
      const res = await ensureFolderPathViaApi(client, 'pro', 'Acme / Cloud / API', {
        brief: 'API paiements AWS Bedrock',
      });
      assert.equal(res.createdCount, 3);
      assert.equal(res.fullPath, 'Acme / Cloud / API');

      // Idempotent : relancer ne recrée rien
      const res2 = await ensureFolderPathViaApi(client, 'pro', 'acme/cloud/api');
      assert.equal(res2.createdCount, 0);
      assert.equal(res2.folder.id, res.folder.id);

      // Profondeur > 3 refusée
      await assert.rejects(
        () => ensureFolderPathViaApi(client, 'pro', 'A/B/C/D'),
        /Profondeur maximale/,
      );

      // Rendu arbre ASCII terminal
      const list = await client.requestJson<{ folders: import('../src/types.js').FolderRecord[] }>(
        '/api/folders?mode=pro',
      );
      const tree = formatFolderTreeForTerminal(list.folders, false);
      assert.ok(tree.includes('[PRO] Acme'));
      assert.ok(tree.includes('Cloud'));
      assert.ok(tree.includes('API'));

      // Session dans ce dossier + streaming SSE réel
      const sess = await client.requestJson<{ id: string }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ mode: 'pro', folderId: res.folder.id }),
      });

      const chunks: string[] = [];
      const streamRes = await streamChatTurnOverSse(
        client,
        sess.id,
        { message: 'Challenge notre API', depth: 'balanced' },
        { onDelta: (d) => chunks.push(d) },
      );

      assert.ok(chunks.length >= 1, 'Le streaming SSE doit émettre au moins 1 delta');
      assert.match(streamRes.reply, /Plan solide pour Acme\/API/);
      // Le prompt système doit avoir hérité l'arbre complet Acme / Cloud / API + brief
      assert.ok(
        seenSysPrompts.some(
          (p) => p.includes('Acme / Cloud / API') && p.includes('API paiements AWS Bedrock'),
        ),
      );

      // Clôture [3] : Capitaliser en Mémoire RAG permanente + supprimer le chat brut
      const closeLogs: string[] = [];
      const closeRes = await executeSessionCloseChoice(client, {
        sessionId: sess.id,
        mode: 'pro',
        choice: 'capitalize_delete',
        hasFolder: true,
        useColor: false,
        out: (l) => closeLogs.push(l),
      });
      assert.equal(closeRes.sessionDeleted, true);
      assert.ok(closeRes.capitalizedNoteId, 'Une fiche mémoire RAG permanente doit être créée');
      assert.equal(closeRes.promotedPin, true, 'La décision clé doit être promue en épingle dossier');
      // La session brute a bien été supprimée mais la fiche RAG permanente a survécu !
      assert.equal(orch.listSessions().some((s) => s.id === sess.id), false);
      assert.equal(
        orch.getMemoryStore().list('pro').some((n) => n.id === closeRes.capitalizedNoteId),
        true,
        'La fiche RAG permanente doit survivre à la suppression du chat brut',
      );

      // Clôture [4] : Suppression pure zéro trace
      const tempSess = await client.requestJson<{ id: string }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ mode: 'pro' }),
      });
      const delRes = await executeSessionCloseChoice(client, {
        sessionId: tempSess.id,
        mode: 'pro',
        choice: 'delete',
        useColor: false,
        out: () => {},
      });
      assert.equal(delRes.sessionDeleted, true);
      assert.equal(orch.listSessions().some((s) => s.id === tempSess.id), false);
    } finally {
      server.close();
      orch.getVaultWatcher().dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI end-to-end : brad folder, brad dlp add/test, brad usage et brad ask -F fonctionnent contre un serveur protégé par jeton', async () => {
    const tmp = makeTempDir('brad-cli-e2e-');
    const bradHome = path.join(tmp, '.bradlepitt');
    const stateDir = path.join(bradHome, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(bradHome, 'calibration.yaml'),
      'version: 1\nlanguage: fr\nsarcasmLevel: brad\n',
    );

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
      providers: makeMockProviders(() => 'Réponse CLI sarcastique vérifiée.'),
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
      const runCli = (args: string[]) =>
        execFileAsync(process.execPath, [CLI_JS, ...args], { env, encoding: 'utf8' });

      // brad folder create
      const fCreate = await runCli([
        'folder',
        'create',
        'ClientX/Refonte',
        '-p',
        '--brief',
        'Migration AWS',
      ]);
      assert.match(fCreate.stdout, /ClientX \/ Refonte/);

      // brad folder pin
      const fPin = await runCli([
        'folder',
        'pin',
        'ClientX/Refonte',
        'Zéro Kubernetes en v1',
        '-p',
      ]);
      assert.match(fPin.stdout, /Zéro Kubernetes en v1/);

      // brad dlp add + test (pseudonymisation réversible RAM)
      await runCli(['dlp', 'add', 'ClientSecret']);

      const dlpTest = await runCli([
        'dlp',
        'test',
        'Contrat ClientSecret clé sk-ant-api03-1234567890abcdef1234567890abcdef',
      ]);
      assert.match(dlpTest.stdout, /\[DLP:CONFIDENTIEL_1\]/);
      assert.match(dlpTest.stdout, /Réhydraté RAM : Contrat ClientSecret/);

      // brad ask -p -F ClientX/Refonte
      const ask = await runCli([
        'ask',
        '-p',
        '-F',
        'ClientX/Refonte',
        'Challenge notre migration',
      ]);
      assert.match(ask.stdout, /Réponse CLI sarcastique vérifiée/);

      // brad usage
      const usage = await runCli(['usage']);
      assert.match(usage.stdout, /FinOps/);
    } finally {
      server.close();
      orch.getVaultWatcher().dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Bolt 4 — MCP Server Enrichi (Verbatim, Dossiers, Prompts) & brad mcp-install', () => {
  it('MCP JSON-RPC expose tools + prompts, supporte folderPath/sessionId/verbatim et brad_folders_list', async () => {
    const tmp = makeTempDir('brad-bolt4-mcp-');
    const stateDir = path.join(tmp, 'state');
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir,
      providers: makeMockProviders(() => 'Pique sarcastique intacte ! Voici l’analyse.'),
    });
    const fParent = orch.getFolderStore().create({ name: 'Acme', mode: 'pro', brief: 'Client clé' });
    orch.getFolderStore().create({ name: 'API', mode: 'pro', parentId: fParent.id });

    const token = ensureLocalAuthToken(stateDir, {});
    const server = createEngineServer(orch, { authToken: token });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const handle = createBradMcpRequestHandler({
        baseUrl,
        mode: 'pro',
        authToken: token,
        brainRoot: BRAIN_ROOT,
      });

      // initialize annonce tools + prompts
      const init = (await handle({ id: 1, method: 'initialize' })) as {
        result: { capabilities: { tools: unknown; prompts: unknown } };
      };
      assert.ok(init.result.capabilities.tools);
      assert.ok(init.result.capabilities.prompts);

      // tools/list inclut brad_folders_list et brad_ask
      const toolsRes = (await handle({ id: 2, method: 'tools/list' })) as {
        result: { tools: Array<{ name: string; description: string }> };
      };
      const names = toolsRes.result.tools.map((t) => t.name);
      assert.ok(names.includes('brad_folders_list'));
      assert.ok(names.includes('brad_ask'));
      const askTool = toolsRes.result.tools.find((t) => t.name === 'brad_ask')!;
      assert.match(askTool.description, /VERBATIM/i);

      // brad_folders_list renvoie l'arbre hiérarchique
      const flRes = (await handle({
        id: 3,
        method: 'tools/call',
        params: { name: 'brad_folders_list', arguments: {} },
      })) as { result: { content: Array<{ text: string }> } };
      assert.match(flRes.result.content[0].text, /Acme \/ API/);

      // brad_ask avec folderPath résout le dossier, balise VERBATIM et renvoie sessionId
      const ask1 = (await handle({
        id: 4,
        method: 'tools/call',
        params: {
          name: 'brad_ask',
          arguments: { prompt: 'Challenge ça', folderPath: 'Acme / API' },
        },
      })) as { result: { content: Array<{ text: string }> } };
      const txt1 = ask1.result.content[0].text;
      assert.match(txt1, /RESTITUER VERBATIM/);
      assert.match(txt1, /Acme \/ API/);
      assert.match(txt1, /Pique sarcastique intacte/);
      const sidMatch = txt1.match(/sessionId:\s*([^\s)_]+)/);
      assert.ok(sidMatch?.[1], 'sessionId doit être retourné pour continuité');

      // 2e appel avec le même sessionId -> réutilise la même session (pas de nouvelle session)
      const countBefore = orch.listSessions().length;
      const ask2 = (await handle({
        id: 5,
        method: 'tools/call',
        params: {
          name: 'brad_ask',
          arguments: { prompt: 'Et le plan B ?', sessionId: sidMatch[1] },
        },
      })) as { result: { content: Array<{ text: string }> } };
      assert.equal(orch.listSessions().length, countBefore);
      assert.ok(ask2.result.content[0].text.includes(sidMatch[1]));

      // prompts/list + prompts/get
      const pList = (await handle({ id: 6, method: 'prompts/list' })) as {
        result: { prompts: Array<{ name: string }> };
      };
      assert.ok(pList.result.prompts.some((p) => p.name === 'brad-challenge'));
      assert.ok(pList.result.prompts.some((p) => p.name === 'brad-review'));

      const pGet = (await handle({
        id: 7,
        method: 'prompts/get',
        params: { name: 'brad-challenge', arguments: { subject: 'Monolithe vs Microservices' } },
      })) as { result: { messages: Array<{ content: { text: string } }> } };
      assert.match(pGet.result.messages[0].content.text, /BradLePiTt/);
      assert.match(pGet.result.messages[0].content.text, /Monolithe vs Microservices/);
    } finally {
      server.close();
      orch.getVaultWatcher().dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('installBradMcpClient écrit bradlepitt-pro dans ~/.claude.json sans écraser les autres clés/serveurs', () => {
    const tmp = makeTempDir('brad-mcp-install-');
    try {
      const fakeClaudeJson = path.join(tmp, '.claude.json');
      fs.writeFileSync(
        fakeClaudeJson,
        JSON.stringify(
          {
            theme: 'dark',
            mcpServers: {
              otherTool: { command: 'npx', args: ['other-mcp'] },
            },
          },
          null,
          2,
        ),
      );
      const paths = resolveBradPaths({
        repoRoot: REPO_ROOT,
        homeDir: tmp,
        preferUserHome: true,
        env: {},
      });

      const res = installBradMcpClient({
        target: 'claude-code',
        mode: 'pro',
        paths,
        configPathOverride: fakeClaudeJson,
      });

      assert.equal(res.written, true);
      assert.equal(res.serverName, 'bradlepitt-pro');

      const saved = JSON.parse(fs.readFileSync(fakeClaudeJson, 'utf8')) as {
        theme: string;
        mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
      };
      assert.equal(saved.theme, 'dark');
      assert.ok(saved.mcpServers.otherTool, 'Les serveurs MCP existants doivent être préservés');
      assert.ok(saved.mcpServers['bradlepitt-pro']);
      assert.deepEqual(saved.mcpServers['bradlepitt-pro'].args.slice(-3), ['mcp-serve', '-m', 'pro']);
      assert.equal(saved.mcpServers['bradlepitt-pro'].env?.BRAD_HOME, paths.bradHome);

      // Mode print ne touche pas au disque
      const printed = installBradMcpClient({
        target: 'print',
        mode: 'perso',
        paths,
      });
      assert.equal(printed.written, false);
      assert.match(printed.snippetJson, /bradlepitt-perso/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
