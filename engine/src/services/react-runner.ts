import fs from 'node:fs';
import path from 'node:path';
import { ConnectorManager } from '../connector-manager.js';
import { ParsedBradMeta, parseBradResponseMeta } from '../context-coach.js';
import { DlpShield } from '../dlp-shield.js';
import { FeatureFlagsStore } from '../feature-flags.js';
import { expandUserPath } from '../input-resolver.js';
import { PolicyGate } from '../policy-gate.js';
import { CommandRiskTier, runLocalTerminalCommand } from '../terminal-runner.js';
import { mergeNativeToolCallsIntoMeta } from './native-tools.js';
import {
  ActivityTraceItem,
  AdHocAgentInput,
  BradActionKind,
  BradBatchToolItem,
  DlpScanReport,
  ExecutionPolicy,
  ExecutedBradActionSummary,
  ExecutedCommandSummary,
  ExecutedConnectorCallSummary,
  FilesystemZones,
  LlmMessage,
  PolicyError,
  RouterResult,
  SessionRecord,
} from '../types.js';

const ALWAYS_CONFIRM_ACTIONS = new Set<BradActionKind>([
  'folder_delete',
  'memory_delete',
  'ollama_install',
  'ollama_update_runtime',
  'ollama_uninstall',
  'ollama_delete',
  'meeting_start',
  'dlp_update',
  'feature_toggle',
  'skill_forge',
  'tool_forge',
  'automation_create',
  'agent_delete',
  'checkpoint_rollback',
  'checkpoint_restore_baseline',
]);

/** Actions Tier 0 qui mutent l'infrastructure ou la stratégie : bloquées en auto si le tour est tainté. */
const TAINT_BLOCKED_TIER0_ACTIONS = new Set<BradActionKind>([
  'set_routing_policy',
  'ollama_stop',
]);

/**
 * Seules les actions strictement lecture seule (zéro effet de bord) sont autorisées
 * à s'exécuter en parallèle dans un bloc `batch` de `<brad_meta>`.
 */
export const BATCH_SAFE_READONLY_ACTIONS = new Set<BradActionKind>([
  'file_read',
  'memory_search',
]);

export const BATCH_MAX_ITEMS = 4;

/**
 * Détecte un raté classique des LLM texte-seul (ex. Claude Code `--tools ""`) :
 * le modèle écrit « Oui, je lance l'inventaire maintenant… » mais oublie d'émettre
 * le bloc `<brad_meta>` exécutable (ni tool call natif, ni proposition HITL).
 */
export function detectPromisedActionWithoutToolCall(
  replyText: string,
  parsedMeta: ParsedBradMeta,
): boolean {
  if (
    parsedMeta.actionProposal ||
    parsedMeta.commandProposal ||
    parsedMeta.connectorProposal ||
    parsedMeta.webSearchProposal ||
    (parsedMeta.batch && parsedMeta.batch.length > 0)
  ) {
    return false;
  }
  const clean = replyText.trim();
  if (!clean || clean.length > 680) return false;
  // Si la réponse contient déjà un bloc de code ou plusieurs puces de résultat, elle a déjà livré du fond
  if (clean.includes('```') || (clean.match(/^\s*[-*•]\s+/gm)?.length ?? 0) >= 3) {
    return false;
  }
  // Si le modèle pose une question de confirmation à l'utilisateur, il attend une réponse, pas un outil
  if (/\?\s*$/.test(clean)) return false;

  const PROMISE_RE =
    /(?:\b(?:je\s+(?:lance|exécute|vérifie|inspecte|analyse|scanne|sonde|interroge|regarde|contrôle|vais\s+(?:lancer|exécuter|vérifier|inspecter|analyser|scanner|regarder))|j['’]exécute|j['’]inspecte|j['’]analyse|j['’]interroge|lancement\s+(?:de\s+l['’]|du\s+|des\s+|d['’])|en\s+cours\s+d['’](?:exécution|analyse|inspection|inventaire)|i['’]?ll\s+(?:run|check|inspect|analyze|execute)|running\s+(?:the\s+)?(?:command|check|inventory|scan))\b)/i;
  return PROMISE_RE.test(clean);
}

export function maxAgenticStepsForPolicy(policy: ExecutionPolicy): number {
  if (policy === 'auto') return 12;
  if (policy === 'flow') return 10;
  return 7;
}

/**
 * Les commandes Tier 2 (rm, mv, sudo, chmod, kill, git push/reset/clean, curl/wget/ssh/scp/rsync, redirections >)
 * ne sont JAMAIS auto-exécutées, quel que soit le mode : risque destructif ou d'exfiltration.
 */
export function canAutoExecuteCommand(
  policy: ExecutionPolicy,
  tier: CommandRiskTier | undefined,
  taintedByExternalContent = false,
): boolean {
  if (!tier || tier === 'blocked') return false;
  if (tier === 'tier0_readonly') return true;
  if (taintedByExternalContent) return false;
  if (tier === 'tier1_local') return policy === 'flow' || policy === 'auto';
  return false;
}

export function canAutoExecuteAction(
  policy: ExecutionPolicy,
  kind: BradActionKind,
  tier: 'tier0_autonomous' | 'tier2_approval',
  taintedByExternalContent = false,
): boolean {
  if (tier === 'tier0_autonomous') {
    if (taintedByExternalContent && TAINT_BLOCKED_TIER0_ACTIONS.has(kind)) {
      return false;
    }
    return true;
  }
  if (taintedByExternalContent) return false;
  if (ALWAYS_CONFIRM_ACTIONS.has(kind)) return false;
  if (policy === 'flow') return kind === 'file_edit' || kind === 'file_write';
  if (policy === 'auto') return true;
  return false;
}

/**
 * Connecteurs en écriture (Tier 2) : auto uniquement en mode 'auto' ET si aucun contenu externe non fiable
 * (sortie de connecteur, page Web, URL) n'a été injecté dans le tour (anti-exfiltration par prompt injection).
 */
