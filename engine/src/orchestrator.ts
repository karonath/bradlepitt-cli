import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { AidlcBoltProof, AidlcProject, AidlcStore } from './aidlc-store.js';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { AutomationEngine, AutomationSpec } from './automation-engine.js';
import { CreateCustomAgentInput, CustomAgentStore } from './agent-store.js';
import { readLocalFileSmartAsync } from './brad-actions.js';
import { BrainLoader, LoadedBrain } from './brain-loader.js';
import { SystemCheckpointStore } from './checkpoint-store.js';
import { AdaptiveCapabilityMatrix, ModelHealthRegistry } from './model-health.js';
import { SessionStore } from './session-store.js';
import { TraceLog } from './trace-log.js';
import { ConnectorActionResult, ConnectorManager } from './connector-manager.js';
import {
  buildContextSnapshot,
  buildDeterministicSummary,
  createMetaTagStreamFilter,
  estimateTokens,
  evaluateProactiveCoach,
  parseBradResponseMeta,
  repairBradMetaJson,
} from './context-coach.js';
import { DlpShield } from './dlp-shield.js';
import { FeatureFlagsStore } from './feature-flags.js';
import {
  assertPathNotSensitive,
  buildAutoDeflatedHistoryContent,
  expandUserPath,
  resolveTurnInputs,
} from './input-resolver.js';
import { FolderStore } from './folder-store.js';
import { MeetingStore } from './meeting-copilot.js';
import { createOllamaDenseEmbedder, ForgeSkillInput, MemoryStore } from './memory-store.js';
import {
  NativeAudioSourceMode,
  NativeMacAudioTranscriber,
} from './native-audio-transcriber.js';
import { LocalModelJob, OllamaDeleteProof, OllamaManager } from './ollama-manager.js';
import { PolicyGate } from './policy-gate.js';
import { createDefaultProviders } from './providers/index.js';
import { MultiLlmRouter } from './router.js';
import { SecretsVault } from './secrets-vault.js';
import { isSensitiveFilePath } from './security-patterns.js';
import {
  isAllowedShadowVerifyCommand,
  ShadowDiffReport,
  ShadowWorkspaceStore,
} from './shadow-workspace.js';
import { executeBradActionWithDeps } from './services/action-executor.js';
import {
  AgentOptimizerDeps,
  optimizeCustomAgentWithDeps,
  publishCustomAgentReleaseWithDeps,
  resetCustomAgentToOriginWithDeps,
  rollbackCustomAgentReleaseWithDeps,
} from './services/agent-optimizer.js';
import {
  CapabilityServiceDeps,
  computeSolutionSummary,
  inspectSystemWithDeps,
  SolutionSummaryResult,
} from './services/capability-service.js';
import { MeetingService } from './services/meeting-service.js';
import {
  buildBradNativeTools,
  mergeNativeToolCallsIntoMeta,
} from './services/native-tools.js';
import { buildBradSystemPrompt } from './services/prompt-builder.js';
import {
  capitalizeSessionWithDeps,
  CompactSessionResult,
  compactSessionWithDeps,
  HandoverResult,
  handoverToNewSessionWithDeps,
  SessionLifecycleDeps,
} from './services/session-lifecycle.js';
import {
  canAutoExecuteAction,
  canAutoExecuteCommand,
  canAutoExecuteConnector,
  isProtectedBradPath,
  maxAgenticStepsForPolicy,
  runBradReActLoop,
} from './services/react-runner.js';
import {
  exportSessionMarkdownWithDeps,
  ingestFolderKnowledgeWithDeps,
  resolveLocalFileForPreviewWithDeps,
  searchSessionsWithDeps,
} from './services/folder-preview-service.js';
import {
  HitlOperationsDeps,
  runAuthorizedActionWithDeps,
  runAuthorizedCommandWithDeps,
  runAuthorizedConnectorCallWithDeps,
  runAuthorizedWebSearchWithDeps,
} from './services/hitl-operations.js';
import {
  applyTeamShadowDiffWithDeps,
  discardTeamShadowDiffWithDeps,
  dispatchTeamWithDeps,
  readTeamShadowFileComparisonWithDeps,
  TeamOrchestrationDeps,
} from './services/team-orchestration.js';
import {
  exportEncryptedVaultBackupWithDeps,
  importEncryptedVaultBackupWithDeps,
  inspectEncryptedVaultBackupWithDeps,
} from './services/vault-backup-service.js';
import {
  AutoRoutingProfile,
  buildSmartChain,
  classifyTaskTier,
  listSelectableModels,
  SelectableModel,
  SmartRoutingDecision,
} from './smart-router.js';
import { TeamDispatcher, TeamRunRecord } from './team-dispatcher.js';
import { ToolForgeStore } from './tool-forge.js';
import { VaultFolderSyncResult, VaultFolderWatcher } from './vault-folder-watcher.js';
import { VaultIndexDb } from './vault-index-db.js';
import {
  BradBackupEnvelope,
  VaultBackupCounts,
  VaultBackupImportReport,
} from './vault-backup.js';
import {
  CommandExecutionResult,
  CommandRiskTier,
  runLocalTerminalCommand,
} from './terminal-runner.js';
import { BudgetSoftStopError, UsageTracker } from './usage-tracker.js';
import {
  ClaudeWebSearchExecutor,
  WebSearchResponse,
} from './web-search.js';
import {
  ActivityTraceItem,
  AdHocAgentInput,
  AgentOptimizationResult,
  AgentSkillMutation,
  AgentSkillSnapshot,
  BradActionKind,
  CoachAdvice,
  ConnectorScope,
  ContextPin,
  ContextPinKind,
  ContextSnapshot,
  CustomAgentSpec,
  DlpMode,
  DlpScanReport,
  ExecutionPolicy,
  ExecutedBradActionSummary,
  IdeContextPayload,
  ExecutedCommandSummary,
  ExecutedConnectorCallSummary,
  FallbackNotice,
  FeatureFlags,
  FilesystemZones,
  FolderRecord,
  ImageAttachment,
  LlmMessage,
  LlmProviderAdapter,
  MeetingRecord,
  MeetingSegment,
  MemoryCategory,
  MemoryNote,
  MemoryRecallHit,
  Mode,
  ModelTarget,
  NextStepSuggestion,
  PolicyError,
  ProviderId,
  ResolvedAttachmentSummary,
  ResponseDepth,
  RoutingAttempt,
  SessionRecord,
  SkillSummary,
  SystemActivityEvent,
  TokenUsage,
  UserAttachmentInput,
  WhisperDiscovery,
} from './types.js';

export interface OrchestratorOptions {
  brainRoot: string;
  stateDir?: string;
  policiesOverridePath?: string;
  calibrationPath?: string;
  extraSkillsDirs?: string[];
  vaultPaths?: Partial<Record<Mode, string>>;
  filesystemZones?: FilesystemZones;
  providers?: Record<ProviderId, LlmProviderAdapter>;
}

export interface ChatTurnOptions {
  sessionId: string;
  message: string;
  images?: ImageAttachment[];
  attachments?: UserAttachmentInput[];
  ideContext?: IdeContextPayload;
  activateSkills?: string[];
  preferredTarget?: ModelTarget;
  autoProfile?: AutoRoutingProfile;
  crisisModeOverride?: boolean;
  depth?: ResponseDepth;
  retryLastTurn?: boolean;
  bypassBudgetStop?: boolean;
  skipWebSearchProposal?: boolean;
  skipInlineUrlScan?: boolean;
  /** Étapes ReAct intermédiaires réinjectées lors d'une reprise HITL sans perte de contexte */
  resumeReActTail?: Array<{ role: 'user' | 'assistant'; content: string }>;
  skipAutonomousCommand?: boolean;
  skipAutonomousConnector?: boolean;
  skipAutonomousAction?: boolean;
  dlpModeOverride?: DlpMode;
  onToken?: (delta: string) => void;
  onStatus?: (status: { stage: string; label: string }) => void;
  onActivity?: (activity: ActivityTraceItem) => void;
  onStreamReset?: () => void;
  consumeNudges?: () => string[];
  signal?: AbortSignal;
  preResolvedAttachments?: Array<{
    textBlock: string;
    summary: ResolvedAttachmentSummary;
  }>;
  executedCommandsSeed?: ExecutedCommandSummary[];
  executedConnectorsSeed?: ExecutedConnectorCallSummary[];
  executedActionsSeed?: ExecutedBradActionSummary[];
  seedSeenToolKeys?: string[];
  taintedSeed?: boolean;
}

export interface ChatTurnResult {
  sessionId: string;
  mode: Mode;
  locked: true;
  executionPolicy?: ExecutionPolicy;
  reply: string;
  provider: ProviderId;
  model: string;
  depth: ResponseDepth;
  usage: TokenUsage;
  fallbackNotice: FallbackNotice | null;
  routingDecision: SmartRoutingDecision;
  attempts: RoutingAttempt[];
  loadedSkills: string[];
  crisisMode: boolean;
  nextSteps: NextStepSuggestion[];
  suggestedPin?: { text: string; kind: ContextPinKind };
  coachAdvice: CoachAdvice | null;
  context: ContextSnapshot;
  resolvedAttachments: ResolvedAttachmentSummary[];
  attachmentWarnings: string[];
  attachmentsAutoDeflated: boolean;
  budgetWarning: string | null;
  recalledMemories: MemoryRecallHit[];
  executedCommands: ExecutedCommandSummary[];
  executedConnectors: ExecutedConnectorCallSummary[];
  executedActions: ExecutedBradActionSummary[];
  unsavedCustomAgents?: AdHocAgentInput[];
  dlpReport: DlpScanReport | null;
  activityTrace: ActivityTraceItem[];
}

const SAFETY_MAX_TOKENS_BY_DEPTH: Record<ResponseDepth, number> = {
  express: 900,
  balanced: 2200,
  deep: 4096,
};

const EFFORT_BY_DEPTH: Record<ResponseDepth, 'low' | 'medium' | 'high'> = {
  express: 'low',
  balanced: 'medium',
  deep: 'high',
};

export {
  canAutoExecuteAction,
  canAutoExecuteCommand,
  canAutoExecuteConnector,
  isProtectedBradPath,
  maxAgenticStepsForPolicy,
};

export type { CompactSessionResult, HandoverResult, SolutionSummaryResult };

export class BradOrchestrator {
  private readonly brainLoader: BrainLoader;
  private readonly workspaceRoot: string;
  private readonly coreSkillsDir: string;
  private brain: LoadedBrain;
  private readonly policyGate: PolicyGate;
  private readonly secrets: SecretsVault;
  private readonly connectors: ConnectorManager;
  private readonly usageTracker: UsageTracker;
  private readonly folderStore: FolderStore;
  private readonly memoryStore: MemoryStore;
  private readonly agentStore: CustomAgentStore;
  private readonly aidlcStore: AidlcStore;
  private readonly vaultIndexDb: VaultIndexDb;
  private readonly vaultWatcher: VaultFolderWatcher;
  private readonly traceLog: TraceLog;
  private readonly sessionStore: SessionStore;
  private readonly meetingStore: MeetingStore;
  private readonly featureFlags: FeatureFlagsStore;
  private readonly ollamaManager: OllamaManager;
  private readonly nativeAudio: NativeMacAudioTranscriber;
  private readonly dlpShield: DlpShield;
  private readonly modelHealth: ModelHealthRegistry;
  private readonly checkpointStore?: SystemCheckpointStore;
  private readonly shadowWorkspaces?: ShadowWorkspaceStore;
  private readonly router: MultiLlmRouter;
  private readonly meetingService: MeetingService;
  private readonly teamDispatcher: TeamDispatcher;
  private readonly automationEngine: AutomationEngine;
  private readonly toolForge?: ToolForgeStore;
  private readonly providers: Record<ProviderId, LlmProviderAdapter>;
  private readonly vaultPaths: Partial<Record<Mode, string>>;
  private readonly filesystemZones?: FilesystemZones;
  private readonly systemActivityBus = new EventEmitter();
  private readonly recentSystemActivities: SystemActivityEvent[] = [];
  private readonly activeTaskControllers = new Map<string, AbortController>();
  private lastOllamaQuipAt = 0;
  private readonly stateDir?: string;

  private defaultMode: Mode;
  private routingPolicyByMode: Record<Mode, AutoRoutingProfile> = {
    pro: 'balanced',
    perso: 'balanced',
  };
  private lastInfraSignature: string | null = null;
  private inFlightSync: Promise<{
    changed: boolean;
    pro: AdaptiveCapabilityMatrix;
    perso: AdaptiveCapabilityMatrix;
  }> | null = null;
  private inFlightOllamaSync: Promise<boolean> | null = null;
  private globalCrisisMode = false;
  private readonly sessions = new Map<string, SessionRecord>();

