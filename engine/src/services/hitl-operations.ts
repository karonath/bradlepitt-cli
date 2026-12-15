import { ConnectorActionResult, ConnectorManager } from '../connector-manager.js';
import { estimateTokens } from '../context-coach.js';
import { DlpShield } from '../dlp-shield.js';
import { FeatureFlagsStore } from '../feature-flags.js';
import { PolicyGate } from '../policy-gate.js';
import { SecretsVault } from '../secrets-vault.js';
import { CommandExecutionResult, runLocalTerminalCommand } from '../terminal-runner.js';
import { TraceLog } from '../trace-log.js';
import {
  ActivityTraceItem,
  BradActionKind,
  ExecutedBradActionSummary,
  ExecutedCommandSummary,
  ExecutedConnectorCallSummary,
  ExecutionPolicy,
  FeatureFlags,
  FilesystemZones,
  LlmProviderAdapter,
  ModelTarget,
  PolicyError,
  ProviderId,
  ResponseDepth,
  SessionRecord,
} from '../types.js';
import { BudgetSoftStopError, UsageTracker } from '../usage-tracker.js';
import {
  ClaudeWebSearchExecutor,
  executeAuthorizedWebSearch,
  formatWebSearchContextBlock,
  WebSearchResponse,
} from '../web-search.js';
import type { ChatTurnOptions, ChatTurnResult } from '../orchestrator.js';

export interface HitlOperationsDeps {
  sessions: Map<string, SessionRecord>;
  providers: Record<ProviderId, LlmProviderAdapter>;
  policyGate: PolicyGate;
  filesystemZones?: FilesystemZones;
  connectors: ConnectorManager;
  dlpShield: DlpShield;
  featureFlags: FeatureFlagsStore;
  usageTracker: UsageTracker;
  secrets: SecretsVault;
  traceLog: TraceLog;
  assertFeatureEnabled: (feature: keyof FeatureFlags, label: string) => void;
  setSessionExecutionPolicy: (sessionId: string, policy: ExecutionPolicy) => SessionRecord;
  resolveSessionWorkspaceRoot: (session: SessionRecord) => string;
  executeBradAction: (
    sessionId: string,
    input: {
      kind: BradActionKind;
      params: Record<string, unknown>;
      approved: boolean;
      autonomous: boolean;
    },
  ) => Promise<{ summary: ExecutedBradActionSummary; data?: unknown }>;
  chat: (options: ChatTurnOptions) => Promise<ChatTurnResult>;
}

