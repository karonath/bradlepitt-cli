import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import {
  buildHardwareAdaptedCatalog,
  detectHardwareProfile,
  isNewerSemver,
  parseOllamaSearchHtml,
} from '../src/ollama-manager.js';
import { LlmGenerateRequest, LlmProviderAdapter, PolicyError, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeProviders(
  claudeHandler: (req: LlmGenerateRequest, callIndex: number) => string,
  geminiCounter?: { calls: number },
): Record<ProviderId, LlmProviderAdapter> {
  let claudeCalls = 0;
  const disabled = (id: ProviderId, isLocal = false): LlmProviderAdapter => ({
    id,
    isLocal,
    isConfigured: () => false,
    async generate() {
      throw new Error(`Provider ${id} non configuré`);
    },
  });

  const claude: LlmProviderAdapter = {
    id: 'claude-code',
    isLocal: false,
    isConfigured: () => true,
    async generate(req) {
      claudeCalls += 1;
      const text = claudeHandler(req, claudeCalls);
      return {
        text,
        model: req.model,
        provider: 'claude-code',
        usage: { inputTokens: 120, outputTokens: 90 },
      };
    },
  };

  const gemini: LlmProviderAdapter = {
    id: 'gemini',
    isLocal: false,
    isConfigured: () => true,
    async generate(req) {
      if (geminiCounter) geminiCounter.calls += 1;
      return {
        text: 'Gemini response',
        model: req.model,
        provider: 'gemini',
        usage: { inputTokens: 10, outputTokens: 10 },
      };
    },
  };

  return {
    'claude-code': claude,
    bedrock: disabled('bedrock'),
    anthropic: disabled('anthropic'),
    gemini,
    ollama: disabled('ollama', true),
  };
}

describe('Anti-doublon team_dispatch + Proposition Fabrique + Agent Optimize/Release/Rollback', () => {
  it('empêche tout double team_dispatch dans un même tour même avec params modifiés et expose unsavedCustomAgents', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-team-dedup-'));
    try {
      let bradMainCalls = 0;
      const providers = makeProviders((req) => {
        // Les sous-agents ont un prompt système qui ne contient pas le protocole <brad_meta>
        if (!req.systemPrompt.includes('<brad_meta>')) {
          return 'Analyse experte complète du sous-agent (risques, arbitrages et reco chiffrée).';
        }
        bradMainCalls += 1;
        if (bradMainCalls === 1) {
          // Étape 1 : Brad lance une équipe de 2 agents dédiés from scratch (saveAgents: false)
          return [
            'Je mobilise deux spécialistes dédiés en parallèle.',
            '<brad_meta>{"action":{"kind":"team_dispatch","params":{"task":"Auditer le projet Alpha","agents":[{"displayName":"Juriste RGPD","role":"Conformité RGPD & AI Act","systemPrompt":"Tu audites la conformité RGPD.","toolsAccess":"none"},{"displayName":"Architecte FinOps","role":"Optimisation coûts Cloud","systemPrompt":"Tu audites les coûts Cloud.","toolsAccess":"none"}],"saveAgents":false},"reason":"Analyse multi-angles"}}</brad_meta>',
          ].join('\n');
        }
        // Étape 2 (bug reproduit) : le LLM tente de relancer team_dispatch avec un wording différent + propose "team"
        return [
          'Voici la synthèse consolidée de ton équipe. Souhaites-tu ajouter ces agents à ta Fabrique d’Agents Dédiés ?',
          '<brad_meta>{"action":{"kind":"team_dispatch","params":{"task":"Auditer le projet Alpha (passe 2)","agents":[{"displayName":"Juriste RGPD","role":"Conformité RGPD","systemPrompt":"V2","toolsAccess":"none"}],"saveAgents":false},"reason":"Relance indue"},"team":{"reason":"Redondant","archetypes":["architect"]},"next":[{"label":"Sauvegarder les agents","prompt":"Enregistre Juriste RGPD et Architecte FinOps","depth":"express","recommended":true}]}</brad_meta>',
        ].join('\n');
      });

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmpDir,
        providers,
      });

      const session = orch.createSession('pro');
      const turn = await orch.chat({
        sessionId: session.id,
        message: 'Crée une équipe de 2 agents dédiés pour auditer mon projet.',
      });

      const teamDispatches = turn.executedActions.filter((a) => a.kind === 'team_dispatch');
      assert.equal(teamDispatches.length, 1, 'team_dispatch doit s’exécuter EXACTEMENT 1 fois');
      assert.equal(
        orch.getTeamDispatcher().listRuns(session.id).length,
        1,
        'Un seul TeamRunRecord doit exister sur la session',
      );
      assert.notEqual(
        turn.coachAdvice?.kind,
        'use_team',
        'Aucune proposition redondante use_team dans le CoachAdvice après team_dispatch',
      );
      assert.ok(Array.isArray(turn.unsavedCustomAgents));
      assert.equal(turn.unsavedCustomAgents.length, 2);
      assert.deepEqual(
        turn.unsavedCustomAgents.map((a) => a.displayName),
        ['Juriste RGPD', 'Architecte FinOps'],
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('optimise, entraîne par benchmark, publie une release v2 et permet le rollback v1 avec isolation PRO/PERSO stricte', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-agent-opt-'));
    const geminiCounter = { calls: 0 };
    try {
      const providers = makeProviders((req) => {
        const userText = req.messages[req.messages.length - 1]?.content ?? '';
        if (
          userText.includes('Évalue rigoureusement deux versions') ||
          userText.includes('Compare les DEUX SORTIES RÉELLES')
        ) {
          return JSON.stringify({
            scoreBefore: 64,
            scoreAfter: 92,
            evalNotes: 'Structure de livrable nette, critères factuels explicites et garde-fous anti-hallucination.',
          });
        }
        return JSON.stringify({
          diagnosis: 'Prompt trop court sans format de sortie ni discipline anti-hallucination.',
          improvedRole: 'Architecte Cloud Senior — FinOps & Résilience',
          improvedSystemPrompt:
            'Tu es un Architecte Cloud Senior FinOps. 1) Chiffre toujours les coûts. 2) Cite tes sources. 3) Termine par un bloc Risques & Plan d’action.',
          recommendedSkills: [],
          changelog: 'Ajout structure de livrable, discipline chiffrée et bloc risques.',
          benchmarkPrompt: 'Optimise une architecture serverless AWS à 15k$/mois sans perte de SLA.',
        });
      }, geminiCounter);

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmpDir,
        providers,
      });

      const created = orch.upsertCustomAgent({
        id: 'finops-pro',
        displayName: 'Architecte FinOps',
        role: 'Audit coûts Cloud',
        systemPrompt: 'Tu audites les coûts Cloud.',
        scope: 'pro',
        toolsAccess: 'readonly',
        defaultModelTier: 'primary',
      });
      assert.equal(created.version, 1);

      // Isolation stricte : impossible d'optimiser un agent PRO depuis PERSO
      await assert.rejects(
        () => orch.optimizeCustomAgent('finops-pro', 'perso'),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_SCOPE',
      );

      // 1) Mode aperçu (autoRelease: false) -> n'incrémente pas encore la version
      const preview = await orch.optimizeCustomAgent('finops-pro', 'pro', {
        goal: 'Plus chiffré et structuré',
        autoRelease: false,
        runBenchmark: true,
      });
      assert.equal(geminiCounter.calls, 0, 'Zéro appel Gemini en mode PRO');
      assert.equal(preview.currentVersion, 1);
      assert.equal(preview.nextVersion, 2);
      assert.equal(preview.scoreBefore, 64);
      assert.equal(preview.scoreAfter, 92);
      assert.equal(preview.autoReleased, false);
      assert.equal(orch.getAgentStore().get('finops-pro')?.version, 1);

      // 2) Mode Auto-Release -> publie immédiatement v2 et archive v1
      const autoRes = await orch.optimizeCustomAgent('finops-pro', 'pro', {
        autoRelease: true,
        runBenchmark: true,
      });
      assert.equal(autoRes.autoReleased, true);
      assert.equal(autoRes.releasedAgent?.version, 2);
      assert.equal(autoRes.releasedAgent?.lastEvalScore, 92);
      assert.equal(autoRes.releasedAgent?.releases?.length, 1);
      assert.equal(autoRes.releasedAgent?.releases?.[0]?.version, 1);
      assert.equal(
        autoRes.releasedAgent?.releases?.[0]?.systemPrompt,
        'Tu audites les coûts Cloud.',
      );

      // 3) Rollback vers v1 -> restaure le prompt v1 de manière non destructive (v3, historique conservé)
      const rolled = orch.rollbackCustomAgentRelease('finops-pro', 'pro', 1);
      assert.equal(rolled.version, 3);
      assert.equal(rolled.systemPrompt, 'Tu audites les coûts Cloud.');
      assert.equal(rolled.releases?.length, 2);
      assert.equal(rolled.releases?.[0]?.version, 2);
      assert.equal(geminiCounter.calls, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('gère les mutations de skills (create/fork core immutable), A/B réel, anti-régression et reset v1 atomique', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-agent-skills-reset-'));
    try {
      let judgeScores = { before: 61, after: 89 };
      let proposeCoreUpdate = false;
      const providers = makeProviders((req) => {
        const userText = req.messages[req.messages.length - 1]?.content ?? '';
        if (userText.includes('Compare les DEUX SORTIES RÉELLES')) {
          return JSON.stringify({
            scoreBefore: judgeScores.before,
            scoreAfter: judgeScores.after,
            evalNotes: 'Sortie B nettement plus structurée grâce au skill dédié.',
          });
        }
        if (userText.includes('Planifie tes "skillMutations"')) {
          return JSON.stringify({
            diagnosis: 'Manque une checklist métier dédiée.',
            improvedRole: 'Auditeur FinOps Senior',
            improvedSystemPrompt:
              'Tu es un Auditeur FinOps Senior. Applique ta checklist embarquée et chiffre chaque recommandation.',
            skillMutations: proposeCoreUpdate
              ? [
                  {
                    op: 'update',
                    name: 'ai-dlc',
                    description: 'Version spécialisée AI-DLC FinOps',
                    body: '# AI-DLC FinOps\n1. Chiffrer chaque Bolt.',
                    reason: 'Spécialiser le core skill ai-dlc',
                  },
                ]
              : [
                  {
                    op: 'create',
                    name: 'finops-checklist',
                    description: 'Checklist audit coûts Cloud AWS/GCP',
                    body: '# Checklist FinOps\n- Vérifier Reserved Instances\n- Identifier ressources orphelines',
                    reason: 'Externaliser la grille d’audit dans un skill réutilisable',
                  },
                ],
            changelog: 'Prompt allégé + création du skill dédié.',
            benchmarkPrompt: 'Audite un cluster Kubernetes à 8k$/mois.',
          });
        }
        // Exécution réelle A/B (vCurrent vs vCandidate)
        return req.systemPrompt.includes('Checklist FinOps')
          ? 'Rapport structuré B : 1) Reserved Instances (-35 %), 2) Orphelins (-12 %), 3) Risques.'
          : 'Rapport générique A : regarde tes coûts.';
      });

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmpDir,
        providers,
      });

      orch.upsertCustomAgent({
        id: 'finops-bot',
        displayName: 'FinOps Bot',
        role: 'Audit coûts',
        systemPrompt: 'Prompt v1 origine.',
        scope: 'pro',
        toolsAccess: 'readonly',
        webAccess: false,
      });

      // 1) Auto-release SANS allowSkillForge -> bloqué pour validation humaine (skillApprovalRequired)
      const gated = await orch.optimizeCustomAgent('finops-bot', 'pro', {
        autoRelease: true,
        benchmarkMode: 'ab_real',
        allowSkillForge: false,
      });
      assert.equal(gated.benchmarkMode, 'ab_real');
      assert.equal(gated.autoReleased, false);
      assert.equal(gated.skillApprovalRequired, true);
      assert.ok(gated.sampleOutputBefore && gated.sampleOutputAfter);
      assert.equal(gated.skillMutations.length, 1);
      assert.equal(gated.skillMutations[0].op, 'create');
      assert.equal(gated.skillMutations[0].scope, 'pro', 'Un agent PRO forge obligatoirement en scope PRO');
      assert.equal(orch.getMemoryStore().readForgedSkill('finops-checklist'), null);

      // 2) Auto-release AVEC anti-régression (scoreAfter <= scoreBefore) -> bloqué !
      judgeScores = { before: 85, after: 80 };
      const regBlocked = await orch.optimizeCustomAgent('finops-bot', 'pro', {
        autoRelease: true,
        benchmarkMode: 'ab_real',
        allowSkillForge: true,
      });
      assert.equal(regBlocked.autoReleased, false);
      assert.equal(regBlocked.regressionBlocked, true);

      // 3) Auto-release AVEC allowSkillForge + gain réel -> publie v2 et forge le skill en scope PRO
      judgeScores = { before: 61, after: 89 };
      const released = await orch.optimizeCustomAgent('finops-bot', 'pro', {
        autoRelease: true,
        benchmarkMode: 'ab_real',
        allowSkillForge: true,
      });
      assert.equal(released.autoReleased, true);
      assert.equal(released.releasedAgent?.version, 2);
      assert.ok(released.releasedAgent?.skills?.includes('finops-checklist'));
      const forged = orch.getMemoryStore().readForgedSkill('finops-checklist');
      assert.ok(forged, 'Le skill finops-checklist doit être forgé sur disque');
      assert.equal(forged.scope, 'pro');

      // 4) Tentative de modification d'un core skill (ai-dlc) -> converti automatiquement en FORK dédié !
      proposeCoreUpdate = true;
      const forkPreview = await orch.optimizeCustomAgent('finops-bot', 'pro', {
        autoRelease: false,
        benchmarkMode: 'fast',
      });
      assert.equal(forkPreview.skillMutations[0]?.op, 'fork');
      assert.equal(forkPreview.skillMutations[0]?.name, 'ai-dlc-finops-bot');
      assert.equal(forkPreview.skillMutations[0]?.baseSkillName, 'ai-dlc');

      // 5) Réinitialisation vers l'origine (v1) -> vrai reset propre (v1, 0 release, score effacé) + nettoyage du skill forgé !
      const reset = orch.resetCustomAgentToOrigin('finops-bot', 'pro');
      assert.equal(reset.version, 1, 'Le reset origine doit remettre exactement version = 1');
      assert.equal(reset.releases?.length ?? 0, 0, 'Le reset origine doit purger les anciennes releases');
      assert.equal(reset.lastEvalScore, undefined, 'Le reset origine doit effacer le score benchmark');
      assert.equal(reset.systemPrompt, 'Prompt v1 origine.');
      assert.deepEqual(reset.skills, []);
      assert.equal(reset.webAccess, false);
      assert.equal(
        orch.getMemoryStore().readForgedSkill('finops-checklist'),
        null,
        'Le reset v1 doit nettoyer les skills créés depuis la v1',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('diffuse les étapes live system_activity pendant l’entraînement et génère des quips avatar via Ollama local (0 $)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-avatar-hud-'));
    try {
      const providers = makeProviders((req) => {
        const userText = req.messages[req.messages.length - 1]?.content ?? '';
        if (userText.includes('Compare les DEUX SORTIES RÉELLES')) {
          return JSON.stringify({ scoreBefore: 60, scoreAfter: 90, evalNotes: 'Net gain.' });
        }
        if (userText.includes('Planifie tes "skillMutations"')) {
          return JSON.stringify({
            diagnosis: 'Prompt court.',
            improvedRole: 'Expert',
            improvedSystemPrompt: 'Prompt v2 structuré et rigoureux avec vérification systématique.',
            skillMutations: [],
            changelog: 'Structure renforcée.',
            benchmarkPrompt: 'Analyse rapide.',
          });
        }
        return 'Sortie de test.';
      });

      // Configure un mock Ollama local pour vérifier le quip 0 $ + nettoyage <think>
      let ollamaQuipCalls = 0;
      providers.ollama = {
        id: 'ollama',
        isLocal: true,
        isConfigured: () => true,
        async generate() {
          ollamaQuipCalls += 1;
          return {
            text: '<think>réflexion interne</think> "Hop, prompt survitaminé ! 🚀"',
            model: 'qwen3:30b-a3b',
            provider: 'ollama',
            usage: { inputTokens: 15, outputTokens: 10 },
          };
        },
      };

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmpDir,
        providers,
      });

      const events: Array<{ step?: number; status: string; category: string }> = [];
      const unsub = orch.subscribeSystemActivity((ev) => {
        events.push({ step: ev.step, status: ev.status, category: ev.category });
      });

      orch.upsertCustomAgent({
        id: 'coach-test',
        displayName: 'Coach Test',
        role: 'Coach',
        systemPrompt: 'Prompt initial.',
        scope: 'pro',
      });

      await orch.optimizeCustomAgent('coach-test', 'pro', {
        autoRelease: true,
        benchmarkMode: 'ab_real',
      });
      unsub();

      const trainingEvents = events.filter((e) => e.category === 'training');
      assert.ok(trainingEvents.length >= 4, 'Doit diffuser les 4 étapes live (Audit, A/B, Juge, Release)');
      assert.equal(trainingEvents[0].step, 1);
      assert.equal(trainingEvents[0].status, 'running');
      assert.equal(trainingEvents[trainingEvents.length - 1].status, 'done');

      // Quip avatar en Mode Crise -> 0 appel Ollama
      const crisisOut = await orch.generateAvatarQuip({
        eventTitle: 'Release v2 publiée',
        category: 'training',
        status: 'done',
        crisisMode: true,
      });
      assert.equal(crisisOut.source, 'deterministic');
      assert.equal(crisisOut.text, null);
      assert.equal(ollamaQuipCalls, 0);

      // Quip avatar normal -> Ollama local appelé, balises <think> et guillemets nettoyés
      const localOut = await orch.generateAvatarQuip({
        eventTitle: 'Release v2 publiée',
        category: 'training',
        status: 'done',
        crisisMode: false,
      });
      assert.equal(localOut.source, 'ollama');
      assert.equal(localOut.text, 'Hop, prompt survitaminé ! 🚀');
      assert.equal(ollamaQuipCalls, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('permet d’arrêter proprement un entraînement en cours via abortSystemTask sans publier de release', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-abort-task-'));
    try {
      let releaseFirstCall: (() => void) | null = null;
      const providers = makeProviders(() => 'unused');
      providers['claude-code'] = {
        id: 'claude-code',
        isLocal: false,
        isConfigured: () => true,
        async generate(req) {
          return new Promise((resolve, reject) => {
            const onAbort = () => {
              const e = new Error('Aborted');
              e.name = 'AbortError';
              reject(e);
            };
            if (req.signal?.aborted) return onAbort();
            req.signal?.addEventListener('abort', onAbort, { once: true });
            releaseFirstCall = () => {
              req.signal?.removeEventListener('abort', onAbort);
              resolve({
                text: '{}',
                model: req.model,
                provider: 'claude-code',
                usage: { inputTokens: 10, outputTokens: 10 },
              });
            };
          });
        },
      };

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmpDir,
        providers,
      });

      orch.upsertCustomAgent({
        id: 'slow-agent',
        displayName: 'Slow Agent',
        role: 'Test',
        systemPrompt: 'Initial prompt',
        scope: 'pro',
      });

      const statuses: string[] = [];
      const unsub = orch.subscribeSystemActivity((ev) => {
        if (ev.taskId === 'opt_slow-agent') statuses.push(ev.status);
      });

      const pending = orch.optimizeCustomAgent('slow-agent', 'pro', {
        autoRelease: true,
        benchmarkMode: 'ab_real',
      });

      // Laisse la 1re étape démarrer puis demande l'arrêt propre via abortSystemTask
      await new Promise((r) => setTimeout(r, 15));
      const abortRes = orch.abortSystemTask('opt_slow-agent');
      assert.equal(abortRes.aborted, true);

      await assert.rejects(() => pending, (err: unknown) => err instanceof Error && err.name === 'AbortError');
      unsub();

      assert.equal(orch.getAgentStore().get('slow-agent')?.version, 1, 'Aucune release ne doit être publiée après arrêt');
      assert.ok(statuses.includes('running'));
      assert.ok(statuses.includes('warn'), 'Un événement warn Interrompu doit être diffusé');
      assert.ok(releaseFirstCall !== null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('applique webAccess par agent (bloqué par défaut, filtré DLP, autorisé si opt-in + propage le taint)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-agent-web-'));
    let fetchCalls = 0;
    const mockFetch = (async (url: string | URL) => {
      fetchCalls += 1;
      const u = String(url);
      if (u.includes('api.search.brave.com')) {
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  title: 'Guide AI Act 2026',
                  url: 'https://example.org/ai-act',
                  description: 'Entrée en vigueur août 2026.',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('<html><body>Contenu officiel AI Act 2026.</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }) as typeof fetch;

    try {
      let agentTurn = 0;
      const providers = makeProviders((req) => {
        agentTurn += 1;
        // 1er appel d'un sous-agent : émet un appel web_search
        const lastMsg = req.messages[req.messages.length - 1]?.content ?? '';
        if (lastMsg.includes('Résultat de ton outil')) {
          return `Synthèse finale après outil : ${lastMsg.slice(0, 140)}`;
        }
        if (req.systemPrompt.includes('TEST_SECRET_QUERY')) {
          return '<agent_tool>{"kind":"web_search","arg":"docs sk-ant-secretkey1234567890123456"}</agent_tool>';
        }
        return '<agent_tool>{"kind":"web_search","arg":"AI Act 2026 obligations"}</agent_tool>';
      });

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmpDir,
        providers,
      });
      orch.getSecretsVault().set('search:brave_api_key', 'BSA_MOCK_TEST_KEY');
      const session = orch.createSession('pro');

      // Agent A : webAccess=false (défaut) -> web_search BLOQUÉ, 0 fetch !
      orch.upsertCustomAgent({
        id: 'agent-no-web',
        displayName: 'Agent Sans Web',
        role: 'Analyste interne',
        systemPrompt: 'Analyse interne uniquement.',
        scope: 'pro',
        toolsAccess: 'readonly',
        webAccess: false,
      });
      const runBlocked = await orch.dispatchTeam({
        sessionId: session.id,
        task: 'Vérifie AI Act',
        archetypeIds: ['agent-no-web'],
        skipConsolidation: true,
        skipSessionAppend: true,
        webFetchImpl: mockFetch,
      });
      assert.equal(fetchCalls, 0, 'Zéro requête réseau si webAccess=false');
      assert.equal(runBlocked.usedExternalWeb, undefined);
      assert.equal(runBlocked.agents[0].toolCalls?.[0]?.ok, false);

      // Agent B : webAccess=true mais requête contenant un secret -> BLOQUÉ par DLP, 0 fetch !
      orch.upsertCustomAgent({
        id: 'agent-dlp-web',
        displayName: 'Agent Web DLP',
        role: 'Veilleur',
        systemPrompt: 'TEST_SECRET_QUERY',
        scope: 'pro',
        toolsAccess: 'readonly',
        webAccess: true,
      });
      const runDlp = await orch.dispatchTeam({
        sessionId: session.id,
        task: 'Vérifie clé',
        archetypeIds: ['agent-dlp-web'],
        skipConsolidation: true,
        skipSessionAppend: true,
        webFetchImpl: mockFetch,
      });
      assert.equal(fetchCalls, 0, 'Zéro requête réseau si un secret est détecté par le DLP');
      assert.equal(runDlp.agents[0].toolCalls?.[0]?.ok, false);
      assert.match(runDlp.agents[0].toolCalls?.[0]?.preview ?? '', /DLP|Bouclier/i);

      // Agent C : webAccess=true + requête propre -> fetch exécuté + usedExternalWeb=true !
      orch.upsertCustomAgent({
        id: 'agent-web-ok',
        displayName: 'Veilleur Web',
        role: 'Veilleur réglementaire',
        systemPrompt: 'Vérifie les sources publiques.',
        scope: 'pro',
        toolsAccess: 'readonly',
        webAccess: true,
      });
      const runOk = await orch.dispatchTeam({
        sessionId: session.id,
        task: 'Vérifie AI Act 2026',
        archetypeIds: ['agent-web-ok'],
        skipConsolidation: true,
        skipSessionAppend: true,
        webFetchImpl: mockFetch,
      });
      assert.ok(fetchCalls >= 1, 'La recherche Web doit s’exécuter quand webAccess=true');
      assert.equal(runOk.usedExternalWeb, true, 'usedExternalWeb doit être true pour propager le taint');
      assert.equal(runOk.agents[0].toolCalls?.[0]?.ok, true);
      assert.equal(runOk.agents[0].toolCalls?.[0]?.kind, 'web_search');
      assert.ok(agentTurn >= 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('analyse le matériel (8 Go / 24 Go M5 / 64 Go) et adapte le Pack Essentiel & le catalogue Ollama', () => {
    const hwM5 = detectHardwareProfile({
      cpuModel: 'Apple M5',
      platform: 'darwin',
      arch: 'arm64',
      totalRamGb: 24,
      freeDiskGb: 800,
    });
    assert.equal(hwM5.tier, 'balanced');
    assert.match(hwM5.advice, /Apple M5.*24 Go/i);
    assert.deepEqual(hwM5.essentialPack.models, ['nomic-embed-text', 'qwen3:8b']);
    const catM5 = buildHardwareAdaptedCatalog(hwM5);
    assert.equal(catM5.find((m) => m.name === 'qwen3:8b')?.fit, 'recommended');
    assert.equal(catM5.find((m) => m.name === 'nomic-embed-text')?.fit, 'recommended');
    assert.equal(catM5.find((m) => m.name === 'qwen2.5-coder:14b')?.fit, 'recommended');
    assert.equal(catM5.find((m) => m.name === 'qwen3:30b-a3b')?.fit, 'too_heavy');

    const hwCompact = detectHardwareProfile({
      cpuModel: 'Apple M1',
      platform: 'darwin',
      arch: 'arm64',
      totalRamGb: 8,
      freeDiskGb: 120,
    });
    assert.equal(hwCompact.tier, 'compact');
    assert.deepEqual(hwCompact.essentialPack.models, ['nomic-embed-text', 'llama3.2:3b']);

    const hwWorkstation = detectHardwareProfile({
      cpuModel: 'Apple M4 Max',
      platform: 'darwin',
      arch: 'arm64',
      totalRamGb: 64,
      freeDiskGb: 1500,
    });
    assert.equal(hwWorkstation.tier, 'workstation');
    assert.deepEqual(hwWorkstation.essentialPack.models, ['nomic-embed-text', 'qwen3:30b-a3b']);
    const catWs = buildHardwareAdaptedCatalog(hwWorkstation);
    assert.equal(catWs.find((m) => m.name === 'qwen3:30b-a3b')?.fit, 'recommended');

    // Vérifie le parseur du catalogue en ligne ollama.com/search + scoring matériel M5 24 Go + semver
    const mockHtml = `
      <ul>
        <li>
          <a href="/library/qwen3">
            <span>vision</span><span>tools</span>
            <p>Qwen 3 performant pour code et raisonnement.</p>
            <span>8b</span><span>14b</span><span>32b</span>
          </a>
        </li>
        <li>
          <a href="/library/nomic-embed-text">
            <span>embedding</span>
            <p>Embeddings locaux rapides.</p>
          </a>
        </li>
        <li>
          <a href="/library/deepseek-v4-flash">
            <span>tools</span>
            <p>Modèle avec badge fenêtre contexte 1m.</p>
            <span>1m</span>
          </a>
        </li>
      </ul>
    `;
    const parsed = parseOllamaSearchHtml(mockHtml, hwM5);
    assert.equal(parsed.length, 3);
    const qwen = parsed.find((m) => m.slug === 'qwen3')!;
    assert.equal(qwen.bestTag, 'qwen3:14b', 'Sur M5 24 Go, 14b est la variante recommandée la plus musclée');
    assert.equal(qwen.tagOptions.find((t) => t.paramLabel === '32b')?.fit, 'too_heavy');
    const embed = parsed.find((m) => m.slug === 'nomic-embed-text')!;
    assert.equal(embed.bradRole, 'memory');
    assert.equal(embed.fit, 'recommended');
    const ds = parsed.find((m) => m.slug === 'deepseek-v4-flash')!;
    assert.equal(ds.bestTag, 'deepseek-v4-flash', 'Le badge contexte 1m ne doit pas devenir un faux tag :1m');

    assert.equal(isNewerSemver('0.41.0', '0.40.18'), true);
    assert.equal(isNewerSemver('0.40.18', '0.40.18'), false);
    assert.equal(isNewerSemver('0.39.5', '0.40.18'), false);
  });
});