  constructor(options: OrchestratorOptions) {
    this.brainLoader = new BrainLoader(options.brainRoot, {
      policiesOverridePath: options.policiesOverridePath,
      calibrationPath: options.calibrationPath,
      extraSkillsDirs: options.extraSkillsDirs,
    });
    this.workspaceRoot = path.resolve(options.brainRoot, '..');
    this.coreSkillsDir = path.join(path.resolve(options.brainRoot), 'skills');
    this.brain = this.brainLoader.loadCore();
    this.vaultPaths = options.vaultPaths ?? {};
    const calibProRoots = (this.brain.calibration?.zones?.proRoots ?? []).map((p) =>
      expandUserPath(p),
    );
    const calibPersoRoots = (this.brain.calibration?.zones?.persoRoots ?? []).map((p) =>
      expandUserPath(p),
    );
    const mergedProRoots = Array.from(
      new Set([...(this.vaultPaths.pro ? [this.vaultPaths.pro] : []), ...calibProRoots]),
    );
    const mergedPersoRoots = Array.from(
      new Set([...(this.vaultPaths.perso ? [this.vaultPaths.perso] : []), ...calibPersoRoots]),
    );
    this.filesystemZones =
      options.filesystemZones ??
      (mergedProRoots.length > 0 || mergedPersoRoots.length > 0
        ? {
          genericRepoRoot: path.resolve(options.brainRoot, '..'),
          proRoots: mergedProRoots,
          persoRoots: mergedPersoRoots,
        }
        : undefined);
    this.stateDir = options.stateDir;
    this.defaultMode = this.brain.policy.session.defaultMode;
    this.secrets = new SecretsVault(this.stateDir);
    if (this.stateDir) {
      this.shadowWorkspaces = new ShadowWorkspaceStore(this.stateDir);
    }
    this.usageTracker = new UsageTracker(this.stateDir);
    this.folderStore = new FolderStore(this.stateDir);
    const getOllamaBaseUrl = () =>
      (
        this.secrets.getRaw('llm:ollama_base_url') ??
        process.env.OLLAMA_BASE_URL ??
        'http://127.0.0.1:11434'
      ).replace(/\/$/, '');

    this.memoryStore = new MemoryStore({
      stateDir: this.stateDir,
      vaultPaths: this.vaultPaths,
      denseEmbedder: options.providers ? undefined : createOllamaDenseEmbedder(getOllamaBaseUrl),
    });
    this.agentStore = new CustomAgentStore(this.stateDir);
    this.aidlcStore = new AidlcStore(this.stateDir);
    this.traceLog = new TraceLog(this.stateDir);
    this.sessionStore = new SessionStore(this.stateDir);
    this.meetingStore = new MeetingStore(this.stateDir);
    this.featureFlags = new FeatureFlagsStore(this.stateDir);
    this.ollamaManager = new OllamaManager(
      getOllamaBaseUrl,
      this.stateDir,
      (installedModels) => {
        // Re-synchronise immédiatement la matrice adaptative multi-modèles + bulle Brad
        void this.syncInfrastructureState(
          `Modèle(s) Ollama prêt(s) : ${installedModels.join(', ')}`,
        ).catch(() => {});
        // Dès que nomic-embed-text est installé, vectorise automatiquement la Mémoire Hybride (PRO & PERSO isolés) en local (0 $)
        if (installedModels.some((m) => m.includes('embed'))) {
          void Promise.all([
            this.memoryStore.reindexDenseEmbeddings('perso'),
            this.memoryStore.reindexDenseEmbeddings('pro'),
          ])
            .then(([pStats, proStats]) => {
              const totalIndexed = (pStats.indexed ?? 0) + (proStats.indexed ?? 0);
              if (totalIndexed > 0) {
                this.emitSystemActivity({
                  taskId: `mem_reindex_${Date.now()}`,
                  category: 'memory',
                  status: 'done',
                  title: `Mémoire vectorisée en local (${totalIndexed} fiche(s))`,
                  detail: 'Embeddings denses Ollama (nomic-embed-text · 0 $) prêts.',
                  viewTarget: 'memory',
                  quip: 'Mémoire boostée aux vecteurs locaux ! 🧠',
                  crisisQuip: `${totalIndexed} fiche(s) mémoire vectorisée(s)`,
                });
              }
            })
            .catch(() => { });
        }
      },
    );
    this.nativeAudio = new NativeMacAudioTranscriber(this.stateDir);
    this.reloadSkillsCatalog();
    this.providers = options.providers ?? createDefaultProviders(this.secrets);
    this.policyGate = new PolicyGate(this.brain.policy);
    this.vaultIndexDb = new VaultIndexDb(this.stateDir);
    this.vaultWatcher = new VaultFolderWatcher({
      db: this.vaultIndexDb,
      policyGate: this.policyGate,
      zones: this.filesystemZones,
      callbacks: {
        onSynced: (res) => {
          this.emitSystemActivity({
            taskId: `vault_sync_${res.folderId}_${Date.now()}`,
            category: 'memory',
            status: 'done',
            title: `Coffre FTS5 synchronisé (${res.indexed} indexé(s)${res.removed ? `, ${res.removed} retiré(s)` : ''})`,
            detail: `${res.stats.filesCount} fichier(s) · ${res.stats.chunksCount} blocs · ${res.durationMs} ms · base ${res.mode.toUpperCase()}`,
            viewTarget: 'memory',
          });
        },
      },
    });
    this.connectors = new ConnectorManager(
      this.policyGate,
      this.secrets,
      this.stateDir,
    );
    this.dlpShield = new DlpShield(this.stateDir);
    this.modelHealth = new ModelHealthRegistry();
    this.checkpointStore = this.stateDir
      ? new SystemCheckpointStore({
        workspaceRoot: this.workspaceRoot,
        stateDir: this.stateDir,
      })
      : undefined;
    this.toolForge = this.stateDir ? new ToolForgeStore(this.stateDir) : undefined;
    this.router = new MultiLlmRouter(
      this.policyGate,
      this.providers,
      this.dlpShield,
      this.modelHealth,
    );
    this.teamDispatcher = new TeamDispatcher(
      this.router,
      this.brain.teamRosterYaml,
      this.stateDir,
      (mode) => this.getCapabilityMatrix(mode),
    );
    this.meetingService = new MeetingService({
      stateDir: this.stateDir,
      meetingStore: this.meetingStore,
      nativeAudio: this.nativeAudio,
      folderStore: this.folderStore,
      memoryStore: this.memoryStore,
      secrets: this.secrets,
      policyGate: this.policyGate,
      providers: this.providers,
      router: this.router,
      usageTracker: this.usageTracker,
      sessions: this.sessions,
      persistSessions: () => this.persistSessions(),
      assertFeatureEnabled: (feature, label) => this.assertFeatureEnabled(feature, label),
      buildSystemPrompt: (mode, crisisMode, activateSkills, opts) =>
        this.buildSystemPrompt(mode, crisisMode, activateSkills, opts),
    });
    this.automationEngine = new AutomationEngine({
      brainRoot: options.brainRoot,
      stateDir: this.stateDir,
      callbacks: {
        executeAutomationTurn: async (spec: AutomationSpec) => {
          // Réutilise un fil dédié `⏱️ <nom>` par défaut (évite le spam de sessions) tout en garantissant l'étanchéité PRO/PERSO
          const folderId =
            spec.folderId && this.folderStore.get(spec.folderId)?.mode === spec.mode
              ? spec.folderId
              : null;
          const targetTitle = `⏱️ ${spec.name}`;
          let sess: SessionRecord | undefined;
          if (spec.reuseSession !== false) {
            sess = Array.from(this.sessions.values()).find(
              (s) =>
                !s.archived &&
                s.mode === spec.mode &&
                s.customTitle === targetTitle &&
                (!folderId || s.folderId === folderId),
            );
          }
          if (!sess) {
            sess = this.createSession(spec.mode, undefined, folderId);
            this.renameSession(sess.id, targetTitle);
          }
          this.setSessionExecutionPolicy(sess.id, spec.executionPolicy);
          let turn = await this.chat({
            sessionId: sess.id,
            message: spec.prompt,
            depth: spec.depth,
            activateSkills: spec.skills ?? [],
            crisisModeOverride: spec.mode === 'pro',
          });
          // Opt-in explicite : si l'automation autorise la recherche Web lecture seule (DLP actif), exécute la requête proposée
          if (
            spec.allowReadOnlyWebSearch &&
            turn.coachAdvice?.kind === 'web_search_approval' &&
            typeof turn.coachAdvice.payload?.query === 'string' &&
            turn.coachAdvice.payload.query.trim()
          ) {
            try {
              const webTurn = await this.runAuthorizedWebSearch({
                sessionId: sess.id,
                query: turn.coachAdvice.payload.query.trim(),
                approved: true,
              });
              turn = webTurn.turn;
            } catch {
              // Conserve la réponse initiale si la recherche web échoue ou est bloquée DLP
            }
          }
          if (spec.saveToMemory) {
            await this.capitalizeSession(sess.id, {
              title: `Auto · ${spec.name}`,
              category: 'fact',
              tags: ['automation', spec.id],
            }).catch(() => {});
          }
          this.traceLog.record({
            traceId: `auto_${Date.now().toString(36)}`,
            sessionId: sess.id,
            mode: spec.mode,
            kind: 'action',
            label: `automation:${spec.id}`,
            status: 'ok',
            provider: turn.provider,
            model: turn.model,
            detail: `trigger=automation depth=${spec.depth}`,
          });
          return { sessionId: sess.id, reply: turn.reply };
        },
        onActivity: (ev) => {
          this.emitSystemActivity({
            taskId: `auto_${ev.automationId}`,
            category: 'system',
            status: ev.status === 'running' ? 'running' : ev.status === 'error' ? 'error' : 'done',
            title: `⏱️ ${ev.name}`,
            detail: ev.detail,
            viewTarget: 'connectors',
            quip:
              ev.status === 'running'
                ? `Routine « ${ev.name} » en cours ⏱️`
                : ev.status === 'error'
                  ? `Oups, la routine « ${ev.name} » a échoué`
                  : `Routine « ${ev.name} » terminée ! ✅`,
            crisisQuip: `Automation ${ev.name} (${ev.status})`,
          });
          if (
            process.platform === 'darwin' &&
            !process.env.NODE_TEST_CONTEXT &&
            process.env.BRAD_NO_NOTIFY !== '1' &&
            (ev.status === 'done' || ev.status === 'error')
          ) {
            const notifTitle =
              ev.status === 'done'
                ? `BradLePiTt · ${ev.name}`
                : `BradLePiTt (erreur) · ${ev.name}`;
            const notifBody = ev.detail.slice(0, 160);
            try {
              execFile(
                '/usr/bin/osascript',
                [
                  '-e',
                  'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run',
                  notifTitle,
                  notifBody,
                ],
                { timeout: 3000 },
                () => {},
              );
            } catch {
              // Non bloquant
            }
          }
        },
      },
    });

    this.loadRoutingPolicy();
    this.loadPersistedSessions();
  }

  getAutomationEngine(): AutomationEngine {
    return this.automationEngine;
  }

  getToolForge(): ToolForgeStore | undefined {
    return this.toolForge;
  }

  async runForgedTool(
    id: string,
    mode: Mode,
    inputData: unknown = {},
    inputFile?: string,
  ) {
    if (!this.toolForge) {
      throw new Error('Tool-Forge indisponible.');
    }
    return this.toolForge.runSignedTool(id, mode, inputData, {
      inputFile,
      policyGate: this.policyGate,
      zones: this.filesystemZones,
      baseDir: this.workspaceRoot,
    });
  }

  private getRoutingPolicyFilePath(): string | null {
    return this.stateDir ? path.join(path.resolve(this.stateDir), 'routing-policy.json') : null;
  }

  private loadRoutingPolicy(): void {
    this.routingPolicyByMode = { pro: 'balanced', perso: 'balanced' };
    const fp = this.getRoutingPolicyFilePath();
    if (!fp || !fs.existsSync(fp)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8')) as Partial<Record<Mode, string>>;
      const valid = (v: unknown): AutoRoutingProfile =>
        v === 'opus_first' || v === 'local_first' ? v : 'balanced';
      this.routingPolicyByMode = {
        pro: valid(raw.pro),
        perso: valid(raw.perso),
      };
    } catch {
      // Garde défauts propres
    }
  }

  private persistRoutingPolicy(): void {
    const fp = this.getRoutingPolicyFilePath();
    if (!fp) return;
    atomicWriteJsonSync(fp, this.routingPolicyByMode, { fileMode: 0o600 });
  }

  getDlpShield(): DlpShield {
    return this.dlpShield;
  }

  getMeetingStore(): MeetingStore {
    return this.meetingStore;
  }

  getAidlcStore(): AidlcStore {
    return this.aidlcStore;
  }

  getVaultIndexDb(): VaultIndexDb {
    return this.vaultIndexDb;
  }

  getVaultWatcher(): VaultFolderWatcher {
    return this.vaultWatcher;
  }

  async syncFolderVaultIndex(folderId: string): Promise<VaultFolderSyncResult> {
    const folder = this.folderStore.get(folderId);
    if (!folder) {
      throw new Error(`Dossier introuvable : "${folderId}".`);
    }
    return this.vaultWatcher.syncFolder(folder);
  }

  async setFolderLiveWatch(
    folderId: string,
    enabled: boolean,
  ): Promise<{ folder: FolderRecord; watching: boolean; syncResult?: VaultFolderSyncResult }> {
    const existing = this.folderStore.get(folderId);
    if (!existing) {
      throw new Error(`Dossier introuvable : "${folderId}".`);
    }
    if (enabled && (!existing.workspacePath || !existing.workspacePath.trim())) {
      throw new Error(
        'Ce dossier n’a pas encore de chemin local (workspacePath) configuré pour la surveillance.',
      );
    }
    const updated = this.folderStore.update(folderId, { liveWatch: enabled });
    if (enabled) {
      const syncResult = await this.vaultWatcher.syncFolder(updated);
      this.vaultWatcher.watchFolder(updated);
      return {
        folder: updated,
        watching: this.vaultWatcher.isWatching(folderId),
        syncResult,
      };
    }
    this.vaultWatcher.unwatchFolder(folderId);
    return {
      folder: updated,
      watching: false,
    };
  }

  startEnabledVaultWatchers(): void {
    for (const folder of this.folderStore.list()) {
      if (folder.liveWatch && folder.workspacePath && !folder.archived) {
        try {
          this.vaultWatcher.watchFolder(folder);
          void this.vaultWatcher.syncFolder(folder).catch(() => {
            // Non bloquant au démarrage
          });
        } catch {
          // Ignore un dossier devenu indisponible ou hors zone
        }
      }
    }
  }

  private getVaultBackupDeps() {
    return {
      folderStore: this.folderStore,
      sessions: this.sessions,
      sessionStore: this.sessionStore,
      memoryStore: this.memoryStore,
      agentStore: this.agentStore,
      aidlcStore: this.aidlcStore,
    };
  }

  /**
   * Exporte un snapshot souverain chiffré AES-256-GCM (.bradbackup) strictement mono-mode
   * (PRO ou PERSO uniquement, zéro mélange et zéro secret API inclus).
   */
  exportEncryptedVaultBackup(
    mode: Mode,
    passphrase: string,
  ): { fileName: string; envelope: BradBackupEnvelope } {
    return exportEncryptedVaultBackupWithDeps(this.getVaultBackupDeps(), mode, passphrase);
  }

  inspectEncryptedVaultBackup(
    rawEnvelope: unknown,
    passphrase: string,
    expectedMode?: Mode,
  ): { mode: Mode; createdAt: string; counts: VaultBackupCounts } {
    return inspectEncryptedVaultBackupWithDeps(rawEnvelope, passphrase, expectedMode);
  }

  /**
   * Importe une archive chiffrée .bradbackup dans `targetMode` (strictement étanche :
   * refuse toute archive d'un autre mode via PolicyError).
   */
  importEncryptedVaultBackup(
    rawEnvelope: unknown,
    passphrase: string,
    targetMode: Mode,
    options: { conflictPolicy?: 'skip' | 'overwrite' } = {},
  ): VaultBackupImportReport {
    return importEncryptedVaultBackupWithDeps(
      this.getVaultBackupDeps(),
      rawEnvelope,
      passphrase,
      targetMode,
      options,
    );
  }

  getTraceLog(): TraceLog {
    return this.traceLog;
  }

  /**
   * Proof-Carrying Bolt : exécute réellement la commande de vérification (build/lint/tests)
   * dans le workspace du dossier sous PolicyGate + capture git diff --stat, et persiste la preuve.
   */
  async verifyAidlcBolt(
    folderId: string,
    boltId: string,
    overrideCommand?: string,
    approved = false,
  ): Promise<{ project: AidlcProject; proof: AidlcBoltProof }> {
    const folder = this.folderStore.get(folderId);
    if (!folder) throw new Error(`Dossier introuvable : "${folderId}".`);
    const project = this.aidlcStore.get(folderId);
    if (!project) throw new Error(`Aucun projet AI-DLC actif sur ce dossier.`);
    const bolt = project.bolts.find((b) => b.id === boltId);
    if (!bolt) throw new Error(`Bolt introuvable : "${boltId}".`);
    const command = (overrideCommand?.trim() || bolt.verifyCommand?.trim() || '').slice(0, 500);
    if (!command) {
      throw new Error('Aucune commande de vérification configurée pour ce Bolt (ex. npm test).');
    }
    const isSafeVerify = isAllowedShadowVerifyCommand(command);
    if (!isSafeVerify && !approved) {
      throw new PolicyError(
        'POLICY_TIER2_APPROVAL_REQUIRED',
        `Commande de vérification AI-DLC hors liste blanche : validation explicite (approved: true) requise pour "${command}".`,
        { command, folderId, boltId },
      );
    }
    const chain = this.folderStore.getAncestorChain(folderId);
    const effectiveWs =
      [...chain].reverse().find((f) => f.workspacePath?.trim())?.workspacePath ||
      this.workspaceRoot;

    const exec = await runLocalTerminalCommand({
      command,
      cwd: effectiveWs,
      approved: isSafeVerify || approved,
      mode: folder.mode,
      policyGate: this.policyGate,
      zones: this.filesystemZones,
    });

    let gitDiffStat: string | undefined;
    try {
      const diffRes = await runLocalTerminalCommand({
        command: 'git diff --stat',
        cwd: effectiveWs,
        approved: false,
        mode: folder.mode,
        policyGate: this.policyGate,
        zones: this.filesystemZones,
      });
      if (diffRes.exitCode === 0 && diffRes.stdout.trim()) {
        gitDiffStat = diffRes.stdout.trim().slice(0, 1200);
      }
    } catch {
      // Hors dépôt Git : optionnel
    }

    const proof: AidlcBoltProof = {
      ok: exec.exitCode === 0,
      exitCode: exec.exitCode,
      command: exec.command,
      outputPreview: [exec.stdout, exec.stderr].filter(Boolean).join('\n').slice(0, 2000),
      gitDiffStat,
      verifiedAt: new Date().toISOString(),
    };
    const updated = this.aidlcStore.recordBoltProof(folderId, boltId, proof);
    this.traceLog.record({
      traceId: `bolt_${boltId}`,
      mode: folder.mode,
      kind: 'aidlc_verify',
      label: `Bolt "${bolt.title}" : ${proof.ok ? 'VERIFIED' : `FAILED (exit ${proof.exitCode})`}`,
      status: proof.ok ? 'ok' : 'error',
      durationMs: exec.durationMs,
      detail: command,
    });
    return { project: updated.project, proof };
  }

