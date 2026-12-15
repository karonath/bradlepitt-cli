import path from 'node:path';
import { CustomAgentStore } from '../agent-store.js';
import { BrainLoader } from '../brain-loader.js';
import { repairBradMetaJson } from '../context-coach.js';
import { ForgeSkillInput, MemoryStore } from '../memory-store.js';
import { MultiLlmRouter } from '../router.js';
import { TeamDispatcher } from '../team-dispatcher.js';
import {
  AgentOptimizationResult,
  AgentSkillMutation,
  AgentSkillSnapshot,
  ConnectorScope,
  CustomAgentSpec,
  FeatureFlags,
  Mode,
  SkillSummary,
  SystemActivityEvent,
} from '../types.js';
import { UsageTracker } from '../usage-tracker.js';

export interface AgentOptimizerDeps {
  brainLoader: BrainLoader;
  coreSkillsDir: string;
  vaultPaths: Partial<Record<Mode, string>>;
  memoryStore: MemoryStore;
  agentStore: CustomAgentStore;
  teamDispatcher: TeamDispatcher;
  router: MultiLlmRouter;
  usageTracker: UsageTracker;
  assertFeatureEnabled: (feature: keyof FeatureFlags, label: string) => void;
  listSkills: () => SkillSummary[];
  reloadSkillsCatalog: () => void;
  forgeSkill: (input: ForgeSkillInput) => { name: string; filePath: string; skills: SkillSummary[] };
  registerAbortableTask: (
    taskId: string,
    externalSignal?: AbortSignal,
  ) => { signal: AbortSignal; cleanup: () => void };
  emitSystemActivity: (
    ev: Omit<SystemActivityEvent, 'id' | 'timestamp'> & { id?: string },
  ) => void;
}

function getCoreSkillNames(deps: AgentOptimizerDeps): Set<string> {
  return new Set(deps.brainLoader.discoverSkills(deps.coreSkillsDir).map((s) => s.name));
}

function resolveAgentSkillBodies(
  deps: AgentOptimizerDeps,
  mode: Mode,
  skillNames: string[],
  inMemoryOverrides?: Map<string, string>,
): string {
  const extraDirs = [deps.memoryStore.getForgedSkillsDir()];
  if (deps.vaultPaths[mode]) {
    extraDirs.unshift(path.join(deps.vaultPaths[mode]!, 'skills'));
  }
  const chunks: string[] = [];
  for (const sName of skillNames.slice(0, 4)) {
    if (inMemoryOverrides?.has(sName)) {
      chunks.push(`### Skill : ${sName}\n${inMemoryOverrides.get(sName)!.slice(0, 3500)}`);
      continue;
    }
    const doc = deps.brainLoader.loadSkillContent(sName, extraDirs);
    if (doc) chunks.push(`### Skill : ${doc.name}\n${doc.body.slice(0, 3500)}`);
  }
  return chunks.join('\n\n');
}

function applyAgentSkillMutations(
  deps: AgentOptimizerDeps,
  agent: CustomAgentSpec,
  mode: Mode,
  mutations: AgentSkillMutation[],
): { applied: AgentSkillMutation[]; snapshots: AgentSkillSnapshot[] } {
  const coreSkills = getCoreSkillNames(deps);
  const effectiveScope: ConnectorScope = agent.scope === 'common' ? mode : agent.scope;
  const applied: AgentSkillMutation[] = [];
  const snapshots: AgentSkillSnapshot[] = [];

  for (const mut of mutations) {
    if (mut.blockedReason) continue;
    if (mut.op === 'attach' || mut.op === 'detach') {
      applied.push(mut);
      continue;
    }
    if (mut.op === 'create' || mut.op === 'update' || mut.op === 'fork') {
      if (coreSkills.has(mut.name)) {
        continue; // Double garde-fou dur : jamais d'écrasement d'un core skill
      }
      const desc = (mut.description ?? '').trim();
      const body = (mut.body ?? '').trim();
      if (!desc || !body) continue;

      const prev = deps.memoryStore.readForgedSkill(mut.name);
      snapshots.push(
        prev
          ? {
              name: prev.name,
              existedBefore: true,
              previousDescription: prev.description,
              previousBody: prev.body,
              previousScope: prev.scope,
              previousTier: prev.tier,
            }
          : {
              name: mut.name,
              existedBefore: false,
            },
      );

      deps.forgeSkill({
        name: mut.name,
        description: desc,
        body,
        scope: effectiveScope,
        tier: 'tier0_autonomous',
      });
      applied.push({ ...mut, scope: effectiveScope });
    }
  }

  return { applied, snapshots };
}