export async function runAuthorizedActionWithDeps(
  deps: HitlOperationsDeps,
  options: {
    sessionId: string;
    kind: BradActionKind;
    params: Record<string, unknown>;
    approved: boolean;
    enableAutoFlow?: 'flow' | 'auto';
    originalQuestion?: string;
    depth?: ResponseDepth;
    preferredTarget?: ModelTarget;
    activateSkills?: string[];
    crisisModeOverride?: boolean;
    bypassBudgetStop?: boolean;
    signal?: AbortSignal;
    onToken?: (delta: string) => void;
    onStatus?: (status: { stage: string; label: string }) => void;
    onActivity?: (activity: ActivityTraceItem) => void;
    onStreamReset?: () => void;
    consumeNudges?: () => string[];
  },
): Promise<{ exec: ExecutedBradActionSummary; data?: unknown; turn: ChatTurnResult }> {
  if (options.enableAutoFlow) {
    deps.setSessionExecutionPolicy(options.sessionId, options.enableAutoFlow);
  }
  const t0 = Date.now();
  options.onStatus?.({ stage: 'tool_running', label: `Action validée : ${options.kind}…` });
  options.onActivity?.({
    id: 'approved_action',
    kind: 'action',
    label: `Action validée : ${options.kind}`,
    status: 'running',
    timestamp: new Date().toISOString(),
  });
  const res = await deps.executeBradAction(options.sessionId, {
    kind: options.kind,
    params: options.params,
    approved: options.approved,
    autonomous: false,
  });
  options.onActivity?.({
    id: 'approved_action',
    kind: 'action',
    label: res.summary.label,
    status: res.summary.ok ? 'done' : 'error',
    detail: res.summary.detail?.slice(0, 1200),
    durationMs: Date.now() - t0,
    timestamp: new Date().toISOString(),
  });

  const outputBlock = [
    `### ⚡ Action validée et exécutée : ${res.summary.label}`,
    res.summary.detail,
  ].join('\n');

  const question =
    options.originalQuestion?.trim() ||
    `Confirme l'action "${res.summary.label}" et indique si une suite est nécessaire.`;

  const currentSession = deps.sessions.get(options.sessionId);
  const prevCp = currentSession?.lastReActCheckpoint;
  const actKey = `act:${options.kind}:${JSON.stringify(options.params ?? {})}`;

  const turn = await deps.chat({
    sessionId: options.sessionId,
    message: question,
    depth: options.depth,
    preferredTarget: options.preferredTarget,
    activateSkills: options.activateSkills,
    crisisModeOverride: options.crisisModeOverride,
    bypassBudgetStop: options.bypassBudgetStop,
    skipInlineUrlScan: true,
    taintedSeed: Boolean(prevCp?.taintedByExternalContent),
    seedSeenToolKeys: Array.from(new Set([...(prevCp?.seenToolKeys ?? []), actKey])),
    resumeReActTail: prevCp?.status === 'paused_hitl' ? prevCp.agenticTail : undefined,
    executedActionsSeed: [res.summary],
    signal: options.signal,
    onToken: options.onToken,
    onStatus: options.onStatus,
    onActivity: options.onActivity,
    onStreamReset: options.onStreamReset,
    consumeNudges: options.consumeNudges,
    preResolvedAttachments: [
      {
        textBlock: outputBlock,
        summary: {
          kind: 'file',
          label: `⚡ ${res.summary.label}`,
          source: options.kind,
          estimatedTokens: estimateTokens(outputBlock),
          truncated: false,
        },
      },
    ],
  });

  return { exec: res.summary, data: res.data, turn };
}

