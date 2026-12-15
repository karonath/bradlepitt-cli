import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  discoverAwsProfiles,
  discoverClaudeCodeCli,
  discoverOllamaModels,
  findClaudeCodeInIdeExtensions,
  pickBestLocalModel,
} from '../src/auto-discovery.js';
import { BedrockAdapter } from '../src/providers/bedrock.js';
import { ClaudeCodeAdapter } from '../src/providers/claude-code.js';
import { OllamaAdapter } from '../src/providers/ollama.js';

describe('Auto-découverte zéro-clic (AWS Bedrock & Ollama)', () => {
  it('détecte automatiquement les profils et régions ~/.aws sans jamais exposer de secret', () => {
    const tmpAws = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-aws-'));
    try {
      fs.writeFileSync(
        path.join(tmpAws, 'config'),
        [
          '[default]',
          'region = eu-west-3',
          '',
          '[profile prod-sso]',
          'region = eu-central-1',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(tmpAws, 'credentials'),
        [
          '[default]',
          'aws_access_key_id = AKIAFAKE',
          'aws_secret_access_key = SUPER_SECRET_MUST_NEVER_BE_READ',
        ].join('\n'),
      );

      const res = discoverAwsProfiles(tmpAws);
      assert.equal(res.detected, true);
      assert.equal(res.profiles.length, 2);
      assert.equal(res.activeProfile, 'default');
      assert.equal(res.region, 'eu-west-3');
      assert.equal(
        JSON.stringify(res).includes('SUPER_SECRET_MUST_NEVER_BE_READ'),
        false,
      );

      // BedrockAdapter s'auto-configure sans aucun clic utilisateur
      const adapter = new BedrockAdapter({ awsDir: tmpAws });
      assert.equal(adapter.isConfigured(), true);
    } finally {
      fs.rmSync(tmpAws, { recursive: true, force: true });
    }
  });

  it('auto-sélectionne le meilleur modèle Qwen/Gemma installé dans Ollama', async () => {
    assert.equal(
      pickBestLocalModel(['llama3:8b', 'gemma3:12b', 'qwen3:14b']),
      'qwen3:14b',
    );
    assert.equal(
      pickBestLocalModel(['mistral:7b', 'gemma3:12b']),
      'gemma3:12b',
    );

    let receivedModel = '';
    const mockOllama = http.createServer(async (req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({ models: [{ name: 'gemma3:12b' }, { name: 'qwen3:14b' }] }),
        );
      }
      if (req.url === '/api/chat' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model: string;
        };
        receivedModel = body.model;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            model: body.model,
            message: { content: 'OK depuis Qwen3 local' },
            prompt_eval_count: 50,
            eval_count: 15,
          }),
        );
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
    const addr = mockOllama.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}`;

    try {
      const disc = await discoverOllamaModels(url);
      assert.equal(disc.reachable, true);
      assert.equal(disc.bestModel, 'qwen3:14b');

      // Même si la policy demandait qwen3:30b-a3b (non installé), OllamaAdapter bascule sur qwen3:14b présent !
      const adapter = new OllamaAdapter({ baseUrl: url });
      const out = await adapter.generate({
        model: 'qwen3:30b-a3b',
        systemPrompt: 'Test',
        messages: [{ role: 'user', content: 'Salut' }],
      });
      assert.equal(receivedModel, 'qwen3:14b');
      assert.equal(out.model, 'qwen3:14b');
    } finally {
      await new Promise<void>((resolve) => mockOllama.close(() => resolve()));
    }
  });

  it('auto-détecte et invoque un binaire Claude Code CLI officiel (mode -p --output-format json)', async () => {
    const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-claude-cli-'));
    const fakeClaude = path.join(tmpBinDir, 'claude');
    try {
      fs.writeFileSync(
        fakeClaude,
        `#!/bin/sh\nprintf '{"result":"Réponse officielle Claude Code CLI","usage":{"input_tokens":42,"output_tokens":18}}'\n`,
        { mode: 0o755 },
      );

      const disc = discoverClaudeCodeCli([fakeClaude]);
      assert.equal(disc.detected, true);
      assert.equal(disc.binaryPath, fakeClaude);

      const adapter = new ClaudeCodeAdapter({ binaryPath: fakeClaude });
      assert.equal(adapter.isConfigured(), true);
      const out = await adapter.generate({
        model: 'sonnet',
        systemPrompt: 'Tu es BradLePiTt.',
        messages: [{ role: 'user', content: 'Test zéro-clic' }],
      });
      assert.equal(out.provider, 'claude-code');
      assert.equal(out.text, 'Réponse officielle Claude Code CLI');
      assert.equal(out.usage.inputTokens, 42);
    } finally {
      fs.rmSync(tmpBinDir, { recursive: true, force: true });
    }
  });

  it('auto-détecte le binaire officiel Claude Code embarqué dans une extension IDE (~/.vscode/extensions)', () => {
    const tmpExtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-ide-ext-'));
    try {
      const olderDir = path.join(
        tmpExtRoot,
        'anthropic.claude-code-2.1.100-darwin-arm64',
        'resources',
        'native-binary',
      );
      const newerDir = path.join(
        tmpExtRoot,
        'anthropic.claude-code-2.1.330-darwin-arm64',
        'resources',
        'native-binary',
      );
      fs.mkdirSync(olderDir, { recursive: true });
      fs.mkdirSync(newerDir, { recursive: true });
      fs.writeFileSync(path.join(olderDir, 'claude'), '#!/bin/sh\necho old\n', { mode: 0o755 });
      fs.writeFileSync(path.join(newerDir, 'claude'), '#!/bin/sh\necho new\n', { mode: 0o755 });

      const found = findClaudeCodeInIdeExtensions([tmpExtRoot]);
      assert.equal(found, path.join(newerDir, 'claude'));
    } finally {
      fs.rmSync(tmpExtRoot, { recursive: true, force: true });
    }
  });
});
