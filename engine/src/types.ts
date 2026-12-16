export type Mode = 'pro' | 'perso';

export type ProviderId =
  | 'claude-code'
  | 'anthropic'
  | 'bedrock'
  | 'gemini'
  | 'ollama';

export type ConnectorScope = 'common' | 'pro' | 'perso';

export type FilesystemScope = 'pro' | 'perso' | 'generic_repo' | 'common';

export type AutonomyTier =
  | 'tier0_autonomous'
  | 'tier1_batch_approval'
  | 'tier2_strict_approval';

/**
 * Politique d'autonomie d'exécution par session :
 * - 'ask'  : Pas à pas (Tier 0 auto, Tier 1/2 demandent validation 1-clic)
 * - 'flow' : Flux continu (Tier 0 + Terminal Tier 1 local + file_edit/file_write enchaînés sans arrêt)
 * - 'auto' : Autonome complet (enchaîne aussi Terminal Tier 2 non bloqué & connecteurs du mode ; jamais destructif dur ni cross-mode)
 */
export type ExecutionPolicy = 'ask' | 'flow' | 'auto';

export interface ModelTarget {
  provider: ProviderId;
  model: string;
}

export interface ModePolicyConfig {
  label: string;
  description: string;
  llm: {
    allowedProviders: ProviderId[];
    deniedProviders: ProviderId[];
    defaultChain: ModelTarget[];
    subagentPreferredChain: ModelTarget[];
  };
  connectors: {
    allowedScopes: ConnectorScope[];
    deniedScopes: ConnectorScope[];
  };
  filesystem: {
    readDeniedScopes?: FilesystemScope[];
    writeDeniedScopes?: FilesystemScope[];
  };
}

export interface PolicyConfig {
  version: number;
  session: {
    lockModeOnStart: boolean;
    defaultMode: Mode;
    allowSilentFallback: boolean;
  };
  modes: Record<Mode, ModePolicyConfig>;
  autonomyTiers: Record<AutonomyTier, string[]>;
}

export interface FilesystemZones {
  genericRepoRoot: string;
  proRoots: string[];
  persoRoots: string[];
}

export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface ImageAttachment {
  mimeType: ImageMimeType;
  base64: string;
  label?: string;
}

export interface UserAttachmentInput {
  kind: 'file' | 'url' | 'local_path';
  name?: string;
  mimeType?: string;
  base64?: string;
  textContent?: string;
  path?: string;
  url?: string;
}

export interface ResolvedAttachmentSummary {
  kind: 'file' | 'pdf' | 'document' | 'image' | 'url';
  label: string;
  source: string;
  estimatedTokens: number;
  truncated: boolean;
  pageCount?: number;
}

export type ResponseDepth = 'express' | 'balanced' | 'deep';

export type ContextPinKind = 'decision' | 'constraint' | 'fact' | 'goal';

export type MemoryCategory = 'decision' | 'architecture' | 'rex' | 'process' | 'fact' | 'solution';

export interface MemoryNote {
  id: string;
  title: string;
  mode: Mode;
  category: MemoryCategory;
  tags: string[];
  content: string;
  createdAt: string;
  updatedAt: string;
  sourceSessionId?: string;
  folderId?: string;
  permanent?: boolean;
}

export interface MemoryRecallHit {
  id: string;
  title: string;
  category: MemoryCategory;
  tags: string[];
  excerpt: string;
  score: number;
  updatedAt: string;
  sourceKind?: 'note' | 'folder' | 'session';
  folderId?: string;
  sessionId?: string;
}

export interface FolderRecord {
  id: string;
  name: string;
  mode: Mode;
  locked: true;
  parentId: string | null;
  brief: string;
  workspacePath?: string;
  liveWatch?: boolean;
  /** Tenant distant optionnel sur un Knowledge Hub MCP (ex. "acme") — zéro copie locale */
  remoteKbTenant?: string;
  archived?: boolean;
  archivedAt?: string;
  pins: ContextPin[];
  createdAt: string;
  updatedAt: string;
}

export interface ContextPin {
  id: string;
  text: string;
  kind: ContextPinKind;
  createdAt: string;
}

