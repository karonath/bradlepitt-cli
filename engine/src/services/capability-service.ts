import fs from 'node:fs';
import path from 'node:path';
import { CustomAgentStore } from '../agent-store.js';
import { LoadedBrain } from '../brain-loader.js';
import { SystemCheckpointStore } from '../checkpoint-store.js';
import { ConnectorManager } from '../connector-manager.js';
import { DlpShield } from '../dlp-shield.js';
import { FeatureFlagsStore } from '../feature-flags.js';
import { FolderStore } from '../folder-store.js';
import { MemoryStore } from '../memory-store.js';
import { ModelHealthRegistry } from '../model-health.js';
import { NativeMacAudioTranscriber } from '../native-audio-transcriber.js';
import { OllamaManager } from '../ollama-manager.js';
import { PolicyGate } from '../policy-gate.js';
import { listSelectableModels } from '../smart-router.js';
import { TeamDispatcher } from '../team-dispatcher.js';
import { LlmProviderAdapter, Mode, ProviderId } from '../types.js';

export interface CapabilityServiceDeps {
  workspaceRoot: string;
  brain: LoadedBrain;
  connectors: ConnectorManager;
  memoryStore: MemoryStore;
  agentStore: CustomAgentStore;
  folderStore: FolderStore;
  featureFlags: FeatureFlagsStore;
  dlpShield: DlpShield;
  nativeAudio: NativeMacAudioTranscriber;
  providers: Record<ProviderId, LlmProviderAdapter>;
  policyGate: PolicyGate;
  modelHealth: ModelHealthRegistry;
  ollamaManager: OllamaManager;
  teamDispatcher: TeamDispatcher;
  checkpointStore?: SystemCheckpointStore;
  globalCrisisMode: boolean;
  defaultMode: Mode;
}

export interface SolutionSummaryResult {
  mode: Mode;
  connectors: { activeCount: number; totalCount: number; totalMcpTools: number; names: string[] };
  skills: { totalCount: number; forgedCount: number };
  agents: { customCount: number; webEnabledCount: number; names: string[] };
  folders: { activeCount: number; linkedWorkspacesCount: number };
  audio: { installed: boolean; running: boolean; featureEnabled: boolean };
  dlp: { enabled: boolean; mode: string; customTermsCount: number };
  features: { enabledCount: number; totalCount: number; disabledKeys: string[] };
  summaryLine: string;
}

export function computeSolutionSummary(
  deps: CapabilityServiceDeps,
  mode: Mode,
): SolutionSummaryResult {
  const allConns = deps.connectors.list(mode);
  const activeConns = allConns.filter(
    (c) => c.enabled && c.effectiveStatus !== 'blocked_by_mode',
  );
  const totalMcpTools = activeConns.reduce(
    (sum, c) => sum + (Array.isArray(c.cachedTools) ? c.cachedTools.length : 0),
    0,
  );
  const skillsList = deps.brain.skills;
  const forgedDir = deps.memoryStore.getForgedSkillsDir();
  const forgedCount = skillsList.filter((s) => s.filePath?.startsWith(forgedDir)).length;
  const customAgents = deps.agentStore.list(mode);
  const webEnabledCount = customAgents.filter((a) => Boolean(a.webAccess)).length;
  const activeFolders = deps.folderStore.list(mode).filter((f) => !f.archived);
  const linkedWorkspacesCount = activeFolders.filter(
    (f) => typeof f.workspacePath === 'string' && f.workspacePath.trim().length > 0,
  ).length;
  const feats = deps.featureFlags.getAll();
  const featEntries = Object.entries(feats);
  const disabledKeys = featEntries.filter(([, on]) => !on).map(([k]) => k);
  const enabledCount = featEntries.length - disabledKeys.length;
  const dlpCfg = deps.dlpShield.getConfig();
  const audioInfo = deps.nativeAudio.getActiveInfo();
  const audioInstalled = deps.nativeAudio.isInstalled();

  const summaryLine = [
    `Connecteurs: ${activeConns.length} actif(s) (${totalMcpTools} outil(s) MCP)`,
    `Agents: ${customAgents.length} dédié(s)`,
    `Skills: ${skillsList.length}`,
    `Projets: ${activeFolders.length} (${linkedWorkspacesCount} workspace(s))`,
    `Audio: ${audioInstalled ? (audioInfo.running ? 'écoute live' : 'prêt') : 'auto-install'}`,
    `DLP: ${dlpCfg.enabled && dlpCfg.mode !== 'off' ? dlpCfg.mode : 'off'}`,
    `Features: ${enabledCount}/${featEntries.length}${disabledKeys.length > 0 ? ` (off: ${disabledKeys.join(',')})` : ''}`,
  ].join(' | ');

  return {
    mode,
    connectors: {
      activeCount: activeConns.length,
      totalCount: allConns.length,
      totalMcpTools,
      names: activeConns.map((c) => c.name),
    },
    skills: { totalCount: skillsList.length, forgedCount },
    agents: {
      customCount: customAgents.length,
      webEnabledCount,
      names: customAgents.map((a) => a.displayName),
    },
    folders: { activeCount: activeFolders.length, linkedWorkspacesCount },
    audio: {
      installed: audioInstalled,
      running: audioInfo.running,
      featureEnabled: Boolean(feats.meetingMode),
    },
    dlp: {
      enabled: Boolean(dlpCfg.enabled && dlpCfg.mode !== 'off'),
      mode: dlpCfg.mode,
      customTermsCount: dlpCfg.customTerms.length,
    },
    features: { enabledCount, totalCount: featEntries.length, disabledKeys },
    summaryLine,
  };
}

