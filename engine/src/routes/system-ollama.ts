import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  discoverAwsProfiles,
  discoverClaudeCodeCli,
  discoverOllamaModels,
} from '../auto-discovery.js';
import { buildDynamicAutoOptions } from '../smart-router.js';

const ENGINE_STARTED_AT = new Date().toISOString();
const ENGINE_BUILD_FINGERPRINT = (() => {
  try {
    const serverJs = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../server.js',
    );
    const st = fs.statSync(serverJs);
    return `${Math.floor(st.mtimeMs)}-${st.size}`;
  } catch {
    return 'dev';
  }
})();

const execFileAsync = promisify(execFile);
const MAX_CLIPBOARD_CHARS = 4 * 1024 * 1024;

function writeMacClipboard(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      reject(new Error('pbcopy timeout'));
    }, 2500);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`pbcopy exited with code ${code ?? 'unknown'}`));
    });
    child.stdin.end(text, 'utf8');
  });
}
import {
  AutonomyTier,
  ConnectorScope,
  DlpMode,
  Mode,
  PolicyError,
} from '../types.js';
import { parseMode, readJsonBody, RouteContext, sendJson } from './http-utils.js';

export async function handleSystemOllamaRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, method, pathname, url, orchestrator, server, host } = ctx;

  if (method === 'GET' && pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      service: 'bradlepitt-engine',
      host,
      pid: process.pid,
      startedAt: ENGINE_STARTED_AT,
      buildFingerprint: ENGINE_BUILD_FINGERPRINT,
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/shutdown') {
    sendJson(res, 200, { ok: true, shuttingDown: true });
    setTimeout(() => {
      try {
        orchestrator.getAutomationEngine().stop();
        orchestrator.getVaultWatcher().dispose();
        orchestrator.getConnectorManager().dispose();
      } catch {
        // Non bloquant
      }
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      server.close(() => process.exit(0));
    }, 80);
    return true;
  }

  // --- Pont Presse-papiers local macOS (fallback Webview embarquée, protégé POST JSON + anti-CSRF) ---
  if (method === 'POST' && pathname === '/api/clipboard/read') {
    if (process.platform !== 'darwin') {
      sendJson(res, 501, { ok: false, error: 'Presse-papiers local supporté uniquement sur macOS.' });
      return true;
    }
    try {
      const { stdout } = await execFileAsync('pbpaste', [], {
        encoding: 'utf8',
        maxBuffer: MAX_CLIPBOARD_CHARS,
        timeout: 2500,
      });
      sendJson(res, 200, { ok: true, text: stdout });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : 'Échec lecture presse-papiers.',
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/clipboard/write') {
    if (process.platform !== 'darwin') {
      sendJson(res, 501, { ok: false, error: 'Presse-papiers local supporté uniquement sur macOS.' });
      return true;
    }
    const body = await readJsonBody(req);
    const text = typeof body.text === 'string' ? body.text : null;
    if (text === null) {
      sendJson(res, 400, { ok: false, error: 'Le champ "text" (string) est requis.' });
      return true;
    }
    if (text.length > MAX_CLIPBOARD_CHARS) {
      sendJson(res, 413, { ok: false, error: 'Contenu presse-papiers trop volumineux.' });
      return true;
    }
    try {
      await writeMacClipboard(text);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : 'Échec écriture presse-papiers.',
      });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/trace') {
    const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
    const sessionId = url.searchParams.get('sessionId') ?? undefined;
    const modeParam = url.searchParams.get('mode');
    const mode = modeParam === 'pro' || modeParam === 'perso' ? modeParam : undefined;
    const format = (url.searchParams.get('format') ?? 'json').toLowerCase();
    const traces = orchestrator.getTraceLog().list({ limit, sessionId, mode });
    if (format === 'ndjson') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' });
      res.end(traces.map((t) => JSON.stringify(t)).join('\n') + (traces.length > 0 ? '\n' : ''));
      return true;
    }
    sendJson(res, 200, { traces });
    return true;
  }

  if (method === 'GET' && pathname === '/api/config') {
    sendJson(res, 200, orchestrator.getPublicConfigSummary());
    return true;
  }

  if (method === 'POST' && pathname === '/api/avatar/quip') {
    const body = await readJsonBody(req);
    const eventTitle = typeof body.eventTitle === 'string' ? body.eventTitle : '';
    if (!eventTitle.trim()) {
      sendJson(res, 200, { text: null, source: 'deterministic' });
      return true;
    }
    const out = await orchestrator.generateAvatarQuip({
      eventTitle,
      detail: typeof body.detail === 'string' ? body.detail : undefined,
      category: typeof body.category === 'string' ? body.category : undefined,
      status: typeof body.status === 'string' ? body.status : undefined,
      crisisMode: Boolean(body.crisisMode),
    });
    sendJson(res, 200, out);
    return true;
  }

  if (method === 'POST' && pathname === '/api/providers/health') {
    const body = await readJsonBody(req).catch(() => ({}));
    const rawMode =
      typeof (body as Record<string, unknown>).mode === 'string'
        ? String((body as Record<string, unknown>).mode)
        : url.searchParams.get('mode');
    const mode = rawMode === 'pro' || rawMode === 'perso' ? rawMode : undefined;
    const providers = await orchestrator.checkProvidersHealth(mode);
    sendJson(res, 200, { providers });
    return true;
  }

  // --- Omniscience système & Checkpoints / Retour à l'état initial ---
  const buildCapabilityChecks = async (mode: 'pro' | 'perso') => {
    const matrix = orchestrator.getCapabilityMatrix(mode);
    const solution = orchestrator.getSolutionSummary(mode);
    const cpStore = orchestrator.getCheckpointStore();
    const cps = cpStore ? (cpStore.ensureBaseline(), cpStore.listCheckpoints()) : [];
    const hasBaseline = cps.some((c) => c.id === 'baseline-v0');
    const baselineCount = cps.find((c) => c.id === 'baseline-v0')?.fileCount ?? 0;
    const fmt = (t: { provider: string; model: string } | null) =>
      t ? `${t.provider}/${t.model}` : 'aucun';

    return {
      mode,
      routingPolicy: orchestrator.getRoutingPolicy(mode),
      capabilities: matrix,
      solution,
      checks: [
        {
          id: 'cloud',
          ok: Boolean(matrix.cloud.primaryTarget || matrix.cloud.standardTarget),
          label: 'Moteurs Cloud autorisés',
          detail: matrix.cloud.primaryTarget
            ? `Primaire : ${fmt(matrix.cloud.primaryTarget)} · Équilibré : ${fmt(matrix.cloud.standardTarget)} · Rapide : ${fmt(matrix.cloud.fastTarget)}`
            : 'Aucun moteur cloud actif dans ce mode (fonctionnement local uniquement).',
        },
        {
          id: 'ollama_local',
          ok: Boolean(matrix.local.ollamaRunning && matrix.local.reasoningModel),
          label: 'Moteur local Ollama (0 $)',
          detail:
            matrix.local.ollamaRunning && matrix.local.reasoningModel
              ? `Actif · Raisonnement/Code : ${matrix.local.reasoningModel}${matrix.local.codeModel && matrix.local.codeModel !== matrix.local.reasoningModel ? ` / ${matrix.local.codeModel}` : ''}`
              : matrix.local.ollamaRunning
                ? 'Ollama démarré mais aucun modèle chat installé.'
                : 'Moteur local arrêté ou non installé.',
          action: matrix.local.ollamaRunning ? undefined : 'start_ollama',
        },
        {
          id: 'memory_rag',
          ok: Boolean(matrix.local.embeddingModel),
          label: 'Mémoire Hybride vectorielle (0 $)',
          detail: matrix.local.embeddingModel
            ? `Intégrée via ${matrix.local.embeddingModel} (embeddings locaux)`
            : 'Mode BM25 texte seul (installe nomic-embed-text pour activer la recherche sémantique 0 $).',
          action: matrix.local.embeddingModel ? undefined : 'open_explorer',
        },
        {
          id: 'team_multimodel',
          ok: Boolean(matrix.recommendedByRole.subagentPrimary && matrix.recommendedByRole.subagentFast),
          label: 'Équipes multi-modèles (TeamDispatcher)',
          detail: `Primaire : ${fmt(matrix.recommendedByRole.subagentPrimary)} · Sous-agents rapides/locaux : ${fmt(matrix.recommendedByRole.subagentFast)}`,
        },
        {
          id: 'vision',
          ok: Boolean(matrix.recommendedByRole.vision),
          label: 'Vision multimodale',
          detail: matrix.recommendedByRole.vision
            ? `Prête via ${fmt(matrix.recommendedByRole.vision)}`
            : 'Aucun modèle Vision branché (optionnel : installe gemma3:12b en local ou une clé Vision).',
          optional: true,
          action: matrix.recommendedByRole.vision ? undefined : 'open_explorer_vision',
        },
        {
          id: 'connectors',
          ok: solution.connectors.activeCount > 0,
          optional: true,
          label: `Connecteurs MCP & API (${mode.toUpperCase()})`,
          detail:
            solution.connectors.activeCount > 0
              ? `${solution.connectors.activeCount} actif(s) · ${solution.connectors.totalMcpTools} outil(s) MCP (${solution.connectors.names.slice(0, 3).join(', ')})`
              : 'Aucun connecteur branché dans ce mode (optionnel : importe un mcp.json ou ajoute une API).',
          action: 'open_connectors',
        },
        {
          id: 'skills_agents',
          ok: solution.skills.totalCount > 0,
          label: 'Skills, Fabrique d’Agents & Projets',
          detail: `${solution.skills.totalCount} skill(s) (${solution.skills.forgedCount} forgé(s)) · ${solution.agents.customCount} agent(s) dédié(s) · ${solution.folders.activeCount} dossier(s) (${solution.folders.linkedWorkspacesCount} workspace(s))`,
          action: 'open_team',
        },
        {
          id: 'audio_meeting',
          ok: solution.audio.installed,
          optional: true,
          label: 'Module Audio Réunion (macOS)',
          detail: !solution.audio.featureEnabled
            ? 'Fonctionnalité Mode Réunion désactivée dans les Feature Flags.'
            : solution.audio.installed
              ? `Compilé et prêt sur Apple Silicon (${solution.audio.running ? 'écoute en cours' : 'en veille'}).`
              : 'Prêt à s’auto-compiler à la 1re écoute locale (zéro bot cloud).',
        },
        {
          id: 'dlp_features',
          ok: solution.dlp.enabled,
          label: 'Bouclier DLP & Feature Flags',
          detail: `DLP : ${solution.dlp.enabled ? `actif (${solution.dlp.mode} · ${solution.dlp.customTermsCount} terme(s))` : 'désactivé'} · Features : ${solution.features.enabledCount}/${solution.features.totalCount}${solution.features.disabledKeys.length > 0 ? ` (off : ${solution.features.disabledKeys.join(', ')})` : ''}`,
        },
        {
          id: 'checkpoints',
          ok: hasBaseline,
          label: 'Baseline initiale & Auto-Rollback',
          detail: hasBaseline
            ? `baseline-v0 active (${baselineCount} fichiers protégés · ${cps.length} checkpoint(s))`
            : 'Baseline non initialisée.',
        },
      ],
    };
  };

  if (method === 'GET' && pathname === '/api/system/capabilities') {
    const mode = parseMode(url.searchParams.get('mode'), orchestrator.getDefaultMode());
    sendJson(res, 200, await buildCapabilityChecks(mode));
    return true;
  }

  if (method === 'POST' && pathname === '/api/system/sync-capabilities') {
    const body = await readJsonBody(req).catch(() => ({}));
    const mode = parseMode(
      typeof (body as Record<string, unknown>).mode === 'string'
        ? String((body as Record<string, unknown>).mode)
        : url.searchParams.get('mode'),
      orchestrator.getDefaultMode(),
    );
    const syncRes = await orchestrator.syncInfrastructureState(
      'Vérification & intégration paramètres',
      { silent: false, mode, invalidateCaps: true },
    );
    const payload = await buildCapabilityChecks(mode);
    const missingRequired = payload.checks.filter((c) => !c.ok && !c.optional);
    const snap = orchestrator
      .getModelHealthRegistry()
      .getCachedSnapshot(
        (orchestrator as unknown as { providers: Record<string, never> }).providers ?? {},
        mode,
        orchestrator.getPolicyGate(),
      );
    // Si la signature n'avait pas changé, émet tout de même un feedback vivant dans l'avatar de Brad
    if (!syncRes.changed) {
      orchestrator.emitSystemActivity({
        taskId: `infra_verify_${Math.floor(Date.now() / 3000)}`,
        category: 'system',
        status: missingRequired.length === 0 ? 'done' : 'warn',
        title:
          missingRequired.length === 0
            ? 'Intégration vérifiée & recalibrée'
            : `Vérification : ${missingRequired.length} point(s) à compléter`,
        detail: payload.capabilities.summaryLine,
        viewTarget: 'models',
        quip:
          missingRequired.length === 0
            ? `Tout est bien intégré et branché ! (${payload.capabilities.local.reasoningModel ?? 'cloud'} + ${payload.capabilities.cloud.primaryTarget?.model ?? 'local'}) ⚡`
            : `Vérif terminée : il manque ${missingRequired.map((c) => c.label).join(', ')} 👀`,
        crisisQuip:
          missingRequired.length === 0
            ? `Intégration vérifiée : ${payload.capabilities.summaryLine}`
            : `Points manquants : ${missingRequired.map((c) => c.label).join(', ')}`,
      });
    }
    sendJson(res, 200, {
      ok: missingRequired.length === 0,
      changed: syncRes.changed,
      providers: snap.providers,
      ...payload,
    });
    return true;
  }

  if (method === 'PUT' && pathname === '/api/system/routing-policy') {
    const body = await readJsonBody(req);
    const raw = String(body.profile ?? 'balanced').toLowerCase();
    const profile = raw === 'opus_first' || raw === 'local_first' ? raw : 'balanced';
    const mode = parseMode(
      typeof body.mode === 'string' ? body.mode : url.searchParams.get('mode'),
      orchestrator.getDefaultMode(),
    );
    const resPol = orchestrator.setRoutingPolicy(profile, mode);
    sendJson(res, 200, { ok: true, ...resPol });
    return true;
  }

  if (method === 'GET' && pathname === '/api/system/inspect') {
    const mode = parseMode(url.searchParams.get('mode'), orchestrator.getDefaultMode());
    const scope = url.searchParams.get('scope') ?? 'all';
    const probe = url.searchParams.get('probe') !== 'false';
    const report = await orchestrator.inspectSystem(mode, { scope, probe });
    sendJson(res, 200, report);
    return true;
  }

  if (method === 'GET' && pathname === '/api/checkpoints') {
    const store = orchestrator.getCheckpointStore();
    if (!store) {
      sendJson(res, 200, { checkpoints: [], hasBaseline: false });
      return true;
    }
    store.ensureBaseline();
    const checkpoints = store.listCheckpoints();
    sendJson(res, 200, {
      checkpoints,
      hasBaseline: checkpoints.some((c) => c.id === 'baseline-v0'),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/checkpoints') {
    const store = orchestrator.getCheckpointStore();
    if (!store) {
      sendJson(res, 503, { error: 'Gestionnaire de checkpoints indisponible.' });
      return true;
    }
    const body = await readJsonBody(req);
    const rawScope = String(body.scope ?? 'all').toLowerCase();
    const scope =
      rawScope === 'config' || rawScope === 'brain' || rawScope === 'ui' || rawScope === 'engine'
        ? rawScope
        : 'all';
    const label =
      typeof body.label === 'string' && body.label.trim()
        ? body.label.trim().slice(0, 120)
        : `Snapshot manuel (${scope})`;
    const checkpoint = store.createScopeCheckpoint({
      scope,
      label,
      trigger: 'ui_manual',
      kind: 'manual',
    });
    sendJson(res, 201, { checkpoint });
    return true;
  }

  if (method === 'POST' && pathname === '/api/checkpoints/restore-baseline') {
    const store = orchestrator.getCheckpointStore();
    if (!store) {
      sendJson(res, 503, { error: 'Gestionnaire de checkpoints indisponible.' });
      return true;
    }
    const body = await readJsonBody(req);
    const rawScope = String(body.scope ?? 'all').toLowerCase();
    const scope =
      rawScope === 'config' || rawScope === 'brain' || rawScope === 'ui' || rawScope === 'engine'
        ? rawScope
        : 'all';
    const result = store.restoreBaseline(scope);
    orchestrator.reloadRuntimeAfterRollback();
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const cpRollbackMatch = pathname.match(/^\/api\/checkpoints\/([^/]+)\/rollback$/);
  if (method === 'POST' && cpRollbackMatch) {
    const store = orchestrator.getCheckpointStore();
    if (!store) {
      sendJson(res, 503, { error: 'Gestionnaire de checkpoints indisponible.' });
      return true;
    }
    const body = await readJsonBody(req).catch(() => ({}));
    const rawScope = String((body as Record<string, unknown>).scope ?? 'all').toLowerCase();
    const scopeFilter =
      rawScope === 'config' || rawScope === 'brain' || rawScope === 'ui' || rawScope === 'engine'
        ? rawScope
        : 'all';
    const cpId = decodeURIComponent(cpRollbackMatch[1]);
    const result = store.rollback(cpId, { scopeFilter });
    orchestrator.reloadRuntimeAfterRollback();
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (method === 'GET' && pathname === '/api/discovery') {
    const claudeCode = discoverClaudeCodeCli();
    const aws = discoverAwsProfiles();
    const ollamaUrl =
      orchestrator.getSecretsVault().getRaw('llm:ollama_base_url') ??
      process.env.OLLAMA_BASE_URL ??
      'http://127.0.0.1:11434';
    const ollama = await discoverOllamaModels(ollamaUrl);
    sendJson(res, 200, { claudeCode, aws, ollama });
    return true;
  }

  if (method === 'GET' && pathname === '/api/models') {
    const mode = parseMode(url.searchParams.get('mode'), orchestrator.getDefaultMode());
    const ollamaUrl =
      orchestrator.getSecretsVault().getRaw('llm:ollama_base_url') ??
      process.env.OLLAMA_BASE_URL ??
      'http://127.0.0.1:11434';
    const ollama = await discoverOllamaModels(ollamaUrl);
    await orchestrator.syncOllamaIfChanged(ollama.models, mode).catch(() => false);
    const matrix = orchestrator.getCapabilityMatrix(mode);
    const dynamicAuto = buildDynamicAutoOptions(mode, matrix);
    sendJson(res, 200, {
      mode,
      autoSupported: true,
      routingPolicy: orchestrator.getRoutingPolicy(mode),
      autoOptions: dynamicAuto.options,
      routingTooltip: dynamicAuto.tooltip,
      defaultAutoId: dynamicAuto.defaultAutoId,
      models: orchestrator.listSelectableModelsForMode(mode, ollama.models),
    });
    return true;
  }

  // --- Activation / Désactivation souveraine des Features ---
  if (method === 'GET' && pathname === '/api/features') {
    sendJson(res, 200, {
      features: orchestrator.getFeatureFlags().getAll(),
      nativeAudio: {
        ...orchestrator.getNativeAudio().getActiveInfo(),
        installed: orchestrator.getNativeAudio().isInstalled(),
      },
    });
    return true;
  }

  if (method === 'PUT' && pathname === '/api/features') {
    const body = await readJsonBody(req);
    const updated = orchestrator.updateFeatureFlags(body);
    sendJson(res, 200, { features: updated });
    return true;
  }

  // --- Gestionnaire Ollama & Modèles locaux ---
  if (method === 'GET' && pathname === '/api/ollama/status') {
    const status = await orchestrator.getOllamaManager().getStatus();
    await orchestrator.syncOllamaIfChanged(status.installedModels).catch(() => false);
    sendJson(res, 200, status);
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/models/test') {
    const body = await readJsonBody(req);
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) {
      sendJson(res, 400, { error: 'Le champ "model" est requis.' });
      return true;
    }
    const result = await orchestrator.getOllamaManager().testInstalledModel(model);
    if (result.ok) {
      orchestrator.getModelHealthRegistry().recordCallSuccess('ollama', model, result.latencyMs);
    } else if (result.error) {
      orchestrator.getModelHealthRegistry().recordCallError('ollama', model, result.error, result.latencyMs);
    }
    sendJson(res, result.ok ? 200 : 502, result);
    return true;
  }

  if (method === 'GET' && pathname === '/api/ollama/catalog') {
    const query = url.searchParams.get('q') ?? '';
    const role = url.searchParams.get('role') ?? 'all';
    const sourceParam = (url.searchParams.get('source') ?? '').toLowerCase();
    const sourceMode =
      sourceParam === 'online' ? 'online' : sourceParam === 'advisor' ? 'advisor' : undefined;
    const data = await orchestrator
      .getOllamaManager()
      .searchOnlineCatalog({ query, role, sourceMode });
    sendJson(res, 200, data);
    return true;
  }

  if (method === 'GET' && pathname === '/api/ollama/updates') {
    const updates = await orchestrator.getOllamaManager().checkUpdates();
    sendJson(res, 200, updates);
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/update-runtime') {
    const job = orchestrator.getOllamaManager().startUpdateRuntime();
    sendJson(res, 202, { job });
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/update-models') {
    const body = await readJsonBody(req);
    const models = Array.isArray(body.models) ? body.models.map(String) : undefined;
    const job = orchestrator.getOllamaManager().startUpdateModels(models);
    sendJson(res, 202, { job });
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/install') {
    const job = orchestrator.getOllamaManager().startInstallOllama();
    sendJson(res, 202, { job });
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/start') {
    const running = await orchestrator.getOllamaManager().ensureRunning();
    if (running) {
      void orchestrator.syncInfrastructureState('Moteur local Ollama démarré').catch(() => {});
    }
    const status = await orchestrator.getOllamaManager().getStatus();
    sendJson(res, running ? 200 : 503, { ok: running, running, status });
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/stop') {
    const resStop = await orchestrator.getOllamaManager().stopDaemon();
    if (resStop.stopped) {
      void orchestrator.syncInfrastructureState('Moteur local Ollama arrêté').catch(() => {});
    }
    const status = await orchestrator.getOllamaManager().getStatus();
    sendJson(res, 200, { ok: true, ...resStop, status });
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/install-essential') {
    const body = await readJsonBody(req);
    const models = Array.isArray(body.models) ? body.models.map(String) : undefined;
    const job = orchestrator.getOllamaManager().startInstallEssentialPack(models);
    sendJson(res, 202, { job });
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/uninstall') {
    const body = await readJsonBody(req);
    const result = await orchestrator.getOllamaManager().uninstallOllama({
      removeModels: Boolean(body.removeModels),
    });
    void orchestrator.syncInfrastructureState('Moteur local Ollama désinstallé').catch(() => {});
    sendJson(res, 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/pull') {
    const body = await readJsonBody(req);
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) {
      sendJson(res, 400, { error: 'Le champ "model" est requis.' });
      return true;
    }
    const job = orchestrator.getOllamaManager().startPullModel(model);
    sendJson(res, 202, { job });
    return true;
  }

  const ollamaDelMatch = pathname.match(/^\/api\/ollama\/models\/(.+)$/);
  if (method === 'DELETE' && ollamaDelMatch) {
    const model = decodeURIComponent(ollamaDelMatch[1]);
    const proof = await orchestrator.deleteOllamaModelVerified(model);
    sendJson(res, proof.deleted ? 200 : 502, proof);
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/models/benchmark') {
    const body = await readJsonBody(req);
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) {
      sendJson(res, 400, { error: 'Le champ "model" est requis.' });
      return true;
    }
    const rec = await orchestrator.getOllamaManager().benchmarkModel(model);
    if (rec.ok) {
      orchestrator.getModelHealthRegistry().recordCallSuccess('ollama', model, rec.latencyMs);
    } else if (rec.error) {
      orchestrator.getModelHealthRegistry().recordCallError('ollama', model, rec.error, rec.latencyMs);
    }
    sendJson(res, rec.ok ? 200 : 502, rec);
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/models/unload') {
    const body = await readJsonBody(req);
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) {
      sendJson(res, 400, { error: 'Le champ "model" est requis.' });
      return true;
    }
    const out = await orchestrator.getOllamaManager().unloadModel(model);
    sendJson(res, 200, out);
    return true;
  }

  if (method === 'POST' && pathname === '/api/ollama/cleanup-partials') {
    const out = orchestrator.getOllamaManager().cleanupPartialBlobs();
    sendJson(res, 200, out);
    return true;
  }

  if (method === 'PUT' && pathname === '/api/ollama/prefs') {
    const body = await readJsonBody(req);
    let prefs = orchestrator.getOllamaManager().getModelPrefs();
    if (
      body.excludeFromAuto &&
      typeof body.excludeFromAuto === 'object' &&
      typeof (body.excludeFromAuto as Record<string, unknown>).model === 'string'
    ) {
      const ex = body.excludeFromAuto as { model: string; excluded: boolean };
      prefs = orchestrator
        .getOllamaManager()
        .setModelExcludedFromAuto(ex.model, Boolean(ex.excluded));
    }
    if ('pinnedLocalModel' in body) {
      const pin =
        typeof body.pinnedLocalModel === 'string' && body.pinnedLocalModel.trim()
          ? body.pinnedLocalModel.trim()
          : null;
      prefs = orchestrator.getOllamaManager().setPinnedLocalModel(pin);
    }
    orchestrator.getModelHealthRegistry().bumpVersion();
    sendJson(res, 200, {
      ok: true,
      modelPrefs: prefs,
      capabilities: orchestrator.getCapabilityMatrix(orchestrator.getDefaultMode()),
    });
    return true;
  }

  // --- Bouclier Anti-Fuite (DLP local) ---
  if (method === 'GET' && pathname === '/api/dlp/config') {
    sendJson(res, 200, { config: orchestrator.getDlpShield().getConfig() });
    return true;
  }

  if (method === 'PUT' && pathname === '/api/dlp/config') {
    const body = await readJsonBody(req);
    const updated = orchestrator.getDlpShield().updateConfig({
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      ...(body.mode === 'redact' || body.mode === 'block' || body.mode === 'off'
        ? { mode: body.mode as DlpMode }
        : {}),
      ...(typeof body.detectSecrets === 'boolean'
        ? { detectSecrets: body.detectSecrets }
        : {}),
      ...(typeof body.detectIban === 'boolean' ? { detectIban: body.detectIban } : {}),
      ...(typeof body.detectCards === 'boolean' ? { detectCards: body.detectCards } : {}),
      ...(typeof body.detectNir === 'boolean' ? { detectNir: body.detectNir } : {}),
      ...(Array.isArray(body.customTerms)
        ? { customTerms: body.customTerms as string[] }
        : {}),
    });
    sendJson(res, 200, { config: updated });
    return true;
  }

  // --- Consommation tokens & budget local optionnel ---
  if (method === 'GET' && pathname === '/api/usage') {
    const sessionId = url.searchParams.get('sessionId') ?? undefined;
    sendJson(res, 200, orchestrator.getUsageTracker().getSummary(sessionId));
    return true;
  }

  if (method === 'PUT' && pathname === '/api/usage/budget') {
    const body = await readJsonBody(req);
    const updated = orchestrator.getUsageTracker().updateBudget({
      ...('monthlyBudgetUsd' in body
        ? {
            monthlyBudgetUsd:
              body.monthlyBudgetUsd === null || body.monthlyBudgetUsd === ''
                ? null
                : Number(body.monthlyBudgetUsd),
          }
        : {}),
      ...('dailyTokenLimit' in body
        ? {
            dailyTokenLimit:
              body.dailyTokenLimit === null || body.dailyTokenLimit === ''
                ? null
                : Number(body.dailyTokenLimit),
          }
        : {}),
      ...(typeof body.showTopbarPill === 'boolean'
        ? { showTopbarPill: body.showTopbarPill }
        : {}),
      ...(typeof body.softStopEnabled === 'boolean'
        ? { softStopEnabled: body.softStopEnabled }
        : {}),
    });
    sendJson(res, 200, { budget: updated });
    return true;
  }

  if (method === 'POST' && pathname === '/api/usage/reset') {
    orchestrator.getUsageTracker().reset();
    sendJson(res, 200, { ok: true });
    return true;
  }

  // --- Config mode par défaut / crise / skills / roster ---
  if (method === 'POST' && pathname === '/api/config/default-mode') {
    const body = await readJsonBody(req);
    const mode = body.mode as Mode;
    if (mode !== 'pro' && mode !== 'perso') {
      sendJson(res, 400, { error: 'mode doit être "pro" ou "perso".' });
      return true;
    }
    sendJson(res, 200, { defaultMode: orchestrator.setDefaultMode(mode) });
    return true;
  }

  if (method === 'POST' && pathname === '/api/config/crisis-mode') {
    const body = await readJsonBody(req);
    const enabled = Boolean(body.enabled);
    sendJson(res, 200, { crisisMode: orchestrator.setCrisisMode(enabled) });
    return true;
  }

  if (method === 'GET' && pathname === '/api/skills') {
    sendJson(res, 200, { skills: orchestrator.listSkills() });
    return true;
  }

  if (method === 'POST' && pathname === '/api/skills/forge') {
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const description =
      typeof body.description === 'string' ? body.description.trim() : '';
    const bodyText = typeof body.body === 'string' ? body.body.trim() : '';
    const scope = (
      body.scope === 'pro' || body.scope === 'perso' ? body.scope : 'common'
    ) as ConnectorScope;
    const tier = (
      body.tier === 'tier0_autonomous' || body.tier === 'tier2_strict_approval'
        ? body.tier
        : 'tier1_batch_approval'
    ) as AutonomyTier;
    if (!name || !description || !bodyText) {
      sendJson(res, 400, {
        error: 'Les champs name, description et body sont requis pour forger un Skill.',
      });
      return true;
    }
    const forged = orchestrator.forgeSkill({
      name,
      description,
      scope,
      tier,
      body: bodyText,
    });
    sendJson(res, 201, forged);
    return true;
  }

  const skillDetailMatch = pathname.match(/^\/api\/skills\/([^/]+)$/);
  if (method === 'GET' && skillDetailMatch) {
    const skillName = decodeURIComponent(skillDetailMatch[1]);
    const found = orchestrator
      .listSkills()
      .find((s) => s.name.toLowerCase() === skillName.toLowerCase());
    if (!found || !fs.existsSync(found.filePath)) {
      sendJson(res, 404, { error: `Skill introuvable : "${skillName}".` });
      return true;
    }
    const content = fs.readFileSync(found.filePath, 'utf8');
    sendJson(res, 200, { ...found, content, body: content });
    return true;
  }

  if (method === 'DELETE' && skillDetailMatch) {
    const skillName = decodeURIComponent(skillDetailMatch[1]);
    const deleted = orchestrator.getMemoryStore().deleteForgedSkill(skillName);
    if (deleted) {
      orchestrator.reloadSkillsCatalog();
    }
    sendJson(res, 200, { deleted, name: skillName, skills: orchestrator.listSkills() });
    return true;
  }

  if (method === 'GET' && pathname === '/api/team/roster') {
    const modeParam = url.searchParams.get('mode');
    const mode = modeParam === 'pro' || modeParam === 'perso' ? (modeParam as Mode) : undefined;
    sendJson(res, 200, {
      archetypes: orchestrator.getTeamDispatcher().listArchetypes(),
      customAgents: orchestrator.getAgentStore().list(mode),
    });
    return true;
  }

  // --- Registre d'Agents Dédiés (Agent Forge · isolé PRO / PERSO) ---
  if (method === 'GET' && pathname === '/api/agents') {
    const modeParam = url.searchParams.get('mode');
    const mode = modeParam === 'pro' || modeParam === 'perso' ? (modeParam as Mode) : undefined;
    sendJson(res, 200, {
      agents: orchestrator.getAgentStore().list(mode),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/agents') {
    const body = await readJsonBody(req);
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    const role = typeof body.role === 'string' ? body.role.trim() : displayName;
    const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt.trim() : '';
    const scope = (
      body.scope === 'pro' || body.scope === 'perso' || body.scope === 'common'
        ? body.scope
        : orchestrator.getDefaultMode()
    ) as ConnectorScope;
    if (!displayName) {
      sendJson(res, 400, { error: 'Le champ "displayName" est requis.' });
      return true;
    }
    const created = orchestrator.upsertCustomAgent({
      id: typeof body.id === 'string' ? body.id : undefined,
      displayName,
      role,
      systemPrompt,
      scope,
      folderId: typeof body.folderId === 'string' && body.folderId.trim() ? body.folderId.trim() : null,
      skills: Array.isArray(body.skills) ? body.skills.map(String) : undefined,
      defaultModelTier:
        body.defaultModelTier === 'fast_or_local' ? 'fast_or_local' : 'primary',
      toolsAccess: body.toolsAccess === 'none' ? 'none' : 'readonly',
      webAccess: Boolean(body.webAccess),
    });
    sendJson(res, 201, created);
    return true;
  }

  const agentDetailMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
  if (method === 'PATCH' && agentDetailMatch) {
    const agentId = decodeURIComponent(agentDetailMatch[1]);
    const body = await readJsonBody(req);
    const updated = orchestrator.updateCustomAgent(agentId, {
      ...(typeof body.displayName === 'string' ? { displayName: body.displayName } : {}),
      ...(typeof body.role === 'string' ? { role: body.role } : {}),
      ...(typeof body.systemPrompt === 'string' ? { systemPrompt: body.systemPrompt } : {}),
      ...(body.scope === 'pro' || body.scope === 'perso' || body.scope === 'common'
        ? { scope: body.scope as ConnectorScope }
        : {}),
      ...(body.folderId !== undefined
        ? { folderId: typeof body.folderId === 'string' && body.folderId.trim() ? body.folderId.trim() : null }
        : {}),
      ...(Array.isArray(body.skills) ? { skills: body.skills.map(String) } : {}),
      ...(body.defaultModelTier === 'primary' || body.defaultModelTier === 'fast_or_local'
        ? { defaultModelTier: body.defaultModelTier }
        : {}),
      ...(body.toolsAccess === 'none' || body.toolsAccess === 'readonly'
        ? { toolsAccess: body.toolsAccess }
        : {}),
      ...(typeof body.webAccess === 'boolean' ? { webAccess: body.webAccess } : {}),
    });
    sendJson(res, 200, updated);
    return true;
  }

  if (method === 'DELETE' && agentDetailMatch) {
    const agentId = decodeURIComponent(agentDetailMatch[1]);
    const deleted = orchestrator.getAgentStore().remove(agentId);
    sendJson(res, 200, { deleted, id: agentId });
    return true;
  }

  const taskAbortMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/abort$/);
  if (method === 'POST' && taskAbortMatch) {
    const taskId = decodeURIComponent(taskAbortMatch[1]);
    const result = orchestrator.abortSystemTask(taskId);
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const agentOptimizeMatch = pathname.match(/^\/api\/agents\/([^/]+)\/optimize$/);
  if (method === 'POST' && agentOptimizeMatch) {
    const agentId = decodeURIComponent(agentOptimizeMatch[1]);
    const body = await readJsonBody(req);
    const mode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const reqAbort = new AbortController();
    const onOptimizeResClose = () => {
      if (!res.writableFinished) reqAbort.abort();
    };
    res.on('close', onOptimizeResClose);
    try {
      const result = await orchestrator.optimizeCustomAgent(agentId, mode, {
        goal: typeof body.goal === 'string' ? body.goal : undefined,
        autoRelease: Boolean(body.autoRelease),
        runBenchmark: body.runBenchmark !== false,
        benchmarkMode: body.benchmarkMode === 'fast' ? 'fast' : 'ab_real',
        allowSkillForge: Boolean(body.allowSkillForge),
        signal: reqAbort.signal,
      });
      sendJson(res, 200, result);
    } catch (err) {
      if (reqAbort.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        if (!res.writableEnded) {
          sendJson(res, 499, { aborted: true, error: 'Entraînement interrompu par l’utilisateur.' });
        }
        return true;
      }
      throw err;
    } finally {
      res.off('close', onOptimizeResClose);
    }
    return true;
  }

  const agentReleaseMatch = pathname.match(/^\/api\/agents\/([^/]+)\/release$/);
  if (method === 'POST' && agentReleaseMatch) {
    const agentId = decodeURIComponent(agentReleaseMatch[1]);
    const body = await readJsonBody(req);
    const mode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt.trim() : '';
    if (!systemPrompt) {
      sendJson(res, 400, { error: 'Le champ "systemPrompt" est requis pour publier une release.' });
      return true;
    }
    const released = orchestrator.publishCustomAgentRelease(agentId, mode, {
      displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
      role: typeof body.role === 'string' ? body.role : undefined,
      systemPrompt,
      skills: Array.isArray(body.skills) ? body.skills.map(String) : undefined,
      webAccess: typeof body.webAccess === 'boolean' ? body.webAccess : undefined,
      changelog: typeof body.changelog === 'string' ? body.changelog : undefined,
      evalScore: typeof body.evalScore === 'number' ? body.evalScore : undefined,
      skillMutations: Array.isArray(body.skillMutations) ? body.skillMutations : undefined,
    });
    sendJson(res, 200, released);
    return true;
  }

  const agentRollbackMatch = pathname.match(/^\/api\/agents\/([^/]+)\/rollback$/);
  if (method === 'POST' && agentRollbackMatch) {
    const agentId = decodeURIComponent(agentRollbackMatch[1]);
    const body = await readJsonBody(req);
    const mode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const version = Number(body.version);
    if (!Number.isFinite(version) || version < 1) {
      sendJson(res, 400, { error: 'Numéro de version cible invalide.' });
      return true;
    }
    const restored = orchestrator.rollbackCustomAgentRelease(agentId, mode, Math.floor(version));
    sendJson(res, 200, restored);
    return true;
  }

  const agentResetMatch = pathname.match(/^\/api\/agents\/([^/]+)\/reset$/);
  if (method === 'POST' && agentResetMatch) {
    const agentId = decodeURIComponent(agentResetMatch[1]);
    const body = await readJsonBody(req);
    const mode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const restored = orchestrator.resetCustomAgentToOrigin(agentId, mode);
    sendJson(res, 200, restored);
    return true;
  }

  if (method === 'GET' && pathname === '/api/team/runs') {
    const sessionId = url.searchParams.get('sessionId') ?? undefined;
    sendJson(res, 200, {
      runs: orchestrator.getTeamDispatcher().listRuns(sessionId),
    });
    return true;
  }

  const shadowFileMatch = pathname.match(/^\/api\/team\/runs\/([^/]+)\/shadow\/file$/);
  if (method === 'GET' && shadowFileMatch) {
    const runId = decodeURIComponent(shadowFileMatch[1]);
    const relPath = (url.searchParams.get('relPath') ?? '').trim();
    if (!relPath) {
      sendJson(res, 400, { error: 'Le paramètre "relPath" est requis.' });
      return true;
    }
    const rawMode = url.searchParams.get('mode');
    const mode = (
      rawMode === 'pro' || rawMode === 'perso' ? rawMode : orchestrator.getDefaultMode()
    ) as Mode;
    const out = orchestrator.readTeamShadowFileComparison(runId, relPath, mode);
    sendJson(res, 200, { ok: true, ...out });
    return true;
  }

  const shadowApplyMatch = pathname.match(/^\/api\/team\/runs\/([^/]+)\/shadow\/apply$/);
  if (method === 'POST' && shadowApplyMatch) {
    const runId = decodeURIComponent(shadowApplyMatch[1]);
    const body = await readJsonBody(req);
    const mode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const out = orchestrator.applyTeamShadowDiff(runId, {
      mode,
      approved: body.approved === true,
    });
    sendJson(res, 200, out);
    return true;
  }

  const shadowDiscardMatch = pathname.match(/^\/api\/team\/runs\/([^/]+)\/shadow\/discard$/);
  if (method === 'POST' && shadowDiscardMatch) {
    const runId = decodeURIComponent(shadowDiscardMatch[1]);
    const out = orchestrator.discardTeamShadowDiff(runId);
    sendJson(res, 200, out);
    return true;
  }

  // --- Brad Automations (Chantier 4a : YAML + Cron + PolicyGate PRO/PERSO) ---
  if (method === 'GET' && pathname === '/api/automations') {
    const rawMode = url.searchParams.get('mode');
    const mode = rawMode === 'pro' || rawMode === 'perso' ? (rawMode as Mode) : undefined;
    const engine = orchestrator.getAutomationEngine();
    sendJson(res, 200, {
      automations: engine.list(mode),
      recentRuns: engine.listRecentRuns(mode, 20),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/automations') {
    const body = await readJsonBody(req);
    const mode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const trigger =
      body.trigger && typeof body.trigger === 'object'
        ? (body.trigger as { kind: 'cron'; expression: string } | { kind: 'interval'; everyMinutes: number } | { kind: 'manual' })
        : { kind: 'manual' as const };
    const created = orchestrator.getAutomationEngine().upsert({
      id: typeof body.id === 'string' ? body.id : undefined,
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : '',
      mode,
      enabled: body.enabled !== false,
      trigger,
      prompt: typeof body.prompt === 'string' ? body.prompt : '',
      depth:
        body.depth === 'express' || body.depth === 'deep' ? body.depth : 'balanced',
      folderId: typeof body.folderId === 'string' && body.folderId.trim() ? body.folderId.trim() : null,
      skills: Array.isArray(body.skills) ? body.skills.map(String) : [],
      saveToMemory: Boolean(body.saveToMemory),
      allowReadOnlyWebSearch: Boolean(body.allowReadOnlyWebSearch),
      reuseSession: body.reuseSession !== false,
      maxDailyRuns: typeof body.maxDailyRuns === 'number' ? body.maxDailyRuns : 6,
    });
    sendJson(res, 201, { automation: created });
    return true;
  }

  const autoRunMatch = pathname.match(/^\/api\/automations\/([^/]+)\/run$/);
  if (method === 'POST' && autoRunMatch) {
    const id = decodeURIComponent(autoRunMatch[1]);
    const body = await readJsonBody(req);
    const mode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const run = await orchestrator.getAutomationEngine().runNow(id, mode, 'manual');
    sendJson(res, 200, { run });
    return true;
  }

  const autoIdMatch = pathname.match(/^\/api\/automations\/([^/]+)$/);
  if (method === 'PATCH' && autoIdMatch) {
    const id = decodeURIComponent(autoIdMatch[1]);
    const body = await readJsonBody(req);
    const mode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const updated = orchestrator.getAutomationEngine().patch(id, mode, {
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      name: typeof body.name === 'string' ? body.name : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
      depth:
        body.depth === 'express' || body.depth === 'balanced' || body.depth === 'deep'
          ? body.depth
          : undefined,
      folderId:
        body.folderId !== undefined
          ? typeof body.folderId === 'string' && body.folderId.trim()
            ? body.folderId.trim()
            : null
          : undefined,
      saveToMemory: typeof body.saveToMemory === 'boolean' ? body.saveToMemory : undefined,
      allowReadOnlyWebSearch:
        typeof body.allowReadOnlyWebSearch === 'boolean'
          ? body.allowReadOnlyWebSearch
          : undefined,
      reuseSession: typeof body.reuseSession === 'boolean' ? body.reuseSession : undefined,
      maxDailyRuns: typeof body.maxDailyRuns === 'number' ? body.maxDailyRuns : undefined,
      trigger:
        body.trigger && typeof body.trigger === 'object'
          ? (body.trigger as { kind: 'cron'; expression: string } | { kind: 'interval'; everyMinutes: number } | { kind: 'manual' })
          : undefined,
    });
    sendJson(res, 200, { automation: updated });
    return true;
  }

  if (method === 'DELETE' && autoIdMatch) {
    const id = decodeURIComponent(autoIdMatch[1]);
    const rawMode = url.searchParams.get('mode');
    const mode = (
      rawMode === 'pro' || rawMode === 'perso' ? rawMode : orchestrator.getDefaultMode()
    ) as Mode;
    const out = orchestrator.getAutomationEngine().delete(id, mode);
    sendJson(res, 200, out);
    return true;
  }

  // --- Executable Tool-Forge Glass-Box (Chantier 4b : sandbox-exec + signature SHA-256) ---
  if (method === 'GET' && pathname === '/api/tools') {
    const rawMode = url.searchParams.get('mode');
    const mode = rawMode === 'pro' || rawMode === 'perso' ? (rawMode as Mode) : undefined;
    const forge = orchestrator.getToolForge();
    sendJson(res, 200, { tools: forge ? forge.list(mode) : [] });
    return true;
  }

  if (method === 'POST' && pathname === '/api/tools/test') {
    const forge = orchestrator.getToolForge();
    if (!forge) {
      sendJson(res, 503, { error: 'Tool-Forge indisponible (stateDir non configuré).' });
      return true;
    }
    const body = await readJsonBody(req);
    const runtime = body.runtime === 'python3' ? 'python3' : 'node';
    const code = typeof body.code === 'string' ? body.code : '';
    const inputJson =
      typeof body.testInputJson === 'string'
        ? body.testInputJson
        : body.input !== undefined
          ? JSON.stringify(body.input)
          : '{}';
    const result = await forge.executeCodeInSandbox({
      runtime,
      code,
      inputJson,
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : 10_000,
    });
    sendJson(res, 200, { result });
    return true;
  }

  if (method === 'POST' && pathname === '/api/tools') {
    const forge = orchestrator.getToolForge();
    if (!forge) {
      sendJson(res, 503, { error: 'Tool-Forge indisponible (stateDir non configuré).' });
      return true;
    }
    const body = await readJsonBody(req);
    const activeMode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const rawScope = typeof body.scope === 'string' ? body.scope : activeMode;
    const scope =
      rawScope === 'common' || rawScope === 'pro' || rawScope === 'perso'
        ? rawScope
        : activeMode;
    if (
      (activeMode === 'perso' && scope === 'pro') ||
      (activeMode === 'pro' && scope === 'perso')
    ) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Étanchéité PRO/PERSO : impossible de créer un outil ${scope.toUpperCase()} depuis le mode ${activeMode.toUpperCase()}.`,
        { scope, activeMode },
      );
    }
    const forged = await forge.forgeAndSign({
      id: typeof body.id === 'string' ? body.id : undefined,
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : '',
      runtime: body.runtime === 'python3' ? 'python3' : 'node',
      scope,
      callerMode: activeMode,
      code: typeof body.code === 'string' ? body.code : '',
      testInputJson: typeof body.testInputJson === 'string' ? body.testInputJson : '{}',
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : 10_000,
    });
    sendJson(res, 201, forged);
    return true;
  }

  const toolRunMatch = pathname.match(/^\/api\/tools\/([^/]+)\/run$/);
  if (method === 'POST' && toolRunMatch) {
    const forge = orchestrator.getToolForge();
    if (!forge) {
      sendJson(res, 503, { error: 'Tool-Forge indisponible.' });
      return true;
    }
    const id = decodeURIComponent(toolRunMatch[1]);
    const body = await readJsonBody(req);
    const mode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const out = await orchestrator.runForgedTool(
      id,
      mode,
      body.input ?? {},
      typeof body.inputFile === 'string' && body.inputFile.trim() ? body.inputFile.trim() : undefined,
    );
    sendJson(res, 200, out);
    return true;
  }

  const toolIdMatch = pathname.match(/^\/api\/tools\/([^/]+)$/);
  if (method === 'DELETE' && toolIdMatch) {
    const forge = orchestrator.getToolForge();
    if (!forge) {
      sendJson(res, 503, { error: 'Tool-Forge indisponible.' });
      return true;
    }
    const id = decodeURIComponent(toolIdMatch[1]);
    const rawMode = url.searchParams.get('mode');
    const mode = (
      rawMode === 'pro' || rawMode === 'perso' ? rawMode : orchestrator.getDefaultMode()
    ) as Mode;
    sendJson(res, 200, forge.delete(id, mode));
    return true;
  }

  // --- Sauvegarde & Migration Souveraine Chiffrée (.bradbackup AES-256-GCM · mono-mode) ---
  if (method === 'POST' && pathname === '/api/backup/export') {
    const body = await readJsonBody(req);
    const mode = (
      body.mode === 'pro' || body.mode === 'perso' ? body.mode : orchestrator.getDefaultMode()
    ) as Mode;
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
    const out = orchestrator.exportEncryptedVaultBackup(mode, passphrase);
    sendJson(res, 200, out);
    return true;
  }

  if (method === 'POST' && pathname === '/api/backup/inspect') {
    const body = await readJsonBody(req);
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
    const targetMode =
      body.targetMode === 'pro' || body.targetMode === 'perso'
        ? (body.targetMode as Mode)
        : undefined;
    const summary = orchestrator.inspectEncryptedVaultBackup(
      body.envelope,
      passphrase,
      targetMode,
    );
    sendJson(res, 200, summary);
    return true;
  }

  if (method === 'POST' && pathname === '/api/backup/import') {
    const body = await readJsonBody(req);
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
    const targetMode =
      body.targetMode === 'pro' || body.targetMode === 'perso'
        ? (body.targetMode as Mode)
        : orchestrator.getDefaultMode();
    const conflictPolicy = body.conflictPolicy === 'overwrite' ? 'overwrite' : 'skip';
    const report = orchestrator.importEncryptedVaultBackup(
      body.envelope,
      passphrase,
      targetMode,
      { conflictPolicy },
    );
    sendJson(res, 200, { ok: true, report });
    return true;
  }

  return false;
}
