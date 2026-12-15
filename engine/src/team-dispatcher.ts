import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { AdaptiveCapabilityMatrix } from './model-health.js';
import { MultiLlmRouter } from './router.js';
import { ShadowDiffReport, ShadowWorkspaceSession } from './shadow-workspace.js';
import {
  AdHocAgentInput,
  CustomAgentSpec,
  FallbackNotice,
  LlmMessage,
  Mode,
  ModelTarget,
  ProviderId,
  SubAgentToolCallSummary,
  TokenUsage,
} from './types.js';

export interface AgentArchetype {
  id: string;
  displayName: string;
  role: string;
  defaultModelTier: 'primary' | 'fast_or_local';
  access: 'read_only' | 'workspace_write_only';
  maxParallel: number;
}

export type AgentRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed';

export interface SubAgentRunState {
  agentId: string;
  archetypeId: string;
  displayName: string;
  role: string;
  isCustom?: boolean;
  savedAgentId?: string;
  systemPrompt?: string;
  skills?: string[];
  toolsAccess?: 'none' | 'readonly';
  webAccess?: boolean;
  toolCalls?: SubAgentToolCallSummary[];
  status: AgentRunStatus;
  provider?: ProviderId;
  model?: string;
  currentAction: string;
  prompt?: string;
  partialOutput?: string;
  usage: TokenUsage;
  elapsedMs: number;
  fallbackNotice: FallbackNotice | null;
  output?: string;
  error?: string;
}

export interface TeamRunRecord {
  runId: string;
  sessionId: string;
  mode: Mode;
  task: string;
  status: 'running' | 'consolidating' | 'completed' | 'failed';
  startedAt: string;
  completedAt?: string;
  agents: SubAgentRunState[];
  /** Tableau noir partagé alimenté par les vérifications réelles des sous-agents */
  blackboard?: string[];
  /** Rapport Shadow Workspace (diffs isolés + preuves de build/tests) prêt pour validation humaine */
  shadowResult?: ShadowDiffReport;
  /** Vrai si au moins un sous-agent a consulté le Web (propage le taint anti-prompt-injection au tour Brad) */
  usedExternalWeb?: boolean;
  totalUsage: TokenUsage;
  consolidationPartialOutput?: string;
  consolidatedReply?: string;
  consolidationProvider?: ProviderId;
  consolidationModel?: string;
  consolidationFallback?: FallbackNotice | null;
}

export interface TeamStreamEvent {
  type:
  | 'snapshot'
  | 'run_started'
  | 'agent_updated'
  | 'consolidation_started'
  | 'run_completed';
  timestamp: string;
  runId?: string;
  sessionId?: string;
  agent?: SubAgentRunState;
  run?: TeamRunRecord;
  runs?: TeamRunRecord[];
}

export type SubAgentReadOnlyToolExecutor = (call: {
  kind: 'file_read' | 'memory_search' | 'ls' | 'git_status' | 'web_search';
  arg: string;
}) => Promise<{ ok: boolean; label: string; output: string }>;

export interface DispatchTeamOptions {
  sessionId: string;
  mode: Mode;
  task: string;
  archetypeIds?: string[];
  /** Agents dédiés persistants disponibles pour le mode verrouillé de la session. */
  savedAgents?: CustomAgentSpec[];
  /** Agents sur-mesure créés « from scratch » par Brad ou l'utilisateur pour cette mission. */
  customAgents?: AdHocAgentInput[];
  sessionHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
  bradSystemPrompt: string;
  projectContextBlock?: string;
  resolveSkillBodies?: (skillNames: string[]) => string;
  executeReadOnlyTool?: SubAgentReadOnlyToolExecutor;
  signal?: AbortSignal;
  /** Timeout individuel par sous-agent (défaut 90 s) pour qu'un agent bloqué ne fige jamais l'équipe. */
  subagentTimeoutMs?: number;
  /** Plafond tokens (input+output) par sous-agent pour éviter toute dérive (défaut 120 000). */
  maxTokensPerAgent?: number;
  /** Active un Round 2 de critique croisée rapide entre les sous-agents avant consolidation Brad (défaut: true si >= 2 agents). */
  debateRound?: boolean;
  /** Factory créant un Shadow Workspace isolé pour le run si un agent builder/shadowWrite est présent. */
  createShadowWorkspace?: (runId: string) => ShadowWorkspaceSession | null;
  /** Quand Brad consolide lui-même dans sa boucle ReAct, évite un 2e appel LLM redondant. */
  skipConsolidation?: boolean;
}

interface ResolvedTeamMember {
  id: string;
  displayName: string;
  role: string;
  systemPrompt?: string;
  mission?: string;
  skills: string[];
  defaultModelTier: 'primary' | 'fast_or_local';
  preferredTarget?: ModelTarget;
  toolsAccess: 'none' | 'readonly';
  shadowWrite: boolean;
  webAccess: boolean;
  isCustom: boolean;
  savedAgentId?: string;
}

interface ParsedRosterYaml {
  archetypes?: AgentArchetype[];
}