export async function runAuthorizedConnectorCallWithDeps(
  deps: HitlOperationsDeps,
  options: {
    sessionId: string;
    connectorId: string;
    action: 'mcp_tool' | 'mcp_list_tools' | 'rest';
    toolName?: string;
    args?: Record<string, unknown>;
    method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    path?: string;
    body?: unknown;
    approved: boolean;
    enableAutoFlow?: 'flow' | 'auto';
    originalQuestion?: string;
    depth?: ResponseDepth;
    preferredTarget?: ModelTarget;
    activateSkills?: string[];
    crisisModeOverride?: boolean;
    bypassBudgetStop?: boolean;
    signal?: AbortSignal;
    onToken?: (delta: string) => void;
    onStatus?: (status: { stage: string; label: string }) => void;
    onActivity?: (activity: ActivityTraceItem) => void;
    onStreamReset?: () => void;
    consumeNudges?: () => string[];
  },
): Promise<{ exec: ConnectorActionResult; turn: ChatTurnResult }> {
  deps.assertFeatureEnabled('mcpConnectors', 'Connecteurs MCP & API');
  const session = deps.sessions.get(options.sessionId);
  if (!session) throw new Error(`Conversation inconnue : "${options.sessionId}".`);
  if (options.enableAutoFlow) {
    deps.setSessionExecutionPolicy(options.sessionId, options.enableAutoFlow);
  }

  const connDisplay = options.toolName ?? `${options.method ?? 'POST'} ${options.path ?? '/'}`;
  options.onStatus?.({ stage: 'tool_running', label: `Connecteur : ${connDisplay}…` });
  options.onActivity?.({
    id: 'approved_connector',
    kind: 'connector',
    label: `Connecteur : ${connDisplay}`,
    status: 'running',
    timestamp: new Date().toISOString(),
  });

  const exec = await deps.connectors.executeConnectorAction(
    options.connectorId,
    session.mode,
    {
      action: options.action,
      toolName: options.toolName,
      args: options.args,
      method: options.method,
      path: options.path,
      body: options.body,
      approved: options.approved,
    },
  );

  const summary: ExecutedConnectorCallSummary = {
    connectorId: exec.connectorId,
    connectorName: exec.connectorName,
    action: exec.action,
    label: exec.label,
    ok: exec.ok,
    status: exec.status,
    durationMs: exec.durationMs,
    outputPreview: deps.dlpShield.scanText(exec.outputPreview).redacted,
    autonomous: false,
  };

  options.onActivity?.({
    id: 'approved_connector',
    kind: 'connector',
    label: `${exec.connectorName} · ${exec.label}`,
    status: exec.ok ? 'done' : 'error',
    detail: summary.outputPreview.slice(0, 1200),
    durationMs: exec.durationMs,
    timestamp: new Date().toISOString(),
  });

  const outputBlock = [
    `### 🔌 Réponse Connecteur "${exec.connectorName}" (${exec.label} · ${exec.ok ? 'OK' : 'ERREUR'} · ${exec.durationMs} ms)`,
    `\`\`\`json\n${exec.outputText.slice(0, 18_000)}\n\`\`\``,
  ].join('\n');

  const question =
    options.originalQuestion?.trim() ||
    `Analyse le résultat de l’appel ${exec.label} sur ${exec.connectorName} et propose la suite.`;

  const prevCp = session.lastReActCheckpoint;
  const connLabel = options.toolName ?? `${options.method ?? 'GET'} ${options.path ?? '/'}`;
  const connKey = `conn:${options.connectorId}:${connLabel}:${JSON.stringify(options.args ?? {})}`;

  const turn = await deps.chat({
    sessionId: options.sessionId,
    message: question,
    depth: options.depth,
    preferredTarget: options.preferredTarget,
    activateSkills: options.activateSkills,
    crisisModeOverride: options.crisisModeOverride,
    bypassBudgetStop: options.bypassBudgetStop,
    skipInlineUrlScan: true,
    taintedSeed: true,
    seedSeenToolKeys: Array.from(new Set([...(prevCp?.seenToolKeys ?? []), connKey])),
    resumeReActTail: prevCp?.status === 'paused_hitl' ? prevCp.agenticTail : undefined,
    executedConnectorsSeed: [summary],
    signal: options.signal,
    onToken: options.onToken,
    onStatus: options.onStatus,
    onActivity: options.onActivity,
    onStreamReset: options.onStreamReset,
    consumeNudges: options.consumeNudges,
    preResolvedAttachments: [
      {
        textBlock: outputBlock,
        summary: {
          kind: 'file',
          label: `🔌 ${exec.connectorName} · ${exec.label}`,
          source: exec.connectorId,
          estimatedTokens: estimateTokens(outputBlock),
          truncated: exec.outputText.length > 18_000,
        },
      },
    ],
  });

  return { exec, turn };
}