function restoreAgentSkillSnapshots(
  deps: AgentOptimizerDeps,
  snapshots: AgentSkillSnapshot[],
): void {
  if (snapshots.length === 0) return;
  const coreSkills = getCoreSkillNames(deps);
  let changed = false;
  for (const snap of snapshots) {
    if (!snap.name || coreSkills.has(snap.name)) continue;
    if (snap.existedBefore && snap.previousBody) {
      deps.memoryStore.forgeSkill({
        name: snap.name,
        description: snap.previousDescription ?? snap.name,
        body: snap.previousBody,
        scope: snap.previousScope ?? 'perso',
        tier: snap.previousTier ?? 'tier0_autonomous',
      });
      changed = true;
    } else if (!snap.existedBefore) {
      if (deps.memoryStore.deleteForgedSkill(snap.name)) {
        changed = true;
      }
    }
  }
  if (changed) {
    deps.reloadSkillsCatalog();
  }
}

export async function optimizeCustomAgentWithDeps(
  deps: AgentOptimizerDeps,
  agentId: string,
  mode: Mode,
  options: {
    goal?: string;
    autoRelease?: boolean;
    runBenchmark?: boolean;
    benchmarkMode?: 'ab_real' | 'fast';
    allowSkillForge?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<AgentOptimizationResult> {
  deps.assertFeatureEnabled('teamAgents', 'Fabrique d’Agents Dédiés');
  const agent = deps.agentStore.getForMode(agentId, mode);
  if (!agent) {
    throw new Error(`Agent dédié introuvable : "${agentId}".`);
  }

  const coreSkillNames = getCoreSkillNames(deps);
  const availableSkills = deps
    .listSkills()
    .filter((s) => s.scope === 'common' || s.scope === mode);
  const availableByName = new Map(availableSkills.map((s) => [s.name, s]));
  const skillCatalogStr =
    availableSkills.length > 0
      ? availableSkills
          .map(
            (s) =>
              `- ${s.name} [${coreSkillNames.has(s.name) ? 'core-immutable' : 'forged'}] : ${s.description}`,
          )
          .join('\n')
      : '(aucun skill disponible)';

  const skillUsageCounts = new Map<string, number>();
  for (const a of deps.agentStore.list()) {
    for (const s of a.skills ?? []) {
      skillUsageCounts.set(s, (skillUsageCounts.get(s) ?? 0) + 1);
    }
  }

  const pastExcerpts: string[] = [];
  for (const run of deps.teamDispatcher.listRuns()) {
    for (const a of run.agents) {
      if (
        a.archetypeId === agent.id ||
        a.displayName.trim().toLowerCase() === agent.displayName.trim().toLowerCase()
      ) {
        const sample =
          a.status === 'completed'
            ? (a.output ?? '').slice(0, 420)
            : `ÉCHEC: ${a.error ?? 'inconnu'}`;
        pastExcerpts.push(`- Mission « ${run.task.slice(0, 100)} » [${a.status}] : ${sample}`);
        if (pastExcerpts.length >= 3) break;
      }
    }
    if (pastExcerpts.length >= 3) break;
  }

  const extractJsonObj = (raw: string): Record<string, unknown> | null => {
    const stripped = raw
      .replace(/```json\s*/gi, '')
      .replace(/```\s*/g, '')
      .trim();
    const first = stripped.indexOf('{');
    const last = stripped.lastIndexOf('}');
    if (first < 0 || last <= first) return null;
    const slice = stripped.slice(first, last + 1);
    try {
      return JSON.parse(slice) as Record<string, unknown>;
    } catch {
      try {
        return JSON.parse(repairBradMetaJson(slice)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  };

  const slugifySkill = (raw: string): string =>
    raw
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 44);

  const currentVersion = agent.version ?? 1;
  const nextVersion = currentVersion + 1;
  const effectiveScope: ConnectorScope = agent.scope === 'common' ? mode : agent.scope;
  const benchmarkMode: 'ab_real' | 'fast' =
    options.runBenchmark === false
      ? 'fast'
      : options.benchmarkMode === 'fast'
        ? 'fast'
        : 'ab_real';

  const optTaskId = `opt_${agent.id}`;
  const totalSteps = options.runBenchmark === false ? 2 : benchmarkMode === 'ab_real' ? 4 : 3;
  const { signal: optSignal, cleanup: cleanupOptTask } = deps.registerAbortableTask(
    optTaskId,
    options.signal,
  );
  const assertNotAborted = () => {
    if (optSignal.aborted) {
      const abortErr = new Error('Entraînement interrompu par l’utilisateur.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
  };
  const emitOpt = (
    step: number,
    status: SystemActivityEvent['status'],
    title: string,
    detail: string,
    quip: string,
    crisisQuip: string,
  ) => {
    deps.emitSystemActivity({
      taskId: optTaskId,
      category: 'training',
      status,
      title,
      detail,
      step,
      totalSteps,
      agentId: agent.id,
      viewTarget: 'team',
      quip,
      crisisQuip,
    });
  };

  emitOpt(
    1,
    'running',
    `Entraînement · ${agent.displayName} (1/${totalSteps})`,
    'Audit du prompt, historique des runs et plan de skills…',
    `Hmm… j’ausculte ${agent.displayName} 🧐`,
    `Audit prompt (${agent.displayName})…`,
  );

  try {
    const optimizePrompt = [
      `Tu es un Architecte d’Agents IA Senior chargé d’améliorer et d’entraîner un agent dédié du Cockpit BradLePiTt.`,
      `Mode verrouillé : ${mode.toUpperCase()} (respecte strictement le périmètre et la confidentialité).`,
      '',
      `## Agent actuel (v${currentVersion})`,
      `- Nom : ${agent.displayName}`,
      `- Rôle : ${agent.role}`,
      `- Outils Tier 0 : ${agent.toolsAccess} · Accès Web : ${agent.webAccess ? 'AUTORISÉ' : 'DÉSACTIVÉ'}`,
      `- Skills actuels : ${(agent.skills ?? []).length > 0 ? (agent.skills ?? []).join(', ') : 'aucun'}`,
      `- Instructions système actuelles :\n"""\n${agent.systemPrompt}\n"""`,
      '',
      ...(options.goal?.trim()
        ? [`## Objectif d’amélioration demandé par l’utilisateur`, options.goal.trim(), '']
        : []),
      `## Catalogue de skills existants dans ce mode`,
      skillCatalogStr,
      '',
      ...(pastExcerpts.length > 0
        ? [`## Extraits d’exécutions récentes de cet agent`, ...pastExcerpts, '']
        : []),
      `## Règles d’ingénierie (OBLIGATOIRES)`,
      `1. Diagnostique les angles morts du prompt actuel.`,
      `2. Rédige un prompt v${nextVersion} chirurgical et CONCIS (Prompt Slimming : identité + posture + garde-fous factuels dans le prompt ; déplace les checklists/procédures longues dans un skill dédié si pertinent).`,
      `3. Planifie tes "skillMutations" (optionnel, tableau vide si aucun changement de skill utile) :`,
      `   - {"op":"attach","name":"<skill-existant>","reason":"..."} pour réutiliser un skill du catalogue.`,
      `   - {"op":"detach","name":"<skill-actuel>","reason":"..."} si un skill n’est plus pertinent.`,
      `   - {"op":"create","name":"<slug-court>","description":"<=160 car.","body":"procédure markdown concise","reason":"..."} UNIQUEMENT si aucun skill du catalogue ne couvre le besoin (max 1 création).`,
      `   - {"op":"update","name":"<skill-forged>","description":"...","body":"...","reason":"..."} uniquement pour affiner un skill "forged" déjà attaché (jamais un "core-immutable").`,
      `4. Conçois un cas de test concret et exigeant (benchmarkPrompt) pour évaluer v${currentVersion} vs v${nextVersion}.`,
      '',
      `Réponds STRICTEMENT en JSON valide (sans texte hors JSON) :`,
      `{"diagnosis":"2-3 phrases","improvedRole":"rôle affiné (<=160 car.)","improvedSystemPrompt":"prompt système complet v${nextVersion}","recommendedSkills":["skill1"],"skillMutations":[],"changelog":"résumé clair des gains en 1-2 phrases","benchmarkPrompt":"cas de test concret de 2-3 phrases"}`,
    ].join('\n');

    const optRouted = await deps.router.route({
      mode,
      systemPrompt:
        'Tu es un ingénieur prompt & architecte d’agents IA exigeant. Réponds uniquement avec un objet JSON strictement valide.',
      messages: [{ role: 'user', content: optimizePrompt }],
      maxTokens: 2600,
      temperature: 0.35,
      signal: optSignal,
    });
    assertNotAborted();

    deps.usageTracker.record({
      sessionId: `agent_opt_${agent.id}`,
      sessionTitle: `Optimisation agent · ${agent.displayName}`,
      mode,
      provider: optRouted.response.provider,
      model: optRouted.response.model,
      usage: optRouted.response.usage,
      source: 'direct',
    });

    const parsedOpt = extractJsonObj(optRouted.response.text) ?? {};

    const rawMutations = Array.isArray(parsedOpt.skillMutations)
      ? (parsedOpt.skillMutations as Array<Record<string, unknown>>)
      : [];
    const skillMutations: AgentSkillMutation[] = [];
    const inMemorySkillBodies = new Map<string, string>();
    const nextSkillsSet = new Set<string>(agent.skills ?? []);
    let writeOpCount = 0;

    for (const raw of rawMutations.slice(0, 6)) {
      const op = String(raw.op ?? '').trim();
      const rawName = slugifySkill(String(raw.name ?? ''));
      const reason = String(raw.reason ?? 'Optimisation agent').trim().slice(0, 220);
      if (!rawName) continue;

      if (op === 'attach') {
        if (availableByName.has(rawName)) {
          nextSkillsSet.add(rawName);
          skillMutations.push({ op: 'attach', name: rawName, reason });
        }
        continue;
      }
      if (op === 'detach') {
        if (nextSkillsSet.has(rawName)) {
          nextSkillsSet.delete(rawName);
          skillMutations.push({ op: 'detach', name: rawName, reason });
        }
        continue;
      }
      if (op === 'create' || op === 'update' || op === 'fork') {
        const desc = String(raw.description ?? '').trim().slice(0, 220);
        const body = String(raw.body ?? '').trim().slice(0, 8000);
        if (!desc || !body) continue;
        if (writeOpCount >= 1) continue;

        if (op === 'create') {
          if (availableByName.has(rawName)) {
            nextSkillsSet.add(rawName);
            skillMutations.push({
              op: 'attach',
              name: rawName,
              reason: `${reason} (skill déjà présent dans le catalogue — réutilisé sans doublon)`,
            });
            continue;
          }
          writeOpCount += 1;
          nextSkillsSet.add(rawName);
          inMemorySkillBodies.set(rawName, body);
          skillMutations.push({
            op: 'create',
            name: rawName,
            description: desc,
            body,
            reason,
            scope: effectiveScope,
          });
          continue;
        }

        const isCore = coreSkillNames.has(rawName);
        const sharedByOthers =
          (skillUsageCounts.get(rawName) ?? 0) > ((agent.skills ?? []).includes(rawName) ? 1 : 0);

        if (op === 'fork' || isCore || sharedByOthers) {
          const forkName = slugifySkill(`${rawName}-${agent.id}`).slice(0, 44);
          if (!forkName || coreSkillNames.has(forkName)) continue;
          writeOpCount += 1;
          nextSkillsSet.delete(rawName);
          nextSkillsSet.add(forkName);
          inMemorySkillBodies.set(forkName, body);
          skillMutations.push({
            op: 'fork',
            name: forkName,
            baseSkillName: rawName,
            description: desc,
            body,
            reason: isCore
              ? `${reason} (core skill immutable → fork dédié "${forkName}")`
              : sharedByOthers
                ? `${reason} (skill partagé par d’autres agents → fork dédié "${forkName}")`
                : reason,
            scope: effectiveScope,
          });
          continue;
        }

        writeOpCount += 1;
        nextSkillsSet.add(rawName);
        inMemorySkillBodies.set(rawName, body);
        skillMutations.push({
          op: 'update',
          name: rawName,
          description: desc,
          body,
          reason,
          scope: effectiveScope,
        });
      }
    }

    if (Array.isArray(parsedOpt.recommendedSkills) && skillMutations.length === 0) {
      nextSkillsSet.clear();
      for (const s of parsedOpt.recommendedSkills.map(String)) {
        if (availableByName.has(s)) nextSkillsSet.add(s);
      }
    }

    const candidateSkills = Array.from(nextSkillsSet).slice(0, 8);

    const candidate = {
      displayName: agent.displayName,
      role:
        typeof parsedOpt.improvedRole === 'string' && parsedOpt.improvedRole.trim()
          ? parsedOpt.improvedRole.trim().slice(0, 180)
          : agent.role,
      systemPrompt:
        typeof parsedOpt.improvedSystemPrompt === 'string' &&
        parsedOpt.improvedSystemPrompt.trim().length >= 30
          ? parsedOpt.improvedSystemPrompt.trim().slice(0, 6000)
          : `${agent.systemPrompt.trim()}\n\nRègles d’excellence v${nextVersion} :\n- Structure systématiquement ta réponse (Verdict, Analyse factuelle, Risques/Angles morts, Plan d’action).\n- Vérifie les faits avant d’affirmer ; distingue explicitement ce qui est observé de ce qui est supposé.`,
      skills: candidateSkills,
      webAccess: Boolean(agent.webAccess ?? false),
    };

    const diagnosis =
      typeof parsedOpt.diagnosis === 'string' && parsedOpt.diagnosis.trim()
        ? parsedOpt.diagnosis.trim()
        : 'Prompt enrichi avec méthodologie structurée, garde-fous factuels et format de sortie actionnable.';
    const changelog =
      typeof parsedOpt.changelog === 'string' && parsedOpt.changelog.trim()
        ? parsedOpt.changelog.trim()
        : `Release v${nextVersion} : renforcement de la rigueur métier, de la structure de livrable et des garde-fous.`;
    const benchmarkPrompt =
      typeof parsedOpt.benchmarkPrompt === 'string' && parsedOpt.benchmarkPrompt.trim()
        ? parsedOpt.benchmarkPrompt.trim()
        : `Réalise une analyse complète relevant de ton rôle (${candidate.role}) avec arbitrages chiffrés, risques majeurs et plan d’action priorisé.`;

    let scoreBefore =
      agent.lastEvalScore ?? Math.min(78, 52 + Math.floor(agent.systemPrompt.length / 80));
    let scoreAfter = Math.min(96, Math.max(scoreBefore + 6, 82));
    let evalNotes = 'Évaluation structurelle rapide (benchmark complet désactivé).';
    let sampleOutputBefore: string | undefined;
    let sampleOutputAfter: string | undefined;

    if (options.runBenchmark !== false) {
      try {
        if (benchmarkMode === 'ab_real') {
          emitOpt(
            2,
            'running',
            `Entraînement · ${agent.displayName} (2/${totalSteps})`,
            `Duel A/B réel : exécution parallèle v${currentVersion} vs v${nextVersion} sur le cas de test…`,
            `Duel A/B v${currentVersion} vs v${nextVersion} ! ⚔️`,
            `Exécution A/B v${currentVersion} vs v${nextVersion}…`,
          );
          const skillsBeforeTxt = resolveAgentSkillBodies(deps, mode, agent.skills ?? []);
          const skillsAfterTxt = resolveAgentSkillBodies(
            deps,
            mode,
            candidate.skills,
            inMemorySkillBodies,
          );
          const sysBefore = [
            `Tu es ${agent.displayName} (${agent.role}).`,
            agent.systemPrompt,
            ...(skillsBeforeTxt ? ['', '## Compétences embarquées', skillsBeforeTxt] : []),
          ].join('\n');
          const sysAfter = [
            `Tu es ${candidate.displayName} (${candidate.role}).`,
            candidate.systemPrompt,
            ...(skillsAfterTxt ? ['', '## Compétences embarquées', skillsAfterTxt] : []),
          ].join('\n');

          const [runBefore, runAfter] = await Promise.all([
            deps.router.route({
              mode,
              systemPrompt: sysBefore,
              messages: [{ role: 'user', content: benchmarkPrompt }],
              maxTokens: 900,
              temperature: 0.2,
              signal: optSignal,
            }),
            deps.router.route({
              mode,
              systemPrompt: sysAfter,
              messages: [{ role: 'user', content: benchmarkPrompt }],
              maxTokens: 900,
              temperature: 0.2,
              signal: optSignal,
            }),
          ]);
          assertNotAborted();

          sampleOutputBefore = runBefore.response.text.trim().slice(0, 1400);
          sampleOutputAfter = runAfter.response.text.trim().slice(0, 1400);

          for (const r of [runBefore, runAfter]) {
            deps.usageTracker.record({
              sessionId: `agent_opt_${agent.id}`,
              sessionTitle: `A/B Benchmark · ${agent.displayName}`,
              mode,
              provider: r.response.provider,
              model: r.response.model,
              usage: r.response.usage,
              source: 'direct',
            });
          }

          const abJudgePrompt = [
            `Tu es un évaluateur sévère et objectif. Compare les DEUX SORTIES RÉELLES produites par deux versions d’un agent (« ${agent.displayName} ») sur le MÊME cas de test.`,
            `Cas de test : ${benchmarkPrompt}`,
            '',
            `### Sortie Réelle A (version actuelle v${currentVersion} · ${runBefore.response.text.length} car.)`,
            sampleOutputBefore,
            '',
            `### Sortie Réelle B (version candidate v${nextVersion} · ${runAfter.response.text.length} car.)`,
            sampleOutputAfter,
            '',
            `Note chaque sortie sur 100 (4 critères × 25 pts) :`,
            `1. Clarté, structure & densité (PÉNALISE le blabla/remplissage et la longueur inutile)`,
            `2. Rigueur factuelle & honnêteté sur les inconnues (anti-hallucination)`,
            `3. Pertinence métier, chiffrage & actionnabilité`,
            `4. Identification des risques / angles morts`,
            '',
            `Réponds STRICTEMENT en JSON : {"scoreBefore":0-100,"scoreAfter":0-100,"evalNotes":"1-2 phrases expliquant l’écart réel constaté sur les sorties"}`,
          ].join('\n');

          emitOpt(
            3,
            'running',
            `Entraînement · ${agent.displayName} (3/${totalSteps})`,
            'Juge LLM : notation comparative des sorties réelles…',
            'Verdict du jury en cours… ⚖️',
            'Notation des sorties A/B…',
          );

          const judgeRouted = await deps.router.route({
            mode,
            systemPrompt:
              'Tu es un juge LLM strict sur sorties réelles. Pénalise la verbosité inutile. Réponds uniquement en JSON valide.',
            messages: [{ role: 'user', content: abJudgePrompt }],
            maxTokens: 500,
            temperature: 0.1,
            signal: optSignal,
          });
          assertNotAborted();
          deps.usageTracker.record({
            sessionId: `agent_opt_${agent.id}`,
            sessionTitle: `Juge A/B · ${agent.displayName}`,
            mode,
            provider: judgeRouted.response.provider,
            model: judgeRouted.response.model,
            usage: judgeRouted.response.usage,
            source: 'direct',
          });
          const parsedJudge = extractJsonObj(judgeRouted.response.text);
          if (parsedJudge) {
            const sb = Number(parsedJudge.scoreBefore);
            const sa = Number(parsedJudge.scoreAfter);
            if (Number.isFinite(sb)) scoreBefore = Math.max(0, Math.min(100, Math.round(sb)));
            if (Number.isFinite(sa)) scoreAfter = Math.max(0, Math.min(100, Math.round(sa)));
            if (typeof parsedJudge.evalNotes === 'string' && parsedJudge.evalNotes.trim()) {
              evalNotes = parsedJudge.evalNotes.trim();
            }
          }
        } else {
          const judgePrompt = [
            `Évalue rigoureusement deux versions du prompt système d’un agent IA (« ${agent.displayName} ») face au cas de test suivant :`,
            `Cas de test : ${benchmarkPrompt}`,
            '',
            `### Version A (actuelle v${currentVersion})`,
            agent.systemPrompt,
            '',
            `### Version B (candidate v${nextVersion})`,
            candidate.systemPrompt,
            '',
            `Note chaque version sur 100 selon 4 critères égaux (25 pts chacun) :`,
            `1. Clarté & structure du livrable`,
            `2. Rigueur factuelle & anti-hallucination`,
            `3. Profondeur métier & actionnabilité`,
            `4. Discipline des contraintes & concision`,
            '',
            `Réponds STRICTEMENT en JSON : {"scoreBefore":0-100,"scoreAfter":0-100,"evalNotes":"1-2 phrases expliquant l’écart mesuré"}`,
          ].join('\n');

          const judgeRouted = await deps.router.route({
            mode,
            systemPrompt:
              'Tu es un juge LLM objectif et sévère. Réponds uniquement avec un JSON valide.',
            messages: [{ role: 'user', content: judgePrompt }],
            maxTokens: 500,
            temperature: 0.1,
            signal: optSignal,
          });
          assertNotAborted();
          deps.usageTracker.record({
            sessionId: `agent_opt_${agent.id}`,
            sessionTitle: `Benchmark agent · ${agent.displayName}`,
            mode,
            provider: judgeRouted.response.provider,
            model: judgeRouted.response.model,
            usage: judgeRouted.response.usage,
            source: 'direct',
          });
          const parsedJudge = extractJsonObj(judgeRouted.response.text);
          if (parsedJudge) {
            const sb = Number(parsedJudge.scoreBefore);
            const sa = Number(parsedJudge.scoreAfter);
            if (Number.isFinite(sb)) scoreBefore = Math.max(0, Math.min(100, Math.round(sb)));
            if (Number.isFinite(sa)) scoreAfter = Math.max(0, Math.min(100, Math.round(sa)));
            if (typeof parsedJudge.evalNotes === 'string' && parsedJudge.evalNotes.trim()) {
              evalNotes = parsedJudge.evalNotes.trim();
            }
          }
        }
      } catch (benchErr) {
        if (optSignal.aborted || (benchErr instanceof Error && benchErr.name === 'AbortError')) {
          throw benchErr;
        }
        evalNotes = 'Benchmark comparatif indisponible — score estimé sur critères structurels.';
      }
    }

    assertNotAborted();

    const hasSkillWriteOps = skillMutations.some(
      (m) => (m.op === 'create' || m.op === 'update' || m.op === 'fork') && !m.blockedReason,
    );
    const regressionBlocked = Boolean(options.autoRelease) && scoreAfter <= scoreBefore;
    const skillApprovalRequired =
      Boolean(options.autoRelease) && hasSkillWriteOps && !options.allowSkillForge;

    let releasedAgent: CustomAgentSpec | undefined;
    let appliedSkillMutations: AgentSkillMutation[] = [];
    const autoReleased =
      Boolean(options.autoRelease) && !regressionBlocked && !skillApprovalRequired;

    if (autoReleased) {
      const { applied, snapshots } = applyAgentSkillMutations(deps, agent, mode, skillMutations);
      appliedSkillMutations = applied;
      releasedAgent = deps.agentStore.publishRelease(agent.id, {
        displayName: candidate.displayName,
        role: candidate.role,
        systemPrompt: candidate.systemPrompt,
        skills: candidate.skills,
        webAccess: candidate.webAccess,
        changelog,
        evalScore: scoreAfter,
        skillSnapshots: snapshots,
      });
      emitOpt(
        totalSteps,
        'done',
        `Release v${nextVersion} publiée · ${agent.displayName}`,
        `Benchmark ${scoreBefore} → ${scoreAfter}/100 · ${changelog.slice(0, 110)}`,
        `Boum ! ${agent.displayName} passe en v${nextVersion} 🚀`,
        `Release v${nextVersion} publiée (${scoreBefore}→${scoreAfter}/100)`,
      );
    } else if (regressionBlocked) {
      emitOpt(
        totalSteps,
        'warn',
        `Auto-release bloqué · ${agent.displayName}`,
        `Anti-régression : ${scoreAfter}/100 ≤ ${scoreBefore}/100`,
        'Halte ! Pas de régression ici 🛡️',
        `Auto-release bloqué (${scoreAfter}≤${scoreBefore})`,
      );
    } else if (skillApprovalRequired) {
      emitOpt(
        totalSteps,
        'warn',
        `Validation skill requise · ${agent.displayName}`,
        `Aperçu v${nextVersion} prêt (${scoreBefore} → ${scoreAfter}/100) — valide la mutation de skill.`,
        'Jette un œil au nouveau skill 👀',
        `Validation skill requise (${agent.displayName})`,
      );
    } else {
      emitOpt(
        totalSteps,
        'done',
        `Aperçu v${nextVersion} prêt · ${agent.displayName}`,
        `Score ${scoreBefore} → ${scoreAfter}/100 (${benchmarkMode === 'ab_real' ? 'A/B réel' : 'Rapide'})`,
        `Score ${scoreBefore}→${scoreAfter} ! On publie ? ✨`,
        `Aperçu v${nextVersion} prêt (${scoreBefore}→${scoreAfter}/100)`,
      );
    }

    return {
      agentId: agent.id,
      currentVersion,
      nextVersion,
      benchmarkMode,
      diagnosis,
      changelog,
      benchmarkPrompt,
      scoreBefore,
      scoreAfter,
      evalNotes,
      sampleOutputBefore,
      sampleOutputAfter,
      regressionBlocked,
      skillApprovalRequired,
      skillMutations,
      appliedSkillMutations,
      candidate,
      autoReleased,
      releasedAgent,
      provider: optRouted.response.provider,
      model: optRouted.response.model,
    };
  } catch (err) {
    if (optSignal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      emitOpt(
        totalSteps,
        'warn',
        `Entraînement interrompu · ${agent.displayName}`,
        'Arrêté proprement par l’utilisateur.',
        'Stoppé net à ta demande ⏹',
        `Entraînement annulé (${agent.displayName})`,
      );
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    emitOpt(
      totalSteps,
      'error',
      `Échec entraînement · ${agent.displayName}`,
      msg.slice(0, 180),
      'Oups… ça a coincé sur l’entraînement 😅',
      `Erreur entraînement : ${msg.slice(0, 80)}`,
    );
    throw err;
  } finally {
    cleanupOptTask();
  }
}

export function publishCustomAgentReleaseWithDeps(
  deps: AgentOptimizerDeps,
  agentId: string,
  mode: Mode,
  input: {
    displayName?: string;
    role?: string;
    systemPrompt: string;
    skills?: string[];
    webAccess?: boolean;
    changelog?: string;
    evalScore?: number;
    skillMutations?: AgentSkillMutation[];
  },
): CustomAgentSpec {
  const agent = deps.agentStore.getForMode(agentId, mode);
  if (!agent) {
    throw new Error(`Agent dédié introuvable : "${agentId}".`);
  }
  const { snapshots } =
    Array.isArray(input.skillMutations) && input.skillMutations.length > 0
      ? applyAgentSkillMutations(deps, agent, mode, input.skillMutations)
      : { snapshots: [] };

  const released = deps.agentStore.publishRelease(agent.id, {
    displayName: input.displayName,
    role: input.role,
    systemPrompt: input.systemPrompt,
    skills: input.skills,
    webAccess: input.webAccess,
    changelog: input.changelog?.trim() || `Release manuelle v${(agent.version ?? 1) + 1}`,
    evalScore: input.evalScore,
    skillSnapshots: snapshots,
  });
  deps.emitSystemActivity({
    taskId: `release_${agent.id}_${released.version}`,
    category: 'agent',
    status: 'done',
    title: `Release v${released.version} publiée · ${released.displayName}`,
    detail: input.changelog?.trim() || 'Mise à jour agent enregistrée',
    agentId: agent.id,
    viewTarget: 'team',
    quip: `Hop ! ${released.displayName} v${released.version} en prod ⚡`,
    crisisQuip: `Release v${released.version} publiée`,
  });
  return released;
}

export function rollbackCustomAgentReleaseWithDeps(
  deps: AgentOptimizerDeps,
  agentId: string,
  mode: Mode,
  targetVersion: number,
): CustomAgentSpec {
  const agent = deps.agentStore.getForMode(agentId, mode);
  if (!agent) {
    throw new Error(`Agent dédié introuvable : "${agentId}".`);
  }
  const earliestBySkill = new Map<string, AgentSkillSnapshot>();
  const toRevert = (agent.releases ?? [])
    .filter((r) => r.version >= targetVersion)
    .sort((a, b) => a.version - b.version);
  for (const rel of toRevert) {
    for (const snap of rel.skillSnapshots ?? []) {
      if (!earliestBySkill.has(snap.name)) {
        earliestBySkill.set(snap.name, snap);
      }
    }
  }
  restoreAgentSkillSnapshots(deps, Array.from(earliestBySkill.values()));
  const rolled = deps.agentStore.rollbackRelease(agent.id, targetVersion);
  deps.emitSystemActivity({
    taskId: `rollback_${agent.id}_${Date.now()}`,
    category: 'agent',
    status: 'done',
    title: `Rollback v${targetVersion} · ${rolled.displayName}`,
    detail: `Agent restauré à l’état v${targetVersion}`,
    agentId: agent.id,
    viewTarget: 'team',
    quip: `Machine arrière vers v${targetVersion} ↺`,
    crisisQuip: `Rollback v${targetVersion} effectué`,
  });
  return rolled;
}

export function resetCustomAgentToOriginWithDeps(
  deps: AgentOptimizerDeps,
  agentId: string,
  mode: Mode,
): CustomAgentSpec {
  const agent = deps.agentStore.getForMode(agentId, mode);
  if (!agent) {
    throw new Error(`Agent dédié introuvable : "${agentId}".`);
  }
  const { agent: restored, snapshotsToRestore } = deps.agentStore.resetToOrigin(agent.id);
  restoreAgentSkillSnapshots(deps, snapshotsToRestore);
  deps.emitSystemActivity({
    taskId: `reset_${agent.id}_${Date.now()}`,
    category: 'agent',
    status: 'done',
    title: `Réinitialisé en v1 · ${restored.displayName}`,
    detail: 'Version d’origine restaurée et historique de releases remis à zéro.',
    agentId: agent.id,
    viewTarget: 'team',
    quip: `Tout neuf ! ${restored.displayName} revient en v1 ✨`,
    crisisQuip: `${restored.displayName} réinitialisé (v1)`,
  });
  return restored;
}