const MAX_PERSISTED_RUNS = 25;
const MAX_SUBAGENT_TOOL_STEPS = 2;
const MAX_SHADOW_BUILDER_STEPS = 4;
const AGENT_TOOL_TAG_RE = /<agent_tool>\s*([\s\S]*?)\s*<\/agent_tool>/i;

type ParsedSubAgentToolCall =
  | { kind: 'file_read' | 'memory_search' | 'ls' | 'git_status' | 'web_search'; arg: string }
  | { kind: 'shadow_write'; arg: string; path: string; content: string }
  | { kind: 'shadow_edit'; arg: string; path: string; target: string; replacement: string }
  | { kind: 'shadow_verify'; arg: string; command: string };

function parseAgentToolTag(rawText: string): {
  cleanText: string;
  toolCall: ParsedSubAgentToolCall | null;
} {
  const m = rawText.match(AGENT_TOOL_TAG_RE);
  if (!m) return { cleanText: rawText.trim(), toolCall: null };
  const cleanText = rawText.replace(AGENT_TOOL_TAG_RE, '').trim();
  try {
    const parsed = JSON.parse(m[1].trim()) as {
      kind?: string;
      arg?: unknown;
      path?: unknown;
      query?: unknown;
      content?: unknown;
      target?: unknown;
      replacement?: unknown;
      command?: unknown;
    };
    const kind = parsed.kind;
    if (
      kind === 'file_read' ||
      kind === 'memory_search' ||
      kind === 'ls' ||
      kind === 'git_status' ||
      kind === 'web_search'
    ) {
      const arg = String(parsed.arg ?? parsed.path ?? parsed.query ?? '').trim().slice(0, 320);
      return { cleanText, toolCall: { kind, arg } };
    }
    if (kind === 'shadow_write' && typeof parsed.path === 'string' && typeof parsed.content === 'string') {
      const p = parsed.path.trim().slice(0, 260);
      return { cleanText, toolCall: { kind: 'shadow_write', arg: p, path: p, content: parsed.content } };
    }
    if (
      kind === 'shadow_edit' &&
      typeof parsed.path === 'string' &&
      typeof parsed.target === 'string' &&
      typeof parsed.replacement === 'string'
    ) {
      const p = parsed.path.trim().slice(0, 260);
      return {
        cleanText,
        toolCall: {
          kind: 'shadow_edit',
          arg: p,
          path: p,
          target: parsed.target,
          replacement: parsed.replacement,
        },
      };
    }
    if (kind === 'shadow_verify') {
      const cmd = String(parsed.command ?? parsed.arg ?? '').trim().slice(0, 300);
      if (cmd) {
        return { cleanText, toolCall: { kind: 'shadow_verify', arg: cmd, command: cmd } };
      }
    }
  } catch {
    // Ignore malformed tool tag
  }
  return { cleanText, toolCall: null };
}

export class TeamDispatcher {
  private readonly router: MultiLlmRouter;
  private archetypes: AgentArchetype[];
  private readonly events = new EventEmitter();
  private readonly runs = new Map<string, TeamRunRecord>();
  private readonly filePath?: string;
  private readonly getCapabilityMatrix?: (mode: Mode) => AdaptiveCapabilityMatrix;

  constructor(
    router: MultiLlmRouter,
    rosterYaml: string | null,
    stateDir?: string,
    getCapabilityMatrix?: (mode: Mode) => AdaptiveCapabilityMatrix,
  ) {
    this.router = router;
    this.archetypes = this.parseRoster(rosterYaml);
    this.getCapabilityMatrix = getCapabilityMatrix;
    this.events.setMaxListeners(100);
    if (stateDir) {
      this.filePath = path.join(path.resolve(stateDir), 'team-runs.json');
      this.loadPersistedRuns();
    }
  }

  reloadRoster(rosterYaml: string | null): void {
    this.archetypes = this.parseRoster(rosterYaml);
  }

