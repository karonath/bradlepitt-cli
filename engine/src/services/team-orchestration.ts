import path from 'node:path';
import { CustomAgentStore, CreateCustomAgentInput } from '../agent-store.js';
import { readLocalFileSmartAsync } from '../brad-actions.js';
import { BrainLoader } from '../brain-loader.js';
import { SystemCheckpointStore } from '../checkpoint-store.js';
import { DlpShield } from '../dlp-shield.js';
import { FeatureFlagsStore } from '../feature-flags.js';
import { FolderStore } from '../folder-store.js';
import { MemoryStore } from '../memory-store.js';
import { PolicyGate } from '../policy-gate.js';
import { SecretsVault } from '../secrets-vault.js';
import { ShadowDiffReport, ShadowWorkspaceStore } from '../shadow-workspace.js';
import { TeamDispatcher, TeamRunRecord } from '../team-dispatcher.js';
import { runLocalTerminalCommand } from '../terminal-runner.js';
import { TraceLog } from '../trace-log.js';
import {
  AdHocAgentInput,
  CustomAgentSpec,
  FeatureFlags,
  FilesystemZones,
  FolderRecord,
  LlmProviderAdapter,
  MemoryRecallHit,
  Mode,
  PolicyError,
  ProviderId,
  SessionRecord,
} from '../types.js';
import { BudgetSoftStopError, UsageTracker } from '../usage-tracker.js';
import { executeAuthorizedWebSearch } from '../web-search.js';

export interface TeamOrchestrationDeps {
  workspaceRoot: string;
  vaultPaths: Partial<Record<Mode, string>>;
  filesystemZones?: FilesystemZones;
  sessions: Map<string, SessionRecord>;
  providers: Record<ProviderId, LlmProviderAdapter>;
  policyGate: PolicyGate;
  usageTracker: UsageTracker;
  folderStore: FolderStore;
  memoryStore: MemoryStore;
  agentStore: CustomAgentStore;
  featureFlags: FeatureFlagsStore;
  dlpShield: DlpShield;
  secrets: SecretsVault;
  traceLog: TraceLog;
  brainLoader: BrainLoader;
  teamDispatcher: TeamDispatcher;
  shadowWorkspaces?: ShadowWorkspaceStore;
  checkpointStore?: SystemCheckpointStore;
  globalCrisisMode: boolean;
  assertFeatureEnabled: (feature: keyof FeatureFlags, label: string) => void;
  upsertCustomAgent: (input: CreateCustomAgentInput) => CustomAgentSpec;
  buildSystemPrompt: (
    mode: Mode,
    crisisMode: boolean,
    activateSkills: string[],
    options: {
      folderAncestors?: FolderRecord[];
      pins?: SessionRecord['pins'];
      compactedSummary?: string;
      recalledMemories?: MemoryRecallHit[];
    },
  ) => { systemPrompt: string };
  resolveSessionWorkspaceRoot: (session: SessionRecord) => string;
  registerAbortableTask: (
    taskId: string,
    externalSignal?: AbortSignal,
  ) => { signal: AbortSignal; cleanup: () => void };
  persistSession: (session: SessionRecord) => void;
  notifySolutionAdaptation: (input: {
    key: string;
    category: 'ollama' | 'team' | 'connector' | 'memory' | 'chat' | 'training' | 'agent' | 'system';
    status: 'done' | 'warn';
    title: string;
    detail: string;
    viewTarget?: 'chat' | 'team' | 'models' | 'connectors' | 'memory' | 'meeting';
    quip: string;
    crisisQuip: string;
  }) => void;
}

export interface DispatchTeamOptions {
  sessionId: string;
  task: string;
  archetypeIds?: string[];
  customAgents?: AdHocAgentInput[];
  saveAgents?: boolean;
  activateSkills?: string[];
  crisisModeOverride?: boolean;
  bypassBudgetStop?: boolean;
  signal?: AbortSignal;
  skipConsolidation?: boolean;
  skipSessionAppend?: boolean;
  debateRound?: boolean;
  webFetchImpl?: typeof fetch;
}

