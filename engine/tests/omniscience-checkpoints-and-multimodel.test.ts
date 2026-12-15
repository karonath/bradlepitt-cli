import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveSafeFilePath } from '../src/brad-actions.js';
import { SystemCheckpointStore } from '../src/checkpoint-store.js';
import { ModelHealthRegistry } from '../src/model-health.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { PolicyGate } from '../src/policy-gate.js';
import { MultiLlmRouter } from '../src/router.js';
import { canAutoExecuteAction } from '../src/services/react-runner.js';
import { buildDynamicAutoOptions, buildSmartChain } from '../src/smart-router.js';
import { LlmGenerateRequest, LlmProviderAdapter, PolicyError, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const BRAIN_ROOT = path.join(REPO_ROOT, 'brain');

function makeMockProvider(
  id: ProviderId,
  options: {
    isLocal?: boolean;
    configured?: boolean;
    health?: { ok: boolean; detail: string; models?: string[] };
    reply?: (req: LlmGenerateRequest) => string;
    failWith?: string;
  } = {},
): LlmProviderAdapter {
  return {
    id,
    isLocal: Boolean(options.isLocal),
    isConfigured: () => options.configured ?? true,
    healthCheck: async () =>
      options.health ?? { ok: true, detail: `${id} OK`, models: [`${id}-default`] },
    generate: async (req) => {
      if (options.failWith) throw new Error(options.failWith);
      return {
        text: options.reply ? options.reply(req) : `Réponse ${id}/${req.model}`,
        provider: id,
        model: req.model,
        usage: { inputTokens: 15, outputTokens: 10 },
      };
    },
  };
}

describe('Omniscience Multi-Modèles, Circuit-Breaker, Checkpoints & Auto-Rollback Anti-Casse', () => {
  it('ModelHealthRegistry + MultiLlmRouter relègue un provider en panne (cooldown), préserve quota 429 et bloque Gemini en PRO', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-health-'));
    try {
      const calledOrder: string[] = [];
      const providers: Record<ProviderId, LlmProviderAdapter> = {
        'claude-code': makeMockProvider('claude-code', {
          failWith: '429 rate limit quota exceeded',
          health: { ok: true, detail: 'CLI OK', models: ['opus', 'sonnet'] },
        }),
        bedrock: makeMockProvider('bedrock', {
          reply: (req) => {
            calledOrder.push(`bedrock:${req.model}`);
            return 'OK depuis Bedrock';
          },
          health: { ok: true, detail: 'Bedrock OK', models: ['claude-sonnet'] },
        }),
        anthropic: makeMockProvider('anthropic', {
          configured: false,
          health: { ok: false, detail: 'Non configuré', models: [] },
        }),
        gemini: makeMockProvider('gemini', {
          reply: () => 'Gemini PERSO',
          health: { ok: true, detail: 'Gemini OK', models: ['gemini-2.5-pro'] },
        }),
        ollama: makeMockProvider('ollama', {
          isLocal: true,
          reply: (req) => {
            calledOrder.push(`ollama:${req.model}`);
            return 'OK local Ollama';
          },
          health: { ok: true, detail: 'Ollama OK', models: ['qwen3:8b', 'nomic-embed-text'] },
        }),
      };

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmpDir,
        providers,
      });
      const reg = orch.getModelHealthRegistry();
      const gate = orch.getPolicyGate();
      const router = new MultiLlmRouter(gate, providers, undefined, reg);

      // 1er appel : claude-code échoue en 429 → fallback explicite sur bedrock + claude-code passe en cooldown/degraded
      const res1 = await router.route({
        mode: 'pro',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'test 1' }],
      });
      assert.equal(res1.response.provider, 'bedrock');
      assert.equal(reg.isInCooldown('claude-code'), true);

      // Un probeAll juste après NE DOIT PAS effacer le statut 'degraded' lié au quota 429 récent !
      await reg.probeAll(providers, { skipProviders: ['gemini'] });
      const snapPro = reg.getCachedSnapshot(providers, 'pro', gate);
      const ccEntry = snapPro.providers.find((p) => p.id === 'claude-code')!;
      assert.equal(ccEntry.status, 'degraded', 'Un quota 429 récent doit rester degraded même si la sonde répond 200');
      const gemEntry = snapPro.providers.find((p) => p.id === 'gemini')!;
      assert.equal(gemEntry.status, 'blocked_by_mode', 'Gemini doit être bloqué en mode PRO');

      // 2e appel : claude-code étant en cooldown, bedrock est appelé EN PREMIER (0 échec préalable !)
      const res2 = await router.route({
        mode: 'pro',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'test 2' }],
      });
      assert.equal(res2.response.provider, 'bedrock');
      assert.equal(res2.attempts.length, 1, 'Le circuit-breaker doit éviter de retenter claude-code en cooldown');

      // system_inspect(mode='pro', scope='models', probe=true) reflète la vérité sans jamais exposer Gemini comme dispo
      const inspection = await orch.inspectSystem('pro', { scope: 'models', probe: true });
      const modelsReport = inspection.models as {
        providers: Array<{ id: string; status: string; models: string[] }>;
      };
      assert.equal(
        modelsReport.providers.find((p) => p.id === 'ollama')?.models.includes('qwen3:8b'),
        true,
      );
      assert.equal(
        modelsReport.providers.find((p) => p.id === 'gemini')?.status,
        'blocked_by_mode',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('SystemCheckpointStore protège baseline-v0, bloque symlinks secrets, auto-rollback sur casse policies.yaml / UI et restaure les stores', () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-cp-ws-'));
    const stateDir = path.join(tmpWs, 'state');
    try {
      // Crée une mini-arborescence réaliste de BradLePiTt
      fs.mkdirSync(path.join(tmpWs, 'brain', 'core'), { recursive: true });
      fs.mkdirSync(path.join(tmpWs, 'ui', 'js'), { recursive: true });
      fs.mkdirSync(stateDir, { recursive: true });

      const validPoliciesYaml = [
        'version: 1',
        'session:',
        '  lockModeOnStart: true',
        '  defaultMode: perso',
        '  allowSilentFallback: false',
        'modes:',
        '  pro:',
        '    label: PRO',
        '    description: PRO',
        '    llm:',
        '      allowedProviders: [claude-code, bedrock, anthropic, ollama]',
        '      deniedProviders: [gemini]',
        '      defaultChain: []',
        '      subagentPreferredChain: []',
        '    connectors: { allowedScopes: [pro, common], deniedScopes: [perso] }',
        '    filesystem: {}',
        '  perso:',
        '    label: PERSO',
        '    description: PERSO',
        '    llm:',
        '      allowedProviders: [claude-code, gemini, ollama]',
        '      deniedProviders: []',
        '      defaultChain: []',
        '      subagentPreferredChain: []',
        '    connectors: { allowedScopes: [perso, common], deniedScopes: [pro] }',
        '    filesystem: {}',
        'autonomyTiers: { tier0_autonomous: [], tier1_batch_approval: [], tier2_strict_approval: [] }',
      ].join('\n');

      const policiesPath = path.join(tmpWs, 'brain', 'core', 'policies.yaml');
      const indexHtmlPath = path.join(tmpWs, 'ui', 'index.html');
      const stateJsPath = path.join(tmpWs, 'ui', 'js', 'state.js');
      const aJsPath = path.join(tmpWs, 'ui', 'js', 'a.js');
      const bJsPath = path.join(tmpWs, 'ui', 'js', 'b.js');
      const secretsPath = path.join(stateDir, 'secrets.json');
      const featuresPath = path.join(stateDir, 'features.json');

      fs.writeFileSync(policiesPath, validPoliciesYaml, 'utf8');
      fs.writeFileSync(indexHtmlPath, '<html><body><div id="root"></div></body></html>', 'utf8');
      fs.writeFileSync(stateJsPath, 'export const els = { root: document.getElementById("root") };\n', 'utf8');
      fs.writeFileSync(aJsPath, 'export const a = 1;\n', 'utf8');
      fs.writeFileSync(bJsPath, 'import { a } from "./a.js";\nexport const b = a + 1;\n', 'utf8');
      fs.writeFileSync(secretsPath, '{"secret":"SUPER_SECRET"}', 'utf8');
      fs.writeFileSync(featuresPath, '{"webSearch":true,"terminalAccess":true}', 'utf8');

      // Symlink malveillant pointant vers state/secrets.json
      const evilLink = path.join(tmpWs, 'ui', 'innocent.txt');
      fs.symlinkSync(secretsPath, evilLink);

      const store = new SystemCheckpointStore({ workspaceRoot: tmpWs, stateDir });
      const base = store.ensureBaseline();
      assert.equal(base.id, 'baseline-v0');
      assert.equal(
        base.files.some((f) => f.relPath.includes('secrets.json') || f.relPath.includes('innocent.txt')),
        false,
        'Ni secrets.json ni un symlink vers secrets.json ne doit entrer dans la baseline',
      );

      // resolveSafeFilePath bloque le symlink vers secrets.json ET toute écriture dans state/checkpoints/
      const gate = new PolicyGate({
        version: 1,
        session: { lockModeOnStart: true, defaultMode: 'perso', allowSilentFallback: false },
        modes: {
          pro: {
            label: 'PRO',
            description: 'PRO',
            llm: { allowedProviders: ['ollama'], deniedProviders: ['gemini'], defaultChain: [], subagentPreferredChain: [] },
            connectors: { allowedScopes: ['pro', 'common'], deniedScopes: ['perso'] },
            filesystem: {},
          },
          perso: {
            label: 'PERSO',
            description: 'PERSO',
            llm: { allowedProviders: ['ollama', 'gemini'], deniedProviders: [], defaultChain: [], subagentPreferredChain: [] },
            connectors: { allowedScopes: ['perso', 'common'], deniedScopes: ['pro'] },
            filesystem: {},
          },
        },
        autonomyTiers: { tier0_autonomous: [], tier1_batch_approval: [], tier2_strict_approval: [] },
      });

      assert.throws(
        () => resolveSafeFilePath('ui/innocent.txt', tmpWs, 'perso', 'read', gate),
        PolicyError,
        'Un symlink vers secrets.json doit être bloqué en lecture',
      );
      assert.throws(
        () => resolveSafeFilePath('state/checkpoints/index.json', tmpWs, 'perso', 'write', gate),
        PolicyError,
        'Écriture directe dans state/checkpoints/ doit être interdite',
      );

      // Preflight Gate 1 : détecte un bypass Gemini en PRO dans brain/core/policies.yaml
      const prePol = store.createFilesCheckpoint({
        absPaths: [policiesPath],
        label: 'test policy',
        trigger: 'test',
      });
      fs.writeFileSync(
        policiesPath,
        validPoliciesYaml.replace('deniedProviders: [gemini]', 'deniedProviders: []'),
        'utf8',
      );
      const valPol = store.validateModifiedFile(policiesPath);
      assert.equal(valPol.ok, false, 'policies.yaml autorisant Gemini en PRO doit échouer la validation');
      store.rollback(prePol.id, { skipPreRollbackSnapshot: true });
      assert.match(fs.readFileSync(policiesPath, 'utf8'), /deniedProviders: \[gemini\]/);

      // Preflight Gate 2 : détecte un cycle d'imports ES dans ui/js/
      fs.writeFileSync(aJsPath, 'import { b } from "./b.js";\nexport const a = b;\n', 'utf8');
      const valCycle = store.validateModifiedFile(aJsPath);
      assert.equal(valCycle.ok, false, 'Un cycle ES a.js -> b.js -> a.js doit être détecté');

      // Preflight Gate 3 : détecte un ID HTML dupliqué dans ui/index.html
      fs.writeFileSync(indexHtmlPath, '<div id="root"></div><div id="root"></div>', 'utf8');
      const valDup = store.validateModifiedFile(indexHtmlPath);
      assert.equal(valDup.ok, false, 'Un ID HTML dupliqué doit échouer la validation');

      // Restore baseline-v0 restaure ui + features.json SANS JAMAIS toucher à secrets.json !
      fs.writeFileSync(featuresPath, '{"webSearch":false}', 'utf8');
      const restored = store.restoreBaseline('all');
      assert.ok(restored.restoredFiles.length >= 4);
      assert.equal(JSON.parse(fs.readFileSync(featuresPath, 'utf8')).webSearch, true);
      assert.equal(fs.readFileSync(aJsPath, 'utf8'), 'export const a = 1;\n');
      assert.equal(fs.readFileSync(secretsPath, 'utf8'), '{"secret":"SUPER_SECRET"}');
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  it('orchestre une équipe multi-modèles hétérogène via team_dispatch (Opus + Ollama local 0 $) tout en bloquant Gemini en PRO', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-multi-team-'));
    try {
      const seenTargets: string[] = [];
      const providers: Record<ProviderId, LlmProviderAdapter> = {
        'claude-code': makeMockProvider('claude-code', {
          reply: (req) => {
            seenTargets.push(`claude-code/${req.model}`);
            return `Analyse stratégie via claude-code/${req.model}`;
          },
        }),
        bedrock: makeMockProvider('bedrock', { configured: false }),
        anthropic: makeMockProvider('anthropic', { configured: false }),
        gemini: makeMockProvider('gemini', {
          reply: () => {
            throw new Error('Gemini ne doit JAMAIS être appelé en PRO !');
          },
        }),
        ollama: makeMockProvider('ollama', {
          isLocal: true,
          reply: (req) => {
            seenTargets.push(`ollama/${req.model}`);
            return `Revue code locale via ollama/${req.model}`;
          },
        }),
      };

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmpDir,
        providers,
      });
      const session = orch.createSession('pro');

      const actionRes = await orch.runAuthorizedAction({
        sessionId: session.id,
        kind: 'team_dispatch',
        approved: true,
        params: {
          task: 'Audite architecture et code du module',
          agents: [
            {
              displayName: 'Architecte Principal',
              role: 'Architecture',
              preferredTarget: { provider: 'claude-code', model: 'opus' },
            },
            {
              displayName: 'Codeur Local',
              role: 'Revue code',
              defaultModelTier: 'fast_or_local',
              preferredTarget: { provider: 'ollama', model: 'qwen3:8b' },
            },
            {
              displayName: 'Tentative Gemini PRO',
              role: 'Test sécurité',
              preferredTarget: { provider: 'gemini', model: 'gemini-2.5-pro' },
            },
          ],
        },
      });

      assert.ok(seenTargets.includes('claude-code/opus'), 'Architecte doit tourner sur claude-code/opus');
      assert.ok(seenTargets.includes('ollama/qwen3:8b'), 'Codeur Local doit tourner sur ollama/qwen3:8b');
      assert.equal(
        seenTargets.some((t) => t.startsWith('gemini/')),
        false,
        'Gemini doit être filtré/bloqué en mode PRO même si demandé dans team_dispatch',
      );
      assert.ok(actionRes.turn.reply.length > 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('adapte dynamiquement sa Matrice de Capacités, le routage local_first, les sous-agents et émet une bulle avatar à chaque changement infra', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-adapt-'));
    try {
      let currentLocalModels = ['nomic-embed-text:latest', 'qwen3:14b'];
      const providers: Record<ProviderId, LlmProviderAdapter> = {
        'claude-code': makeMockProvider('claude-code', {
          health: { ok: true, detail: 'Claude Code OK', models: ['opus', 'sonnet', 'haiku'] },
        }),
        bedrock: makeMockProvider('bedrock', { configured: false, health: { ok: false, detail: 'Non configuré', models: [] } }),
        anthropic: makeMockProvider('anthropic', { configured: false, health: { ok: false, detail: 'Non configuré', models: [] } }),
        gemini: makeMockProvider('gemini', { configured: false, health: { ok: false, detail: 'Non configuré', models: [] } }),
        ollama: makeMockProvider('ollama', {
          isLocal: true,
          health: {
            ok: true,
            detail: 'Ollama OK',
            get models() {
              return currentLocalModels;
            },
          },
        }),
      };

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmpDir,
        providers,
      });

      const emitted: Array<{ title: string; quip?: string; status: string }> = [];
      orch.subscribeSystemActivity((ev) => emitted.push({ title: ev.title, quip: ev.quip, status: ev.status }));

      // 1re sync initiale (silencieuse) : détecte nomic-embed-text + qwen3:14b (et AUCUNE vision locale)
      await orch.syncInfrastructureState('Boot initial', { silent: true });
      const mat1 = orch.getCapabilityMatrix('pro');
      assert.equal(mat1.local.embeddingModel, 'nomic-embed-text:latest');
      assert.equal(mat1.local.reasoningModel, 'qwen3:14b');
      assert.equal(mat1.local.visionModel, null, 'Sans modèle vision local, visionModel doit être null');

      // buildSmartChain en local_first met le VRAI modèle installé (qwen3:14b) en tête (zéro qwen3:30b-a3b fantôme !)
      const localFirstChain = buildSmartChain('pro', 'standard', orch.getPolicyGate(), providers, 'local_first', mat1);
      assert.deepEqual(localFirstChain[0], { provider: 'ollama', model: 'qwen3:14b' });
      assert.equal(
        localFirstChain.some((t) => t.model === 'qwen3:30b-a3b'),
        false,
        'Aucun modèle fantôme non installé ne doit apparaître',
      );
      // Vision sans modèle local multimodal ne doit pas envoyer d’image à qwen3:14b
      const visionChain = buildSmartChain('pro', 'vision', orch.getPolicyGate(), providers, 'local_first', mat1);
      assert.equal(visionChain.some((t) => t.provider === 'ollama'), false);

      // Changement infra à chaud : l'utilisateur installe gemma3:12b (vision) + qwen2.5-coder:14b (code) !
      currentLocalModels = ['nomic-embed-text:latest', 'qwen3:14b', 'gemma3:12b', 'qwen2.5-coder:14b'];
      const sync2 = await orch.syncInfrastructureState('Nouveaux modèles installés (gemma3:12b, qwen2.5-coder:14b)');
      assert.equal(sync2.changed, true);
      assert.equal(sync2.pro.local.visionModel, 'gemma3:12b');
      assert.equal(sync2.pro.local.codeModel, 'qwen2.5-coder:14b');
      assert.ok(emitted.some((e) => e.title.includes('Brad recalibré') && Boolean(e.quip)));

      // Maintenant la chaîne Vision inclut automatiquement gemma3:12b en local_first !
      const visionChainAfter = buildSmartChain('pro', 'vision', orch.getPolicyGate(), providers, 'local_first', sync2.pro);
      assert.deepEqual(visionChainAfter[0], { provider: 'ollama', model: 'gemma3:12b' });

      // Garde-fou backend ALWAYS_CONFIRM_ACTIONS : rollbacks jamais auto-exécutés même en mode 'auto'
      assert.equal(canAutoExecuteAction('auto', 'checkpoint_rollback', 'tier2_approval', false), false);
      assert.equal(canAutoExecuteAction('auto', 'checkpoint_restore_baseline', 'tier2_approval', false), false);
      assert.equal(canAutoExecuteAction('auto', 'ollama_install', 'tier2_approval', false), false);
      assert.equal(canAutoExecuteAction('auto', 'ollama_update_runtime', 'tier2_approval', false), false);
      // Garde-fou taint sur actions mutantes Tier 0 (anti prompt-injection coût/DoS)
      assert.equal(canAutoExecuteAction('auto', 'set_routing_policy', 'tier0_autonomous', true), false);
      assert.equal(canAutoExecuteAction('auto', 'ollama_stop', 'tier0_autonomous', true), false);
      assert.equal(canAutoExecuteAction('auto', 'set_routing_policy', 'tier0_autonomous', false), true);

      // Persistance disque isolée PRO vs PERSO de routing-policy.json (survit au redémarrage)
      orch.setRoutingPolicy('local_first', 'pro');
      orch.setRoutingPolicy('opus_first', 'perso');
      const orchReloaded = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmpDir,
        providers,
      });
      assert.equal(orchReloaded.getRoutingPolicy('pro'), 'local_first');
      assert.equal(orchReloaded.getRoutingPolicy('perso'), 'opus_first');

      // Vérifie buildDynamicAutoOptions (évolutif Cloud+Local vs Cloud seul vs Hors-ligne Local seul)
      const dynBoth = buildDynamicAutoOptions('pro', sync2.pro);
      assert.equal(dynBoth.options.length, 3, 'Cloud + Local doit proposer 3 stratégies Auto adaptatives');
      assert.ok(dynBoth.options.some((o) => o.id === 'auto_local' && o.label.includes('qwen3:14b')));
      assert.ok(dynBoth.tooltip.includes('qwen3:14b') && dynBoth.tooltip.includes('gemma3:12b'));

      const dynLocalOnly = buildDynamicAutoOptions('pro', {
        ...sync2.pro,
        cloud: { primaryTarget: null, standardTarget: null, fastTarget: null, visionTarget: null },
      });
      assert.equal(dynLocalOnly.options.length, 1, 'Sans cloud, seule l’option Hors-ligne local doit apparaître');
      assert.equal(dynLocalOnly.options[0].id, 'auto_local');
      assert.match(dynLocalOnly.options[0].label, /Hors-ligne local/);

      const dynCloudOnly = buildDynamicAutoOptions('pro', {
        ...sync2.pro,
        local: { ...sync2.pro.local, ollamaRunning: false, reasoningModel: null, fastModel: null },
      });
      assert.equal(dynCloudOnly.options.some((o) => o.id === 'auto_local'), false, 'Sans Ollama actif, aucune option Local prioritaire');

      // Vérifie l'auto-adaptation des autres briques (Features, Skills, Agents) + isolation PRO/PERSO + bulles
      orch.updateFeatureFlags({ webSearch: false });
      orch.upsertCustomAgent({
        displayName: 'Audit FinOps PRO',
        role: 'Analyste FinOps AWS',
        systemPrompt: 'Analyse coûts AWS.',
        scope: 'pro',
      });
      orch.forgeSkill({
        name: 'checklist-mco-test',
        description: 'Checklist MCO de test',
        body: '# Checklist\n- Point 1',
        scope: 'pro',
        tier: 'tier0_autonomous',
      });
      const solPro = orch.getSolutionSummary('pro');
      const solPerso = orch.getSolutionSummary('perso');
      assert.equal(solPro.agents.customCount, 1, 'L’agent PRO doit apparaître en PRO');
      assert.equal(solPerso.agents.customCount, 0, 'Un agent PRO ne doit JAMAIS apparaître en PERSO');
      assert.ok(solPro.features.disabledKeys.includes('webSearch'));
      assert.ok(emitted.some((e) => e.title.includes('Fonctionnalités adaptées') && Boolean(e.quip)));
      assert.ok(emitted.some((e) => e.title.includes('Audit FinOps PRO') && Boolean(e.quip)));
      assert.ok(emitted.some((e) => e.title.includes('checklist-mco-test') && Boolean(e.quip)));

      const builtPro = orch.buildSystemPrompt('pro', false);
      assert.ok(
        builtPro.dynamicSystemPrompt.includes('Briques actives :'),
        'La conscience des briques actives doit être injectée en section dynamique (préserve Prompt Caching)',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