export function canAutoExecuteConnector(
  policy: ExecutionPolicy,
  tier: 'tier0_readonly' | 'tier2_sensitive' | undefined,
  taintedByExternalContent = false,
): boolean {
  if (!tier) return false;
  if (tier === 'tier0_readonly') return true;
  return policy === 'auto' && !taintedByExternalContent;
}

const PROTECTED_BRAD_SUBDIRS = ['engine', 'brain', 'ui', 'state', 'vscode-extension'];

function resolveRealPathBestEffort(targetPath: string): string {
  try {
    if (fs.existsSync(targetPath)) return fs.realpathSync(targetPath);
    const parent = path.dirname(targetPath);
    if (fs.existsSync(parent)) {
      return path.join(fs.realpathSync(parent), path.basename(targetPath));
    }
  } catch {
    // Fallback lexical
  }
  return path.resolve(targetPath);
}

/**
 * Vrai si le chemin pointe dans le code / cerveau / état de Brad lui-même :
 * une auto-modification doit toujours passer par une validation humaine.
 */
export function isProtectedBradPath(absPath: string, bradRoot: string): boolean {
  const root = resolveRealPathBestEffort(bradRoot);
  const target = resolveRealPathBestEffort(absPath);
  return PROTECTED_BRAD_SUBDIRS.some((sub) => {
    const dir = path.join(root, sub);
    return target === dir || target.startsWith(dir + path.sep);
  });
}

/**
 * Garde-fou strict du batching parallèle :
 * n'autorise QUE les lectures sûres (file_read, memory_search, commandes Tier 0 ou Tier 1 en flow/auto,
 * connecteurs Tier 0 lecture seule). Refuse systématiquement toute écriture, édition ou suppression.
 */
export function isSafeParallelBatchItem(
  item: BradBatchToolItem,
  options: {
    executionPolicy: ExecutionPolicy;
    terminalEnabled: boolean;
    connectorsEnabled: boolean;
    taintedByExternalContent?: boolean;
    skipAutonomousCommand?: boolean;
    skipAutonomousConnector?: boolean;
    skipAutonomousAction?: boolean;
  },
): { allowed: boolean; reason?: string } {
  if (item.type === 'action') {
    if (options.skipAutonomousAction) {
      return { allowed: false, reason: 'actions autonomes désactivées sur ce tour' };
    }
    if (
      item.proposal.tier !== 'tier0_autonomous' ||
      !BATCH_SAFE_READONLY_ACTIONS.has(item.proposal.kind)
    ) {
      return {
        allowed: false,
        reason: `action "${item.proposal.kind}" non autorisée en batch parallèle (réservé aux lectures sûres)`,
      };
    }
    return { allowed: true };
  }

  if (item.type === 'command') {
    if (!options.terminalEnabled || options.skipAutonomousCommand) {
      return { allowed: false, reason: 'terminal autonome indisponible' };
    }
    if (item.proposal.tier === 'tier0_readonly') {
      return { allowed: true };
    }
    if (
      !options.taintedByExternalContent &&
      item.proposal.tier === 'tier1_local' &&
      (options.executionPolicy === 'flow' || options.executionPolicy === 'auto')
    ) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `commande "${item.proposal.command}" non autorisée en batch parallèle (tier ${item.proposal.tier ?? 'inconnu'})`,
    };
  }

  if (item.type === 'connector') {
    if (!options.connectorsEnabled || options.skipAutonomousConnector) {
      return { allowed: false, reason: 'connecteurs autonomes indisponibles' };
    }
    if (item.proposal.tier !== 'tier0_readonly') {
      return {
        allowed: false,
        reason: `connecteur "${item.proposal.connectorId}" en écriture interdit en batch parallèle`,
      };
    }
    return { allowed: true };
  }

  return { allowed: false, reason: 'type d’outil inconnu' };
}

export interface ReActRunnerDeps {
  workspaceRoot: string;
  filesystemZones?: FilesystemZones;
  policyGate: PolicyGate;
  featureFlags: FeatureFlagsStore;
  connectors: ConnectorManager;
  dlpShield: DlpShield;
  resolveSessionWorkspaceRoot: (session: SessionRecord) => string;
  executeBradAction: (
    sessionId: string,
    input: {
      kind: BradActionKind;
      params: Record<string, unknown>;
      approved: boolean;
      autonomous: boolean;
      signal?: AbortSignal;
    },
  ) => Promise<{
    summary: ExecutedBradActionSummary;
    needsFollowUp?: boolean;
    followUpBlock?: string;
    data?: unknown;
  }>;
  routeWithStream: (msgs: LlmMessage[]) => Promise<RouterResult>;
  emitActivity: (
    id: string,
    kind: ActivityTraceItem['kind'],
    label: string,
    status: ActivityTraceItem['status'],
    extra?: { detail?: string; durationMs?: number },
  ) => void;
  recordIntermediateUsage: (routed: RouterResult) => void;
}

export interface ReActLoopInput {
  session: SessionRecord;
  executionPolicy: ExecutionPolicy;
  initialHistory: LlmMessage[];
  initialRouted: RouterResult;
  initialParsedMeta: ParsedBradMeta;
  initialDlpReport: DlpScanReport | null;
  initialTaintedByExternalContent: boolean;
  executedCommands: ExecutedCommandSummary[];
  executedConnectors: ExecutedConnectorCallSummary[];
  executedActions: ExecutedBradActionSummary[];
  seedSeenToolKeys?: string[];
  skipAutonomousCommand?: boolean;
  skipAutonomousConnector?: boolean;
  skipAutonomousAction?: boolean;
  onStatus?: (status: { stage: string; label: string }) => void;
  onStreamReset?: () => void;
  consumeNudges?: () => string[];
  signal?: AbortSignal;
}