  getFeatureFlags(): FeatureFlagsStore {
    return this.featureFlags;
  }

  getOllamaManager(): OllamaManager {
    return this.ollamaManager;
  }

  getNativeAudio(): NativeMacAudioTranscriber {
    return this.nativeAudio;
  }

  subscribeMeetingLive(listener: (ev: Record<string, unknown>) => void): () => void {
    return this.meetingService.subscribeLive(listener);
  }

  assertFeatureEnabled(feature: keyof FeatureFlags, label: string): void {
    if (!this.featureFlags.isEnabled(feature)) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Fonctionnalité « ${label} » désactivée dans Studio → Modèles & Réglages. Réactive-la pour l’utiliser.`,
        { feature },
      );
    }
  }

  updateFeatureFlags(patch: Partial<FeatureFlags>): FeatureFlags {
    const before = this.featureFlags.getAll();
    const updated = this.featureFlags.update(patch);
    if (!updated.meetingMode && this.nativeAudio.isRunning()) {
      this.nativeAudio.stop();
    }
    if (typeof patch.dlpShield === 'boolean') {
      this.dlpShield.updateConfig({ enabled: patch.dlpShield });
    }
    const changedEntries = (Object.keys(patch) as Array<keyof FeatureFlags>).filter(
      (k) => typeof patch[k] === 'boolean' && before[k] !== updated[k],
    );
    if (changedEntries.length > 0) {
      const enabledList = changedEntries.filter((k) => updated[k]);
      const disabledList = changedEntries.filter((k) => !updated[k]);
      const isDisableOnly = enabledList.length === 0;
      const summary = [
        enabledList.length > 0 ? `+${enabledList.join(', ')}` : null,
        disabledList.length > 0 ? `-${disabledList.join(', ')}` : null,
      ]
        .filter(Boolean)
        .join(' · ');
      this.notifySolutionAdaptation({
        key: 'feat',
        category: 'system',
        status: isDisableOnly ? 'warn' : 'done',
        title: `Fonctionnalités adaptées (${summary})`,
        detail: this.getSolutionSummary(this.defaultMode).summaryLine,
        viewTarget: 'models',
        quip: isDisableOnly
          ? `Feature coupée (${disabledList.join(', ')}) — j’adapte immédiatement mes outils 🔒`
          : `Nouvelle capacité activée (${enabledList.join(', ')}) — je l’intègre à mon plan ⚡`,
        crisisQuip: `Features mises à jour : ${summary}`,
      });
    }
    return updated;
  }

  getActiveMeetingForSession(sessionId: string): MeetingRecord | null {
    return this.meetingService.getActiveMeetingForSession(sessionId);
  }

  startInlineSessionMeeting(
    sessionId: string,
    options: {
      title?: string;
      consentConfirmed: boolean;
      sourceMode?: NativeAudioSourceMode;
      lang?: string;
      startNativeCapture?: boolean;
    },
  ): {
    meeting: MeetingRecord;
    nativeCapture: { started: boolean; sourceMode: NativeAudioSourceMode; error?: string };
  } {
    return this.meetingService.startInlineSessionMeeting(sessionId, options);
  }

  async stopInlineSessionMeeting(
    sessionId: string,
    options: { capitalizeToMemory?: boolean } = {},
  ): Promise<{ meeting: MeetingRecord | null; note?: MemoryNote; chatMessageAppended: boolean }> {
    return this.meetingService.stopInlineSessionMeeting(sessionId, options);
  }

  getWhisperStatus(): WhisperDiscovery {
    return this.meetingService.getWhisperStatus();
  }

  startMeeting(input: {
    title: string;
    mode: Mode;
    folderId?: string | null;
    consentConfirmed: boolean;
    asrEngine?: MeetingRecord['asrEngine'];
  }): MeetingRecord {
    return this.meetingService.startMeeting(input);
  }

  async ingestMeetingAudioChunk(
    meetingId: string,
    input: { wavBase64: string; language?: string },
  ): Promise<{ segment: MeetingSegment | null; durationMs: number; engine: 'whisper_cpp' }> {
    return this.meetingService.ingestMeetingAudioChunk(meetingId, input);
  }

  ingestMeetingTranscript(
    meetingId: string,
    input: {
      text: string;
      speaker?: string;
      source?: MeetingSegment['source'];
      parseBulk?: boolean;
    },
  ): { added: MeetingSegment[]; meeting: MeetingRecord } {
    return this.meetingService.ingestMeetingTranscript(meetingId, input);
  }

  async askMeetingCopilot(
    meetingId: string,
    input: { kind: 'assist' | 'summary'; question?: string },
  ): Promise<{ reply: string; provider: ProviderId; model: string; meeting: MeetingRecord }> {
    return this.meetingService.askMeetingCopilot(meetingId, input);
  }

  async finishMeeting(
    meetingId: string,
    options: { capitalizeToMemory?: boolean } = {},
  ): Promise<{ meeting: MeetingRecord; note?: MemoryNote }> {
    return this.meetingService.finishMeeting(meetingId, options);
  }

  deleteMeeting(meetingId: string): { deleted: boolean; removedMemories: number } {
    return this.meetingService.deleteMeeting(meetingId);
  }

  getTeamDispatcher(): TeamDispatcher {
    return this.teamDispatcher;
  }

  getSecretsVault(): SecretsVault {
    return this.secrets;
  }

  getConnectorManager(): ConnectorManager {
    return this.connectors;
  }

  getUsageTracker(): UsageTracker {
    return this.usageTracker;
  }

  getFolderStore(): FolderStore {
    return this.folderStore;
  }

  getMemoryStore(): MemoryStore {
    return this.memoryStore;
  }

  getAgentStore(): CustomAgentStore {
    return this.agentStore;
  }

  upsertCustomAgent(input: CreateCustomAgentInput): CustomAgentSpec {
    if (input.folderId) {
      const fld = this.folderStore.get(input.folderId);
      if (fld && input.scope !== 'common' && fld.mode !== input.scope) {
        throw new PolicyError(
          'POLICY_DENIED_SCOPE',
          `Isolation stricte : un agent ${input.scope.toUpperCase()} ne peut pas être lié à un dossier ${fld.mode.toUpperCase()}.`,
        );
      }
    }
    if (input.preferredTarget && input.scope === 'pro') {
      this.policyGate.assertProviderAllowed('pro', input.preferredTarget.provider);
    }
    const existed = Boolean(input.id && this.agentStore.get(input.id));
    const saved = this.agentStore.upsert(input);
    this.notifySolutionAdaptation({
      key: 'agent',
      category: 'team',
      status: 'done',
      title: existed
        ? `Agent dédié mis à jour : ${saved.displayName}`
        : `Nouvel agent dédié intégré : ${saved.displayName}`,
      detail: `Rôle : ${saved.role} · Scope : ${saved.scope.toUpperCase()}`,
      viewTarget: 'team',
      quip: existed
        ? `Agent « ${saved.displayName} » mis à jour dans mon équipe 🧩`
        : `Nouvel expert « ${saved.displayName} » recruté ! Je sais quand le mobiliser 🧩`,
      crisisQuip: `Agent enregistré : ${saved.displayName}`,
    });
    return saved;
  }

  updateCustomAgent(
    agentId: string,
    patch: Partial<Omit<CreateCustomAgentInput, 'id'>>,
  ): CustomAgentSpec {
    const existing = this.agentStore.get(agentId);
    if (!existing) throw new Error(`Agent dédié introuvable : "${agentId}".`);
    const nextScope = patch.scope ?? existing.scope;
    const nextFolder = patch.folderId !== undefined ? patch.folderId : existing.folderId;
    if (nextFolder) {
      const fld = this.folderStore.get(nextFolder);
      if (fld && nextScope !== 'common' && fld.mode !== nextScope) {
        throw new PolicyError(
          'POLICY_DENIED_SCOPE',
          `Isolation stricte : un agent ${nextScope.toUpperCase()} ne peut pas être lié à un dossier ${fld.mode.toUpperCase()}.`,
        );
      }
    }
    return this.agentStore.update(agentId, patch);
  }

  subscribeSystemActivity(listener: (ev: SystemActivityEvent) => void): () => void {
    this.systemActivityBus.setMaxListeners(100);
    this.systemActivityBus.on('activity', listener);
    return () => this.systemActivityBus.off('activity', listener);
  }

  getRecentSystemActivities(): SystemActivityEvent[] {
    return this.recentSystemActivities.slice();
  }

  emitSystemActivity(
    event: Omit<SystemActivityEvent, 'id' | 'timestamp'>,
  ): SystemActivityEvent {
    const full: SystemActivityEvent = {
      ...event,
      id: `sys_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: new Date().toISOString(),
    };
    const idx = this.recentSystemActivities.findIndex((x) => x.taskId === full.taskId);
    if (idx >= 0) {
      this.recentSystemActivities.splice(idx, 1);
    }
    this.recentSystemActivities.unshift(full);
    if (this.recentSystemActivities.length > 40) {
      this.recentSystemActivities.length = 40;
    }
    this.systemActivityBus.emit('activity', full);
    return full;
  }

  private registerAbortableTask(
    taskId: string,
    externalSignal?: AbortSignal,
  ): { controller: AbortController; signal: AbortSignal; cleanup: () => void } {
    const prev = this.activeTaskControllers.get(taskId);
    if (prev && !prev.signal.aborted) {
      prev.abort();
    }
    const controller = new AbortController();
    this.activeTaskControllers.set(taskId, controller);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const cleanup = () => {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      if (this.activeTaskControllers.get(taskId) === controller) {
        this.activeTaskControllers.delete(taskId);
      }
    };
    return { controller, signal: controller.signal, cleanup };
  }

  /**
   * Interrompt proprement n'importe quelle tâche système en cours (entraînement d'agent, équipe, etc.)
   * depuis le centre de notifications de l'avatar.
   */
  abortSystemTask(taskId: string): { aborted: boolean; taskId: string } {
    let aborted = false;
    const direct = this.activeTaskControllers.get(taskId);
    if (direct) {
      direct.abort();
      this.activeTaskControllers.delete(taskId);
      aborted = true;
    }

    // Supporte aussi les taskId "team_<runId>" en résolvant la session du TeamRun actif
    if (!aborted && taskId.startsWith('team_')) {
      const runId = taskId.slice(5);
      const run = this.teamDispatcher.listRuns().find((r) => r.runId === runId);
      if (run) {
        const teamCtrl = this.activeTaskControllers.get(`team_sess_${run.sessionId}`);
        if (teamCtrl) {
          teamCtrl.abort();
          this.activeTaskControllers.delete(`team_sess_${run.sessionId}`);
          aborted = true;
        }
      }
    }

    // Supporte aussi les jobs Ollama lancés depuis le panneau Modèles / Pack Essentiel
    if (!aborted && taskId.startsWith('ollama_')) {
      if (this.ollamaManager.abortActiveJob()) {
        aborted = true;
      }
    }

    const existing = this.recentSystemActivities.find(
      (ev) => ev.taskId === taskId && ev.status === 'running',
    );
    if (existing) {
      this.emitSystemActivity({
        taskId: existing.taskId,
        category: existing.category,
        status: 'warn',
        title: `${existing.title} · Interrompu`,
        detail: 'Arrêté proprement par l’utilisateur.',
        agentId: existing.agentId,
        viewTarget: existing.viewTarget,
        quip: 'Stoppé net à ta demande ⏹',
        crisisQuip: 'Opération interrompue par l’utilisateur',
      });
      aborted = true;
    }

    return { aborted, taskId };
  }

  /**
   * Génère une micro-réplique vivante (3 à 7 mots, 0 $) via Ollama LOCAL uniquement
   * pour l'avatar de Brad (autorisé PRO & PERSO car 100 % local, non bloquant, timeout 2.5 s).
   */
  async generateAvatarQuip(input: {
    eventTitle: string;
    detail?: string;
    category?: string;
    status?: string;
    crisisMode?: boolean;
  }): Promise<{ text: string | null; source: 'ollama' | 'deterministic' | 'fallback'; model?: string }> {
    if (input.crisisMode || this.globalCrisisMode) {
      return { text: null, source: 'deterministic' };
    }
    const ollama = this.providers.ollama;
    if (!ollama || !ollama.isConfigured()) {
      return { text: null, source: 'deterministic' };
    }
    const now = Date.now();
    if (now - this.lastOllamaQuipAt < 6000) {
      return { text: null, source: 'deterministic' };
    }
    this.lastOllamaQuipAt = now;

    const ollamaModels = listSelectableModels('perso', this.policyGate, this.providers)
      .filter((m) => m.provider === 'ollama' && m.available)
      .map((m) => m.model)
      .filter((name) => !/embed|nomic|bge|mxbai|snowflake/i.test(name));
    // Privilégie le modèle texte local le plus léger/rapide pour les bulles BD (<1 s)
    const speedRank = (m: string): number => {
      const low = m.toLowerCase();
      if (/(1b|2b|3b|4b)\b/.test(low)) return 1;
      if (/(7b|8b|9b)\b/.test(low)) return 2;
      if (/(12b|14b)\b/.test(low)) return 3;
      return 4;
    };
    ollamaModels.sort((a, b) => speedRank(a) - speedRank(b));
    const model = ollamaModels[0] ?? 'qwen3:8b';
    const cleanTitle = input.eventTitle.trim().slice(0, 140);
    const cleanDetail = (input.detail ?? '').trim().slice(0, 120);

    try {
      const res = await ollama.generate({
        model,
        systemPrompt:
          'Tu es BradLePiTt (assistant sarcastique, vif et bienveillant). Réagis en FRANÇAIS en 3 à 7 mots maximum (onomatopée ou micro-commentaire drôle de bulle BD, 1 emoji max, sans guillemets, sans explication).',
        messages: [
          {
            role: 'user',
            content: `Événement [${input.category ?? 'system'} · ${input.status ?? 'info'}] : ${cleanTitle}${cleanDetail ? ` (${cleanDetail})` : ''}`,
          },
        ],
        maxTokens: 48,
        temperature: 0.75,
        signal: AbortSignal.timeout(2500),
      });
      // Nettoie d'éventuelles balises <think>...</think> (Qwen 3) et guillemets
      const cleaned = res.text
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/^["'«»\s]+|["'«»\s]+$/g, '')
        .split(/\r?\n/)[0]
        ?.trim()
        .slice(0, 72);
      if (!cleaned) return { text: null, source: 'fallback', model };
      return { text: cleaned, source: 'ollama', model };
    } catch {
      return { text: null, source: 'fallback', model };
    }
  }

  private getAgentOptimizerDeps(): AgentOptimizerDeps {
    return {
      brainLoader: this.brainLoader,
      coreSkillsDir: this.coreSkillsDir,
      vaultPaths: this.vaultPaths,
      memoryStore: this.memoryStore,
      agentStore: this.agentStore,
      teamDispatcher: this.teamDispatcher,
      router: this.router,
      usageTracker: this.usageTracker,
      assertFeatureEnabled: (f, label) => this.assertFeatureEnabled(f, label),
      listSkills: () => this.listSkills(),
      reloadSkillsCatalog: () => this.reloadSkillsCatalog(),
      forgeSkill: (input) => this.forgeSkill(input),
      registerAbortableTask: (id, sig) => this.registerAbortableTask(id, sig),
      emitSystemActivity: (ev) => this.emitSystemActivity(ev),
    };
  }

  private getCapabilityServiceDeps(): CapabilityServiceDeps {
    return {
      workspaceRoot: this.workspaceRoot,
      brain: this.brain,
      connectors: this.connectors,
      memoryStore: this.memoryStore,
      agentStore: this.agentStore,
      folderStore: this.folderStore,
      featureFlags: this.featureFlags,
      dlpShield: this.dlpShield,
      nativeAudio: this.nativeAudio,
      providers: this.providers,
      policyGate: this.policyGate,
      modelHealth: this.modelHealth,
      ollamaManager: this.ollamaManager,
      teamDispatcher: this.teamDispatcher,
      checkpointStore: this.checkpointStore,
      globalCrisisMode: this.globalCrisisMode,
      defaultMode: this.defaultMode,
    };
  }

  private getSessionLifecycleDeps(): SessionLifecycleDeps {
    return {
      sessions: this.sessions,
      policyGate: this.policyGate,
      providers: this.providers,
      router: this.router,
      usageTracker: this.usageTracker,
      memoryStore: this.memoryStore,
      folderStore: this.folderStore,
      getActiveHistoryMessages: (s) => this.getActiveHistoryMessages(s),
      getRoutingPolicy: (m) => this.getRoutingPolicy(m),
      getCapabilityMatrix: (m) => this.getCapabilityMatrix(m),
      getContextSnapshot: (id) => this.getContextSnapshot(id),
      createSession: (m, id, f) => this.createSession(m, id, f),
      persistSession: (s) => this.persistSession(s),
    };
  }

  async optimizeCustomAgent(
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
    return optimizeCustomAgentWithDeps(this.getAgentOptimizerDeps(), agentId, mode, options);
  }

  publishCustomAgentRelease(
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
    return publishCustomAgentReleaseWithDeps(this.getAgentOptimizerDeps(), agentId, mode, input);
  }

  rollbackCustomAgentRelease(
    agentId: string,
    mode: Mode,
    targetVersion: number,
  ): CustomAgentSpec {
    return rollbackCustomAgentReleaseWithDeps(
      this.getAgentOptimizerDeps(),
      agentId,
      mode,
      targetVersion,
    );
  }

  resetCustomAgentToOrigin(agentId: string, mode: Mode): CustomAgentSpec {
    return resetCustomAgentToOriginWithDeps(this.getAgentOptimizerDeps(), agentId, mode);
  }

  reloadSkillsCatalog(): void {
    const coreSkills = this.brainLoader.discoverSkills(this.coreSkillsDir);
    const forgedDir = this.memoryStore.getForgedSkillsDir();
    const forged = this.brainLoader.discoverSkills(forgedDir);
    const byName = new Map<string, SkillSummary>();
    for (const s of coreSkills) {
      byName.set(s.name, s);
    }
    for (const s of forged) {
      byName.set(s.name, s);
    }
    this.brain.skills = Array.from(byName.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  forgeSkill(input: ForgeSkillInput): { name: string; filePath: string; skills: SkillSummary[] } {
    const created = this.memoryStore.forgeSkill(input);
    this.reloadSkillsCatalog();
    this.notifySolutionAdaptation({
      key: 'skill',
      category: 'system',
      status: 'done',
      title: `Skill intégré : ${created.name}`,
      detail: `Compétence disponible immédiatement pour Brad et ses équipes.`,
      viewTarget: 'memory',
      quip: `Nouveau skill « ${created.name} » appris et prêt à l’emploi 🛠️`,
      crisisQuip: `Skill forgé : ${created.name}`,
    });
    return { ...created, skills: this.listSkills() };
  }

  /**
   * Inventaire vivant de toutes les briques de la solution (connecteurs, audio, dossiers,
   * skills, agents, DLP, features) strictement filtré pour le mode actif (PRO ou PERSO).
   */
  getSolutionSummary(mode: Mode): SolutionSummaryResult {
    return computeSolutionSummary(this.getCapabilityServiceDeps(), mode);
  }

  /**
   * Émet un événement d'auto-adaptation de Brad (avec expression & bulle BD vivante)
   * lorsqu'une brique de la solution change (connecteur, feature, dossier, skill, agent, audio).
   */
  notifySolutionAdaptation(input: {
    key: string;
    category: SystemActivityEvent['category'];
    status: 'done' | 'warn';
    title: string;
    detail: string;
    quip: string;
    crisisQuip: string;
    viewTarget?: SystemActivityEvent['viewTarget'];
  }): void {
    this.emitSystemActivity({
      taskId: `infra_adapt_${input.key}_${Math.floor(Date.now() / 1500)}`,
      category: input.category,
      status: input.status,
      title: input.title,
      detail: input.detail,
      viewTarget: input.viewTarget ?? 'models',
      quip: input.quip,
      crisisQuip: input.crisisQuip,
    });
  }

  listSelectableModelsForMode(mode: Mode, ollamaModels: string[] = []): SelectableModel[] {
    return listSelectableModels(mode, this.policyGate, this.providers, ollamaModels);
  }

  async checkProvidersHealth(mode?: Mode): Promise<
    Array<{
      id: ProviderId;
      isLocal: boolean;
      configured: boolean;
      ok: boolean;
      status?: string;
      models?: string[];
      latencyMs?: number;
      detail: string;
    }>
  > {
    const skipProviders: ProviderId[] = mode
      ? (Object.keys(this.providers) as ProviderId[]).filter(
          (id) => !this.policyGate.isProviderAllowed(mode, id),
        )
      : [];
    const entries = await this.modelHealth.probeAll(this.providers, { skipProviders });
    return entries.map((e) => ({
      id: e.id,
      isLocal: e.isLocal,
      configured: e.configured,
      ok: e.ok,
      status: e.status,
      models: e.models,
      latencyMs: e.latencyMs,
      detail: e.detail,
    }));
  }

  getModelHealthRegistry(): ModelHealthRegistry {
    return this.modelHealth;
  }

  getRoutingPolicy(mode: Mode = this.defaultMode): AutoRoutingProfile {
    return this.routingPolicyByMode[mode] ?? 'balanced';
  }

  setRoutingPolicy(
    profile: AutoRoutingProfile,
    mode: Mode = this.defaultMode,
  ): {
    mode: Mode;
    profile: AutoRoutingProfile;
    detail: string;
  } {
    this.routingPolicyByMode[mode] = profile;
    this.persistRoutingPolicy();
    const label =
      profile === 'local_first'
        ? `Local prioritaire (${mode.toUpperCase()} · 0 $ Ollama d’abord, cloud en filet)`
        : profile === 'opus_first'
          ? `Opus prioritaire (${mode.toUpperCase()} · qualité maximale)`
          : `Équilibré (${mode.toUpperCase()} · multi-modèles adapté à la tâche)`;
    this.emitSystemActivity({
      taskId: `infra_policy_${Date.now()}`,
      category: 'system',
      status: 'done',
      title: `Routage adapté (${mode.toUpperCase()}) : ${profile}`,
      detail: label,
      viewTarget: 'models',
      quip:
        profile === 'local_first'
          ? 'Mode local 0 $ activé ! Je privilégie tes modèles Mac ⚡'
          : profile === 'opus_first'
            ? 'Mode Opus prioritaire engagé — cerveau à pleine puissance 🧠'
            : 'Routage équilibré multi-modèles activé 🎯',
      crisisQuip: `Routage ${mode.toUpperCase()} : ${profile}`,
    });
    return { mode, profile, detail: label };
  }

  private getOllamaMatrixOptions(): {
    excludedLocalModels: string[];
    pinnedLocalModel: string | null;
  } {
    const prefs = this.ollamaManager.getModelPrefs();
    return {
      excludedLocalModels: prefs.excludedFromAuto,
      pinnedLocalModel: prefs.pinnedLocalModel,
    };
  }

  getCapabilityMatrix(mode: Mode): AdaptiveCapabilityMatrix {
    return this.modelHealth.computeCapabilityMatrix(
      this.providers,
      mode,
      this.policyGate,
      this.getOllamaMatrixOptions(),
    );
  }

  /**
   * Suppression vérifiée et synchrone d'un modèle Ollama :
   * décharge la RAM (keep_alive: 0), supprime sur Ollama, vérifie son absence dans /api/tags,
   * purge les caches/stats ModelHealth, et attend la re-synchronisation complète avant de répondre.
   */
  async deleteOllamaModelVerified(modelName: string): Promise<OllamaDeleteProof> {
    const proof = await this.ollamaManager.deleteModel(modelName);
    if (proof.deleted) {
      this.modelHealth.invalidateOllamaCapsCache(proof.model);
      this.modelHealth.removeModelStats('ollama', proof.model);
      const after = await this.ollamaManager.getStatus();
      await this.syncOllamaIfChanged(after.installedModels);
    }
    return proof;
  }

  /**
   * Détecte immédiatement tout modèle Ollama ajouté ou supprimé en dehors de Brad
   * (ex. `ollama pull qwen4` dans un terminal ou via l'app Ollama) et recalibre
   * automatiquement `modelHealth` + `capabilityMatrix` + activité Brad (coût ~0 ms si inchangé).
   */
  async syncOllamaIfChanged(liveModels: string[], mode?: Mode): Promise<boolean> {
    if (this.inFlightOllamaSync) {
      return this.inFlightOllamaSync;
    }

    const snap = this.modelHealth.getCachedSnapshot(this.providers, 'perso', this.policyGate);
    const cachedOllama = snap.providers.find((p) => p.id === 'ollama');
    const cachedModels = cachedOllama?.models ?? [];
    const prevSet = new Set(cachedModels);
    const nextSet = new Set(liveModels);
    const added = liveModels.filter((m) => !prevSet.has(m));
    const removed = cachedModels.filter((m) => !nextSet.has(m));
    const statusChanged =
      (liveModels.length > 0 && cachedOllama?.status !== 'ok') ||
      (liveModels.length === 0 && cachedOllama?.status === 'ok');

    if (added.length === 0 && removed.length === 0 && !statusChanged) {
      return false;
    }

    const run = (async () => {
      for (const m of added) this.modelHealth.invalidateOllamaCapsCache(m);
      for (const m of removed) this.modelHealth.invalidateOllamaCapsCache(m);

      if (liveModels.length > 0) {
        const baseUrl = (
          this.secrets.getRaw('llm:ollama_base_url') ??
          process.env.OLLAMA_BASE_URL ??
          'http://127.0.0.1:11434'
        ).replace(/\/$/, '');
        await this.modelHealth.inspectOllamaCapabilities(baseUrl, liveModels);
      }
      this.modelHealth.updateOllamaLiveModels(liveModels);

      const hadPriorSignature = this.lastInfraSignature !== null;
      const matOpts = this.getOllamaMatrixOptions();
      const pro = this.modelHealth.computeCapabilityMatrix(this.providers, 'pro', this.policyGate, matOpts);
      const perso = this.modelHealth.computeCapabilityMatrix(this.providers, 'perso', this.policyGate, matOpts);
      const combinedSig = `${pro.signature}::${perso.signature}`;
      const changed = hadPriorSignature && this.lastInfraSignature !== combinedSig;
      this.modelHealth.bumpVersion();
      this.lastInfraSignature = combinedSig;

      if (hadPriorSignature && (changed || added.length > 0 || removed.length > 0)) {
        const targetMode = mode ?? this.defaultMode;
        const activeMatrix = targetMode === 'pro' ? pro : perso;
        const reason =
          added.length > 0
            ? `Nouveau(x) modèle(s) Ollama : ${added.join(', ')}`
            : removed.length > 0
              ? `Modèle(s) Ollama supprimé(s) : ${removed.join(', ')}`
              : liveModels.length > 0
                ? 'Moteur Ollama détecté actif'
                : 'Moteur Ollama hors-ligne';
        this.emitSystemActivity({
          taskId: `infra_sync_${Date.now()}`,
          category: 'ollama',
          status: removed.length > 0 && added.length === 0 ? 'warn' : 'done',
          title: `Brad recalibré : ${reason}`,
          detail: activeMatrix.summaryLine,
          viewTarget: 'models',
          quip:
            added.length > 0
              ? `Nouveau modèle local analysé et prêt dans le chat : ${added.join(', ')} ⚡`
              : `Modèles locaux synchronisés (${liveModels.length}) 🔄`,
          crisisQuip: `Ollama synchronisé : ${activeMatrix.summaryLine}`,
        });
      }
      return true;
    })();

    this.inFlightOllamaSync = run;
    try {
      return await run;
    } finally {
      if (this.inFlightOllamaSync === run) {
        this.inFlightOllamaSync = null;
      }
    }
  }

  /**
   * Synchronise à chaud la conscience & le routage multi-modèles de Brad après TOUTE modification
   * d'infrastructure (single-flight anti-race, filtré par mode pour zéro egress Gemini en PRO,
   * invalidation cache /api/show et émission bulle avatar vivante).
   */
  async syncInfrastructureState(
    reason: string,
    options: { silent?: boolean; mode?: Mode; invalidateCaps?: boolean } = {},
  ): Promise<{
    changed: boolean;
    pro: AdaptiveCapabilityMatrix;
    perso: AdaptiveCapabilityMatrix;
  }> {
    if (this.inFlightSync) {
      return this.inFlightSync;
    }

    const run = (async () => {
      if (options.invalidateCaps !== false && !options.silent) {
        this.modelHealth.invalidateOllamaCapsCache();
      }
      const skipProviders: ProviderId[] = options.mode
        ? (Object.keys(this.providers) as ProviderId[]).filter(
            (id) => !this.policyGate.isProviderAllowed(options.mode!, id),
          )
        : [];
      const entries = await this.modelHealth.probeAll(this.providers, { skipProviders });
      const ollamaEntry = entries.find((e) => e.id === 'ollama');
      if (ollamaEntry?.ok && ollamaEntry.models.length > 0) {
        const baseUrl = (
          this.secrets.getRaw('llm:ollama_base_url') ??
          process.env.OLLAMA_BASE_URL ??
          'http://127.0.0.1:11434'
        ).replace(/\/$/, '');
        await this.modelHealth.inspectOllamaCapabilities(baseUrl, ollamaEntry.models);
      }

      const proBeforeSig = this.lastInfraSignature;
      const matOpts = this.getOllamaMatrixOptions();
      const pro = this.modelHealth.computeCapabilityMatrix(this.providers, 'pro', this.policyGate, matOpts);
      const perso = this.modelHealth.computeCapabilityMatrix(this.providers, 'perso', this.policyGate, matOpts);
      const combinedSig = `${pro.signature}::${perso.signature}`;
      const changed = proBeforeSig !== null && proBeforeSig !== combinedSig;
      if (changed) {
        this.modelHealth.bumpVersion();
      }
      this.lastInfraSignature = combinedSig;

      if (changed && !options.silent) {
        const targetMode = options.mode ?? this.defaultMode;
        const activeModeMatrix = targetMode === 'pro' ? pro : perso;
        const hasLocal = activeModeMatrix.local.ollamaRunning;
        const isRemoval = /supprim|arrêt|désinstall|off/i.test(reason);
        const localSummary = hasLocal
          ? [
              activeModeMatrix.local.reasoningModel,
              activeModeMatrix.local.codeModel &&
              activeModeMatrix.local.codeModel !== activeModeMatrix.local.reasoningModel
                ? `code:${activeModeMatrix.local.codeModel}`
                : null,
              activeModeMatrix.local.visionModel
                ? `vision:${activeModeMatrix.local.visionModel}`
                : null,
              activeModeMatrix.local.embeddingModel ? 'RAG 0$' : null,
            ]
              .filter(Boolean)
              .join(' · ')
          : 'cloud uniquement';

        this.emitSystemActivity({
          taskId: `infra_sync_${Date.now()}`,
          category: 'ollama',
          status: isRemoval ? 'warn' : 'done',
          title: `Brad recalibré : ${reason}`,
          detail: `${activeModeMatrix.summaryLine}`,
          viewTarget: 'models',
          quip: isRemoval
            ? `Infra ajustée (${reason}) — j’ai recalibré mon routage (${localSummary}) 🔄`
            : `Recalibré à chaud ! ${localSummary} prêt pour moi et mes équipes ⚡`,
          crisisQuip: `Routage recalibré : ${activeModeMatrix.summaryLine}`,
        });
      }

      return {
        changed,
        pro,
        perso,
      };
    })();

    this.inFlightSync = run;
    try {
      return await run;
    } finally {
      if (this.inFlightSync === run) {
        this.inFlightSync = null;
      }
    }
  }

  getCheckpointStore(): SystemCheckpointStore | undefined {
    return this.checkpointStore;
  }

  reloadRuntimeAfterRollback(): void {
    this.brain = this.brainLoader.loadCore();
    this.policyGate.reloadPolicy(this.brain.policy);
    this.teamDispatcher.reloadRoster(this.brain.teamRosterYaml);
    this.reloadSkillsCatalog();
    this.featureFlags.reload();
    this.dlpShield.reload();
    this.agentStore.reload();
    this.connectors.reload();
    this.usageTracker.reload();
    this.loadRoutingPolicy();
  }

  /**
   * Inspection omnisciente de la solution BradLePiTt (100 % lecture seule, zéro secret exposé,
   * respecte PolicyGate PRO vs PERSO). Permet à Brad et à l'UI de savoir exactement quels modèles
   * locaux/cloud fonctionnent, quel matériel est présent et quels checkpoints existent.
   */
  async inspectSystem(
    mode: Mode,
    options: { scope?: string; probe?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    return inspectSystemWithDeps(this.getCapabilityServiceDeps(), mode, options);
  }

  getPolicyGate(): PolicyGate {
    return this.policyGate;
  }

  getDefaultMode(): Mode {
    return this.defaultMode;
  }

  /**
   * Change le mode par défaut pour les PROCHAINES conversations uniquement.
   * Ne modifie jamais une conversation déjà ouverte et verrouillée.
   */
  setDefaultMode(mode: Mode): Mode {
    this.defaultMode = mode;
    return this.defaultMode;
  }

  getCrisisMode(): boolean {
    return this.globalCrisisMode;
  }

  setCrisisMode(enabled: boolean): boolean {
    this.globalCrisisMode = enabled;
    return this.globalCrisisMode;
  }

  listSkills(): SkillSummary[] {
    return this.brain.skills;
  }

  listSessions(): Array<
    Omit<SessionRecord, 'messages'> & { messageCount: number; title: string | null }
  > {
    return Array.from(this.sessions.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(({ messages, ...rest }) => {
        const firstUser = messages.find((m) => m.role === 'user');
        const autoTitle = firstUser
          ? firstUser.content.replace(/^\[Équipe :[^\]]+\]\s*/, '').trim().slice(0, 56)
          : null;
        return {
          ...rest,
          messageCount: messages.length,
          title: rest.customTitle?.trim() || autoTitle,
        };
      });
  }

  renameSession(sessionId: string, title: string): SessionRecord {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);
    const clean = title.trim().slice(0, 80);
    if (clean) session.customTitle = clean;
    else delete session.customTitle;
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    return session;
  }

  /**
   * Recherche plein-texte instantanée dans les sessions (titres, dossiers, épingles et messages).
   * Respecte le filtre de mode si fourni (étanchéité PRO / PERSO).
   */
  searchSessions(
    rawQuery: string,
    mode?: Mode,
  ): Array<{
    id: string;
    mode: Mode;
    folderId: string | null;
    title: string | null;
    updatedAt: string;
    messageCount: number;
    matchSnippet: string;
  }> {
    return searchSessionsWithDeps(
      { sessions: this.sessions, folderStore: this.folderStore },
      rawQuery,
      mode,
    );
  }

  /**
   * Bifurque (Fork) une session jusqu'à un index de message donné dans le MÊME mode verrouillé
   * et le MÊME dossier (étanchéité PRO <-> PERSO garantie en dur).
   */
  forkSession(sessionId: string, upToMessageIndex?: number): SessionRecord {
    const source = this.sessions.get(sessionId);
    if (!source) throw new Error(`Conversation inconnue : "${sessionId}".`);

    const maxIdx = source.messages.length - 1;
    const endIdx =
      typeof upToMessageIndex === 'number' && Number.isFinite(upToMessageIndex)
        ? Math.max(0, Math.min(maxIdx, Math.floor(upToMessageIndex)))
        : maxIdx;

    const forked = this.createSession(source.mode, undefined, source.folderId ?? null);
    forked.crisisMode = source.crisisMode;
    const firstUser = source.messages.find((m) => m.role === 'user');
    const baseTitle =
      source.customTitle?.trim() ||
      (firstUser ? firstUser.content.replace(/^\[Équipe :[^\]]+\]\s*/, '').trim().slice(0, 44) : 'Session');
    forked.customTitle = `${baseTitle} (branche)`.slice(0, 80);
    forked.defaultDepth = source.defaultDepth;
    forked.executionPolicy = source.executionPolicy;
    forked.pins = (source.pins ?? []).map((p) => ({ ...p }));
    if (source.compactedSummary) {
      forked.compactedSummary = source.compactedSummary;
      forked.compactedUpToIndex = Math.min(source.compactedUpToIndex ?? 0, endIdx + 1);
    }
    forked.messages =
      endIdx >= 0
        ? source.messages.slice(0, endIdx + 1).map((m) => ({ ...m }))
        : [];
    forked.updatedAt = new Date().toISOString();
    this.persistSession(forked);
    return forked;
  }

  /**
   * Définit la politique d'autonomie d'exécution pour cette session
   * ('ask' = pas à pas, 'flow' = flux continu Tier 1 + éditions fichiers, 'auto' = autonome complet non destructif).
   */
  setSessionExecutionPolicy(
    sessionId: string,
    policy: ExecutionPolicy,
  ): SessionRecord {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);
    session.executionPolicy = policy;
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    return session;
  }

  /**
   * Archive ou désarchive une session sans perdre son historique ni sa mémoire.
   */
  setSessionArchived(sessionId: string, archived: boolean): SessionRecord {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);
    const now = new Date().toISOString();
    if (archived) {
      session.archived = true;
      session.archivedAt = now;
    } else {
      delete session.archived;
      delete session.archivedAt;
      // Si la session appartient à un dossier archivé, restaure aussi son dossier parent
      if (session.folderId) {
        const folder = this.folderStore.get(session.folderId);
        if (folder?.archived) {
          this.folderStore.setArchived(session.folderId, false);
        }
      }
    }
    session.updatedAt = now;
    this.persistSession(session);
    return session;
  }

  /**
   * Tronque une session à partir de `fromIndex` (inclus) pour permettre l'édition et le renvoi
   * d'un message utilisateur tout en préservant l'historique antérieur et les épingles.
   */
  truncateSessionAtMessage(sessionId: string, fromIndex: number): SessionRecord {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);
    const safeIdx = Math.max(0, Math.min(session.messages.length, Math.floor(fromIndex)));
    session.messages = session.messages.slice(0, safeIdx);
    if (
      typeof session.compactedUpToIndex === 'number' &&
      session.compactedUpToIndex > safeIdx
    ) {
      session.compactedUpToIndex = safeIdx;
      if (safeIdx === 0) delete session.compactedSummary;
    }
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    return session;
  }

  /**
   * Archive ou désarchive un dossier, ses sous-dossiers et leurs sessions (non destructif).
   */
  setFolderArchivedCascade(
    folderId: string,
    archived: boolean,
  ): {
    folder: FolderRecord;
    affectedFolderIds: string[];
    affectedSessionIds: string[];
  } {
    const res = this.folderStore.setArchived(folderId, archived);
    const affectedSet = new Set(res.affectedFolderIds);
    const affectedSessionIds: string[] = [];
    const affectedSessions: SessionRecord[] = [];
    const now = new Date().toISOString();
    for (const s of this.sessions.values()) {
      if (s.folderId && affectedSet.has(s.folderId)) {
        if (archived) {
          s.archived = true;
          s.archivedAt = now;
        } else {
          delete s.archived;
          delete s.archivedAt;
        }
        s.updatedAt = now;
        affectedSessionIds.push(s.id);
        affectedSessions.push(s);
      }
    }
    if (affectedSessions.length > 0) {
      this.sessionStore.saveMany(affectedSessions, this.sessions.values());
    }
    return {
      folder: res.folder,
      affectedFolderIds: res.affectedFolderIds,
      affectedSessionIds,
    };
  }

  /**
   * Exporte une session complète en document Markdown structuré prêt à partager / imprimer en PDF.
   */
  exportSessionMarkdown(sessionId: string, options: { redactDlp?: boolean } = {}): {
    sessionId: string;
    mode: Mode;
    title: string;
    fileName: string;
    markdown: string;
    dlpRedactedCount: number;
  } {
    return exportSessionMarkdownWithDeps(
      { sessions: this.sessions, folderStore: this.folderStore, dlpShield: this.dlpShield },
      sessionId,
      options,
    );
  }

  deleteSession(sessionId: string): { deleted: boolean; removedMemories: number } {
    const existing = this.sessions.get(sessionId);
    if (!existing) return { deleted: false, removedMemories: 0 };

    const deleted = this.sessions.delete(sessionId);
    let removedMemories = 0;
    if (deleted) {
      // Purge en cascade : toutes les fiches & vecteurs liés à cette session disparaissent
      removedMemories = this.memoryStore.removeBySession(existing.mode, sessionId);
      this.teamDispatcher.removeBySession(sessionId);
      // Nettoie les liens croisés depuis d'autres sessions
      const touchedSiblings: SessionRecord[] = [];
      for (const s of this.sessions.values()) {
        if (s.linkedSessionIds?.includes(sessionId)) {
          s.linkedSessionIds = s.linkedSessionIds.filter((id) => id !== sessionId);
          touchedSiblings.push(s);
        }
      }
      this.sessionStore.removeOne(sessionId, this.sessions.values());
      if (touchedSiblings.length > 0) {
        this.sessionStore.saveMany(touchedSiblings, this.sessions.values());
      }
    }
    return { deleted, removedMemories };
  }

  /**
   * Suppression en cascade d'un dossier :
   * - Supprime le dossier et tous ses sous-dossiers récursifs
   * - Supprime toutes les sessions contenues dans cette arborescence
   * - Purge toutes les fiches mémoire & vecteurs liés (zéro résidu fantôme)
   */
  deleteFolderCascade(folderId: string): {
    deleted: boolean;
    removedFolderIds: string[];
    removedSessionIds: string[];
    removedMemories: number;
  } {
    const cascade = this.folderStore.removeCascade(folderId);
    if (!cascade) {
      return {
        deleted: false,
        removedFolderIds: [],
        removedSessionIds: [],
        removedMemories: 0,
      };
    }

    const folderSet = new Set(cascade.removedFolderIds);
    this.agentStore.detachDeletedFolders(cascade.removedFolderIds);
    this.aidlcStore.removeFolders(cascade.removedFolderIds);
    for (const fid of cascade.removedFolderIds) {
      this.vaultWatcher.unwatchFolder(fid);
      this.vaultIndexDb.removeFolder(cascade.mode, fid);
    }
    const removedSessionIds: string[] = [];
    let removedMemories = this.memoryStore.removeByFolders(
      cascade.mode,
      cascade.removedFolderIds,
    );

    for (const [sid, sess] of Array.from(this.sessions.entries())) {
      if (sess.folderId && folderSet.has(sess.folderId)) {
        removedSessionIds.push(sid);
        this.sessions.delete(sid);
        removedMemories += this.memoryStore.removeBySession(sess.mode, sid);
      }
    }

    if (removedSessionIds.length > 0) {
      const removedSet = new Set(removedSessionIds);
      const touchedSiblings: SessionRecord[] = [];
      for (const s of this.sessions.values()) {
        if (s.linkedSessionIds?.some((id) => removedSet.has(id))) {
          s.linkedSessionIds = s.linkedSessionIds.filter((id) => !removedSet.has(id));
          touchedSiblings.push(s);
        }
      }
      for (const sid of removedSessionIds) {
        this.sessionStore.removeOne(sid, this.sessions.values());
      }
      if (touchedSiblings.length > 0) {
        this.sessionStore.saveMany(touchedSiblings, this.sessions.values());
      }
    }

    this.meetingStore.detachFolders(cascade.removedFolderIds);

    return {
      deleted: true,
      removedFolderIds: cascade.removedFolderIds,
      removedSessionIds,
      removedMemories,
    };
  }

  /**
   * Valide un workspacePath de dossier selon les règles dures PolicyGate (PRO <-> PERSO)
   * et bloque tout chemin sensible (.ssh, .env, .aws, etc.).
   */
  validateFolderWorkspacePath(mode: Mode, rawPath?: string): string | undefined {
    const trimmed = (rawPath ?? '').trim();
    if (!trimmed) return undefined;
    const resolved = expandUserPath(trimmed);
    assertPathNotSensitive(resolved);
    if (this.filesystemZones) {
      this.policyGate.assertFileAccessAllowed(mode, 'read', resolved, this.filesystemZones);
    }
    return resolved;
  }

  /**
   * Résout le répertoire de travail par défaut d'une session :
   * utilise le workspacePath du dossier actif (ou d'un dossier parent en cascade)
   * s'il existe et passe PolicyGate, sinon le workspaceRoot global.
   */
  resolveSessionWorkspaceRoot(session: SessionRecord): string {
    const inherited = this.folderStore.getEffectiveWorkspacePath(session.folderId);
    if (!inherited) return this.workspaceRoot;
    try {
      const validated = this.validateFolderWorkspacePath(session.mode, inherited);
      if (validated && fs.existsSync(validated) && fs.statSync(validated).isDirectory()) {
        return validated;
      }
    } catch {
      // Fallback sécurisé sur workspaceRoot
    }
    return this.workspaceRoot;
  }

  /**
   * Prépare un fichier local pour le tiroir Quick Look Preview avec enforcement dur :
   * - Bloque tout fichier sensible (.env, .ssh, secrets.json, .pem…)
   * - Applique PolicyGate PRO <-> PERSO sur le chemin résolu
   * - N'autorise le streaming binaire inline QUE pour PDF / PNG / JPG / WEBP (zéro XSS HTML/SVG)
   */
  resolveLocalFileForPreview(
    mode: Mode,
    rawPath: string,
    sessionId?: string,
  ): {
    resolvedPath: string;
    name: string;
    ext: string;
    sizeBytes: number;
    kind: 'image' | 'pdf' | 'markdown' | 'csv' | 'code' | 'text';
    inlineMime: string | null;
    textContent?: string;
    truncated?: boolean;
  } {
    return resolveLocalFileForPreviewWithDeps(
      {
        workspaceRoot: this.workspaceRoot,
        filesystemZones: this.filesystemZones,
        sessions: this.sessions,
        policyGate: this.policyGate,
        resolveSessionWorkspaceRoot: (s) => this.resolveSessionWorkspaceRoot(s),
      },
      mode,
      rawPath,
      sessionId,
    );
  }

  /**
   * Ingère un document local (PDF, DOCX, Markdown, TXT, code) dans la Knowledge Base
   * d'un dossier projet : extraction 100 % locale (0 $), découpage sémantique et
   * indexation hybride BM25 + vecteurs dans le mode verrouillé du dossier.
   */
  async ingestFolderKnowledge(
    folderId: string,
    input: { name: string; base64?: string; textContent?: string; mimeType?: string },
  ): Promise<{
    folderId: string;
    mode: Mode;
    fileName: string;
    chunksCount: number;
    notes: MemoryNote[];
    stats: ReturnType<MemoryStore['getStats']>;
  }> {
    return ingestFolderKnowledgeWithDeps(
      { folderStore: this.folderStore, memoryStore: this.memoryStore },
      folderId,
      input,
    );
  }

  assignSessionToFolder(sessionId: string, folderId: string | null): SessionRecord {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);
    if (folderId) {
      const folder = this.folderStore.get(folderId);
      if (!folder) throw new Error(`Dossier introuvable : "${folderId}".`);
      if (folder.mode !== session.mode) {
        throw new PolicyError(
          'POLICY_SESSION_MODE_LOCKED',
          `Étanchéité PRO/PERSO : impossible de déplacer une session ${session.mode.toUpperCase()} dans un dossier ${folder.mode.toUpperCase()}.`,
          { sessionMode: session.mode, folderMode: folder.mode },
        );
      }
      session.folderId = folderId;
    } else {
      session.folderId = null;
    }
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    return session;
  }

  setSessionLinks(sessionId: string, linkedSessionIds: string[]): SessionRecord {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);

    const clean: string[] = [];
    for (const targetId of linkedSessionIds) {
      if (targetId === sessionId) continue;
      const target = this.sessions.get(targetId);
      if (!target) continue;
      if (target.mode !== session.mode) {
        throw new PolicyError(
          'POLICY_SESSION_MODE_LOCKED',
          `Étanchéité PRO/PERSO : impossible de lier une session ${target.mode.toUpperCase()} à une session ${session.mode.toUpperCase()}.`,
          { sessionMode: session.mode, targetMode: target.mode },
        );
      }
      if (!clean.includes(targetId)) clean.push(targetId);
    }
    session.linkedSessionIds = clean.slice(0, 6);
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    return session;
  }

  /**
   * Capitalise une session en fiche datée dans la Mémoire Active Hybride (BM25 + Vecteurs locaux),
   * met à jour son résumé pour les sessions sœurs et peut promouvoir ses décisions clés au dossier parent.
   */
  async capitalizeSession(
    sessionId: string,
    options: {
      title?: string;
      category?: MemoryCategory;
      tags?: string[];
      promoteToFolder?: boolean;
      permanent?: boolean;
    } = {},
  ): Promise<{ note: MemoryNote; promotedPin: boolean; folder?: FolderRecord }> {
    return capitalizeSessionWithDeps(this.getSessionLifecycleDeps(), sessionId, options);
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Crée une nouvelle conversation définitivement verrouillée dans son mode (PRO ou PERSO),
   * optionnellement rattachée à un dossier du même mode.
   */
  createSession(mode?: Mode, customId?: string, folderId?: string | null): SessionRecord {
    const resolvedMode = mode ?? this.defaultMode;
    if (folderId) {
      const folder = this.folderStore.get(folderId);
      if (!folder) throw new Error(`Dossier introuvable : "${folderId}".`);
      if (folder.mode !== resolvedMode) {
        throw new PolicyError(
          'POLICY_SESSION_MODE_LOCKED',
          `Étanchéité PRO/PERSO : impossible de créer une session ${resolvedMode.toUpperCase()} dans un dossier ${folder.mode.toUpperCase()}.`,
          { sessionMode: resolvedMode, folderMode: folder.mode },
        );
      }
    }
    const id = customId ?? `conv_${crypto.randomUUID()}`;
    const lockedMode = this.policyGate.lockSession(id, resolvedMode);

    const now = new Date().toISOString();
    const record: SessionRecord = {
      id,
      mode: lockedMode,
      locked: true,
      createdAt: now,
      updatedAt: now,
      crisisMode: this.globalCrisisMode,
      messages: [],
      folderId: folderId ?? null,
    };
    this.sessions.set(id, record);
    this.persistSession(record);
    return record;
  }

  /**
   * Tentative de changement de mode sur une session existante : refusée en dur par PolicyGate.
   */
  attemptSwitchSessionMode(sessionId: string, targetMode: Mode): never | SessionRecord {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Conversation inconnue : "${sessionId}".`);
    }
    this.policyGate.assertModeSwitchForbidden(sessionId, targetMode);
    return session;
  }

  /**
   * Construit le prompt système dans un ordre STRICTEMENT cache-friendly :
   * 1. Noyau d'identité (immuable -> reste en cache préfixe)
   * 2. Mode verrouillé + Mode Crise
   * 3. Catalogue + corps des Skills activés (quasi-statique)
   * 4. Profil du coffre privé (strictement cloisonné par mode)
   * 5. Degré de traitement + protocole <brad_meta>
   * 6. QUEUE DYNAMIQUE : 📌 Pins + Résumé de compactage (en dernier pour préserver le cache préfixe)
   */
  buildSystemPrompt(
    mode: Mode,
    crisisMode: boolean,
    activateSkills: string[] = [],
    options: {
      depth?: ResponseDepth;
      executionPolicy?: ExecutionPolicy;
      pins?: ContextPin[];
      compactedSummary?: string;
      includeMetaProtocol?: boolean;
      folderAncestors?: FolderRecord[];
      peerSessionsContext?: Array<{ title: string; folderName?: string; summary: string }>;
      recalledMemories?: MemoryRecallHit[];
      recalledVaultDocs?: Array<{ relPath: string; fileName: string; score: number; excerpt: string }>;
      liveMeetingContext?: { title: string; transcript: string; segmentCount: number };
      ideContext?: IdeContextPayload;
    } = {},
  ): {
    systemPrompt: string;
    staticSystemPrompt: string;
    dynamicSystemPrompt: string;
    loadedSkills: string[];
    coreIdentityTokens: number;
    skillsTokens: number;
  } {
    return buildBradSystemPrompt(
      {
        workspaceRoot: this.workspaceRoot,
        brain: this.brain,
        brainLoader: this.brainLoader,
        vaultPaths: this.vaultPaths,
        policyGate: this.policyGate,
        providers: this.providers,
        teamDispatcher: this.teamDispatcher,
        agentStore: this.agentStore,
        connectors: this.connectors,
        dlpShield: this.dlpShield,
        memoryStore: this.memoryStore,
        aidlcStore: this.aidlcStore,
        modelHealth: this.modelHealth,
        featureFlags: this.featureFlags.getAll(),
        checkpointSummary: this.checkpointStore
          ? (() => {
            const cps = this.checkpointStore.listCheckpoints();
            return {
              hasBaseline: cps.some((c) => c.id === 'baseline-v0'),
              totalCount: cps.length,
            };
          })()
          : undefined,
        solutionSummaryLine: this.getSolutionSummary(mode).summaryLine,
        forgedTools: this.toolForge
          ? this.toolForge.list(mode).filter((t) => t.integrityOk).map((t) => ({
            id: t.id,
            name: t.name,
            runtime: t.runtime,
            description: t.description,
          }))
          : [],
      },
      mode,
      crisisMode,
      activateSkills,
      options,
    );
  }

  private getActiveHistoryMessages(session: SessionRecord): LlmMessage[] {
    const startIdx = session.compactedUpToIndex ?? 0;
    const out: LlmMessage[] = [];
    for (let i = startIdx; i < session.messages.length; i += 1) {
      const m = session.messages[i];
      if (!m || m.excluded) continue;
      out.push({ role: m.role, content: m.content });
    }
    return out;
  }

  getContextSnapshot(
    sessionId: string,
    activateSkills: string[] = [],
    provider?: ProviderId,
    model?: string,
  ): ContextSnapshot {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Conversation inconnue : "${sessionId}".`);
    }
    const { coreIdentityTokens, skillsTokens } = this.buildSystemPrompt(
      session.mode,
      session.crisisMode || this.globalCrisisMode,
      activateSkills,
      {
        depth: session.defaultDepth ?? 'balanced',
        pins: session.pins,
        compactedSummary: session.compactedSummary,
      },
    );
    const lastAssistant = [...session.messages]
      .reverse()
      .find((m) => m.role === 'assistant');
    return buildContextSnapshot({
      session,
      coreIdentityTokens,
      skillsTokens,
      provider: provider ?? lastAssistant?.providerUsed,
      model: model ?? lastAssistant?.modelUsed,
    });
  }

  addPin(
    sessionId: string,
    text: string,
    kind: ContextPinKind = 'decision',
  ): { pin: ContextPin; context: ContextSnapshot } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Conversation inconnue : "${sessionId}".`);
    }
    const clean = text.trim().slice(0, 200);
    if (!clean) {
      throw new Error('Le texte de l’épingle ne peut pas être vide.');
    }
    session.pins = session.pins ?? [];
    const pin: ContextPin = {
      id: `pin_${crypto.randomBytes(4).toString('hex')}`,
      text: clean,
      kind,
      createdAt: new Date().toISOString(),
    };
    session.pins.push(pin);
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    return { pin, context: this.getContextSnapshot(sessionId) };
  }

  removePin(
    sessionId: string,
    pinId: string,
  ): { deleted: boolean; context: ContextSnapshot } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Conversation inconnue : "${sessionId}".`);
    }
    const before = session.pins?.length ?? 0;
    session.pins = (session.pins ?? []).filter((p) => p.id !== pinId);
    const deleted = session.pins.length !== before;
    if (deleted) {
      session.updatedAt = new Date().toISOString();
      this.persistSession(session);
    }
    return { deleted, context: this.getContextSnapshot(sessionId) };
  }

  toggleMessageExcluded(
    sessionId: string,
    index: number,
    excluded?: boolean,
  ): { index: number; excluded: boolean; context: ContextSnapshot } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Conversation inconnue : "${sessionId}".`);
    }
    const msg = session.messages[index];
    if (!msg) {
      throw new Error(`Message #${index} introuvable dans cette session.`);
    }
    msg.excluded = excluded !== undefined ? excluded : !Boolean(msg.excluded);
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    return {
      index,
      excluded: msg.excluded,
      context: this.getContextSnapshot(sessionId),
    };
  }

  async compactSession(sessionId: string): Promise<CompactSessionResult> {
    return compactSessionWithDeps(this.getSessionLifecycleDeps(), sessionId);
  }

  /**
   * Crée une nouvelle session propre avec Handover optionnel.
   * RÈGLE DE SÉCURITÉ STRICTE : si targetMode !== session.mode (PRO <-> PERSO),
   * AUCUN Pin et AUCUN résumé ne sont transférés à travers la frontière d'étanchéité.
   */
  async handoverToNewSession(
    sessionId: string,
    options: { targetMode?: Mode; carryContext?: boolean } = {},
  ): Promise<HandoverResult> {
    return handoverToNewSessionWithDeps(this.getSessionLifecycleDeps(), sessionId, options);
  }

  async chat(options: ChatTurnOptions): Promise<ChatTurnResult> {
    const session = this.sessions.get(options.sessionId);
    if (!session) {
      throw new Error(`Conversation inconnue : "${options.sessionId}".`);
    }

    const depth: ResponseDepth = options.depth ?? session.defaultDepth ?? 'balanced';
    session.defaultDepth = depth;

    const activityTrace: ActivityTraceItem[] = [];
    const emitActivity = (
      id: string,
      kind: ActivityTraceItem['kind'],
      label: string,
      status: ActivityTraceItem['status'],
      extra: { detail?: string; durationMs?: number } = {},
    ): ActivityTraceItem => {
      const item: ActivityTraceItem = {
        id,
        kind,
        label,
        status,
        ...(extra.detail ? { detail: extra.detail } : {}),
        ...(typeof extra.durationMs === 'number' ? { durationMs: extra.durationMs } : {}),
        timestamp: new Date().toISOString(),
      };
      const existingIdx = activityTrace.findIndex((a) => a.id === id);
      if (existingIdx >= 0) activityTrace[existingIdx] = item;
      else activityTrace.push(item);
      options.onActivity?.(item);
      return item;
    };

    // Mode "Relancer ce tour en Opus/Sonnet" : remplace proprement la dernière réponse
    let effectiveMessage = options.message;
    let retrying = false;
    if (options.retryLastTurn && session.messages.length >= 2) {
      const last = session.messages[session.messages.length - 1];
      const prev = session.messages[session.messages.length - 2];
      if (last.role === 'assistant' && prev.role === 'user') {
        session.messages.pop();
        if (!effectiveMessage.trim()) {
          effectiveMessage = prev.content;
        }
        retrying = true;
      }
    }

    const crisisMode =
      options.crisisModeOverride ?? (session.crisisMode || this.globalCrisisMode);

    // 1. Cascade hiérarchique : dossiers ancêtres + sessions présentes/liées (même mode verrouillé uniquement !)
    const folderAncestors = this.folderStore.getAncestorChain(session.folderId);
    const ancestorIds = folderAncestors.map((f) => f.id);
    const projectRootId = ancestorIds[0];
    const projectTreeIds = projectRootId
      ? new Set(this.folderStore.getSubtreeIds(projectRootId))
      : new Set<string>();
    const linkedSet = new Set(session.linkedSessionIds ?? []);

    const peerSessionsContext: Array<{
      title: string;
      folderName?: string;
      summary: string;
    }> = [];
    for (const other of this.sessions.values()) {
      if (other.id === session.id || other.mode !== session.mode) continue;
      const isLinked = linkedSet.has(other.id);
      const isInSameTree =
        Boolean(other.folderId) && projectTreeIds.has(other.folderId!);
      if (!isLinked && !isInSameTree) continue;

      const firstUser = other.messages.find((m) => m.role === 'user')?.content ?? '';
      const peerTitle =
        firstUser.replace(/^\[[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 52) ||
        `Session ${other.id.slice(0, 8)}`;
      const pinsSummary = (other.pins ?? []).map((p) => p.text).join(' ; ');
      const lastAssistant = [...other.messages]
        .reverse()
        .find((m) => m.role === 'assistant')?.content;
      const rawSummary =
        other.summaryForPeers ||
        other.compactedSummary ||
        pinsSummary ||
        (lastAssistant ? lastAssistant.replace(/\s+/g, ' ').trim().slice(0, 220) : '');
      if (!rawSummary) continue;

      peerSessionsContext.push({
        title: peerTitle,
        folderName: other.folderId ? this.folderStore.get(other.folderId)?.name : undefined,
        summary: rawSummary.slice(0, 260),
      });
      if (peerSessionsContext.length >= 5) break;
    }

    // 2. Rappel automatique Mémoire Interne Hybride (respecte le feature flag hybridMemory)
    const memT0 = Date.now();
    const recalledMemories = this.featureFlags.isEnabled('hybridMemory')
      ? await this.memoryStore.searchRelevantHybrid(session.mode, effectiveMessage, {
        limit: 3,
        minScore: 0.35,
        boostFolderIds: ancestorIds,
      })
      : [];
    if (recalledMemories.length > 0) {
      emitActivity(
        'memory_recall',
        'memory',
        `Mémoire Hybride : ${recalledMemories.length} fiche(s) rappelée(s)`,
        'done',
        {
          detail: recalledMemories.map((m) => `• [${m.category}] ${m.title}`).join('\n'),
          durationMs: Date.now() - memT0,
        },
      );
    }

    // 2a-bis. Rappel automatique Index Documentaire Local SQLite FTS5 (cloisonné PRO / PERSO, 0 $)
    const vaultT0 = Date.now();
    const recalledVaultDocs = this.featureFlags.isEnabled('hybridMemory')
      ? this.vaultIndexDb.search(session.mode, effectiveMessage, {
        folderIds: projectTreeIds.size > 0 ? Array.from(projectTreeIds) : undefined,
        limit: 4,
      })
      : [];
    if (recalledVaultDocs.length > 0) {
      emitActivity(
        'vault_recall',
        'memory',
        `Coffre SQLite FTS5 : ${recalledVaultDocs.length} extrait(s) local(aux) rappelé(s)`,
        'done',
        {
          detail: recalledVaultDocs.map((d) => `• ${d.relPath}`).join('\n'),
          durationMs: Date.now() - vaultT0,
        },
      );
    }

    // 2b. Si une réunion est active dans cette session, injecte automatiquement la transcription live
    const activeMeeting = this.getActiveMeetingForSession(session.id);
    const liveMeetingContext =
      activeMeeting && activeMeeting.segments.length > 0
        ? {
          title: activeMeeting.title,
          segmentCount: activeMeeting.segments.length,
          transcript: activeMeeting.segments
            .slice(-45)
            .map((s) => `${s.speaker ? `[${s.speaker}] ` : ''}${s.text}`)
            .join('\n')
            .slice(-8000),
        }
        : undefined;
    if (liveMeetingContext) {
      emitActivity(
        'meeting_ctx',
        'context',
        `Transcription réunion live injectée (${liveMeetingContext.segmentCount} segments)`,
        'done',
      );
    }

    const executionPolicy: ExecutionPolicy = session.executionPolicy ?? 'flow';
    const sanitizedIdeContext = this.sanitizeIdeContextForMode(
      session.mode,
      options.ideContext,
    );
    if (sanitizedIdeContext) {
      const diagCount = sanitizedIdeContext.diagnostics?.length ?? 0;
      const ideLabel = sanitizedIdeContext.relPath
        ? `IDE synchro : ${sanitizedIdeContext.relPath}${diagCount > 0 ? ` (${diagCount} diag.)` : ''}`
        : `IDE synchro : ${sanitizedIdeContext.workspaceName || 'workspace'}`;
      emitActivity('ide_ctx', 'context', ideLabel, 'done');
    }

    const {
      systemPrompt,
      staticSystemPrompt,
      dynamicSystemPrompt,
      loadedSkills,
      coreIdentityTokens,
      skillsTokens,
    } = this.buildSystemPrompt(
      session.mode,
      Boolean(crisisMode || activeMeeting),
      options.activateSkills ?? [],
      {
        depth,
        executionPolicy,
        pins: session.pins,
        compactedSummary: session.compactedSummary,
        includeMetaProtocol: true,
        folderAncestors,
        peerSessionsContext,
        recalledMemories,
        recalledVaultDocs,
        liveMeetingContext,
        ideContext: sanitizedIdeContext,
      },
    );

    // Résolution universelle : fichiers joints, PDF, DOCX, images, liens Web et chemins locaux (@/chemin, file://)
    const hasPotentialInputs =
      !retrying &&
      (Boolean(options.attachments?.length) ||
        Boolean(options.images?.length) ||
        Boolean(options.preResolvedAttachments?.length) ||
        /@\/|file:\/\/|https?:\/\//.test(effectiveMessage));
    const attT0 = Date.now();
    if (hasPotentialInputs) {
      emitActivity('inputs', 'attachments', 'Résolution fichiers, PDF & liens…', 'running');
    }
    const resolvedInputs = retrying
      ? {
        enrichedPrompt: effectiveMessage,
        images: options.images ?? [],
        summaries: [] as ResolvedAttachmentSummary[],
        warnings: [] as string[],
      }
      : await resolveTurnInputs({
        message: effectiveMessage,
        mode: session.mode,
        policyGate: this.policyGate,
        zones: this.filesystemZones,
        attachments: options.attachments,
        images: options.images,
        preResolved: options.preResolvedAttachments,
        skipInlineUrlScan: options.skipInlineUrlScan,
      });
    if (hasPotentialInputs) {
      if (resolvedInputs.summaries.length > 0 || resolvedInputs.images.length > 0) {
        emitActivity(
          'inputs',
          'attachments',
          `Entrées résolues (${resolvedInputs.summaries.length} doc(s), ${resolvedInputs.images.length} image(s))`,
          'done',
          {
            detail: resolvedInputs.summaries
              .map((s) => `• ${s.label} (~${s.estimatedTokens} tok${s.truncated ? ', tronqué' : ''})`)
              .join('\n'),
            durationMs: Date.now() - attT0,
          },
        );
      } else {
        emitActivity('inputs', 'attachments', 'Analyse des entrées terminée', 'done', {
          durationMs: Date.now() - attT0,
        });
      }
    }

    const activeHistory = this.getActiveHistoryMessages(session);
    const resumedTail: LlmMessage[] =
      !retrying && Array.isArray(options.resumeReActTail) && options.resumeReActTail.length > 0
        ? options.resumeReActTail.map((m) => ({ role: m.role, content: m.content }))
        : [];
    if (resumedTail.length > 0) {
      emitActivity(
        'react_hitl_resume',
        'context',
        `⏯ Reprise ReAct HITL (${resumedTail.length} message(s) d’observation préservé(s))`,
        'done',
      );
    }
    const history: LlmMessage[] = retrying
      ? activeHistory
      : [
        ...activeHistory,
        ...resumedTail,
        {
          role: 'user' as const,
          content: resolvedInputs.enrichedPrompt,
          ...(resolvedInputs.images.length > 0
            ? { images: resolvedInputs.images }
            : {}),
        },
      ];

    const hasImages = resolvedInputs.images.length > 0;
    let routingDecision: SmartRoutingDecision;
    let customChain: ModelTarget[] | undefined;

    if (options.preferredTarget) {
      routingDecision = {
        strategy: 'manual',
        tier: 'manual',
        reason: `Modèle sélectionné manuellement (${options.preferredTarget.provider}/${options.preferredTarget.model})`,
      };
    } else {
      const classified = classifyTaskTier({
        message: resolvedInputs.enrichedPrompt,
        hasImages,
        activateSkills: options.activateSkills,
        crisisMode,
        depth,
      });
      routingDecision = {
        strategy: 'auto',
        tier: classified.tier,
        reason: classified.reason,
      };
      const effectiveProfile = options.autoProfile ?? this.getRoutingPolicy(session.mode);
      customChain = buildSmartChain(
        session.mode,
        classified.tier,
        this.policyGate,
        this.providers,
        effectiveProfile,
        this.getCapabilityMatrix(session.mode),
      );
    }

    // Vérification Soft-Stop budget (ne bloque jamais Ollama local 0 $, ni local_first si un modèle local est prêt)
    const isExplicitLocal =
      options.preferredTarget?.provider === 'ollama' ||
      customChain?.[0]?.provider === 'ollama';
    const budgetGate = this.usageTracker.checkBudgetGate();
    if (
      budgetGate.status === 'soft_stop' &&
      !options.bypassBudgetStop &&
      !isExplicitLocal
    ) {
      throw new BudgetSoftStopError(
        budgetGate.reason ?? 'Plafond budget atteint.',
        {
          monthPct: budgetGate.monthPct,
          todayPct: budgetGate.todayPct,
          ollamaAvailable: Boolean(
            this.getCapabilityMatrix(session.mode).local.ollamaRunning ||
              this.providers.ollama?.isConfigured(),
          ),
        },
      );
    }
    if (budgetGate.status === 'soft_stop' && !options.bypassBudgetStop && isExplicitLocal && customChain) {
      // Empêche un fallback payant silencieux sous Soft-Stop : confine au local 0 $
      customChain = customChain.filter((t) => t.provider === 'ollama');
    }

    const nativeTools = buildBradNativeTools(this.featureFlags.getAll());

    const routeWithStream = async (msgs: LlmMessage[]) => {
      const filter = options.onToken
        ? createMetaTagStreamFilter(options.onToken)
        : null;
      const res = await this.router.route({
        mode: session.mode,
        systemPrompt,
        staticSystemPrompt,
        dynamicSystemPrompt,
        messages: msgs,
        tools: nativeTools,
        preferredTarget: options.preferredTarget,
        customChain,
        maxTokens: SAFETY_MAX_TOKENS_BY_DEPTH[depth],
        effort: EFFORT_BY_DEPTH[depth],
        dlpModeOverride: options.dlpModeOverride,
        onToken: filter ? (delta) => filter.push(delta) : undefined,
        signal: options.signal,
      });
      filter?.flush();
      return res;
    };

    const targetPreview = options.preferredTarget
      ? `${options.preferredTarget.provider}/${options.preferredTarget.model}`
      : customChain?.[0]
        ? `${customChain[0].provider}/${customChain[0].model}`
        : 'auto';
    emitActivity(
      'routing',
      'routing',
      `Routage ${routingDecision.strategy === 'auto' ? `Auto [${routingDecision.tier}]` : 'Manuel'} → ${targetPreview}`,
      'done',
      { detail: routingDecision.reason },
    );

    const llmT0 = Date.now();
    emitActivity('llm_primary', 'llm', `Génération Brad (${targetPreview})…`, 'running');
    options.onStatus?.({ stage: 'streaming', label: 'Brad réfléchit et rédige…' });
    let routed = await routeWithStream(history);
    emitActivity(
      'llm_primary',
      'llm',
      `Réponse générée (${routed.response.provider}/${routed.response.model})`,
      routed.fallbackNotice ? 'warn' : 'done',
      {
        detail: routed.fallbackNotice
          ? routed.fallbackNotice.badge
          : `${(routed.response.usage.inputTokens ?? 0) + (routed.response.usage.outputTokens ?? 0)} tokens`,
        durationMs: Date.now() - llmT0,
      },
    );
    if (routed.dlpReport && routed.dlpReport.findingsCount > 0) {
      emitActivity(
        'dlp_scan',
        'dlp',
        `Bouclier DLP : ${routed.dlpReport.findingsCount} élément(s) masqué(s)`,
        'warn',
        { detail: routed.dlpReport.summary ?? undefined },
      );
    }

    let parsedMeta = parseBradResponseMeta(routed.response.text);
    if (Array.isArray(routed.response.toolCalls) && routed.response.toolCalls.length > 0) {
      emitActivity(
        'step_0_native_tool',
        'llm',
        `🔧 Tool-call natif (${routed.response.toolCalls.map((c) => c.name).join(', ')})`,
        'done',
        { detail: `${routed.response.provider}/${routed.response.model}` },
      );
      parsedMeta = mergeNativeToolCallsIntoMeta(parsedMeta, routed.response.toolCalls);
    }
    const executedCommands: ExecutedCommandSummary[] = [
      ...(options.executedCommandsSeed ?? []),
    ];
    const executedConnectors: ExecutedConnectorCallSummary[] = [
      ...(options.executedConnectorsSeed ?? []),
    ];
    const executedActions: ExecutedBradActionSummary[] = [
      ...(options.executedActionsSeed ?? []),
    ];
    let dlpReport = routed.dlpReport ?? null;

    // Boucle agentique ReAct multi-étapes bornée (déléguée à services/react-runner.ts : batch parallèle + terminal + connecteurs + actions)
    const reactResult = await runBradReActLoop(
      {
        workspaceRoot: this.workspaceRoot,
        filesystemZones: this.filesystemZones,
        policyGate: this.policyGate,
        featureFlags: this.featureFlags,
        connectors: this.connectors,
        dlpShield: this.dlpShield,
        resolveSessionWorkspaceRoot: (s) => this.resolveSessionWorkspaceRoot(s),
        executeBradAction: (sid, actInput) => this.executeBradAction(sid, actInput),
        routeWithStream,
        emitActivity,
        recordIntermediateUsage: (currentRouted) => {
          const firstUserTitle = (
            session.messages.find((m) => m.role === 'user')?.content ?? effectiveMessage
          )
            .replace(/^\[[^\]]+\]\s*/, '')
            .trim()
            .slice(0, 52);
          this.usageTracker.record({
            sessionId: session.id,
            sessionTitle: firstUserTitle,
            mode: session.mode,
            provider: currentRouted.response.provider,
            model: currentRouted.response.model,
            usage: currentRouted.response.usage,
            source: 'direct',
            routingTier: routingDecision.tier,
          });
        },
      },
      {
        session,
        executionPolicy,
        initialHistory: history,
        initialRouted: routed,
        initialParsedMeta: parsedMeta,
        initialDlpReport: dlpReport,
        initialTaintedByExternalContent:
          Boolean(options.taintedSeed) ||
          resolvedInputs.summaries.some((s) => s.kind === 'url'),
        executedCommands,
        executedConnectors,
        executedActions,
        seedSeenToolKeys: options.seedSeenToolKeys,
        skipAutonomousCommand: options.skipAutonomousCommand,
        skipAutonomousConnector: options.skipAutonomousConnector,
        skipAutonomousAction: options.skipAutonomousAction,
        onStatus: options.onStatus,
        onStreamReset: options.onStreamReset,
        consumeNudges: options.consumeNudges,
        signal: options.signal,
      },
    );
    routed = reactResult.routed;
    parsedMeta = reactResult.parsedMeta;
    dlpReport = reactResult.dlpReport;
    session.lastReActCheckpoint = {
      status: reactResult.pausedForApproval ? 'paused_hitl' : 'completed',
      seenToolKeys: reactResult.seenToolKeys.slice(-40),
      taintedByExternalContent: reactResult.taintedByExternalContent,
      ...(reactResult.pausedForApproval && reactResult.agenticTail.length > 0
        ? { agenticTail: reactResult.agenticTail }
        : {}),
      ...(reactResult.pendingKind ? { pendingKind: reactResult.pendingKind } : {}),
      ...(reactResult.pendingSummary ? { pendingSummary: reactResult.pendingSummary } : {}),
      stepCount: reactResult.stepsExecuted,
      savedAt: new Date().toISOString(),
    };

    const firstUserMsg = session.messages.find((m) => m.role === 'user');
    const sessionTitle = (firstUserMsg?.content ?? effectiveMessage)
      .replace(/^\[[^\]]+\]\s*/, '')
      .trim()
      .slice(0, 52);

    this.usageTracker.record({
      sessionId: session.id,
      sessionTitle,
      mode: session.mode,
      provider: routed.response.provider,
      model: routed.response.model,
      usage: routed.response.usage,
      source: 'direct',
      routingTier: routingDecision.tier,
    });

    // Règle confidentialité + anti-gouffre tokens :
    // 1. Jamais de base64 d'image persisté sur disque
    // 2. Pièces jointes > 2 500 car. auto-dégonflées dans l'historique des tours suivants
    const now = new Date().toISOString();
    const imageCount = resolvedInputs.images.length;
    const deflatedResult = buildAutoDeflatedHistoryContent({
      originalMessage: effectiveMessage,
      enrichedPrompt: resolvedInputs.enrichedPrompt,
      summaries: resolvedInputs.summaries,
      imageCount,
    });

    if (!retrying) {
      session.messages.push({
        role: 'user',
        content: deflatedResult.storedContent,
        timestamp: now,
        ...(imageCount > 0 ? { imageCount } : {}),
      });
    }

    const totalTok =
      (routed.response.usage.inputTokens ?? 0) +
      (routed.response.usage.outputTokens ?? 0);
    const routeTag =
      routingDecision.strategy === 'auto'
        ? `Auto [${routingDecision.tier}]`
        : 'Manuel';

    const assistantMsg = {
      role: 'assistant' as const,
      content: parsedMeta.cleanReply,
      timestamp: now,
      depth,
      providerUsed: routed.response.provider,
      modelUsed: routed.response.model,
      meta: `${routeTag} · ${routed.response.provider}/${routed.response.model} · ${totalTok} tok`,
      nextSteps: parsedMeta.nextSteps,
      coachAdvice: null as CoachAdvice | null,
      recalledMemories,
      executedCommands: executedCommands.length > 0 ? executedCommands : undefined,
      executedConnectors: executedConnectors.length > 0 ? executedConnectors : undefined,
      executedActions: executedActions.length > 0 ? executedActions : undefined,
      unsavedCustomAgents:
        reactResult.unsavedCustomAgents.length > 0
          ? reactResult.unsavedCustomAgents
          : undefined,
      dlpReport: dlpReport && dlpReport.findingsCount > 0 ? dlpReport : undefined,
      activityTrace: activityTrace.length > 0 ? activityTrace : undefined,
    };
    session.messages.push(assistantMsg);
    // Met à jour un micro-résumé local pour que les sessions sœurs voient immédiatement l'avancement
    if (!session.summaryForPeers && parsedMeta.cleanReply.length > 0) {
      session.summaryForPeers = parsedMeta.cleanReply
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 260);
    }

    const contextSnapshot = buildContextSnapshot({
      session,
      coreIdentityTokens,
      skillsTokens,
      provider: routed.response.provider,
      model: routed.response.model,
    });

    const coachAdvice = evaluateProactiveCoach({
      session,
      userMessage: effectiveMessage,
      depth,
      routingStrategy: routingDecision.strategy,
      routingTier: routingDecision.tier,
      usedProvider: routed.response.provider,
      usedModel: routed.response.model,
      parsedMeta,
      contextSnapshot,
      policyGate: this.policyGate,
      providers: this.providers,
      skipWebSearchProposal: options.skipWebSearchProposal,
    });
    assistantMsg.coachAdvice = coachAdvice;

    session.updatedAt = now;
    this.persistSession(session);

    this.traceLog.record({
      traceId: `turn_${crypto.randomBytes(4).toString('hex')}`,
      sessionId: session.id,
      mode: session.mode,
      kind: 'chat_turn',
      label: `${routeTag} · ${routed.response.provider}/${routed.response.model}`,
      status: routed.fallbackNotice ? 'warn' : 'ok',
      provider: routed.response.provider,
      model: routed.response.model,
      tokens: totalTok,
      detail: `meta=${parsedMeta.metaParseStatus ?? 'none'} · cmds=${executedCommands.length} · acts=${executedActions.length} · conns=${executedConnectors.length}`,
    });

    const postBudgetGate = this.usageTracker.checkBudgetGate();

    return {
      sessionId: session.id,
      mode: session.mode,
      locked: true,
      executionPolicy,
      reply: parsedMeta.cleanReply,
      provider: routed.response.provider,
      model: routed.response.model,
      depth,
      usage: routed.response.usage,
      fallbackNotice: routed.fallbackNotice,
      routingDecision,
      attempts: routed.attempts,
      loadedSkills,
      crisisMode,
      nextSteps: parsedMeta.nextSteps,
      suggestedPin: parsedMeta.suggestedPin,
      coachAdvice,
      context: contextSnapshot,
      resolvedAttachments: resolvedInputs.summaries,
      attachmentWarnings: resolvedInputs.warnings,
      attachmentsAutoDeflated: deflatedResult.deflated,
      budgetWarning:
        postBudgetGate.status === 'warning_80' ? postBudgetGate.reason : null,
      recalledMemories,
      executedCommands,
      executedConnectors,
      executedActions,
      unsavedCustomAgents:
        reactResult.unsavedCustomAgents.length > 0
          ? reactResult.unsavedCustomAgents
          : undefined,
      dlpReport: dlpReport && dlpReport.findingsCount > 0 ? dlpReport : null,
      activityTrace,
    };
  }

  /**
   * Exécute n'importe quelle action Cockpit ou lecture/édition de fichier par Brad lui-même,
   * avec enforcement strict Tier 0 (autonome) vs Tier 2 (approved=true) + PolicyGate PRO/PERSO.
   */
  async executeBradAction(
    sessionId: string,
    input: {
      kind: BradActionKind;
      params: Record<string, unknown>;
      approved: boolean;
      autonomous: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{
    summary: ExecutedBradActionSummary;
    needsFollowUp?: boolean;
    followUpBlock?: string;
    data?: unknown;
  }> {
    return executeBradActionWithDeps(
      {
        workspaceRoot: this.workspaceRoot,
        coreSkillsDir: this.coreSkillsDir,
        filesystemZones: this.filesystemZones,
        sessions: this.sessions,
        policyGate: this.policyGate,
        folderStore: this.folderStore,
        memoryStore: this.memoryStore,
        agentStore: this.agentStore,
        dlpShield: this.dlpShield,
        ollamaManager: this.ollamaManager,
        deleteOllamaModelVerified: (model) => this.deleteOllamaModelVerified(model),
        checkpointStore: this.checkpointStore,
        toolForge: this.toolForge,
        automationEngine: this.automationEngine,
        aidlcStore: this.aidlcStore,
        vaultIndexDb: this.vaultIndexDb,
        verifyAidlcBolt: (folderId, boltId, overrideCommand, approved) =>
          this.verifyAidlcBolt(folderId, boltId, overrideCommand, approved),
        inspectSystem: (mode, opts) => this.inspectSystem(mode, opts),
        reloadRuntimeAfterRollback: () => {
          this.reloadRuntimeAfterRollback();
          void this.syncInfrastructureState('Restauration checkpoint / baseline').catch(() => {});
        },
        setRoutingPolicy: (profile, mode) => this.setRoutingPolicy(profile, mode).detail,
        onInfrastructureChanged: async (reason) => {
          await this.syncInfrastructureState(reason);
        },
        persistSessions: () => this.persistSessions(),
        reloadBrainAndSkills: () => {
          this.brain = this.brainLoader.loadCore();
          this.teamDispatcher.reloadRoster(this.brain.teamRosterYaml);
          this.reloadSkillsCatalog();
        },
        assertFeatureEnabled: (feature, label) => this.assertFeatureEnabled(feature, label),
        updateFeatureFlags: (patch) => this.updateFeatureFlags(patch),
        setCrisisMode: (enabled) => this.setCrisisMode(enabled),
        addPin: (sid, text, kind) => this.addPin(sid, text, kind),
        removePin: (sid, pinId) => this.removePin(sid, pinId),
        deleteFolderCascade: (folderId) => this.deleteFolderCascade(folderId),
        assignSessionToFolder: (sid, folderId) => this.assignSessionToFolder(sid, folderId),
        organizeSessionInFolder: (sid, opts) => this.organizeSessionInFolder(sid, opts),
        compactSession: (sid) => this.compactSession(sid),
        capitalizeSession: (sid, opts) => this.capitalizeSession(sid, opts),
        forgeSkill: (spec) => this.forgeSkill(spec),
        startInlineSessionMeeting: (sid, opts) => this.startInlineSessionMeeting(sid, opts),
        stopInlineSessionMeeting: (sid, opts) => this.stopInlineSessionMeeting(sid, opts),
        dispatchTeamFromAction: (sid, opts) =>
          this.dispatchTeam({
            sessionId: sid,
            task: opts.task,
            archetypeIds: opts.archetypeIds ?? [],
            customAgents: opts.customAgents,
            saveAgents: opts.saveAgents,
            skipConsolidation: opts.skipConsolidation,
            skipSessionAppend: opts.skipSessionAppend,
            signal: opts.signal,
          }),
      },
      sessionId,
      input,
    );
  }

  private getHitlOperationsDeps(): HitlOperationsDeps {
    return {
      sessions: this.sessions,
      providers: this.providers,
      policyGate: this.policyGate,
      filesystemZones: this.filesystemZones,
      connectors: this.connectors,
      dlpShield: this.dlpShield,
      featureFlags: this.featureFlags,
      usageTracker: this.usageTracker,
      secrets: this.secrets,
      traceLog: this.traceLog,
      assertFeatureEnabled: (f, l) => this.assertFeatureEnabled(f, l),
      setSessionExecutionPolicy: (sid, pol) => this.setSessionExecutionPolicy(sid, pol),
      resolveSessionWorkspaceRoot: (s) => this.resolveSessionWorkspaceRoot(s),
      executeBradAction: (sid, input) => this.executeBradAction(sid, input),
      chat: (opts) => this.chat(opts),
    };
  }

  /**
   * Exécute une action Tier 2 validée par l'utilisateur (ex. file_edit, file_write, skill_forge, folder_delete)
   * puis demande à Brad de confirmer le résultat dans la conversation.
   */
  async runAuthorizedAction(options: {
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
  }): Promise<{ exec: ExecutedBradActionSummary; data?: unknown; turn: ChatTurnResult }> {
    return runAuthorizedActionWithDeps(this.getHitlOperationsDeps(), options);
  }

  /**
   * Exécute un appel Connecteur MCP / REST autorisé (« Glass-Box »)
   * puis demande à Brad d'en synthétiser le résultat réel.
   */
  async runAuthorizedConnectorCall(options: {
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
  }): Promise<{ exec: ConnectorActionResult; turn: ChatTurnResult }> {
    return runAuthorizedConnectorCallWithDeps(this.getHitlOperationsDeps(), options);
  }

  /**
   * Exécute une commande terminal locale (Tier 0 autonome ou Tier 1/2 avec approved=true)
   * puis demande à Brad d'en analyser le résultat réel (avec auto-dégonflage sur les gros logs).
   */
  async runAuthorizedCommand(options: {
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
  }): Promise<{ exec: CommandExecutionResult; turn: ChatTurnResult }> {
    return runAuthorizedCommandWithDeps(this.getHitlOperationsDeps(), options);
  }

  /**
   * Crée (si nécessaire) un dossier/sous-dossier dans le MÊME mode verrouillé que la session
   * et y range immédiatement la session.
   */
  organizeSessionInFolder(
    sessionId: string,
    options: { folderName: string; parentFolderName?: string; brief?: string },
  ): { session: SessionRecord; folder: FolderRecord; createdFolder: boolean } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);

    const modeFolders = this.folderStore.list(session.mode);
    const norm = (s: string) => s.trim().toLowerCase();

    let parentId: string | null = null;
    if (options.parentFolderName?.trim()) {
      const existingParent = modeFolders.find(
        (f) => norm(f.name) === norm(options.parentFolderName!) && !f.parentId,
      );
      if (existingParent) {
        parentId = existingParent.id;
      } else {
        const createdParent = this.folderStore.create({
          name: options.parentFolderName.trim(),
          mode: session.mode,
          parentId: null,
        });
        parentId = createdParent.id;
      }
    }

    const refreshed = this.folderStore.list(session.mode);
    let target = refreshed.find(
      (f) =>
        norm(f.name) === norm(options.folderName) &&
        (f.parentId ?? null) === parentId,
    );
    let createdFolder = false;
    if (!target) {
      target = this.folderStore.create({
        name: options.folderName.trim(),
        mode: session.mode,
        parentId,
        brief: options.brief ?? '',
      });
      createdFolder = true;
    }

    const updatedSession = this.assignSessionToFolder(sessionId, target.id);
    return { session: updatedSession, folder: target, createdFolder };
  }

  /**
   * Exécute une recherche Web UNIQUEMENT après autorisation explicite (approved === true),
   * protège contre les fuites de secrets dans la requête, puis demande à Brad de synthétiser
   * en citant les sources primaires datées.
   */
  async runAuthorizedWebSearch(options: {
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
  }): Promise<{ search: WebSearchResponse; turn: ChatTurnResult }> {
    return runAuthorizedWebSearchWithDeps(this.getHitlOperationsDeps(), options);
  }

  private getTeamOrchestrationDeps(): TeamOrchestrationDeps {
    return {
      workspaceRoot: this.workspaceRoot,
      vaultPaths: this.vaultPaths,
      filesystemZones: this.filesystemZones,
      sessions: this.sessions,
      providers: this.providers,
      policyGate: this.policyGate,
      usageTracker: this.usageTracker,
      folderStore: this.folderStore,
      memoryStore: this.memoryStore,
      agentStore: this.agentStore,
      featureFlags: this.featureFlags,
      dlpShield: this.dlpShield,
      secrets: this.secrets,
      traceLog: this.traceLog,
      brainLoader: this.brainLoader,
      teamDispatcher: this.teamDispatcher,
      shadowWorkspaces: this.shadowWorkspaces,
      checkpointStore: this.checkpointStore,
      globalCrisisMode: this.globalCrisisMode,
      assertFeatureEnabled: (f, l) => this.assertFeatureEnabled(f, l),
      upsertCustomAgent: (input) => this.upsertCustomAgent(input),
      buildSystemPrompt: (mode, crisis, skills, opts) =>
        this.buildSystemPrompt(mode, crisis, skills, opts),
      resolveSessionWorkspaceRoot: (s) => this.resolveSessionWorkspaceRoot(s),
      registerAbortableTask: (id, sig) => this.registerAbortableTask(id, sig),
      persistSession: (s) => this.persistSession(s),
      notifySolutionAdaptation: (input) => this.notifySolutionAdaptation(input),
    };
  }

  async dispatchTeam(options: {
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
  }): Promise<TeamRunRecord> {
    return dispatchTeamWithDeps(this.getTeamOrchestrationDeps(), options);
  }

  /**
   * Filtre strictement le contexte IDE selon PolicyGate PRO/PERSO et anti-secrets
   * afin qu'aucun fichier/workspace PRO ou sensible (.env, clés, secrets) ne fuite
   * dans une session PERSO.
   */
  private sanitizeIdeContextForMode(
    mode: Mode,
    raw?: IdeContextPayload,
  ): IdeContextPayload | undefined {
    if (!raw || typeof raw !== 'object') return undefined;

    const isPathAllowed = (candidate?: string): boolean => {
      if (!candidate || !candidate.trim()) return false;
      if (isSensitiveFilePath(candidate)) return false;
      if (!this.filesystemZones) return true;
      try {
        this.policyGate.assertFileAccessAllowed(mode, 'read', candidate, this.filesystemZones);
        return true;
      } catch {
        return false;
      }
    };

    const wsAllowed = raw.workspaceRoot ? isPathAllowed(raw.workspaceRoot) : false;
    const fileAllowed = raw.activeFile ? isPathAllowed(raw.activeFile) : false;

    // Si en mode PERSO le workspace lui-même est en zone PRO, on coupe tout contexte IDE (étanchéité totale)
    if (raw.workspaceRoot && !wsAllowed) {
      return undefined;
    }

    const filteredDiags = Array.isArray(raw.diagnostics)
      ? raw.diagnostics
          .filter((d) => {
            if (!d?.file || isSensitiveFilePath(d.file)) return false;
            const resolved =
              raw.workspaceRoot && !path.isAbsolute(d.file)
                ? path.resolve(raw.workspaceRoot, d.file)
                : d.file;
            return isPathAllowed(resolved);
          })
          .slice(0, 15)
      : [];

    const out: IdeContextPayload = {
      ...(wsAllowed && raw.workspaceRoot ? { workspaceRoot: raw.workspaceRoot } : {}),
      ...(wsAllowed && raw.workspaceName ? { workspaceName: raw.workspaceName } : {}),
      ...(fileAllowed && raw.activeFile ? { activeFile: raw.activeFile } : {}),
      ...(fileAllowed && raw.relPath ? { relPath: raw.relPath } : {}),
      ...(fileAllowed && raw.languageId ? { languageId: raw.languageId } : {}),
      ...(fileAllowed && raw.selectionRange ? { selectionRange: raw.selectionRange } : {}),
      ...(fileAllowed && raw.selectionPreview
        ? { selectionPreview: raw.selectionPreview.slice(0, 1800) }
        : {}),
      ...(filteredDiags.length > 0 ? { diagnostics: filteredDiags } : {}),
      ...(wsAllowed && typeof raw.totalWorkspaceErrors === 'number'
        ? { totalWorkspaceErrors: raw.totalWorkspaceErrors }
        : {}),
    };

    if (
      !out.workspaceRoot &&
      !out.activeFile &&
      (!out.diagnostics || out.diagnostics.length === 0)
    ) {
      return undefined;
    }
    return out;
  }

  readTeamShadowFileComparison(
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
    return readTeamShadowFileComparisonWithDeps(
      this.getTeamOrchestrationDeps(),
      runId,
      relPath,
      mode,
    );
  }

  /**
   * Applique atomiquement vers le vrai workspace les modifications vérifiées
   * dans le Shadow Workspace d'un run d'équipe (validation Tier 2 + PolicyGate PRO/PERSO + checkpoint pré-vol).
   */
  applyTeamShadowDiff(
    runId: string,
    options: { mode: Mode; approved: boolean },
  ): {
    runId: string;
    appliedFiles: string[];
    checkpointId?: string;
    shadowResult: ShadowDiffReport;
  } {
    return applyTeamShadowDiffWithDeps(this.getTeamOrchestrationDeps(), runId, options);
  }

  discardTeamShadowDiff(runId: string): { ok: boolean; runId: string } {
    return discardTeamShadowDiffWithDeps(this.getTeamOrchestrationDeps(), runId);
  }

  getPublicConfigSummary(): Record<string, unknown> {
    const policy = this.brain.policy;
    return {
      defaultMode: this.defaultMode,
      crisisMode: this.globalCrisisMode,
      lockModeOnStart: policy.session.lockModeOnStart,
      allowSilentFallback: policy.session.allowSilentFallback,
      providers: (Object.keys(this.providers) as ProviderId[]).map((id) => ({
        id,
        isLocal: this.providers[id].isLocal,
        configured: this.providers[id].isConfigured(),
      })),
      modes: {
        pro: {
          label: policy.modes.pro.label,
          allowedProviders: policy.modes.pro.llm.allowedProviders,
          deniedProviders: policy.modes.pro.llm.deniedProviders,
          defaultChain: policy.modes.pro.llm.defaultChain,
        },
        perso: {
          label: policy.modes.perso.label,
          allowedProviders: policy.modes.perso.llm.allowedProviders,
          deniedProviders: policy.modes.perso.llm.deniedProviders,
          defaultChain: policy.modes.perso.llm.defaultChain,
        },
      },
    };
  }

  private loadPersistedSessions(): void {
    const records = this.sessionStore.loadAll();
    for (const rec of records) {
      this.policyGate.lockSession(rec.id, rec.mode);
      this.sessions.set(rec.id, rec);
    }
  }

  private persistSession(session: SessionRecord): void {
    this.sessionStore.saveOne(session, this.sessions.values());
  }

  private persistSessions(sessionId?: string): void {
    if (sessionId) {
      const s = this.sessions.get(sessionId);
      if (s) {
        this.sessionStore.saveOne(s, this.sessions.values());
        return;
      }
      this.sessionStore.removeOne(sessionId, this.sessions.values());
      return;
    }
    this.sessionStore.saveMany(this.sessions.values(), this.sessions.values());
  }
}