export async function inspectSystemWithDeps(
  deps: CapabilityServiceDeps,
  mode: Mode,
  options: { scope?: string; probe?: boolean } = {},
): Promise<Record<string, unknown>> {
  const scope = (options.scope ?? 'all').trim().toLowerCase();
  const shouldProbe = Boolean(options.probe);
  const include = (key: string) => scope === 'all' || scope === key;
  const out: Record<string, unknown> = {
    inspectedAt: new Date().toISOString(),
    mode,
    scope,
    workspaceRoot: deps.workspaceRoot,
  };

  if (include('models')) {
    if (shouldProbe) {
      const skipProviders: ProviderId[] = (Object.keys(deps.providers) as ProviderId[]).filter(
        (id) => !deps.policyGate.isProviderAllowed(mode, id),
      );
      await deps.modelHealth.probeAll(deps.providers, { skipProviders });
    }
    const snap = deps.modelHealth.getCachedSnapshot(deps.providers, mode, deps.policyGate);
    const ollamaEntry = snap.providers.find((p) => p.id === 'ollama');
    out.models = {
      probedLive: shouldProbe,
      providers: snap.providers,
      recentCallStats: snap.modelStats,
      selectableForMode: listSelectableModels(
        mode,
        deps.policyGate,
        deps.providers,
        ollamaEntry?.models ?? [],
      ).map((m) => ({
        id: m.id,
        provider: m.provider,
        model: m.model,
        tier: m.tier,
        isLocal: m.isLocal,
        available: m.available,
      })),
    };
  }

  if (include('ollama') || include('hardware')) {
    const st = await deps.ollamaManager.getStatus();
    out.ollama = {
      installed: st.installed,
      running: st.running,
      headlessMode: st.headlessMode,
      runtimeSource: st.runtimeSource,
      localVersion: st.localVersion,
      installedModels: st.installedModelsDetail,
      runningModels: st.runningModels,
      diskUsage: st.diskUsage,
      benchmarks: st.benchmarks,
      modelPrefs: st.modelPrefs,
      activeJob: st.activeJob,
    };
    out.hardware = st.hardware;
  }

  if (include('features') || include('config')) {
    out.features = deps.featureFlags.getAll();
    out.dlp = deps.dlpShield.getConfig();
    out.crisisMode = deps.globalCrisisMode;
    out.defaultMode = deps.defaultMode;
    out.connectors = deps.connectors.list(mode).map((c) => ({
      id: c.id,
      name: c.name,
      kind: c.kind,
      scope: c.scope,
      enabled: c.enabled,
      effectiveStatus: c.effectiveStatus,
      toolsCount: c.cachedTools?.length ?? 0,
    }));
  }

  if (include('agents')) {
    out.agents = {
      archetypes: deps.teamDispatcher.listArchetypes().map((a) => ({
        id: a.id,
        displayName: a.displayName,
        role: a.role,
        defaultModelTier: a.defaultModelTier,
      })),
      customAgents: deps.agentStore.list(mode).map((a) => ({
        id: a.id,
        displayName: a.displayName,
        role: a.role,
        version: a.version,
        skills: a.skills,
        defaultModelTier: a.defaultModelTier,
        webAccess: a.webAccess,
      })),
    };
  }

  if (include('skills')) {
    out.skills = deps.brain.skills.map((s) => ({
      name: s.name,
      tier: s.tier,
      description: s.description,
    }));
  }

  if (include('checkpoints')) {
    if (deps.checkpointStore) {
      deps.checkpointStore.ensureBaseline();
      out.checkpoints = deps.checkpointStore.listCheckpoints().slice(0, 15);
    } else {
      out.checkpoints = [];
    }
  }

  if (include('files')) {
    const listDirNames = (rel: string): string[] => {
      const abs = path.join(deps.workspaceRoot, rel);
      if (!fs.existsSync(abs)) return [];
      return fs
        .readdirSync(abs)
        .filter((n) => !n.startsWith('.') && n !== 'node_modules' && n !== 'dist')
        .slice(0, 40);
    };
    out.files = {
      brain: listDirNames('brain'),
      ui: listDirNames('ui'),
      uiModules: listDirNames('ui/js'),
      engineSrc: listDirNames('engine/src'),
    };
  }

  return out;
}