export interface NextStepSuggestion {
  id: string;
  label: string;
  prompt: string;
  kind?: 'prompt' | 'team' | 'depth' | 'skill';
  recommended?: boolean;
  recommendedDepth?: ResponseDepth;
  archetypes?: string[];
  skill?: string;
}

export interface WebSearchProposal {
  query: string;
  reason: string;
}

export interface CommandProposal {
  command: string;
  cwd?: string;
  reason: string;
  tier?: 'tier0_readonly' | 'tier1_local' | 'tier2_sensitive';
}

export interface OrganizeProposal {
  folderName: string;
  parentFolderName?: string;
  brief?: string;
  reason: string;
}

export interface ExecutedCommandSummary {
  command: string;
  cwd: string;
  tier: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  autonomous: boolean;
}

export interface ConnectorCallProposal {
  connectorId: string;
  connectorName?: string;
  action: 'mcp_tool' | 'mcp_list_tools' | 'rest';
  toolName?: string;
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path?: string;
  args?: Record<string, unknown>;
  body?: unknown;
  reason: string;
  tier?: 'tier0_readonly' | 'tier2_sensitive';
}

export interface ExecutedConnectorCallSummary {
  connectorId: string;
  connectorName: string;
  action: 'mcp_tool' | 'mcp_list_tools' | 'rest';
  label: string;
  ok: boolean;
  status?: number;
  durationMs: number;
  outputPreview: string;
  autonomous: boolean;
  /** Si true, le contenu provient d'une KB distante et ne doit jamais être persisté en clair sur disque */
  ephemeralRemote?: boolean;
}

export interface FeatureFlags {
  meetingMode: boolean;
  terminalAccess: boolean;
  webSearch: boolean;
  fileEditing: boolean;
  mcpConnectors: boolean;
  hybridMemory: boolean;
  teamAgents: boolean;
  dlpShield: boolean;
  knowledgeHub?: boolean;
}

export interface IdeDiagnosticItem {
  file: string;
  line: number;
  severity: 'error' | 'warning';
  message: string;
  source?: string;
}

export interface IdeContextPayload {
  workspaceRoot?: string;
  workspaceName?: string;
  activeFile?: string;
  relPath?: string;
  languageId?: string;
  selectionRange?: string;
  selectionPreview?: string;
  diagnostics?: IdeDiagnosticItem[];
  totalWorkspaceErrors?: number;
}

export type BradActionKind =
  | 'memory_save'
  | 'memory_search'
  | 'memory_delete'
  | 'pin_add'
  | 'pin_remove'
  | 'folder_create'
  | 'folder_update'
  | 'folder_delete'
  | 'session_move'
  | 'session_compact'
  | 'session_capitalize'
  | 'set_crisis_mode'
  | 'set_depth'
  | 'set_routing_policy'
  | 'dlp_add_term'
  | 'dlp_update'
  | 'skill_forge'
  | 'file_read'
  | 'file_edit'
  | 'file_write'
  | 'ollama_install'
  | 'ollama_uninstall'
  | 'ollama_pull'
  | 'ollama_delete'
  | 'ollama_start'
  | 'ollama_stop'
  | 'ollama_update_runtime'
  | 'ollama_update_models'
  | 'ollama_catalog'
  | 'ollama_benchmark'
  | 'ollama_unload'
  | 'system_inspect'
  | 'checkpoint_create'
  | 'checkpoint_list'
  | 'checkpoint_rollback'
  | 'checkpoint_restore_baseline'
  | 'feature_toggle'
  | 'meeting_start'
  | 'meeting_stop'
  | 'agent_forge'
  | 'agent_update'
  | 'agent_delete'
  | 'team_dispatch'
  | 'tool_forge'
  | 'tool_run'
  | 'automation_list'
  | 'automation_create'
  | 'automation_run'
  | 'aidlc_upsert'
  | 'aidlc_add_bolt'
  | 'aidlc_verify_bolt'
  | 'aidlc_close_bolt'
  | 'vault_search';

export interface CustomAgentOriginSnapshot {
  displayName: string;
  role: string;
  systemPrompt: string;
  skills: string[];
  defaultModelTier: 'primary' | 'fast_or_local';
  toolsAccess: 'none' | 'readonly';
  webAccess: boolean;
  capturedAt: string;
}