export async function runAuthorizedCommandWithDeps(
  deps: HitlOperationsDeps,
  options: {
    sessionId: string;
    command: string;
    cwd?: string;
    approved: boolean;
    enableAutoFlow?: 'flow' | 'auto';
    originalQuestion?: string;
    depth?: ResponseDepth;
    preferredTarget?: ModelTarget;
    activateSkills?: string[];
    crisisModeOverride?: boolean;
    bypassBudgetStop?: boolean;
    signal?: AbortSignal;
    onToken?: (delta: string) => void;
    onStatus?: (status: { stage: string; label: string }) => void;
    onActivity?: (activity: ActivityTraceItem) => void;
    onStreamReset?: () => void;
    consumeNudges?: () => string[];
  },
): Promise<{ exec: CommandExecutionResult; turn: ChatTurnResult }> {
  deps.assertFeatureEnabled('terminalAccess', 'Terminal local');
  const session = deps.sessions.get(options.sessionId);
  if (!session) throw new Error(`Conversation inconnue : "${options.sessionId}".`);
  if (options.enableAutoFlow) {
    deps.setSessionExecutionPolicy(options.sessionId, options.enableAutoFlow);
  }

  const resolvedCwd = options.cwd || deps.resolveSessionWorkspaceRoot(session);
  options.onStatus?.({ stage: 'tool_running', label: `$ ${options.command}` });
  options.onActivity?.({
    id: 'approved_command',
    kind: 'terminal',
    label: `Terminal : $ ${options.command}`,
    status: 'running',
    timestamp: new Date().toISOString(),
  });
  const exec = await runLocalTerminalCommand({
    command: options.command,
    cwd: resolvedCwd,
    approved: options.approved,
    mode: session.mode,
    policyGate: deps.policyGate,
    zones: deps.filesystemZones,
    signal: options.signal,
  });
  options.onActivity?.({
    id: 'approved_command',
    kind: 'terminal',
    label: `Terminal : $ ${exec.command} (exit ${exec.exitCode})`,
    status: exec.exitCode === 0 ? 'done' : 'warn',
    detail:
      [exec.stdout, exec.stderr ? `[stderr]\n${exec.stderr}` : '']
        .filter(Boolean)
        .join('\n')
        .slice(0, 1200) || '(sortie vide)',
    durationMs: exec.durationMs,
    timestamp: new Date().toISOString(),
  });

  const cmdSummary: ExecutedCommandSummary = {
    command: exec.command,
    cwd: exec.cwd,
    tier: exec.tier,
    exitCode: exec.exitCode,
    stdout: exec.stdout,
    stderr: exec.stderr,
    durationMs: exec.durationMs,
    autonomous: false,
  };

  const outputBlock = [
    `### 💻 Sortie Terminal (${exec.tier} · exit ${exec.exitCode} · ${exec.durationMs} ms)`,
    `Commande : \`${exec.command}\` · Dossier : \`${exec.cwd}\``,
    exec.stdout ? `\`\`\`\n${exec.stdout}\n\`\`\`` : '(stdout vide)',
    ...(exec.stderr ? [`stderr :\n\`\`\`\n${exec.stderr}\n\`\`\``] : []),
    ...(exec.redactedSecretsCount > 0
      ? [`[${exec.redactedSecretsCount} motif(s) sensible(s) masqué(s) avant envoi LLM]`]
      : []),
  ].join('\n');

  const question =
    options.originalQuestion?.trim() ||
    `Analyse le résultat de la commande \`${exec.command}\` et propose la suite.`;

  const prevCp = session.lastReActCheckpoint;
  const cmdKey = `term:${resolvedCwd}:${options.command}`;

  const turn = await deps.chat({
    sessionId: options.sessionId,
    message: question,
    depth: options.depth,
    preferredTarget: options.preferredTarget,
    activateSkills: options.activateSkills,
    crisisModeOverride: options.crisisModeOverride,
    bypassBudgetStop: options.bypassBudgetStop,
    skipInlineUrlScan: true,
    taintedSeed: Boolean(prevCp?.taintedByExternalContent),
    seedSeenToolKeys: Array.from(new Set([...(prevCp?.seenToolKeys ?? []), cmdKey])),
    resumeReActTail: prevCp?.status === 'paused_hitl' ? prevCp.agenticTail : undefined,
    executedCommandsSeed: [cmdSummary],
    signal: options.signal,
    onToken: options.onToken,
    onStatus: options.onStatus,
    onActivity: options.onActivity,
    onStreamReset: options.onStreamReset,
    consumeNudges: options.consumeNudges,
    preResolvedAttachments: [
      {
        textBlock: outputBlock,
        summary: {
          kind: 'file',
          label: `$ ${exec.command.slice(0, 38)} (exit ${exec.exitCode})`,
          source: exec.cwd,
          estimatedTokens: estimateTokens(outputBlock),
          truncated: exec.truncated,
        },
      },
    ],
  });

  return { exec, turn };
}

