import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { ShadowWorkspaceStore } from '../src/shadow-workspace.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  ProviderId,
} from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeCapturingProviders(
  capturedSystems: string[],
): Record<ProviderId, LlmProviderAdapter> {
  const mockClaude: LlmProviderAdapter = {
    id: 'anthropic',
    isLocal: false,
    isConfigured: () => true,
    async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      capturedSystems.push(req.systemPrompt);
      return {
        text: 'OK vu.<brad_meta>{"next_steps":[]}</brad_meta>',
        provider: 'anthropic',
        model: req.model,
        usage: { inputTokens: 80, outputTokens: 20 },
      };
    },
  };
  return {
    'claude-code': { ...mockClaude, id: 'claude-code', isConfigured: () => false },
    anthropic: mockClaude,
    bedrock: { ...mockClaude, id: 'bedrock', isConfigured: () => false },
    gemini: { ...mockClaude, id: 'gemini', isConfigured: () => false },
    ollama: { ...mockClaude, id: 'ollama', isLocal: true, isConfigured: () => false },
  };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Chantier 3: ideContext PRO injecté en section dynamique + fichiers sensibles filtrés', async () => {
  const stateDir = makeTempDir('brad-ide-state-');
  const wsDir = makeTempDir('brad-ws-pro-');
  const capturedSystems: string[] = [];

  const orch = new BradOrchestrator({
    brainRoot: BRAIN_ROOT,
    stateDir,
    providers: makeCapturingProviders(capturedSystems),
    filesystemZones: {
      genericRepoRoot: path.join(stateDir, 'repo'),
      proRoots: [wsDir],
      persoRoots: [],
    },
  });

  // 1. Prompt caching préservé : le préfixe statique reste identique avec ou sans ideContext
  const baseSys = orch.buildSystemPrompt('pro', false, [], {});
  const withIdeSys = orch.buildSystemPrompt('pro', false, [], {
    ideContext: {
      workspaceRoot: wsDir,
      workspaceName: 'demo-app',
      activeFile: path.join(wsDir, 'src/app.ts'),
      relPath: 'src/app.ts',
      languageId: 'typescript',
      selectionRange: 'L10-L20',
      diagnostics: [
        { file: 'src/app.ts', line: 14, severity: 'error', message: 'Cannot find name foo', source: 'ts' },
      ],
      totalWorkspaceErrors: 1,
    },
  });
  assert.equal(baseSys.staticSystemPrompt, withIdeSys.staticSystemPrompt);
  assert.ok(withIdeSys.dynamicSystemPrompt.includes('Contexte IDE en direct'));
  assert.ok(withIdeSys.dynamicSystemPrompt.includes('src/app.ts'));
  assert.ok(withIdeSys.dynamicSystemPrompt.includes('Cannot find name foo'));

  // 2. Fichier sensible (.env) bloqué dans chat() même en PRO
  const sess = orch.createSession('pro');
  await orch.chat({
    sessionId: sess.id,
    message: 'Aide moi',
    preferredTarget: { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
    ideContext: {
      workspaceRoot: wsDir,
      workspaceName: 'demo-app',
      activeFile: path.join(wsDir, '.env.local'),
      relPath: '.env.local',
      selectionPreview: 'SUPER_SECRET=12345',
      diagnostics: [
        { file: '.env.local', line: 1, severity: 'error', message: 'leak', source: 'lint' },
        { file: 'src/ok.ts', line: 4, severity: 'error', message: 'Type mismatch', source: 'ts' },
      ],
      totalWorkspaceErrors: 1,
    },
  });

  const lastSys = capturedSystems[capturedSystems.length - 1] ?? '';
  assert.ok(!lastSys.includes('SUPER_SECRET=12345'), '.env preview ne doit jamais fuiter');
  assert.ok(!lastSys.includes('.env.local'), '.env ne doit jamais apparaître dans le prompt');
  assert.ok(lastSys.includes('Type mismatch'), 'Les diagnostics non sensibles doivent être conservés');
});

test('Chantier 3: étanchéité PRO/PERSO bloque un workspace PRO dans ideContext en mode PERSO', async () => {
  const stateDir = makeTempDir('brad-ide-iso-');
  const proDir = makeTempDir('brad-pro-zone-');
  const persoDir = makeTempDir('brad-perso-zone-');
  const capturedSystems: string[] = [];

  const orch = new BradOrchestrator({
    brainRoot: BRAIN_ROOT,
    stateDir,
    providers: makeCapturingProviders(capturedSystems),
    filesystemZones: {
      genericRepoRoot: path.join(stateDir, 'repo'),
      proRoots: [proDir],
      persoRoots: [persoDir],
    },
  });

  const sessPerso = orch.createSession('perso');
  await orch.chat({
    sessionId: sessPerso.id,
    message: 'Bonjour perso',
    preferredTarget: { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
    ideContext: {
      workspaceRoot: proDir,
      workspaceName: 'client-confidentiel',
      activeFile: path.join(proDir, 'secret-client.ts'),
      relPath: 'secret-client.ts',
      selectionPreview: 'const clientSecret = "ACME_CONFIDENTIAL";',
      diagnostics: [
        { file: 'secret-client.ts', line: 1, severity: 'error', message: 'PRO error' },
      ],
      totalWorkspaceErrors: 1,
    },
  });

  const lastSys = capturedSystems[capturedSystems.length - 1] ?? '';
  assert.ok(!lastSys.includes('ACME_CONFIDENTIAL'), 'Zéro fuite PRO dans session PERSO');
  assert.ok(!lastSys.includes('client-confidentiel'), 'Nom workspace PRO bloqué en PERSO');
  assert.ok(!lastSys.includes('PRO error'), 'Diagnostics PRO bloqués en PERSO');
});

test('Chantier 3: ShadowWorkspaceSession.readFileComparison fournit original vs proposed pour vscode.diff', () => {
  const stateDir = makeTempDir('brad-shadow-state-');
  const srcWs = makeTempDir('brad-shadow-diff-');
  fs.writeFileSync(path.join(srcWs, 'index.ts'), 'export const v = 1;\n', 'utf8');

  const store = new ShadowWorkspaceStore(stateDir);
  const shadow = store.create('run_ide_diff_1', srcWs);
  shadow.editFile('index.ts', 'export const v = 1;', 'export const v = 2;');
  shadow.writeFile('new-helper.ts', 'export const ok = true;\n');

  const cmpMod = shadow.readFileComparison('index.ts');
  assert.equal(cmpMod.kind, 'modified');
  assert.equal(cmpMod.originalContent, 'export const v = 1;\n');
  assert.equal(cmpMod.proposedContent, 'export const v = 2;\n');

  const cmpNew = shadow.readFileComparison('new-helper.ts');
  assert.equal(cmpNew.kind, 'added');
  assert.equal(cmpNew.originalContent, '');
  assert.equal(cmpNew.proposedContent, 'export const ok = true;\n');

  assert.throws(() => shadow.readFileComparison('../escape.ts'), /Évasion/);
  assert.throws(() => shadow.readFileComparison('.env'), /protégé/);
  shadow.discard();
});