export interface AgentSkillMutation {
  op: 'attach' | 'detach' | 'create' | 'update' | 'fork';
  name: string;
  baseSkillName?: string;
  description?: string;
  body?: string;
  reason: string;
  scope?: ConnectorScope;
  blockedReason?: string;
}

export interface AgentSkillSnapshot {
  name: string;
  existedBefore: boolean;
  previousDescription?: string;
  previousBody?: string;
  previousScope?: ConnectorScope;
  previousTier?: AutonomyTier;
}

export interface CustomAgentRelease {
  version: number;
  displayName: string;
  role: string;
  systemPrompt: string;
  skills: string[];
  webAccess?: boolean;
  changelog: string;
  evalScore?: number;
  skillSnapshots?: AgentSkillSnapshot[];
  createdAt: string;
}

export interface CustomAgentSpec {
  id: string;
  displayName: string;
  role: string;
  systemPrompt: string;
  scope: ConnectorScope;
  folderId?: string | null;
  skills?: string[];
  defaultModelTier: 'primary' | 'fast_or_local';
  preferredTarget?: ModelTarget;
  toolsAccess: 'none' | 'readonly';
  webAccess?: boolean;
  version?: number;
  lastEvalScore?: number;
  lastOptimizedAt?: string;
  origin?: CustomAgentOriginSnapshot;
  releases?: CustomAgentRelease[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentOptimizationResult {
  agentId: string;
  currentVersion: number;
  nextVersion: number;
  benchmarkMode: 'ab_real' | 'fast';
  diagnosis: string;
  changelog: string;
  benchmarkPrompt: string;
  scoreBefore: number;
  scoreAfter: number;
  evalNotes: string;
  sampleOutputBefore?: string;
  sampleOutputAfter?: string;
  regressionBlocked?: boolean;
  skillApprovalRequired?: boolean;
  skillMutations: AgentSkillMutation[];
  appliedSkillMutations: AgentSkillMutation[];
  candidate: {
    displayName: string;
    role: string;
    systemPrompt: string;
    skills: string[];
    webAccess?: boolean;
  };
  autoReleased: boolean;
  releasedAgent?: CustomAgentSpec;
  provider: ProviderId;
  model: string;
}

export interface AdHocAgentInput {
  id?: string;
  displayName: string;
  role: string;
  systemPrompt?: string;
  mission?: string;
  skills?: string[];
  defaultModelTier?: 'primary' | 'fast_or_local';
  preferredTarget?: ModelTarget;
  toolsAccess?: 'none' | 'readonly';
  /** Autorise ce sous-agent à éditer et tester dans un Shadow Workspace isolé (réseau coupé) */
  shadowWrite?: boolean;
  webAccess?: boolean;
}

export interface SubAgentToolCallSummary {
  kind:
    | 'file_read'
    | 'memory_search'
    | 'ls'
    | 'git_status'
    | 'web_search'
    | 'shadow_write'
    | 'shadow_edit'
    | 'shadow_verify';
  arg: string;
  label: string;
  ok: boolean;
  preview: string;
  durationMs: number;
}

export interface BradActionProposal {
  kind: BradActionKind;
  params: Record<string, unknown>;
  reason: string;
  tier: 'tier0_autonomous' | 'tier2_approval';
}

export type BradBatchToolItem =
  | { type: 'action'; proposal: BradActionProposal }
  | { type: 'command'; proposal: CommandProposal }
  | { type: 'connector'; proposal: ConnectorCallProposal };

export interface ExecutedBradActionSummary {
  kind: BradActionKind;
  label: string;
  ok: boolean;
  detail: string;
  autonomous: boolean;
}

export interface WhisperDiscovery {
  available: boolean;
  binaryPath: string | null;
  modelPath: string | null;
  modelsFound: string[];
  installHint: string;
}

export interface MeetingSegment {
  id: string;
  timestamp: string;
  speaker?: string;
  text: string;
  source: 'whisper_cpp' | 'browser_speech' | 'manual' | 'import';
}

export interface MeetingLiveNote {
  id: string;
  timestamp: string;
  kind: 'assist' | 'summary';
  prompt: string;
  reply: string;
}

export interface MeetingRecord {
  id: string;
  title: string;
  mode: Mode;
  locked: true;
  folderId: string | null;
  consentConfirmed: true;
  status: 'active' | 'ended';
  asrEngine: 'whisper_cpp' | 'browser_speech' | 'manual';
  startedAt: string;
  endedAt?: string;
  segments: MeetingSegment[];
  liveNotes: MeetingLiveNote[];
  finalSummary?: string;
  capitalizedNoteId?: string;
}

export type DlpMode = 'redact' | 'block' | 'off';

export type DlpCategory = 'secret' | 'iban' | 'card' | 'nir' | 'custom_term';

export interface DlpConfig {
  enabled: boolean;
  mode: DlpMode;
  detectSecrets: boolean;
  detectIban: boolean;
  detectCards: boolean;
  detectNir: boolean;
  customTerms: string[];
}

export interface DlpFinding {
  category: DlpCategory;
  label: string;
  count: number;
}

export interface DlpScanReport {
  applied: boolean;
  mode: DlpMode;
  providerIsLocal: boolean;
  findingsCount: number;
  findings: DlpFinding[];
  blocked: boolean;
  summary: string | null;
  pseudonymizedCount?: number;
  rehydratedCount?: number;
}

export interface CoachAdvice {
  id: string;
  kind:
  | 'escalate_model'
  | 'downgrade_model'
  | 'compact_context'
  | 'new_session_handover'
  | 'new_session_mode'
  | 'use_team'
  | 'web_search_approval'
  | 'command_approval'
  | 'organize_folder'
  | 'connector_approval'
  | 'action_approval';
  title: string;
  reason: string;
  actionLabel: string;
  secondaryActionLabel?: string;
  payload?: Record<string, unknown>;
}

export type ContextHealthLevel = 'fresh' | 'loaded' | 'saturated';

export interface ContextLayerBreakdown {
  coreIdentity: number;
  skills: number;
  pinsAndSummary: number;
  history: number;
  total: number;
}

export interface ContextMessageMeta {
  index: number;
  role: 'user' | 'assistant';
  preview: string;
  estimatedTokens: number;
  excluded: boolean;
  compacted: boolean;
  timestamp: string;
}

export interface ContextSnapshot {
  sessionId: string;
  mode: Mode;
  modelWindowTokens: number;
  estimatedTokens: number;
  usagePct: number;
  health: ContextHealthLevel;
  healthReason: string;
  activeTurns: number;
  totalMessages: number;
  excludedCount: number;
  compactedCount: number;
  hasCompactedSummary: boolean;
  compactedSummary?: string;
  pins: ContextPin[];
  layers: ContextLayerBreakdown;
  messagesMeta: ContextMessageMeta[];
}

export type ActivityTraceKind =
  | 'context'
  | 'memory'
  | 'attachments'
  | 'routing'
  | 'dlp'
  | 'llm'
  | 'terminal'
  | 'connector'
  | 'action'
  | 'synthesis';

export type ActivityTraceStatus = 'running' | 'done' | 'warn' | 'error';

export interface ActivityTraceItem {
  id: string;
  kind: ActivityTraceKind;
  label: string;
  status: ActivityTraceStatus;
  detail?: string;
  durationMs?: number;
  timestamp: string;
}

export interface SystemActivityEvent {
  id: string;
  taskId: string;
  category:
  | 'chat'
  | 'training'
  | 'team'
  | 'memory'
  | 'connector'
  | 'ollama'
  | 'agent'
  | 'system';
  status: 'running' | 'done' | 'warn' | 'error';
  title: string;
  detail?: string;
  step?: number;
  totalSteps?: number;
  agentId?: string;
  viewTarget?: 'chat' | 'team' | 'memory' | 'connectors' | 'models' | 'meeting';
  quip?: string;
  crisisQuip?: string;
  timestamp: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  imageCount?: number;
  excluded?: boolean;
  depth?: ResponseDepth;
  providerUsed?: ProviderId;
  modelUsed?: string;
  meta?: string;
  mood?: string;
  nextSteps?: NextStepSuggestion[];
  coachAdvice?: CoachAdvice | null;
  recalledMemories?: MemoryRecallHit[];
  executedCommands?: ExecutedCommandSummary[];
  executedConnectors?: ExecutedConnectorCallSummary[];
  executedActions?: ExecutedBradActionSummary[];
  unsavedCustomAgents?: AdHocAgentInput[];
  dlpReport?: DlpScanReport | null;
  activityTrace?: ActivityTraceItem[];
}

export interface ReActCheckpoint {
  status?: 'completed' | 'paused_hitl';
  seenToolKeys: string[];
  taintedByExternalContent: boolean;
  /** Observations ReAct intermédiaires (bornées) conservées pour reprise HITL sans perte de fil */
  agenticTail?: Array<{ role: 'user' | 'assistant'; content: string }>;
  pendingKind?: 'action' | 'command' | 'connector' | 'web_search';
  pendingSummary?: string;
  stepCount?: number;
  savedAt: string;
}

export interface SessionRecord {
  id: string;
  mode: Mode;
  locked: true;
  customTitle?: string;
  createdAt: string;
  updatedAt: string;
  crisisMode: boolean;
  messages: ChatMessage[];
  pins?: ContextPin[];
  compactedSummary?: string;
  compactedUpToIndex?: number;
  defaultDepth?: ResponseDepth;
  executionPolicy?: ExecutionPolicy;
  archived?: boolean;
  archivedAt?: string;
  folderId?: string | null;
  linkedSessionIds?: string[];
  summaryForPeers?: string;
  lastReActCheckpoint?: ReActCheckpoint;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
  images?: ImageAttachment[];
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface LlmGenerateRequest {
  model: string;
  systemPrompt: string;
  /** Préfixe stable cache-friendly (identité, mode, skills, protocole <brad_meta>) pour Prompt Caching. */
  staticSystemPrompt?: string;
  /** Queue dynamique par tour (dossier, pairs, mémoire rappelée, réunion live, pins, résumé). */
  dynamicSystemPrompt?: string;
  messages: LlmMessage[];
  /** Définitions d'outils natifs (Anthropic / Bedrock / Ollama) avec repli automatique <brad_meta>. */
  tools?: LlmToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  effort?: 'low' | 'medium' | 'high';
  maxBudgetUsd?: number;
  onToken?: (delta: string) => void;
  signal?: AbortSignal;
}

export interface LlmGenerateResponse {
  text: string;
  usage: TokenUsage;
  model: string;
  provider: ProviderId;
  /** Appels d'outils structurés retournés nativement par le fournisseur LLM. */
  toolCalls?: LlmToolCall[];
}

export interface LlmProviderAdapter {
  readonly id: ProviderId;
  readonly isLocal: boolean;
  isConfigured(): boolean;
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
  healthCheck?(model?: string): Promise<{
    ok: boolean;
    detail: string;
    models?: string[];
    latencyMs?: number;
  }>;
}

export interface RoutingAttempt {
  provider: ProviderId;
  model: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
}

export interface FallbackNotice {
  active: true;
  isLocalFallback: boolean;
  from: ModelTarget;
  to: ModelTarget;
  reason: string;
  badge: string;
}

export interface RouterResult {
  response: LlmGenerateResponse;
  attempts: RoutingAttempt[];
  fallbackNotice: FallbackNotice | null;
  dlpReport?: DlpScanReport | null;
}

export interface SkillSummary {
  name: string;
  description: string;
  scope: ConnectorScope;
  tier: AutonomyTier;
  filePath: string;
}

export interface SkillDocument extends SkillSummary {
  body: string;
}

export type PolicyErrorCode =
  | 'POLICY_DENIED_PROVIDER'
  | 'POLICY_SESSION_MODE_LOCKED'
  | 'POLICY_DENIED_SCOPE'
  | 'POLICY_DENIED_PATH'
  | 'POLICY_NO_ALLOWED_PROVIDER'
  | 'POLICY_TIER2_APPROVAL_REQUIRED';

export class PolicyError extends Error {
  readonly code: PolicyErrorCode;
  readonly details: Record<string, unknown>;

  constructor(
    code: PolicyErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'PolicyError';
    this.code = code;
    this.details = details;
  }
}