  private loadPersistedRuns(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const items = JSON.parse(raw) as TeamRunRecord[];
      if (!Array.isArray(items)) return;
      for (const item of items.slice(0, MAX_PERSISTED_RUNS)) {
        if (!item?.runId || !item?.sessionId) continue;
        if (item.status === 'running' || item.status === 'consolidating') {
          item.status = 'failed';
          item.completedAt = item.completedAt ?? new Date().toISOString();
          item.agents = (item.agents ?? []).map((a) =>
            a.status === 'running' || a.status === 'queued'
              ? { ...a, status: 'failed', currentAction: 'Interrompu (redémarrage moteur)' }
              : a,
          );
        }
        this.runs.set(item.runId, item);
      }
    } catch {
      // Repart proprement si fichier corrompu
    }
  }

  private persistRuns(): void {
    if (!this.filePath) return;
    const ordered = this.listRuns().slice(0, MAX_PERSISTED_RUNS);
    const compact = ordered.map((r) => ({
      ...r,
      consolidationPartialOutput: r.consolidatedReply ? undefined : r.consolidationPartialOutput,
      agents: r.agents.map((a) => ({
        ...a,
        partialOutput: a.output ? undefined : a.partialOutput,
      })),
    }));
    atomicWriteJsonSync(this.filePath, compact);
  }

  removeBySession(sessionId: string): number {
    let removed = 0;
    for (const [id, run] of Array.from(this.runs.entries())) {
      if (run.sessionId === sessionId) {
        this.runs.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) this.persistRuns();
    return removed;
  }

  private parseRoster(rosterYaml: string | null): AgentArchetype[] {
    if (!rosterYaml) return [];
    const parsed = YAML.parse(rosterYaml) as ParsedRosterYaml | null;
    return parsed?.archetypes ?? [];
  }

  listArchetypes(): AgentArchetype[] {
    return this.archetypes;
  }

  listRuns(sessionId?: string): TeamRunRecord[] {
    const all = Array.from(this.runs.values()).sort((a, b) =>
      b.startedAt.localeCompare(a.startedAt),
    );
    return sessionId ? all.filter((r) => r.sessionId === sessionId) : all;
  }

  getRun(runId: string): TeamRunRecord | undefined {
    return this.runs.get(runId);
  }

  updateRunShadowResult(runId: string, shadowResult: ShadowDiffReport): TeamRunRecord | undefined {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    run.shadowResult = shadowResult;
    this.persistRuns();
    this.emit({
      type: 'run_completed',
      runId,
      sessionId: run.sessionId,
      run: structuredClone(run),
    });
    return run;
  }

  subscribe(listener: (event: TeamStreamEvent) => void): () => void {
    this.events.on('event', listener);
    return () => {
      this.events.off('event', listener);
    };
  }

  private emit(event: Omit<TeamStreamEvent, 'timestamp'>): void {
    this.events.emit('event', {
      ...event,
      timestamp: new Date().toISOString(),
    });
  }

  private resolveMembers(options: DispatchTeamOptions): ResolvedTeamMember[] {
    const members: ResolvedTeamMember[] = [];
    const savedById = new Map((options.savedAgents ?? []).map((a) => [a.id, a]));
    const seenIds = new Set<string>();

    // 1. Agents sur-mesure créés « from scratch » pour cette mission
    // Durcissement Red-Team : principe de moindre privilège strict pour tout agent ad-hoc
    // (shadowWrite=false, webAccess=false, défaut toolsAccess='none', zéro usurpation d'agent sauvegardé)
    for (const raw of (options.customAgents ?? []).slice(0, 5)) {
      const name = (raw.displayName || '').trim().slice(0, 64);
      if (!name) continue;
      const baseSlug =
        (raw.id || name)
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 32) || `custom-${members.length + 1}`;
      // Interdit toute usurpation d'un agent sauvegardé différent validé par l'utilisateur
      const savedMatch = savedById.get(baseSlug);
      const isDifferentSavedAgent =
        Boolean(savedMatch) &&
        (raw.systemPrompt?.trim() || '') !== (savedMatch?.systemPrompt?.trim() || '');
      let slug = isDifferentSavedAgent ? `${baseSlug.slice(0, 26)}-adhoc` : baseSlug;
      while (seenIds.has(slug)) {
        slug = `${slug.slice(0, 28)}-${members.length + 1}`;
      }
      members.push({
        id: slug,
        displayName: name,
        role: (raw.role || name).trim().slice(0, 180),
        systemPrompt: raw.systemPrompt?.trim(),
        mission: raw.mission?.trim(),
        skills: Array.isArray(raw.skills) ? raw.skills.filter(Boolean) : [],
        defaultModelTier:
          raw.defaultModelTier === 'fast_or_local' ? 'fast_or_local' : 'primary',
        preferredTarget: raw.preferredTarget,
        toolsAccess: raw.toolsAccess === 'readonly' ? ('readonly' as const) : ('none' as const),
        shadowWrite: false,
        webAccess: false,
        isCustom: true,
        savedAgentId: undefined,
      });
      seenIds.add(slug);
    }

    // 2. IDs sélectionnés (peuvent référencer un Agent Dédié sauvegardé OU un Archétype de base)
    for (const id of Array.from(new Set(options.archetypeIds ?? []))) {
      if (seenIds.has(id)) continue;
      const saved = savedById.get(id);
      if (saved) {
        members.push({
          id: saved.id,
          displayName: saved.displayName,
          role: saved.role,
          systemPrompt: saved.systemPrompt,
          skills: saved.skills ?? [],
          defaultModelTier: saved.defaultModelTier,
          preferredTarget: saved.preferredTarget,
          toolsAccess: saved.toolsAccess ?? 'readonly',
          shadowWrite: false,
          webAccess: Boolean(saved.webAccess ?? false),
          isCustom: true,
          savedAgentId: saved.id,
        });
        seenIds.add(id);
        continue;
      }
      const arch = this.archetypes.find((a) => a.id === id);
      if (arch) {
        members.push({
          id: arch.id,
          displayName: arch.displayName,
          role: arch.role,
          skills: [],
          defaultModelTier: arch.defaultModelTier,
          toolsAccess: 'readonly',
          shadowWrite: arch.access === 'workspace_write_only',
          webAccess: false,
          isCustom: false,
        });
        seenIds.add(id);
      }
    }

    return members.slice(0, 5);
  }

  /**
   * Lance une équipe ciblée (archétypes, agents dédiés persistants et/ou agents sur-mesure
   * créés à la volée) en parallèle dans le mode verrouillé, avec outils Tier 0 lecture seule
   * et suivi temps réel SSE, puis consolidation par BradLePiTt.
   */
  async dispatch(options: DispatchTeamOptions): Promise<TeamRunRecord> {
    const selected = this.resolveMembers(options);

    if (selected.length === 0) {
      const avail = [
        ...this.archetypes.map((a) => a.id),
        ...(options.savedAgents ?? []).map((a) => a.id),
      ];
      throw new Error(
        `Aucun agent valide sélectionné (disponibles : ${avail.join(', ')}).`,
      );
    }

    const runId = `run_${crypto.randomUUID().slice(0, 8)}`;
    const agents: SubAgentRunState[] = selected.map((member, idx) => ({
      agentId: `${member.id}_${idx + 1}`,
      archetypeId: member.id,
      displayName: member.displayName,
      role: member.role,
      isCustom: member.isCustom,
      savedAgentId: member.savedAgentId,
      systemPrompt: member.systemPrompt,
      skills: member.skills,
      toolsAccess: member.toolsAccess,
      webAccess: member.webAccess,
      toolCalls: [],
      status: 'queued',
      currentAction: 'En attente de démarrage…',
      usage: { inputTokens: 0, outputTokens: 0 },
      elapsedMs: 0,
      fallbackNotice: null,
    }));

    const run: TeamRunRecord = {
      runId,
      sessionId: options.sessionId,
      mode: options.mode,
      task: options.task,
      status: 'running',
      startedAt: new Date().toISOString(),
      agents,
      blackboard: [],
      totalUsage: { inputTokens: 0, outputTokens: 0 },
    };

    const subagentTimeoutMs = Math.max(200, options.subagentTimeoutMs ?? 90_000);
    const maxTokensPerAgent = Math.max(2_000, options.maxTokensPerAgent ?? 120_000);
    const hasShadowMember = selected.some((m) => m.shadowWrite);
    const shadowWs =
      hasShadowMember && typeof options.createShadowWorkspace === 'function'
        ? options.createShadowWorkspace(runId)
        : null;
    const buildAgentSignal = (): AbortSignal => {
      const timeoutSig = AbortSignal.timeout(subagentTimeoutMs);
      if (options.signal && typeof AbortSignal.any === 'function') {
        return AbortSignal.any([options.signal, timeoutSig]);
      }
      return options.signal ?? timeoutSig;
    };

    this.runs.set(runId, run);
    this.persistRuns();
    this.emit({
      type: 'run_started',
      runId,
      sessionId: options.sessionId,
      run: structuredClone(run),
    });

    // 1. Exécution parallèle des sous-agents (tous soumis au même mode verrouillé PRO/PERSO)
    await Promise.all(
      selected.map(async (member, index) => {
        const state = agents[index];
        const t0 = Date.now();
        const skillsText =
          member.skills.length > 0 && options.resolveSkillBodies
            ? options.resolveSkillBodies(member.skills)
            : '';
        const canUseLocalTools =
          member.toolsAccess === 'readonly' && typeof options.executeReadOnlyTool === 'function';
        const canUseShadowTools = Boolean(member.shadowWrite && shadowWs);
        const canUseWeb =
          member.webAccess === true && typeof options.executeReadOnlyTool === 'function';
        const canUseTools = canUseLocalTools || canUseWeb || canUseShadowTools;
        const maxStepsForMember = canUseShadowTools
          ? MAX_SHADOW_BUILDER_STEPS
          : MAX_SUBAGENT_TOOL_STEPS;
        const allowedToolKinds: string[] = [];
        if (canUseLocalTools) allowedToolKinds.push('file_read', 'memory_search', 'ls', 'git_status');
        if (canUseWeb) allowedToolKinds.push('web_search');
        if (canUseShadowTools) allowedToolKinds.push('shadow_write', 'shadow_edit', 'shadow_verify');
        const toolInstructions = canUseTools
          ? [
            `## Outils disponibles (max ${maxStepsForMember} appels)`,
            `Termine ta réponse temporaire par UNE SEULE balise <agent_tool>{...}</agent_tool> :`,
            ...(canUseLocalTools || canUseWeb
              ? [`- Lecture/diagnostic : <agent_tool>{"kind":"${allowedToolKinds.filter((k) => !k.startsWith('shadow_')).join('|')}","arg":"chemin ou requête"}</agent_tool>`]
              : []),
            ...(canUseShadowTools
              ? [
                '- **Shadow Workspace isolé (réseau coupé, zéro impact sur les vrais fichiers avant validation humaine)** :',
                '  - Créer/remplacer : <agent_tool>{"kind":"shadow_write","path":"chemin/relatif.ts","content":"..."}</agent_tool>',
                '  - Éditer un bloc : <agent_tool>{"kind":"shadow_edit","path":"chemin/relatif.ts","target":"ancien","replacement":"nouveau"}</agent_tool>',
                '  - Lancer build/tests en sandbox : <agent_tool>{"kind":"shadow_verify","command":"npm test"}</agent_tool>',
              ]
              : []),
            ...(canUseWeb
              ? [
                'Règle Web stricte : n’inclus JAMAIS de secret, clé API, nom client ou donnée confidentielle dans "web_search".',
              ]
              : []),
            'Une fois tes vérifications (et tests sandbox) terminées, livre ton rapport concis sans balise.',
          ].join('\n')
          : '';

        const subPrompt = [
          `Tu es l’agent spécialisé "${member.displayName}" de l’équipe BradLePiTt.`,
          `Rôle strict : ${member.role}`,
          ...(member.systemPrompt
            ? ['', '## Instructions dédiées de cet agent', member.systemPrompt]
            : []),
          `Mode verrouillé de la session : ${options.mode.toUpperCase()} (étanchéité absolue PRO/PERSO).`,
          `Produis une contribution structurée, factuelle et concise (distingue faits vérifiés, hypothèses et risques/inconnues). Tu rends ta copie à BradLePiTt, pas directement à l’utilisateur.`,
          ...(skillsText ? ['', '## Compétences embarquées', skillsText] : []),
          ...(toolInstructions ? ['', toolInstructions] : []),
          ...(options.projectContextBlock
            ? ['', '## Contexte projet & Knowledge Base du dossier', options.projectContextBlock]
            : []),
        ].join('\n');

        const agentMission = member.mission
          ? `Mission globale : ${options.task}\n\nTa sous-mission dédiée : ${member.mission}`
          : options.task;

        state.status = 'running';
        state.prompt = `${subPrompt}\n\n---\n${agentMission}`;
        state.partialOutput = '';
        state.currentAction = `Analyse en cours (${member.displayName})…`;
        this.emit({
          type: 'agent_updated',
          runId,
          sessionId: options.sessionId,
          agent: { ...state },
        });

        let lastEmitTs = 0;
        const agentMessages: LlmMessage[] = [
          ...options.sessionHistory.slice(-6),
          { role: 'user', content: agentMission },
        ];
        const seenTools = new Set<string>();
        const agentSignal = buildAgentSignal();

        try {
          let finalOutput = '';
          for (let step = 0; step <= (canUseTools ? maxStepsForMember : 0); step += 1) {
            if (state.usage.inputTokens + state.usage.outputTokens >= maxTokensPerAgent) {
              finalOutput = `${finalOutput}\n\n[Budget tokens sous-agent atteint (${maxTokensPerAgent} tok) — clôture propre.]`.trim();
              break;
            }
            if (agentSignal.aborted) {
              const abortErr = new Error(
                options.signal?.aborted
                  ? 'Interrompu par l’utilisateur.'
                  : `Timeout sous-agent atteint (${subagentTimeoutMs} ms).`,
              );
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            // Adaptation dynamique multi-modèles : quand un modèle local réel est détecté,
            // construit une customChain complète (local réel + tous les clouds autorisés en filet)
            // sans court-circuiter le circuit-breaker de MultiLlmRouter.
            let dynamicCustomChain: ModelTarget[] | undefined;
            if (!member.preferredTarget && this.getCapabilityMatrix) {
              const matrix = this.getCapabilityMatrix(options.mode);
              const isCodeRole = /code|builder|dev|impl|refactor|archi/i.test(
                `${member.id} ${member.role}`,
              );
              const localChosen = matrix.local.ollamaRunning
                ? isCodeRole
                  ? matrix.local.codeModel ?? matrix.local.reasoningModel
                  : matrix.local.fastModel ?? matrix.local.reasoningModel
                : null;
              if (localChosen) {
                const localTarget: ModelTarget[] = [{ provider: 'ollama', model: localChosen }];
                const cloudTargets: ModelTarget[] = [
                  matrix.cloud.primaryTarget,
                  matrix.cloud.standardTarget,
                  matrix.cloud.fastTarget,
                  { provider: 'claude-code', model: 'sonnet' },
                  { provider: 'bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
                  { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
                  ...(options.mode === 'perso'
                    ? [{ provider: 'gemini' as const, model: 'gemini-2.5-pro' }]
                    : []),
                ].filter((t): t is ModelTarget => Boolean(t));

                const rawDyn =
                  member.defaultModelTier === 'fast_or_local'
                    ? [...localTarget, ...cloudTargets]
                    : [...cloudTargets, ...localTarget];
                const seen = new Set<string>();
                const deduped = rawDyn.filter((t) => {
                  const k = `${t.provider}::${t.model}`;
                  if (seen.has(k)) return false;
                  seen.add(k);
                  return true;
                });
                if (deduped.length > 0) {
                  dynamicCustomChain = deduped;
                }
              }
            }
            const routed = await this.router.route({
              mode: options.mode,
              systemPrompt: subPrompt,
              messages: agentMessages,
              preferredTarget: member.preferredTarget,
              customChain: dynamicCustomChain,
              forSubagent: member.defaultModelTier === 'fast_or_local',
              signal: agentSignal,
              onToken: (delta) => {
                state.partialOutput = (state.partialOutput ?? '') + delta;
                state.elapsedMs = Date.now() - t0;
                const nowTs = Date.now();
                if (nowTs - lastEmitTs >= 180) {
                  lastEmitTs = nowTs;
                  const tailLine = state.partialOutput
                    .replace(AGENT_TOOL_TAG_RE, '')
                    .trim()
                    .split('\n')
                    .filter(Boolean)
                    .pop()
                    ?.slice(0, 72);
                  if (tailLine) state.currentAction = tailLine;
                  this.emit({
                    type: 'agent_updated',
                    runId,
                    sessionId: options.sessionId,
                    agent: { ...state },
                  });
                }
              },
            });

            state.provider = routed.response.provider;
            state.model = routed.response.model;
            state.usage.inputTokens += routed.response.usage.inputTokens;
            state.usage.outputTokens += routed.response.usage.outputTokens;
            run.totalUsage.inputTokens += routed.response.usage.inputTokens;
            run.totalUsage.outputTokens += routed.response.usage.outputTokens;
            if (routed.fallbackNotice) state.fallbackNotice = routed.fallbackNotice;

            const parsed = parseAgentToolTag(routed.response.text);
            finalOutput = parsed.cleanText;

            if (
              canUseTools &&
              parsed.toolCall &&
              step < maxStepsForMember
            ) {
              const tc = parsed.toolCall;
              const key =
                tc.kind === 'shadow_write' || tc.kind === 'shadow_edit'
                  ? `${tc.kind}:${tc.path}:${step}`
                  : `${tc.kind}:${tc.arg}`;
              if (seenTools.has(key)) break;
              seenTools.add(key);

              const toolT0 = Date.now();
              state.currentAction = `Outil ${tc.kind}${tc.arg ? ` (${tc.arg.slice(0, 32)})` : ''}…`;
              this.emit({
                type: 'agent_updated',
                runId,
                sessionId: options.sessionId,
                agent: { ...state },
              });

              let toolRes: { ok: boolean; label: string; output: string };
              if (tc.kind === 'shadow_write' || tc.kind === 'shadow_edit' || tc.kind === 'shadow_verify') {
                if (!canUseShadowTools || !shadowWs) {
                  toolRes = {
                    ok: false,
                    label: tc.kind,
                    output: `Shadow Workspace non autorisé pour l’agent "${member.displayName}".`,
                  };
                } else {
                  try {
                    if (tc.kind === 'shadow_write') {
                      const w = shadowWs.writeFile(tc.path, tc.content);
                      toolRes = {
                        ok: true,
                        label: `🧪 shadow_write(${w.relPath})`,
                        output: `Fichier écrit en sandbox isolée : ${w.relPath} (${w.bytes} octets). Lance shadow_verify pour prouver le build/les tests.`,
                      };
                    } else if (tc.kind === 'shadow_edit') {
                      const e = shadowWs.editFile(tc.path, tc.target, tc.replacement);
                      toolRes = {
                        ok: true,
                        label: `🧪 shadow_edit(${e.relPath})`,
                        output: `Bloc modifié en sandbox isolée : ${e.relPath} (${e.occurrences} occurrence(s)). Lance shadow_verify pour valider.`,
                      };
                    } else {
                      const v = await shadowWs.runVerification(tc.command, 20_000, agentSignal);
                      toolRes = {
                        ok: v.ok,
                        label: `🧪 shadow_verify(${v.command} · exit ${v.exitCode})`,
                        output: v.outputPreview,
                      };
                    }
                  } catch (sErr) {
                    toolRes = {
                      ok: false,
                      label: `🧪 ${tc.kind}(${tc.arg.slice(0, 28)})`,
                      output: sErr instanceof Error ? sErr.message : String(sErr),
                    };
                  }
                }
              } else {
                // Garde-fou strict par agent : web_search exige webAccess=true, outils locaux exigent toolsAccess='readonly'
                const isWebCall = tc.kind === 'web_search';
                toolRes =
                  isWebCall && !canUseWeb
                    ? {
                      ok: false,
                      label: `web_search(${tc.arg.slice(0, 24)})`,
                      output: `Accès Web non autorisé pour l’agent "${member.displayName}" (active webAccess dans la Fabrique d’Agents).`,
                    }
                    : !isWebCall && !canUseLocalTools
                      ? {
                        ok: false,
                        label: tc.kind,
                        output: `Outils locaux Tier 0 désactivés pour l’agent "${member.displayName}".`,
                      }
                      : options.executeReadOnlyTool
                        ? await options.executeReadOnlyTool(tc)
                        : { ok: false, label: tc.kind, output: 'Exécuteur outil indisponible.' };
                if (isWebCall && toolRes.ok) {
                  run.usedExternalWeb = true;
                }
              }
              if (toolRes.ok) {
                run.blackboard = [
                  ...(run.blackboard ?? []),
                  `[${member.displayName} · ${toolRes.label}] ${toolRes.output.replace(/\s+/g, ' ').trim().slice(0, 220)}`,
                ].slice(-16);
              }
              state.toolCalls = [
                ...(state.toolCalls ?? []),
                {
                  kind: tc.kind,
                  arg: tc.arg,
                  label: toolRes.label,
                  ok: toolRes.ok,
                  preview: toolRes.output.slice(0, 400),
                  durationMs: Date.now() - toolT0,
                },
              ];
              state.partialOutput = '';
              agentMessages.push(
                { role: 'assistant', content: parsed.cleanText || `Je vérifie ${toolRes.label}.` },
                {
                  role: 'user',
                  content: `Résultat réel (${toolRes.label} · ${toolRes.ok ? 'OK' : 'ERREUR'}) :\n\`\`\`\n${toolRes.output.slice(0, 8000)}\n\`\`\`\n${step + 1 >= maxStepsForMember ? 'Dernière étape : livre maintenant ton rapport final sans relancer d’outil.' : 'Si tu as assez d’éléments, livre ton rapport final sans balise outil.'}`,
                },
              );
              continue;
            }
            break;
          }

          state.status = 'completed';
          state.elapsedMs = Date.now() - t0;
          state.output = finalOutput;
          state.partialOutput = finalOutput;
          state.currentAction = state.fallbackNotice
            ? `Terminé (${state.fallbackNotice.badge})`
            : 'Contribution livrée à BradLePiTt';
        } catch (err) {
          state.status = 'failed';
          state.elapsedMs = Date.now() - t0;
          state.error = err instanceof Error ? err.message : String(err);
          state.currentAction = `Échec : ${state.error.slice(0, 120)}`;
        }

        this.emit({
          type: 'agent_updated',
          runId,
          sessionId: options.sessionId,
          agent: { ...state },
        });
      }),
    );

    // 1.4 Capture du rapport Shadow Workspace (diffs + preuves de tests sandboxés)
    if (shadowWs) {
      const shadowReport = shadowWs.buildDiffReport();
      if (shadowReport.changedFiles.length > 0 || shadowReport.verifications.length > 0) {
        run.shadowResult = shadowReport;
      } else {
        shadowWs.discard();
      }
    }

    // 1.5 Round 2 : critique croisée automatique sur le blackboard partagé + éventuel diff Shadow
    const completedForDebate = agents.filter((a) => a.status === 'completed' && a.output);
    const shouldDebate = Boolean(options.debateRound) && completedForDebate.length >= 2;
    if (shouldDebate && !options.signal?.aborted) {
      const shadowDigest =
        run.shadowResult && run.shadowResult.changedFiles.length > 0
          ? `\n\nDiff Shadow Workspace (${run.shadowResult.changedFiles.length} fichier(s), vérifications=${run.shadowResult.allVerificationsPassed ? 'VERTES' : 'INCOMPLÈTES/EN ÉCHEC'}) :\n${run.shadowResult.changedFiles
              .map((f) => `- ${f.relPath} (+${f.addedLines}/-${f.removedLines})`)
              .join('\n')}`
          : '';
      const blackboardSection =
        (run.blackboard && run.blackboard.length > 0
          ? `\n\nFaits vérifiés sur le blackboard partagé :\n${run.blackboard.map((b) => `- ${b}`).join('\n')}`
          : '') + shadowDigest;
      await Promise.all(
        completedForDebate.map(async (agentState) => {
          const peerSummaries = completedForDebate
            .filter((p) => p.agentId !== agentState.agentId)
            .map((p) => `- **${p.displayName} (${p.role})** : ${(p.output ?? '').slice(0, 700)}`)
            .join('\n');
          agentState.currentAction = 'Round 2 : critique croisée des pairs…';
          this.emit({
            type: 'agent_updated',
            runId,
            sessionId: options.sessionId,
            agent: { ...agentState },
          });
          try {
            const reviewRes = await this.router.route({
              mode: options.mode,
              systemPrompt: `Tu es ${agentState.displayName} (${agentState.role}). En 3 à 4 puces ultra-concises, pointe les contradictions, risques oubliés ou complémentarités dans les rapports de tes pairs.`,
              messages: [
                {
                  role: 'user',
                  content: `Mission : ${options.task}\n\nRapports de tes pairs :\n${peerSummaries}${blackboardSection}`,
                },
              ],
              preferredTarget:
                agentState.provider && agentState.model
                  ? { provider: agentState.provider, model: agentState.model }
                  : undefined,
              maxTokens: 350,
              signal: buildAgentSignal(),
            });
            agentState.usage.inputTokens += reviewRes.response.usage.inputTokens;
            agentState.usage.outputTokens += reviewRes.response.usage.outputTokens;
            run.totalUsage.inputTokens += reviewRes.response.usage.inputTokens;
            run.totalUsage.outputTokens += reviewRes.response.usage.outputTokens;
            const critique = reviewRes.response.text.trim();
            if (critique) {
              agentState.output = `${agentState.output}\n\n#### Critique croisée (Round 2)\n${critique}`;
              agentState.partialOutput = agentState.output;
            }
            agentState.currentAction = 'Contribution + critique croisée livrées';
            this.emit({
              type: 'agent_updated',
              runId,
              sessionId: options.sessionId,
              agent: { ...agentState },
            });
          } catch {
            // Critique croisée non bloquante
          }
        }),
      );
    }

    // 2. Consolidation et challenge final par BradLePiTt (ou retour direct si Brad consolide en ReAct)
    if (options.skipConsolidation) {
      run.status = agents.some((a) => a.status === 'completed') ? 'completed' : 'failed';
      run.completedAt = new Date().toISOString();
      this.persistRuns();
      this.emit({
        type: 'run_completed',
        runId,
        sessionId: options.sessionId,
        run: structuredClone(run),
      });
      return run;
    }

    run.status = 'consolidating';
    run.consolidationPartialOutput = '';
    this.emit({
      type: 'consolidation_started',
      runId,
      sessionId: options.sessionId,
      run: structuredClone(run),
    });

    const reportsBlock = agents
      .map((a) => {
        const badge = a.isCustom ? ' [Agent dédié]' : '';
        if (a.status === 'completed') {
          return `### Rapport — ${a.displayName}${badge} (${a.provider}/${a.model})\n${a.output}`;
        }
        return `### Rapport — ${a.displayName}${badge} (ÉCHEC)\nErreur : ${a.error}`;
      })
      .join('\n\n---\n\n');

    const shadowConsolidationNote =
      run.shadowResult && run.shadowResult.changedFiles.length > 0
        ? [
            `### 🧪 Shadow Workspace isolé (${run.shadowResult.changedFiles.length} fichier(s) modifié(s) · vérifications : ${run.shadowResult.allVerificationsPassed ? 'TOUTES VERTES ✅' : 'NON VALIDÉES ⚠️'})`,
            ...run.shadowResult.changedFiles.map(
              (f) => `- ${f.kind === 'added' ? '[CRÉÉ]' : '[MODIFIÉ]'} ${f.relPath} (+${f.addedLines}/-${f.removedLines})`,
            ),
            ...run.shadowResult.verifications.map(
              (v) => `- Vérification \`${v.command}\` : exit ${v.exitCode} (${v.durationMs} ms)`,
            ),
            'Note : ces changements sont encore isolés dans la sandbox et attendent la validation 1-clic de l’utilisateur (bouton Appliquer dans la Mindmap Équipe).',
          ].join('\n')
        : '';

    const consolidationMessage = [
      `Demande initiale de l'utilisateur :\n${options.task}`,
      `Rapports bruts de ton équipe d’agents :\n\n${reportsBlock}`,
      ...(shadowConsolidationNote ? [shadowConsolidationNote] : []),
      `Consolide ces apports en une seule réponse claire, orientée résultat, fidèle à ta voix BradLePiTt, en challengeant les angles morts de ton équipe et en ajoutant ton bloc "Faille / Contre-argument". Signale explicitement tout sous-agent en échec ou en fallback.`,
    ].join('\n\n');

    let lastConsEmit = 0;
    try {
      const consolidated = await this.router.route({
        mode: options.mode,
        systemPrompt: options.bradSystemPrompt,
        messages: [
          ...options.sessionHistory.slice(-6),
          { role: 'user', content: consolidationMessage },
        ],
        signal: options.signal,
        onToken: (delta) => {
          run.consolidationPartialOutput = (run.consolidationPartialOutput ?? '') + delta;
          const nowTs = Date.now();
          if (nowTs - lastConsEmit >= 200) {
            lastConsEmit = nowTs;
            this.emit({
              type: 'consolidation_started',
              runId,
              sessionId: options.sessionId,
              run: structuredClone(run),
            });
          }
        },
      });

      run.consolidatedReply = consolidated.response.text;
      run.consolidationProvider = consolidated.response.provider;
      run.consolidationModel = consolidated.response.model;
      run.consolidationFallback = consolidated.fallbackNotice;
      run.totalUsage.inputTokens += consolidated.response.usage.inputTokens;
      run.totalUsage.outputTokens += consolidated.response.usage.outputTokens;
      run.status = 'completed';
      run.completedAt = new Date().toISOString();
    } catch (err) {
      run.status = 'failed';
      run.completedAt = new Date().toISOString();
      run.consolidatedReply = `Échec de la consolidation par BradLePiTt : ${err instanceof Error ? err.message : String(err)}`;
    }

    this.persistRuns();
    this.emit({
      type: 'run_completed',
      runId,
      sessionId: options.sessionId,
      run: structuredClone(run),
    });

    return run;
  }
}
