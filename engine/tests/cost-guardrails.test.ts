import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { ClaudeCodeAdapter } from '../src/providers/claude-code.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  ProviderId,
} from '../src/types.js';
import { BudgetSoftStopError } from '../src/usage-tracker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

describe('Étape 1 — Garde-fous Conso, Soft-Stop & Auto-dégonflage pièces jointes', () => {
  it('passe les vrais flags officiels Claude Code (--no-chrome, --effort) sans faux --max-budget-usd', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-cli-flags-'));
    const fakeCli = path.join(tmp, 'claude');
    fs.writeFileSync(
      fakeCli,
      `#!/bin/sh
cat > /dev/null
printf '{"result":"OK %s","usage":{"input_tokens":10,"output_tokens":5},"total_cost_usd":0.0001}' "$*"
`,
      { mode: 0o755 },
    );

    const adapter = new ClaudeCodeAdapter({ binaryPath: fakeCli });
    const res = await adapter.generate({
      model: 'haiku',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Salut' }],
      effort: 'low',
    });

    assert.match(res.text, /--no-chrome/);
    assert.match(res.text, /--effort low/);
    assert.match(res.text, /--strict-mcp-config/);
    assert.match(res.text, /--disable-slash-commands/);
    assert.match(res.text, /--no-session-persistence/);
    assert.ok(!res.text.includes('--max-turns'), 'Ne doit pas passer de flag non supporté');
    assert.ok(!res.text.includes('--max-budget-usd'), 'Ne doit pas injecter un faux budget $0.25 dans Claude Code');
  });

  it('route une question offre commerciale / équipe d’agents sur Opus, injecte les capacités réelles et propose PRO en session PERSO', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-opus-offer-'));
    const captured: LlmGenerateRequest[] = [];
    const mockClaude: LlmProviderAdapter = {
      id: 'claude-code',
      isLocal: false,
      isConfigured: () => true,
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        captured.push(req);
        return {
          text: 'Analyse stratégique en Opus.',
          model: req.model,
          provider: 'claude-code',
          usage: { inputTokens: 500, outputTokens: 120 },
        };
      },
    };
    const providers: Record<ProviderId, LlmProviderAdapter> = {
      'claude-code': mockClaude,
      anthropic: { ...mockClaude, id: 'anthropic', isConfigured: () => false },
      bedrock: { ...mockClaude, id: 'bedrock', isConfigured: () => false },
      gemini: { ...mockClaude, id: 'gemini', isConfigured: () => false },
      ollama: { ...mockClaude, id: 'ollama', isLocal: true, isConfigured: () => false },
    };

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmp,
      providers,
    });
    const persoSess = orch.createSession('perso');
    const res = await orch.chat({
      sessionId: persoSess.id,
      message: 'Est-ce pertinent de mobiliser une équipe d’agents pour une offre commerciale ?',
    });

    assert.equal(res.model, 'opus', 'Doit router sur Opus pour un sujet offre/équipe d’agents');
    assert.match(
      captured[0].systemPrompt,
      /Équipe d’agents multi-rôles OPÉRATIONNELLE/,
      'Brad doit savoir factuellement que son équipe d’agents existe',
    );
    assert.equal(
      res.coachAdvice?.kind,
      'new_session_mode',
      'Doit proposer en 1 clic d’ouvrir une session PRO pour une offre commerciale en session PERSO',
    );
  });

  it('applique maxTokens filet de sécurité par degré et auto-dégonfle les gros documents après le tour 1', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-deflate-'));
    const captured: LlmGenerateRequest[] = [];

    const mockClaude: LlmProviderAdapter = {
      id: 'claude-code',
      isLocal: false,
      isConfigured: () => true,
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        captured.push(req);
        return {
          text: 'Document analysé.',
          model: req.model,
          provider: 'claude-code',
          usage: { inputTokens: 800, outputTokens: 100 },
        };
      },
    };

    const providers: Record<ProviderId, LlmProviderAdapter> = {
      'claude-code': mockClaude,
      anthropic: { ...mockClaude, id: 'anthropic', isConfigured: () => false },
      bedrock: { ...mockClaude, id: 'bedrock', isConfigured: () => false },
      gemini: { ...mockClaude, id: 'gemini', isConfigured: () => false },
      ollama: { ...mockClaude, id: 'ollama', isLocal: true, isConfigured: () => true },
    };

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmp,
      providers,
    });
    const sess = orch.createSession('pro');

    const bigText = 'Clause contractuelle importante section A. '.repeat(200); // ~8 600 car.
    const turn1 = await orch.chat({
      sessionId: sess.id,
      message: 'Analyse ce contrat',
      depth: 'express',
      attachments: [
        {
          kind: 'file',
          name: 'contrat.txt',
          textContent: bigText,
        },
      ],
    });

    // 1. maxTokens filet de sécurité = 900 en Express
    assert.equal(captured[0].maxTokens, 900);
    // 2. Tour 1 reçoit le document complet
    assert.ok(captured[0].messages[0].content.length > 6000);
    assert.equal(turn1.attachmentsAutoDeflated, true);

    // 3. Tour 2 en Équilibré (maxTokens = 2200) reçoit la version auto-dégonflée -> grosse économie !
    await orch.chat({
      sessionId: sess.id,
      message: 'Et quels sont les risques ?',
      depth: 'balanced',
    });
    assert.equal(captured[1].maxTokens, 2200);
    assert.ok(
      captured[1].messages[0].content.length < 1800,
      'Le tour 2 doit recevoir le mémo auto-dégonflé au lieu des 8 600 caractères bruts',
    );
  });

  it('déclenche Soft-Stop à 100 % sur appel payant, autorise bypassBudgetStop et n’arrête jamais Ollama local 0 $', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-softstop-'));
    const mockPaid: LlmProviderAdapter = {
      id: 'claude-code',
      isLocal: false,
      isConfigured: () => true,
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        return {
          text: 'OK payant',
          model: req.model,
          provider: 'claude-code',
          usage: { inputTokens: 600, outputTokens: 500 },
        };
      },
    };
    const mockOllama: LlmProviderAdapter = {
      id: 'ollama',
      isLocal: true,
      isConfigured: () => true,
      async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
        return {
          text: 'OK local gratuit',
          model: req.model,
          provider: 'ollama',
          usage: { inputTokens: 200, outputTokens: 50 },
        };
      },
    };

    const providers: Record<ProviderId, LlmProviderAdapter> = {
      'claude-code': mockPaid,
      anthropic: { ...mockPaid, id: 'anthropic', isConfigured: () => false },
      bedrock: { ...mockPaid, id: 'bedrock', isConfigured: () => false },
      gemini: { ...mockPaid, id: 'gemini', isConfigured: () => false },
      ollama: mockOllama,
    };

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmp,
      providers,
    });
    orch.getUsageTracker().updateBudget({
      dailyTokenLimit: 1000,
      softStopEnabled: true,
    });

    const sess = orch.createSession('pro');
    // Premier appel consomme 1 100 tokens -> atteint 100 % du plafond journalier
    await orch.chat({ sessionId: sess.id, message: 'Tour 1' });

    // Deuxième appel payant -> Soft-Stop déclenché !
    await assert.rejects(
      () => orch.chat({ sessionId: sess.id, message: 'Tour 2 bloqué' }),
      (err: unknown) => err instanceof BudgetSoftStopError && err.code === 'BUDGET_SOFT_STOP',
    );

    // Équipe multi-agents également protégée par Soft-Stop !
    await assert.rejects(
      () =>
        orch.dispatchTeam({
          sessionId: sess.id,
          task: 'Audit multi-angles',
          archetypeIds: ['scout', 'red-team'],
        }),
      (err: unknown) => err instanceof BudgetSoftStopError && err.code === 'BUDGET_SOFT_STOP',
    );

    // Bascule sur Ollama local (0 $) -> passe SANS blocage !
    const localRes = await orch.chat({
      sessionId: sess.id,
      message: 'Tour 2 local',
      preferredTarget: { provider: 'ollama', model: 'qwen3:30b-a3b' },
    });
    assert.equal(localRes.provider, 'ollama');
    assert.equal(localRes.reply, 'OK local gratuit');

    // Forçage souverain bypassBudgetStop: true -> passe !
    const forcedRes = await orch.chat({
      sessionId: sess.id,
      message: 'Tour 3 forcé',
      bypassBudgetStop: true,
    });
    assert.equal(forcedRes.reply, 'OK payant');
  });
});