export async function runAuthorizedWebSearchWithDeps(
  deps: HitlOperationsDeps,
  options: {
    sessionId: string;
    query: string;
    approved: boolean;
    originalQuestion?: string;
    readTopPages?: number;
    depth?: ResponseDepth;
    preferredTarget?: ModelTarget;
    activateSkills?: string[];
    crisisModeOverride?: boolean;
    bypassBudgetStop?: boolean;
    signal?: AbortSignal;
    onToken?: (delta: string) => void;
    onStatus?: (status: { stage: string; label: string }) => void;
    onActivity?: (activity: ActivityTraceItem) => void;
    onStreamReset?: () => void;
    consumeNudges?: () => string[];
    fetchImpl?: typeof fetch;
    claudeSearchImpl?: ClaudeWebSearchExecutor;
  },
): Promise<{ search: WebSearchResponse; turn: ChatTurnResult }> {
  deps.assertFeatureEnabled('webSearch', 'Recherche Web');
  if (!options.approved) {
    throw new PolicyError(
      'POLICY_TIER2_APPROVAL_REQUIRED',
      'Autorisation explicite requise avant toute recherche Web.',
      { action: 'web_search' },
    );
  }

  const session = deps.sessions.get(options.sessionId);
  if (!session) {
    throw new Error(`Conversation inconnue : "${options.sessionId}".`);
  }

  if (deps.featureFlags.isEnabled('dlpShield')) {
    const dlpScan = deps.dlpShield.scanText(options.query);
    if (dlpScan.findings.size > 0) {
      const labels = Array.from(dlpScan.findings.values())
        .map((f) => f.label)
        .join(', ');
      deps.traceLog.record({
        traceId: `ws_${Date.now().toString(36)}`,
        sessionId: options.sessionId,
        mode: session.mode,
        kind: 'web_search',
        label: 'web_search',
        status: 'warn',
        provider: 'none',
        durationMs: 0,
        detail: 'status=blocked code=DLP_BLOCKED results=0',
      });
      throw new PolicyError(
        'POLICY_DENIED_PATH',
        `Recherche Web bloquée par le Bouclier Anti-Fuite (DLP) : ${labels || 'donnée sensible détectée'}. Reformule sans donnée confidentielle.`,
        { reason: 'dlp_blocked' },
      );
    }
  }

  const isExplicitLocal = options.preferredTarget?.provider === 'ollama';
  const budgetGate = deps.usageTracker.checkBudgetGate();
  if (
    budgetGate.status === 'soft_stop' &&
    !options.bypassBudgetStop &&
    !isExplicitLocal
  ) {
    throw new BudgetSoftStopError(
      budgetGate.reason ?? 'Plafond budget atteint avant recherche Web.',
      {
        monthPct: budgetGate.monthPct,
        todayPct: budgetGate.todayPct,
        ollamaAvailable: Boolean(deps.providers.ollama?.isConfigured()),
      },
    );
  }

  const braveApiKey = deps.secrets.getRaw('search:brave_api_key');
  const claudeCodeBin = deps.secrets.getRaw('llm:claude_code_bin');
  const allowClaudeNativeFallback = deps.policyGate.isProviderAllowed(
    session.mode,
    'claude-code',
  );

  const wsT0 = Date.now();
  options.onStatus?.({
    stage: 'tool_running',
    label: `Recherche Web autorisée : ${options.query.slice(0, 48)}…`,
  });
  options.onActivity?.({
    id: 'approved_web_search',
    kind: 'action',
    label: `Recherche Web : ${options.query.slice(0, 60)}`,
    status: 'running',
    timestamp: new Date().toISOString(),
  });

  const search = await executeAuthorizedWebSearch({
    query: options.query,
    mode: session.mode,
    readTopPages: options.readTopPages ?? 0,
    braveApiKey,
    claudeCodeBin,
    allowClaudeNativeFallback,
    fetchImpl: options.fetchImpl,
    claudeSearchImpl: options.claudeSearchImpl,
  });

  options.onActivity?.({
    id: 'approved_web_search',
    kind: 'action',
    label:
      search.status === 'ok'
        ? `Web (${search.provider}) : ${search.results.length} source(s)`
        : `Web (${search.provider}) : ${search.status}`,
    status: search.status === 'error' || search.status === 'blocked' ? 'error' : 'done',
    detail: search.results
      .slice(0, 4)
      .map((r) => `${r.title} (${r.url})`)
      .join('\n'),
    durationMs: Date.now() - wsT0,
    timestamp: new Date().toISOString(),
  });

  deps.traceLog.record({
    traceId: `ws_${Date.now().toString(36)}`,
    sessionId: options.sessionId,
    mode: session.mode,
    kind: 'web_search',
    label: 'web_search',
    status:
      search.status === 'ok' || search.status === 'empty'
        ? 'ok'
        : search.status === 'blocked'
          ? 'warn'
          : 'error',
    provider: search.provider,
    durationMs: search.durationMs,
    detail: `status=${search.status}${search.code ? ` code=${search.code}` : ''} results=${search.results.length}`,
  });

  const contextBlock = [
    formatWebSearchContextBlock(search),
    '',
    search.status === 'blocked' || search.status === 'error'
      ? 'Consigne : signale explicitement à l’utilisateur que la recherche Web a été bloquée ou a échoué (avec le statut et le code), sans jamais la présenter comme « 0 source trouvée ».'
      : 'Consigne : réponds en t’appuyant sur ces sources Web datées, cite explicitement les URLs pertinentes et distingue faits vérifiés vs points restant à confirmer.',
  ].join('\n');

  const question =
    options.originalQuestion?.trim() ||
    `Synthétise les résultats de la recherche Web pour : "${search.query}"`;

  const attachmentLabel =
    search.status === 'blocked'
      ? `Web BLOQUÉ (${search.code ?? 'BLOCKED'} · ${search.provider})`
      : search.status === 'error'
        ? `Web ERREUR (${search.code ?? 'ERROR'} · ${search.provider})`
        : search.status === 'empty'
          ? `Web: ${search.query.slice(0, 42)} (aucun résultat · ${search.provider})`
          : `Web: ${search.query.slice(0, 42)} (${search.results.length} source(s) · ${search.provider})`;

  const prevCp = session.lastReActCheckpoint;
  const turn = await deps.chat({
    sessionId: options.sessionId,
    message: question,
    depth: options.depth,
    preferredTarget: options.preferredTarget,
    activateSkills: options.activateSkills,
    crisisModeOverride: options.crisisModeOverride,
    bypassBudgetStop: options.bypassBudgetStop,
    skipWebSearchProposal: true,
    skipInlineUrlScan: true,
    taintedSeed: true,
    resumeReActTail: prevCp?.agenticTail,
    seedSeenToolKeys: prevCp?.seenToolKeys,
    signal: options.signal,
    onToken: options.onToken,
    onStatus: options.onStatus,
    onActivity: options.onActivity,
    onStreamReset: options.onStreamReset,
    consumeNudges: options.consumeNudges,
    preResolvedAttachments: [
      {
        textBlock: contextBlock,
        summary: {
          kind: 'url',
          label: attachmentLabel,
          source: search.results[0]?.url ?? `web-search:${search.status}`,
          estimatedTokens: estimateTokens(contextBlock),
          truncated: false,
        },
      },
    ],
  });

  return { search, turn };
}