export async function dispatchTeamWithDeps(
  deps: TeamOrchestrationDeps,
  options: DispatchTeamOptions,
): Promise<TeamRunRecord> {
  deps.assertFeatureEnabled('teamAgents', 'Équipe multi-agents');
  const session = deps.sessions.get(options.sessionId);
  if (!session) {
    throw new Error(`Conversation inconnue : "${options.sessionId}".`);
  }

  const budgetGate = deps.usageTracker.checkBudgetGate();
  if (budgetGate.status === 'soft_stop' && !options.bypassBudgetStop) {
    throw new BudgetSoftStopError(
      budgetGate.reason ?? 'Plafond budget atteint (équipe multi-agents).',
      {
        monthPct: budgetGate.monthPct,
        todayPct: budgetGate.todayPct,
        ollamaAvailable: Boolean(deps.providers.ollama?.isConfigured()),
        isTeam: true,
      },
    );
  }

  // Si demandé, persiste les agents sur-mesure dans le registre souverain du mode verrouillé
  if (options.saveAgents && Array.isArray(options.customAgents)) {
    for (const raw of options.customAgents.slice(0, 5)) {
      if (!raw.displayName?.trim()) continue;
      deps.upsertCustomAgent({
        id: raw.id,
        displayName: raw.displayName,
        role: raw.role || raw.displayName,
        systemPrompt:
          raw.systemPrompt ||
          `Tu es l’agent dédié ${raw.displayName}. Rôle : ${raw.role || raw.displayName}.`,
        scope: session.mode,
        folderId: session.folderId ?? null,
        skills: raw.skills,
        defaultModelTier: raw.defaultModelTier ?? 'primary',
        toolsAccess: raw.toolsAccess ?? 'readonly',
        webAccess: Boolean(raw.webAccess ?? false),
      });
    }
  }

  const crisisMode =
    options.crisisModeOverride ?? (session.crisisMode || deps.globalCrisisMode);
  const folderAncestors = deps.folderStore.getAncestorChain(session.folderId);
  const folderChainIds = folderAncestors.map((f) => f.id);
  const recalledMemories = deps.featureFlags.isEnabled('hybridMemory')
    ? await deps.memoryStore.searchRelevantHybrid(session.mode, options.task, {
        boostFolderIds: folderChainIds.length > 0 ? folderChainIds : undefined,
        limit: 5,
        minScore: 0.14,
      })
    : [];

  const { systemPrompt } = deps.buildSystemPrompt(
    session.mode,
    crisisMode,
    options.activateSkills ?? [],
    {
      folderAncestors,
      pins: session.pins,
      compactedSummary: session.compactedSummary,
      recalledMemories,
    },
  );

  const effectiveWs = deps.resolveSessionWorkspaceRoot(session);

  // Construit un brief contexte projet + Knowledge Base RAG compact pour armer chaque sous-agent
  const ctxParts: string[] = [];
  if (folderAncestors.length > 0) {
    ctxParts.push(`Dossier projet : ${folderAncestors.map((f) => f.name).join(' / ')}`);
    const ws = deps.folderStore.getEffectiveWorkspacePath(session.folderId);
    if (ws) ctxParts.push(`Workspace local : ${ws}`);
    for (const anc of folderAncestors) {
      if (anc.brief) ctxParts.push(`Brief (${anc.name}) : ${anc.brief}`);
      for (const p of anc.pins) ctxParts.push(`Épingle [${p.kind.toUpperCase()}] : ${p.text}`);
    }
  }
  for (const p of session.pins ?? []) {
    ctxParts.push(`Épingle session [${p.kind.toUpperCase()}] : ${p.text}`);
  }
  if (recalledMemories.length > 0) {
    ctxParts.push(
      'Knowledge Base & Mémoire rappelées :\n' +
        recalledMemories
          .map((m) => `- [${m.category.toUpperCase()}] ${m.title} : ${m.excerpt}`)
          .join('\n'),
    );
  }

  const savedAgents = deps.agentStore.list(session.mode);
  const resolveSkillBodies = (skillNames: string[]): string => {
    const extraDirs = [deps.memoryStore.getForgedSkillsDir()];
    if (deps.vaultPaths[session.mode]) {
      extraDirs.unshift(path.join(deps.vaultPaths[session.mode]!, 'skills'));
    }
    const chunks: string[] = [];
    for (const sName of skillNames.slice(0, 4)) {
      const doc = deps.brainLoader.loadSkillContent(sName, extraDirs);
      if (doc) chunks.push(`### Skill : ${doc.name}\n${doc.body.slice(0, 3500)}`);
    }
    return chunks.join('\n\n');
  };

  const executeReadOnlyTool = async (call: {
    kind: 'file_read' | 'memory_search' | 'ls' | 'git_status' | 'web_search';
    arg: string;
  }): Promise<{ ok: boolean; label: string; output: string }> => {
    try {
      if (call.kind === 'web_search') {
        if (!deps.featureFlags.isEnabled('webSearch')) {
          return {
            ok: false,
            label: `web_search("${call.arg.slice(0, 28)}")`,
            output: 'Recherche Web désactivée dans les paramètres globaux du Cockpit.',
          };
        }
        const dlpScan = deps.dlpShield.scanText(call.arg);
        if (dlpScan.findings.size > 0) {
          const labels = Array.from(dlpScan.findings.values())
            .map((f) => f.label)
            .join(', ');
          return {
            ok: false,
            label: `web_search(BLOQUÉ DLP)`,
            output: `Requête Web bloquée par le Bouclier Anti-Fuite (DLP) : ${labels || 'donnée sensible détectée'}. Reformule sans donnée confidentielle.`,
          };
        }
        const braveKey = deps.secrets.getRaw('search:brave_api_key');
        const claudeBin = deps.secrets.getRaw('llm:claude_code_bin');
        const allowClaudeFallback = deps.policyGate.isProviderAllowed(
          session.mode,
          'claude-code',
        );
        const searchRes = await executeAuthorizedWebSearch({
          query: call.arg,
          mode: session.mode,
          braveApiKey: braveKey,
          claudeCodeBin: claudeBin,
          allowClaudeNativeFallback: allowClaudeFallback,
          maxResults: 4,
          readTopPages: 1,
          fetchImpl: options.webFetchImpl,
        });
        deps.traceLog.record({
          traceId: `ws_team_${Date.now().toString(36)}`,
          sessionId: options.sessionId,
          mode: session.mode,
          kind: 'web_search',
          label: 'team_web_search',
          status:
            searchRes.status === 'ok' || searchRes.status === 'empty'
              ? 'ok'
              : searchRes.status === 'blocked'
                ? 'warn'
                : 'error',
          provider: searchRes.provider,
          durationMs: searchRes.durationMs,
          detail: `status=${searchRes.status}${searchRes.code ? ` code=${searchRes.code}` : ''} results=${searchRes.results.length}`,
        });
        if (searchRes.status === 'blocked' || searchRes.status === 'error') {
          return {
            ok: false,
            label: `⚠️ web_search ${searchRes.status.toUpperCase()} (${searchRes.code ?? searchRes.provider})`,
            output: `Recherche Web en statut ${searchRes.status} (${searchRes.code ?? 'ERR'} · ${searchRes.provider}) : ${searchRes.message ?? 'Échec fournisseur'}. Ne pas interpréter comme « 0 résultat ».`,
          };
        }
        const lines = searchRes.results.map(
          (r, i) =>
            `${i + 1}. ${r.title}${r.publishedAt ? ` (${r.publishedAt})` : ''} (${r.url})\n   ${r.snippet}`,
        );
        if (searchRes.readSources.length > 0) {
          lines.push(
            '',
            'Extrait source principale :',
            searchRes.readSources[0].excerpt.slice(0, 1200),
          );
        }
        return {
          ok: true,
          label:
            searchRes.status === 'empty'
              ? `🌐 web_search("${call.arg.slice(0, 32)}") · aucun résultat (${searchRes.provider})`
              : `🌐 web_search("${call.arg.slice(0, 32)}") · ${searchRes.results.length} source(s) (${searchRes.provider})`,
          output:
            lines.length > 0
              ? lines.join('\n')
              : `Aucun résultat Web trouvé (${searchRes.provider} · statut: empty).`,
        };
      }
      if (call.kind === 'memory_search') {
        const hits = await deps.memoryStore.searchRelevantHybrid(
          session.mode,
          call.arg || options.task,
          {
            boostFolderIds: folderChainIds.length > 0 ? folderChainIds : undefined,
            limit: 5,
            minScore: 0.1,
          },
        );
        return {
          ok: true,
          label: `memory_search("${call.arg.slice(0, 32)}")`,
          output:
            hits.length > 0
              ? hits.map((h) => `[${h.category}] ${h.title}: ${h.excerpt}`).join('\n')
              : 'Aucune fiche mémoire correspondante.',
        };
      }
      if (call.kind === 'file_read') {
        const res = await readLocalFileSmartAsync({
          filePath: call.arg,
          workspaceRoot: effectiveWs,
          mode: session.mode,
          policyGate: deps.policyGate,
          zones: deps.filesystemZones,
          maxChars: 12_000,
        });
        return {
          ok: true,
          label: `file_read(${path.basename(res.resolvedPath)})`,
          output: res.content,
        };
      }
      if (call.kind === 'ls' || call.kind === 'git_status') {
        const safeCmd =
          call.kind === 'git_status'
            ? 'git status -sb'
            : call.arg && !/[;&|`$<>]/.test(call.arg)
              ? `ls -la ${call.arg}`
              : 'ls -la';
        const res = await runLocalTerminalCommand({
          command: safeCmd,
          cwd: effectiveWs,
          approved: false,
          mode: session.mode,
          policyGate: deps.policyGate,
          zones: deps.filesystemZones,
          signal: options.signal,
        });
        return {
          ok: res.exitCode === 0,
          label: safeCmd,
          output: res.stdout || res.stderr || '(sortie vide)',
        };
      }
      return { ok: false, label: call.kind, output: 'Outil inconnu.' };
    } catch (err) {
      return {
        ok: false,
        label: `${call.kind}(${call.arg.slice(0, 24)})`,
        output: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const { signal: teamSignal, cleanup: cleanupTeamTask } = deps.registerAbortableTask(
    `team_sess_${session.id}`,
    options.signal,
  );
  let run: TeamRunRecord;
  try {
    run = await deps.teamDispatcher.dispatch({
      sessionId: session.id,
      mode: session.mode,
      task: options.task,
      archetypeIds: options.archetypeIds ?? [],
      savedAgents,
      customAgents: options.customAgents,
      sessionHistory: session.messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      bradSystemPrompt: systemPrompt,
      projectContextBlock: ctxParts.length > 0 ? ctxParts.join('\n') : undefined,
      resolveSkillBodies,
      executeReadOnlyTool,
      createShadowWorkspace: (runId) => {
        if (!deps.shadowWorkspaces || !effectiveWs) return null;
        if (!deps.featureFlags.isEnabled('fileEditing')) return null;
        return deps.shadowWorkspaces.create(runId, effectiveWs);
      },
      signal: teamSignal,
      debateRound: options.debateRound ?? true,
      skipConsolidation: options.skipConsolidation,
    });
  } finally {
    cleanupTeamTask();
  }

  for (const agent of run.agents) {
    if (agent.status === 'completed' && agent.provider && agent.model) {
      deps.usageTracker.record({
        sessionId: session.id,
        mode: session.mode,
        provider: agent.provider,
        model: agent.model,
        usage: agent.usage,
        source: 'team_subagent',
      });
    }
  }
  if (run.consolidationProvider && run.consolidationModel) {
    const subIn = run.agents.reduce((s, a) => s + a.usage.inputTokens, 0);
    const subOut = run.agents.reduce((s, a) => s + a.usage.outputTokens, 0);
    deps.usageTracker.record({
      sessionId: session.id,
      mode: session.mode,
      provider: run.consolidationProvider,
      model: run.consolidationModel,
      usage: {
        inputTokens: Math.max(0, run.totalUsage.inputTokens - subIn),
        outputTokens: Math.max(0, run.totalUsage.outputTokens - subOut),
      },
      source: 'team_consolidation',
    });
  }

  if (run.consolidatedReply && !options.skipSessionAppend) {
    const now = new Date().toISOString();
    const teamLabel = run.agents.map((a) => a.displayName).join(', ');
    session.messages.push(
      {
        role: 'user',
        content: `[Équipe : ${teamLabel}] ${options.task}`,
        timestamp: now,
      },
      { role: 'assistant', content: run.consolidatedReply, timestamp: now },
    );
    session.updatedAt = now;
    deps.persistSession(session);
  }

  return run;
}

export function readTeamShadowFileComparisonWithDeps(
  deps: Pick<TeamOrchestrationDeps, 'teamDispatcher' | 'shadowWorkspaces' | 'policyGate' | 'filesystemZones'>,
  runId: string,
  relPath: string,
  mode: Mode,
): {
  runId: string;
  relPath: string;
  sourceAbsPath: string;
  originalContent: string;
  proposedContent: string;
  kind: 'added' | 'modified';
} {
  const run = deps.teamDispatcher.getRun(runId);
  if (!run) {
    throw new Error(`Run d’équipe inconnu : "${runId}".`);
  }
  if (run.mode !== mode) {
    throw new PolicyError(
      'POLICY_DENIED_SCOPE',
      `Étanchéité PRO/PERSO : impossible d’inspecter un diff ${run.mode.toUpperCase()} depuis une session ${mode.toUpperCase()}.`,
      { runId, runMode: run.mode, requestedMode: mode },
    );
  }
  const shadow = deps.shadowWorkspaces?.get(runId);
  if (!shadow) {
    throw new Error(`Aucune sandbox active trouvée pour le run "${runId}".`);
  }
  const cmp = shadow.readFileComparison(relPath);
  if (deps.filesystemZones) {
    deps.policyGate.assertFileAccessAllowed(
      mode,
      'read',
      cmp.sourceAbsPath,
      deps.filesystemZones,
    );
  }
  return { runId, ...cmp };
}

export function applyTeamShadowDiffWithDeps(
  deps: Pick<
    TeamOrchestrationDeps,
    | 'teamDispatcher'
    | 'shadowWorkspaces'
    | 'policyGate'
    | 'filesystemZones'
    | 'checkpointStore'
    | 'workspaceRoot'
    | 'notifySolutionAdaptation'
  >,
  runId: string,
  options: { mode: Mode; approved: boolean },
): {
  runId: string;
  appliedFiles: string[];
  checkpointId?: string;
  shadowResult: ShadowDiffReport;
} {
  if (!options.approved) {
    throw new PolicyError(
      'POLICY_TIER2_APPROVAL_REQUIRED',
      'Validation explicite (Tier 2) requise avant d’appliquer le diff Shadow Workspace.',
      { runId },
    );
  }
  const run = deps.teamDispatcher.getRun(runId);
  if (!run) {
    throw new Error(`Run d’équipe inconnu : "${runId}".`);
  }
  if (run.mode !== options.mode) {
    throw new PolicyError(
      'POLICY_DENIED_SCOPE',
      `Étanchéité PRO/PERSO : impossible d’appliquer un diff ${run.mode.toUpperCase()} depuis une session ${options.mode.toUpperCase()}.`,
      { runId, runMode: run.mode, requestedMode: options.mode },
    );
  }
  const shadow = deps.shadowWorkspaces?.get(runId);
  if (!shadow) {
    throw new Error(`Aucune sandbox active trouvée pour le run "${runId}".`);
  }
  const res = shadow.applyToSource({
    mode: run.mode,
    policyGate: deps.policyGate,
    filesystemZones: deps.filesystemZones,
    checkpointStore: deps.checkpointStore,
    bradWorkspaceRoot: deps.workspaceRoot,
  });
  const nextReport = shadow.buildDiffReport();
  deps.teamDispatcher.updateRunShadowResult(runId, nextReport);
  deps.notifySolutionAdaptation({
    key: `shadow_${runId}`,
    category: 'team',
    status: 'done',
    title: `Diff Shadow Workspace appliqué (${res.appliedFiles.length} fichier(s))`,
    detail: res.appliedFiles.join(', '),
    viewTarget: 'team',
    quip: `Diff sandbox vérifié et appliqué proprement (${res.appliedFiles.length} fichier(s)) ✅`,
    crisisQuip: `Shadow diff appliqué (${res.appliedFiles.length} fichier(s))`,
  });
  return {
    runId,
    appliedFiles: res.appliedFiles,
    ...(res.checkpointId ? { checkpointId: res.checkpointId } : {}),
    shadowResult: nextReport,
  };
}

export function discardTeamShadowDiffWithDeps(
  deps: Pick<TeamOrchestrationDeps, 'teamDispatcher' | 'shadowWorkspaces'>,
  runId: string,
): { ok: boolean; runId: string } {
  const run = deps.teamDispatcher.getRun(runId);
  const discarded = deps.shadowWorkspaces?.discard(runId) ?? false;
  if (run?.shadowResult) {
    deps.teamDispatcher.updateRunShadowResult(runId, {
      ...run.shadowResult,
      status: 'discarded',
    });
  }
  return { ok: discarded || Boolean(run), runId };
}