export interface ReActLoopResult {
  routed: RouterResult;
  parsedMeta: ParsedBradMeta;
  dlpReport: DlpScanReport | null;
  taintedByExternalContent: boolean;
  seenToolKeys: string[];
  unsavedCustomAgents: AdHocAgentInput[];
  /** Historique intermédiaire borné des étapes ReAct exécutées (pour reprise HITL sans perte de fil) */
  agenticTail: Array<{ role: 'user' | 'assistant'; content: string }>;
  stepsExecuted: number;
  pausedForApproval: boolean;
  pendingKind?: 'action' | 'command' | 'connector' | 'web_search';
  pendingSummary?: string;
}

/**
 * Moteur ReAct borné de BradLePiTt :
 * - Supporte à la fois le Tool Calling natif (Anthropic / Bedrock / Ollama) et le repli <brad_meta>
 * - Exécute en parallèle (Promise.all) jusqu'à 4 lectures sûres par bloc `batch` en 1 seul aller-retour LLM
 * - Enchaîne commandes terminal, connecteurs MCP/REST et actions Cockpit selon ExecutionPolicy (ask / flow / auto)
 * - Applique strictement PolicyGate PRO/PERSO, anti-boucle (seenToolKeys), anti-exfiltration et protection cœur Brad.
 */
export async function runBradReActLoop(
  deps: ReActRunnerDeps,
  input: ReActLoopInput,
): Promise<ReActLoopResult> {
  const { session, executionPolicy, executedCommands, executedConnectors, executedActions } =
    input;
  const MAX_AGENTIC_STEPS = maxAgenticStepsForPolicy(executionPolicy);
  const initialHistoryLen = input.initialHistory.length;
  const agenticHistory: LlmMessage[] = [...input.initialHistory];
  const seenToolKeys = new Set<string>(input.seedSeenToolKeys ?? []);
  const unsavedCustomAgents: AdHocAgentInput[] = [];
  let teamDispatchedThisTurn = false;
  let taintedByExternalContent = input.initialTaintedByExternalContent;
  let routed = input.initialRouted;
  let parsedMeta = input.initialParsedMeta;
  let dlpReport = input.initialDlpReport;
  let stepsExecuted = 0;
  let promisedRetryCount = 0;

  const parseRoutedMeta = (currentRouted: RouterResult, step: number): ParsedBradMeta => {
    const base = parseBradResponseMeta(currentRouted.response.text);
    const nativeCalls = currentRouted.response.toolCalls;
    if (Array.isArray(nativeCalls) && nativeCalls.length > 0) {
      deps.emitActivity(
        `step_${step}_native_tool`,
        'llm',
        `🔧 Tool-call natif (${nativeCalls.map((c) => c.name).join(', ')})`,
        'done',
        { detail: `${currentRouted.response.provider}/${currentRouted.response.model}` },
      );
      return mergeNativeToolCallsIntoMeta(base, nativeCalls);
    }
    return base;
  };

  const drainNudgeSuffix = (step: number): string => {
    const nudges = input.consumeNudges?.() ?? [];
    if (nudges.length === 0) return '';
    const joined = nudges.map((n) => `- ${n}`).join('\n');
    deps.emitActivity(
      `step_${step}_nudge`,
      'context',
      `💬 Consigne utilisateur en vol (${nudges.length})`,
      'done',
      { detail: joined.slice(0, 600) },
    );
    return `\n\n### 💬 Consigne utilisateur envoyée en direct pendant ton travail (prioritaire — intègre-la immédiatement) :\n${joined}`;
  };

  for (let step = 1; step <= MAX_AGENTIC_STEPS; step += 1) {
    if (input.signal?.aborted) break;
    const isFinalStep = step === MAX_AGENTIC_STEPS;
    const finalHint = isFinalStep
      ? '\n\n⚠️ Dernière étape d’observation atteinte : synthétise maintenant ta réponse finale complète sans relancer d’outil.'
      : executionPolicy === 'auto'
        ? '\n\nMode Autonome actif : si d’autres étapes sont nécessaires (terminal, édition de fichier, vérification, connecteur), enchaîne directement sans t’arrêter (ne répète jamais exactement le même appel). Sinon, livre la synthèse finale.'
        : executionPolicy === 'flow'
          ? '\n\nMode Flux continu actif : si d’autres étapes locales sont nécessaires (commande Tier 0/1, file_read, file_edit, file_write, tests), enchaîne directement sans t’arrêter (ne répète jamais exactement le même appel). Sinon, livre la synthèse finale.'
          : '\n\nSi tu as assez d’éléments, réponds directement à l’utilisateur. Sinon, tu peux enchaîner un autre outil lecture seule Tier 0 pertinent (ou un batch de lectures en parallèle, sans répéter exactement le même appel).';

    // 0) Batch parallèle de lectures sûres (max 4 outils en 1 seul aller-retour LLM)
    if (parsedMeta.batch && parsedMeta.batch.length > 0) {
      const candidates = parsedMeta.batch.slice(0, BATCH_MAX_ITEMS);
      const safeToRun: Array<{ idx: number; item: BradBatchToolItem; callKey: string }> = [];
      const blockedNotes: string[] = [];

      for (let i = 0; i < candidates.length; i += 1) {
        const item = candidates[i];
        const safety = isSafeParallelBatchItem(item, {
          executionPolicy,
          terminalEnabled: deps.featureFlags.isEnabled('terminalAccess'),
          connectorsEnabled: deps.featureFlags.isEnabled('mcpConnectors'),
          taintedByExternalContent,
          skipAutonomousCommand: input.skipAutonomousCommand,
          skipAutonomousConnector: input.skipAutonomousConnector,
          skipAutonomousAction: input.skipAutonomousAction,
        });
        if (!safety.allowed) {
          blockedNotes.push(`- [Refusé en batch #${i + 1}] ${safety.reason}`);
          continue;
        }
        const callKey =
          item.type === 'action'
            ? `act:${item.proposal.kind}:${JSON.stringify(item.proposal.params ?? {})}`
            : item.type === 'command'
              ? `term:${item.proposal.cwd || deps.resolveSessionWorkspaceRoot(session)}:${item.proposal.command}`
              : `conn:${item.proposal.connectorId}:${item.proposal.toolName ?? item.proposal.path ?? '/'}:${JSON.stringify(item.proposal.args ?? {})}`;
        if (seenToolKeys.has(callKey)) continue;
        seenToolKeys.add(callKey);
        safeToRun.push({ idx: i, item, callKey });
      }

      if (safeToRun.length === 0 && candidates.length > 0) {
        // Ne JAMAIS abandonner silencieusement un batch refusé en autonomie :
        // promeut le 1er élément refusé en proposition unitaire pour déclencher la carte HITL !
        const firstBlocked = candidates[0];
        if (firstBlocked.type === 'command' && !parsedMeta.commandProposal) {
          parsedMeta.commandProposal = firstBlocked.proposal;
        } else if (firstBlocked.type === 'action' && !parsedMeta.actionProposal) {
          parsedMeta.actionProposal = firstBlocked.proposal;
        } else if (firstBlocked.type === 'connector' && !parsedMeta.connectorProposal) {
          parsedMeta.connectorProposal = firstBlocked.proposal;
        }
      }

      if (safeToRun.length > 0) {
        input.onStatus?.({
          stage: 'tool_running',
          label: `Étape ${step}/${MAX_AGENTIC_STEPS} · ${safeToRun.length} lectures en parallèle…`,
        });

        const batchBlocks = await Promise.all(
          safeToRun.map(async ({ idx, item }) => {
            const actId = `step_${step}_batch_${idx}`;
            const t0 = Date.now();

            if (item.type === 'action') {
              const prop = item.proposal;
              deps.emitActivity(actId, 'action', `⚡ Parallèle : ${prop.kind}`, 'running');
              try {
                const actRes = await deps.executeBradAction(session.id, {
                  kind: prop.kind,
                  params: prop.params,
                  approved: false,
                  autonomous: true,
                });
                executedActions.push(actRes.summary);
                deps.emitActivity(
                  actId,
                  'action',
                  actRes.summary.label,
                  actRes.summary.ok ? 'done' : 'error',
                  {
                    detail: actRes.summary.detail?.slice(0, 1200),
                    durationMs: Date.now() - t0,
                  },
                );
                return `### [Outil #${idx + 1} · ${actRes.summary.label}]\n${actRes.followUpBlock || actRes.summary.detail}`;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                executedActions.push({
                  kind: prop.kind,
                  label: prop.kind,
                  ok: false,
                  detail: msg,
                  autonomous: true,
                });
                deps.emitActivity(actId, 'action', `Action : ${prop.kind}`, 'error', {
                  detail: msg,
                  durationMs: Date.now() - t0,
                });
                return `### [Outil #${idx + 1} · ${prop.kind} · ERREUR]\n${msg}`;
              }
            }

            if (item.type === 'command') {
              const prop = item.proposal;
              const cwd = prop.cwd || deps.resolveSessionWorkspaceRoot(session);
              deps.emitActivity(actId, 'terminal', `⚡ Parallèle : $ ${prop.command}`, 'running');
              try {
                const cmdRes = await runLocalTerminalCommand({
                  command: prop.command,
                  cwd,
                  approved: prop.tier !== 'tier0_readonly',
                  mode: session.mode,
                  policyGate: deps.policyGate,
                  zones: deps.filesystemZones,
                  signal: input.signal,
                });
                executedCommands.push({
                  command: cmdRes.command,
                  cwd: cmdRes.cwd,
                  tier: cmdRes.tier,
                  exitCode: cmdRes.exitCode,
                  stdout: cmdRes.stdout,
                  stderr: cmdRes.stderr,
                  durationMs: cmdRes.durationMs,
                  autonomous: true,
                });
                deps.emitActivity(
                  actId,
                  'terminal',
                  `Terminal : $ ${cmdRes.command} (exit ${cmdRes.exitCode})`,
                  cmdRes.exitCode === 0 ? 'done' : 'warn',
                  {
                    detail:
                      [cmdRes.stdout, cmdRes.stderr ? `[stderr]\n${cmdRes.stderr}` : '']
                        .filter(Boolean)
                        .join('\n')
                        .slice(0, 1200) || '(sortie vide)',
                    durationMs: cmdRes.durationMs,
                  },
                );
                return [
                  `### [Outil #${idx + 1} · $ ${cmdRes.command} · exit ${cmdRes.exitCode}]`,
                  cmdRes.stdout ? `\`\`\`\n${cmdRes.stdout.slice(0, 6000)}\n\`\`\`` : '(stdout vide)',
                  ...(cmdRes.stderr ? [`stderr :\n\`\`\`\n${cmdRes.stderr.slice(0, 2000)}\n\`\`\``] : []),
                ].join('\n');
              } catch (err) {
                if (input.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
                  throw err;
                }
                const msg = err instanceof Error ? err.message : String(err);
                deps.emitActivity(actId, 'terminal', `Terminal : $ ${prop.command}`, 'error', {
                  detail: msg,
                  durationMs: Date.now() - t0,
                });
                return `### [Outil #${idx + 1} · $ ${prop.command} · ERREUR]\n${msg}`;
              }
            }

            // item.type === 'connector'
            const prop = item.proposal;
            const connLabel = prop.toolName ?? `${prop.method ?? 'GET'} ${prop.path ?? '/'}`;
            deps.emitActivity(actId, 'connector', `⚡ Parallèle : ${connLabel}`, 'running');
            try {
              const connRes = await deps.connectors.executeConnectorAction(
                prop.connectorId,
                session.mode,
                {
                  action: prop.action,
                  toolName: prop.toolName,
                  args: prop.args,
                  method: prop.method,
                  path: prop.path,
                  approved: false,
                },
              );
              const isEphemeralKbTool =
                typeof prop.toolName === 'string' && prop.toolName.startsWith('kb_');
              const safePreview = deps.dlpShield.scanText(connRes.outputPreview).redacted;
              taintedByExternalContent = true;
              executedConnectors.push({
                connectorId: connRes.connectorId,
                connectorName: connRes.connectorName,
                action: connRes.action,
                label: connRes.label,
                ok: connRes.ok,
                status: connRes.status,
                durationMs: connRes.durationMs,
                outputPreview: safePreview,
                autonomous: true,
                ...(isEphemeralKbTool ? { ephemeralRemote: true } : {}),
              });
              deps.emitActivity(
                actId,
                'connector',
                `${connRes.connectorName} · ${connRes.label}`,
                connRes.ok ? 'done' : 'error',
                { detail: safePreview.slice(0, 1200), durationMs: connRes.durationMs },
              );
              return `### [Outil #${idx + 1} · ${connRes.connectorName} · ${connRes.label}]\n\`\`\`json\n${connRes.outputText.slice(0, 6000)}\n\`\`\``;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              deps.emitActivity(actId, 'connector', `Connecteur : ${connLabel}`, 'error', {
                detail: msg,
                durationMs: Date.now() - t0,
              });
              return `### [Outil #${idx + 1} · ${connLabel} · ERREUR]\n${msg}`;
            }
          }),
        );

        deps.recordIntermediateUsage(routed);
        const combinedBlock = [
          `Résultats réels du batch parallèle (${safeToRun.length} outil(s) · étape ${step}/${MAX_AGENTIC_STEPS}) :`,
          ...batchBlocks,
          ...(blockedNotes.length > 0
            ? [
                '### Éléments refusés en batch parallèle (propose-les individuellement pour validation si nécessaire) :',
                ...blockedNotes,
              ]
            : []),
          `${finalHint}${drainNudgeSuffix(step)}`,
        ].join('\n\n');

        agenticHistory.push(
          {
            role: 'assistant',
            content:
              parsedMeta.cleanReply ||
              `J’exécute ${safeToRun.length} vérifications en parallèle.`,
          },
          { role: 'user', content: combinedBlock },
        );
        const synT0 = Date.now();
        const synId = `step_${step}_synth_batch`;
        deps.emitActivity(
          synId,
          'synthesis',
          `Synthèse des ${safeToRun.length} lectures parallèles…`,
          'running',
        );
        input.onStreamReset?.();
        input.onStatus?.({
          stage: 'streaming',
          label: `Synthèse des ${safeToRun.length} résultats…`,
        });
        routed = await deps.routeWithStream(agenticHistory);
        deps.emitActivity(synId, 'synthesis', 'Synthèse parallèle prête', 'done', {
          durationMs: Date.now() - synT0,
        });
        if (routed.dlpReport && routed.dlpReport.findingsCount > 0) {
          dlpReport = routed.dlpReport;
        }
        stepsExecuted += 1;
        parsedMeta = parseRoutedMeta(routed, step);
        continue;
      }
    }

    // 1) Terminal autonome (Tier 0 toujours, Tier 1 en 'flow'/'auto' sauf sous taint externe)
    if (
      deps.featureFlags.isEnabled('terminalAccess') &&
      !input.skipAutonomousCommand &&
      parsedMeta.commandProposal &&
      canAutoExecuteCommand(
        executionPolicy,
        parsedMeta.commandProposal.tier,
        taintedByExternalContent,
      )
    ) {
      const cmdLabel = parsedMeta.commandProposal.command;
      const cmdTier = parsedMeta.commandProposal.tier ?? 'tier0_readonly';
      const cwd = parsedMeta.commandProposal.cwd || deps.resolveSessionWorkspaceRoot(session);
      const callKey = `term:${cwd}:${cmdLabel}`;
      if (seenToolKeys.has(callKey)) break;
      seenToolKeys.add(callKey);

      const approvedByPolicy = cmdTier !== 'tier0_readonly';
      const tierBadge =
        cmdTier === 'tier0_readonly'
          ? 'Tier 0'
          : executionPolicy === 'auto'
            ? 'Autonome'
            : 'Flux continu';
      const actId = `step_${step}_terminal`;
      deps.emitActivity(actId, 'terminal', `Terminal (${tierBadge}) : $ ${cmdLabel}`, 'running');
      try {
        input.onStatus?.({
          stage: 'tool_running',
          label: `Étape ${step}/${MAX_AGENTIC_STEPS} · $ ${cmdLabel}`,
        });
        const cmdRes = await runLocalTerminalCommand({
          command: cmdLabel,
          cwd,
          approved: approvedByPolicy,
          mode: session.mode,
          policyGate: deps.policyGate,
          zones: deps.filesystemZones,
          signal: input.signal,
        });
        executedCommands.push({
          command: cmdRes.command,
          cwd: cmdRes.cwd,
          tier: cmdRes.tier,
          exitCode: cmdRes.exitCode,
          stdout: cmdRes.stdout,
          stderr: cmdRes.stderr,
          durationMs: cmdRes.durationMs,
          autonomous: true,
        });
        deps.emitActivity(
          actId,
          'terminal',
          `Terminal : $ ${cmdRes.command} (exit ${cmdRes.exitCode})`,
          cmdRes.exitCode === 0 ? 'done' : 'warn',
          {
            detail:
              [cmdRes.stdout, cmdRes.stderr ? `[stderr]\n${cmdRes.stderr}` : '']
                .filter(Boolean)
                .join('\n')
                .slice(0, 1200) || '(sortie vide)',
            durationMs: cmdRes.durationMs,
          },
        );
        deps.recordIntermediateUsage(routed);

        const terminalBlock = [
          `Résultat réel de la commande (${tierBadge} · étape ${step}/${MAX_AGENTIC_STEPS}) :`,
          `- Commande : \`${cmdRes.command}\` (dossier : \`${cmdRes.cwd}\`)`,
          `- Code de sortie : ${cmdRes.exitCode} (${cmdRes.durationMs} ms)`,
          cmdRes.stdout ? `\`\`\`\n${cmdRes.stdout}\n\`\`\`` : '(stdout vide)',
          ...(cmdRes.stderr ? [`stderr :\n\`\`\`\n${cmdRes.stderr}\n\`\`\``] : []),
          `${finalHint}${drainNudgeSuffix(step)}`,
        ].join('\n');

        agenticHistory.push(
          {
            role: 'assistant',
            content: parsedMeta.cleanReply || `J’exécute \`${cmdRes.command}\` dans le terminal.`,
          },
          { role: 'user', content: terminalBlock },
        );
        const synT0 = Date.now();
        const synId = `step_${step}_synth_term`;
        deps.emitActivity(synId, 'synthesis', 'Analyse des résultats du terminal…', 'running');
        input.onStreamReset?.();
        input.onStatus?.({ stage: 'streaming', label: 'Analyse des résultats du terminal…' });
        routed = await deps.routeWithStream(agenticHistory);
        deps.emitActivity(synId, 'synthesis', 'Analyse terminal prête', 'done', {
          durationMs: Date.now() - synT0,
        });
        if (routed.dlpReport && routed.dlpReport.findingsCount > 0) {
          dlpReport = routed.dlpReport;
        }
        stepsExecuted += 1;
        parsedMeta = parseRoutedMeta(routed, step);
        continue;
      } catch (err) {
        if (input.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        deps.emitActivity(actId, 'terminal', `Terminal : $ ${cmdLabel}`, 'error', {
          detail: msg,
        });
        if (!(err instanceof PolicyError) && !isFinalStep) {
          deps.recordIntermediateUsage(routed);
          agenticHistory.push(
            { role: 'assistant', content: parsedMeta.cleanReply || `J’ai tenté \`${cmdLabel}\`.` },
            {
              role: 'user',
              content: `La commande \`${cmdLabel}\` a échoué avec l’erreur : ${msg}. Ne renvoie pas ce blocage brut à l’utilisateur : diagnostique la cause, tente une commande ou piste alternative pour résoudre le problème, et ne sollicite l’humain que si une action Tier 2 est indispensable.${finalHint}${drainNudgeSuffix(step)}`,
            },
          );
          input.onStreamReset?.();
          routed = await deps.routeWithStream(agenticHistory);
          stepsExecuted += 1;
          parsedMeta = parseRoutedMeta(routed, step);
          continue;
        }
        break;
      }
    }

    // 2) Connecteur MCP / REST autonome (Tier 0 toujours, Tier 2 en 'auto' si non contaminé par du contenu externe)
    if (
      deps.featureFlags.isEnabled('mcpConnectors') &&
      !input.skipAutonomousConnector &&
      parsedMeta.connectorProposal &&
      canAutoExecuteConnector(
        executionPolicy,
        parsedMeta.connectorProposal.tier,
        taintedByExternalContent,
      )
    ) {
      const prop = parsedMeta.connectorProposal;
      const connLabel = prop.toolName ?? `${prop.method ?? 'GET'} ${prop.path ?? '/'}`;
      const callKey = `conn:${prop.connectorId}:${connLabel}:${JSON.stringify(prop.args ?? {})}`;
      if (seenToolKeys.has(callKey)) break;
      seenToolKeys.add(callKey);

      const approvedByPolicy = prop.tier !== 'tier0_readonly';
      const actId = `step_${step}_connector`;
      deps.emitActivity(actId, 'connector', `Connecteur : ${connLabel}`, 'running');
      try {
        input.onStatus?.({
          stage: 'tool_running',
          label: `Étape ${step}/${MAX_AGENTIC_STEPS} · ${connLabel}`,
        });
        const connRes = await deps.connectors.executeConnectorAction(
          prop.connectorId,
          session.mode,
          {
            action: prop.action,
            toolName: prop.toolName,
            args: prop.args,
            method: prop.method,
            path: prop.path,
            approved: approvedByPolicy,
          },
        );
        const isEphemeralKbTool =
          typeof prop.toolName === 'string' && prop.toolName.startsWith('kb_');
        const safePreview = deps.dlpShield.scanText(connRes.outputPreview).redacted;
        taintedByExternalContent = true;
        executedConnectors.push({
          connectorId: connRes.connectorId,
          connectorName: connRes.connectorName,
          action: connRes.action,
          label: connRes.label,
          ok: connRes.ok,
          status: connRes.status,
          durationMs: connRes.durationMs,
          outputPreview: safePreview,
          autonomous: true,
          ...(isEphemeralKbTool ? { ephemeralRemote: true } : {}),
        });
        deps.emitActivity(
          actId,
          'connector',
          `${connRes.connectorName} · ${connRes.label}`,
          connRes.ok ? 'done' : 'error',
          { detail: safePreview.slice(0, 1200), durationMs: connRes.durationMs },
        );
        deps.recordIntermediateUsage(routed);

        const connBlock = [
          `Résultat réel du connecteur "${connRes.connectorName}" (étape ${step}/${MAX_AGENTIC_STEPS} · ${connRes.label} · ${connRes.ok ? 'OK' : 'ERREUR'} · ${connRes.durationMs} ms) :`,
          `\`\`\`json\n${connRes.outputText.slice(0, 14_000)}\n\`\`\``,
          `${finalHint}${drainNudgeSuffix(step)}`,
        ].join('\n');

        agenticHistory.push(
          {
            role: 'assistant',
            content: parsedMeta.cleanReply || `J’interroge ${connRes.connectorName}.`,
          },
          { role: 'user', content: connBlock },
        );
        const synT0 = Date.now();
        const synId = `step_${step}_synth_conn`;
        deps.emitActivity(
          synId,
          'synthesis',
          `Analyse des données de ${connRes.connectorName}…`,
          'running',
        );
        input.onStreamReset?.();
        input.onStatus?.({
          stage: 'streaming',
          label: `Analyse des données de ${connRes.connectorName}…`,
        });
        routed = await deps.routeWithStream(agenticHistory);
        deps.emitActivity(synId, 'synthesis', `Analyse ${connRes.connectorName} prête`, 'done', {
          durationMs: Date.now() - synT0,
        });
        if (routed.dlpReport && routed.dlpReport.findingsCount > 0) {
          dlpReport = routed.dlpReport;
        }
        stepsExecuted += 1;
        parsedMeta = parseRoutedMeta(routed, step);
        continue;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.emitActivity(actId, 'connector', `Connecteur : ${connLabel}`, 'error', {
          detail: msg,
        });
        if (!(err instanceof PolicyError) && !isFinalStep) {
          deps.recordIntermediateUsage(routed);
          agenticHistory.push(
            { role: 'assistant', content: parsedMeta.cleanReply || `J’ai tenté d’appeler ${connLabel}.` },
            {
              role: 'user',
              content: `L’appel connecteur "${connLabel}" a échoué : ${msg}. Ne te contente pas de remonter l’erreur : cherche une alternative (autre outil/paramètre ou diagnostic local) et ne dérange l’utilisateur qu’avec un diagnostic clair et une solution concrète.${finalHint}${drainNudgeSuffix(step)}`,
            },
          );
          input.onStreamReset?.();
          routed = await deps.routeWithStream(agenticHistory);
          stepsExecuted += 1;
          parsedMeta = parseRoutedMeta(routed, step);
          continue;
        }
        break;
      }
    }

    // 3) Action Cockpit / Fichiers / Mémoire (Tier 0 toujours, file_edit/write hors cœur Brad en 'flow'/'auto')
    const proposedAction = parsedMeta.actionProposal;
    const proposedFileTarget =
      proposedAction &&
      (proposedAction.kind === 'file_edit' || proposedAction.kind === 'file_write') &&
      typeof proposedAction.params?.path === 'string'
        ? path.resolve(
            deps.resolveSessionWorkspaceRoot(session),
            expandUserPath(proposedAction.params.path),
          )
        : null;
    const targetsProtectedBradCore = Boolean(
      proposedFileTarget && isProtectedBradPath(proposedFileTarget, deps.workspaceRoot),
    );
    if (
      !input.skipAutonomousAction &&
      proposedAction &&
      !targetsProtectedBradCore &&
      canAutoExecuteAction(
        executionPolicy,
        proposedAction.kind,
        proposedAction.tier,
        taintedByExternalContent,
      )
    ) {
      const prop = proposedAction;
      // Garde-fou strict : max 1 team_dispatch par tour (même si le LLM reformule ses params à l'étape suivante)
      if (prop.kind === 'team_dispatch' && teamDispatchedThisTurn) {
        parsedMeta = {
          ...parsedMeta,
          actionProposal: undefined,
          suggestTeam: undefined,
        };
        break;
      }
      const callKey =
        prop.kind === 'team_dispatch'
          ? 'act:team_dispatch'
          : `act:${prop.kind}:${JSON.stringify(prop.params ?? {})}`;
      if (seenToolKeys.has(callKey)) break;
      seenToolKeys.add(callKey);
      if (prop.kind === 'team_dispatch') {
        teamDispatchedThisTurn = true;
      }

      const approvedByPolicy = prop.tier !== 'tier0_autonomous';
      const actT0 = Date.now();
      const actId = `step_${step}_action`;
      deps.emitActivity(actId, 'action', `Action autonome : ${prop.kind}`, 'running');
      try {
        input.onStatus?.({
          stage: 'tool_running',
          label: `Étape ${step}/${MAX_AGENTIC_STEPS} · ${prop.kind}`,
        });
        const actRes = await deps.executeBradAction(session.id, {
          kind: prop.kind,
          params: prop.params,
          approved: approvedByPolicy,
          autonomous: true,
          signal: input.signal,
        });
        executedActions.push(actRes.summary);
        if (prop.kind === 'team_dispatch' && actRes.data && typeof actRes.data === 'object') {
          const teamData = actRes.data as {
            unsavedAgents?: unknown;
            usedExternalWeb?: boolean;
          };
          if (teamData.usedExternalWeb) {
            taintedByExternalContent = true;
          }
          const rawUnsaved = teamData.unsavedAgents;
          if (Array.isArray(rawUnsaved)) {
            const seenNames = new Set(
              unsavedCustomAgents.map((a) => a.displayName.trim().toLowerCase()),
            );
            for (const item of rawUnsaved) {
              if (item && typeof item === 'object' && typeof (item as AdHocAgentInput).displayName === 'string') {
                const agentObj = item as AdHocAgentInput;
                const key = agentObj.displayName.trim().toLowerCase();
                if (key && !seenNames.has(key)) {
                  seenNames.add(key);
                  unsavedCustomAgents.push(agentObj);
                }
              }
            }
          }
        }
        deps.emitActivity(
          actId,
          'action',
          actRes.summary.label,
          actRes.summary.ok ? 'done' : 'error',
          {
            detail: actRes.summary.detail?.slice(0, 1200),
            durationMs: Date.now() - actT0,
          },
        );

        if (actRes.needsFollowUp && actRes.followUpBlock) {
          deps.recordIntermediateUsage(routed);
          agenticHistory.push(
            {
              role: 'assistant',
              content: parsedMeta.cleanReply || `J’exécute ${actRes.summary.label}.`,
            },
            { role: 'user', content: `${actRes.followUpBlock}${finalHint}${drainNudgeSuffix(step)}` },
          );
          const synT0 = Date.now();
          const synId = `step_${step}_synth_act`;
          deps.emitActivity(synId, 'synthesis', `Analyse (${actRes.summary.label})…`, 'running');
          input.onStreamReset?.();
          input.onStatus?.({
            stage: 'streaming',
            label: `Analyse (${actRes.summary.label})…`,
          });
          routed = await deps.routeWithStream(agenticHistory);
          deps.emitActivity(synId, 'synthesis', 'Analyse prête', 'done', {
            durationMs: Date.now() - synT0,
          });
          if (routed.dlpReport && routed.dlpReport.findingsCount > 0) {
            dlpReport = routed.dlpReport;
          }
          stepsExecuted += 1;
          parsedMeta = parseRoutedMeta(routed, step);
          continue;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof PolicyError && err.code === 'POLICY_TIER2_APPROVAL_REQUIRED') {
          // Escalade proprement en validation HITL (ex. file_read hors workspace)
          parsedMeta = {
            ...parsedMeta,
            actionProposal: {
              ...prop,
              tier: 'tier2_approval',
              reason: prop.reason || msg,
            },
          };
          deps.emitActivity(actId, 'action', `Validation requise : ${prop.kind}`, 'done', {
            detail: msg,
            durationMs: Date.now() - actT0,
          });
          break;
        }
        executedActions.push({
          kind: prop.kind,
          label: prop.kind,
          ok: false,
          detail: msg,
          autonomous: true,
        });
        deps.emitActivity(actId, 'action', `Action : ${prop.kind}`, 'error', {
          detail: msg,
          durationMs: Date.now() - actT0,
        });
        if (!(err instanceof PolicyError) && !isFinalStep) {
          deps.recordIntermediateUsage(routed);
          agenticHistory.push(
            { role: 'assistant', content: parsedMeta.cleanReply || `J’ai tenté ${prop.kind}.` },
            {
              role: 'user',
              content: `L’action "${prop.kind}" a retourné une erreur : ${msg}. Ne renvoie pas cette erreur brute à l’utilisateur : cherche la cause (ex. lire le chemin/fichier, corriger les paramètres, tester une alternative) et résous-la en autonomie si possible.${finalHint}${drainNudgeSuffix(step)}`,
            },
          );
          input.onStreamReset?.();
          routed = await deps.routeWithStream(agenticHistory);
          stepsExecuted += 1;
          parsedMeta = parseRoutedMeta(routed, step);
          continue;
        }
      }
    }

    // Garde-fou "promesse d'action sans outil" (ex. Claude Code écrit "je lance l'inventaire" sans bloc <brad_meta>)
    if (
      !isFinalStep &&
      promisedRetryCount < 1 &&
      detectPromisedActionWithoutToolCall(parsedMeta.cleanReply, parsedMeta)
    ) {
      promisedRetryCount += 1;
      deps.recordIntermediateUsage(routed);
      const retryId = `step_${step}_promised_retry`;
      deps.emitActivity(
        retryId,
        'llm',
        'Rattrapage d’action annoncée sans bloc outil…',
        'running',
      );
      agenticHistory.push(
        { role: 'assistant', content: parsedMeta.cleanReply },
        {
          role: 'user',
          content:
            'Tu viens d’annoncer lancer une action/vérification mais tu n’as émis aucun bloc `<brad_meta>` exécutable (ni tool call). Émets IMMÉDIATEMENT le bloc `<brad_meta>` avec la clé exacte (`command`, `action`, `connector`, `web_search` ou `batch`), ou donne directement une réponse complète sans promettre de lancer quelque chose.',
        },
      );
      input.onStreamReset?.();
      input.onStatus?.({
        stage: 'thinking',
        label: 'Rattrapage de l’exécution annoncée…',
      });
      routed = await deps.routeWithStream(agenticHistory);
      deps.emitActivity(retryId, 'llm', 'Bloc outil récupéré', 'done');
      if (routed.dlpReport && routed.dlpReport.findingsCount > 0) {
        dlpReport = routed.dlpReport;
      }
      stepsExecuted += 1;
      parsedMeta = parseRoutedMeta(routed, step);
      continue;
    }

    // Aucun nouvel outil autorisé en autonomie -> vérifie s'il reste un nudge en vol avant de conclure
    const lateNudge = drainNudgeSuffix(step);
    if (lateNudge && !isFinalStep) {
      deps.recordIntermediateUsage(routed);
      agenticHistory.push(
        { role: 'assistant', content: parsedMeta.cleanReply || 'Réponse intermédiaire.' },
        { role: 'user', content: `${lateNudge.trim()}${finalHint}` },
      );
      input.onStreamReset?.();
      routed = await deps.routeWithStream(agenticHistory);
      stepsExecuted += 1;
      parsedMeta = parseRoutedMeta(routed, step);
      continue;
    }

    break;
  }

  // Si une équipe vient d'être exécutée sur ce tour, ne laisse pas de proposition redondante team / team_dispatch
  if (teamDispatchedThisTurn) {
    parsedMeta = {
      ...parsedMeta,
      suggestTeam: undefined,
      actionProposal:
        parsedMeta.actionProposal?.kind === 'team_dispatch'
          ? undefined
          : parsedMeta.actionProposal,
    };
  }

  // Capture bornée de la queue ReAct intermédiaire pour reprise HITL sans perte d'observations
  const rawTail = agenticHistory.slice(initialHistoryLen).slice(-8);
  const agenticTail = rawTail.map((m) => ({
    role: m.role,
    content: m.content.length > 2400 ? `${m.content.slice(0, 2400)}\n[… tronqué pour checkpoint HITL]` : m.content,
  }));

  let pendingKind: ReActLoopResult['pendingKind'];
  let pendingSummary: string | undefined;
  if (parsedMeta.actionProposal) {
    pendingKind = 'action';
    pendingSummary = `${parsedMeta.actionProposal.kind}: ${parsedMeta.actionProposal.reason.slice(0, 120)}`;
  } else if (parsedMeta.commandProposal) {
    pendingKind = 'command';
    pendingSummary = `$ ${parsedMeta.commandProposal.command.slice(0, 100)}`;
  } else if (parsedMeta.connectorProposal) {
    pendingKind = 'connector';
    pendingSummary = `${parsedMeta.connectorProposal.connectorId}:${parsedMeta.connectorProposal.toolName ?? parsedMeta.connectorProposal.path ?? '/'}`;
  } else if (parsedMeta.webSearchProposal) {
    pendingKind = 'web_search';
    pendingSummary = parsedMeta.webSearchProposal.query.slice(0, 100);
  }
  const pausedForApproval = Boolean(pendingKind);

  return {
    routed,
    parsedMeta,
    dlpReport,
    taintedByExternalContent,
    seenToolKeys: Array.from(seenToolKeys),
    unsavedCustomAgents,
    agenticTail,
    stepsExecuted,
    pausedForApproval,
    ...(pendingKind ? { pendingKind, pendingSummary } : {}),
  };
}
