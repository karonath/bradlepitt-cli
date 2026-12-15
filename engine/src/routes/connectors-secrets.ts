import { CreateConnectorInput, RestExecuteRequest } from '../connector-manager.js';
import { Mode } from '../types.js';
import { parseMode, readJsonBody, RouteContext, sendJson } from './http-utils.js';

export async function handleConnectorsSecretsRoutes(
  ctx: RouteContext,
): Promise<boolean> {
  const { req, res, method, pathname, url, orchestrator } = ctx;

  // --- Coffre Secrets (métadonnées masquées uniquement, JAMAIS de valeur brute retournée) ---
  if (method === 'GET' && pathname === '/api/secrets') {
    const defaults = [
      'llm:anthropic_api_key',
      'llm:bedrock_region',
      'llm:bedrock_enabled',
      'llm:gemini_api_key',
      'llm:ollama_base_url',
      'search:brave_api_key',
    ];
    sendJson(res, 200, {
      secrets: orchestrator.getSecretsVault().listMetadata(defaults),
    });
    return true;
  }

  const secretKeyMatch = pathname.match(/^\/api\/secrets\/(.+)$/);
  if (secretKeyMatch && method === 'PUT') {
    const key = decodeURIComponent(secretKeyMatch[1]);
    const body = await readJsonBody(req);
    const value = typeof body.value === 'string' ? body.value : '';
    const meta = orchestrator.getSecretsVault().set(key, value);
    if (key.startsWith('llm:')) {
      void orchestrator.syncInfrastructureState(`Secret LLM mis à jour (${key})`).catch(() => {});
    } else if (key.startsWith('search:')) {
      orchestrator.notifySolutionAdaptation({
        key: 'web_search_vault',
        category: 'system',
        status: meta.hasSecret ? 'done' : 'warn',
        title: meta.hasSecret
          ? 'Recherche Web : clé API Brave enregistrée (coffre 0600)'
          : 'Recherche Web : clé API Brave retirée (secours natif actif)',
        detail: meta.hasSecret
          ? 'Brave Search API activée en fournisseur principal · secours natif Claude Code WebSearch.'
          : 'Bascule automatique sur le secours natif sans clé (Claude Code WebSearch).',
        viewTarget: 'models',
        quip: meta.hasSecret
          ? 'Clé Brave Search bien rangée au coffre — mes recherches Web passent en mode turbo structuré ! 🌐'
          : 'Clé Brave retirée — je passe sur le secours natif Claude Code WebSearch sans clé 🌐',
        crisisQuip: meta.hasSecret
          ? 'Brave Search API activée depuis le coffre'
          : 'Secours WebSearch natif actif',
      });
    }
    sendJson(res, 200, meta);
    return true;
  }

  if (secretKeyMatch && method === 'DELETE') {
    const key = decodeURIComponent(secretKeyMatch[1]);
    const deleted = orchestrator.getSecretsVault().delete(key);
    if (deleted && key.startsWith('llm:')) {
      void orchestrator.syncInfrastructureState(`Secret LLM supprimé (${key})`).catch(() => {});
    } else if (deleted && key.startsWith('search:')) {
      orchestrator.notifySolutionAdaptation({
        key: 'web_search_vault',
        category: 'system',
        status: 'warn',
        title: 'Recherche Web : clé API retirée du coffre',
        detail: 'Secours natif sans clé (Claude Code WebSearch) actif.',
        viewTarget: 'models',
        quip: 'Clé de recherche supprimée — je repasse sur le secours natif Claude Code WebSearch 🌐',
        crisisQuip: 'Clé de recherche supprimée',
      });
    }
    sendJson(res, 200, { key, deleted });
    return true;
  }

  // --- Gestionnaire visuel des Connecteurs MCP & API ---
  if (method === 'GET' && pathname === '/api/connectors') {
    const modeParam = url.searchParams.get('mode') as Mode | null;
    const activeMode =
      modeParam === 'pro' || modeParam === 'perso' ? modeParam : undefined;
    sendJson(res, 200, {
      connectors: orchestrator.getConnectorManager().list(activeMode),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/connectors/import-mcp-json') {
    const body = await readJsonBody(req);
    const scope =
      body.scope === 'pro' || body.scope === 'perso' || body.scope === 'common'
        ? body.scope
        : orchestrator.getDefaultMode();
    const accessLevel = body.accessLevel === 'read_write' ? 'read_write' : 'read_only';
    const rawConfig =
      typeof body.config === 'string'
        ? JSON.parse(body.config)
        : body.config ?? body.mcpServers ?? body;
    const out = orchestrator
      .getConnectorManager()
      .importMcpJson(rawConfig, { scope, accessLevel });
    orchestrator.notifySolutionAdaptation({
      key: 'conn',
      category: 'connector',
      status: 'done',
      title: `${out.imported.length} connecteur(s) MCP importé(s)`,
      detail: `Scope : ${scope.toUpperCase()} · ${out.imported.map((c) => c.name).join(', ')}`,
      viewTarget: 'connectors',
      quip: `${out.imported.length} serveur(s) MCP branché(s) — je les intègre dans mes outils ! 🔌`,
      crisisQuip: `${out.imported.length} connecteur(s) MCP importé(s)`,
    });
    sendJson(res, 201, out);
    return true;
  }

  if (method === 'POST' && pathname === '/api/connectors') {
    const body = await readJsonBody(req);
    const input = body as unknown as CreateConnectorInput;
    if (!input.name || !input.kind || !input.scope) {
      sendJson(res, 400, {
        error: 'Les champs name, kind et scope sont requis.',
      });
      return true;
    }
    const created = orchestrator.getConnectorManager().upsert(input);
    orchestrator.notifySolutionAdaptation({
      key: 'conn',
      category: 'connector',
      status: 'done',
      title: `Connecteur intégré : ${created.name}`,
      detail: `${created.kind} · scope ${created.scope.toUpperCase()}`,
      viewTarget: 'connectors',
      quip: `Connecteur « ${created.name} » branché — je sais déjà m’en servir ! 🔌`,
      crisisQuip: `Connecteur ajouté : ${created.name}`,
    });
    sendJson(res, 201, created);
    return true;
  }

  const connEnabledMatch = pathname.match(/^\/api\/connectors\/([^/]+)\/enabled$/);
  if (method === 'PATCH' && connEnabledMatch) {
    const id = decodeURIComponent(connEnabledMatch[1]);
    const body = await readJsonBody(req);
    const mode = body.mode !== undefined ? parseMode(body.mode, orchestrator.getDefaultMode()) : undefined;
    const enabled = Boolean(body.enabled);
    const updated = orchestrator.getConnectorManager().setEnabled(id, enabled, mode);
    orchestrator.notifySolutionAdaptation({
      key: 'conn',
      category: 'connector',
      status: enabled ? 'done' : 'warn',
      title: `Connecteur « ${updated.name} » ${enabled ? 'activé' : 'désactivé'}`,
      detail: `${updated.kind} · scope ${updated.scope.toUpperCase()}`,
      viewTarget: 'connectors',
      quip: enabled
        ? `Connecteur « ${updated.name} » réactivé dans ma boîte à outils 🔌`
        : `Connecteur « ${updated.name} » débranché — je retire ses outils de mon plan 🔄`,
      crisisQuip: `Connecteur ${updated.name} : ${enabled ? 'activé' : 'désactivé'}`,
    });
    sendJson(res, 200, updated);
    return true;
  }

  const connTestMatch = pathname.match(/^\/api\/connectors\/([^/]+)\/test$/);
  if (method === 'POST' && connTestMatch) {
    const id = decodeURIComponent(connTestMatch[1]);
    const body = await readJsonBody(req);
    const activeMode = parseMode(body.mode, orchestrator.getDefaultMode());
    const tested = await orchestrator
      .getConnectorManager()
      .testConnector(id, activeMode);
    if (tested.effectiveStatus === 'ok') {
      const toolCount = Array.isArray(tested.cachedTools) ? tested.cachedTools.length : 0;
      orchestrator.notifySolutionAdaptation({
        key: 'conn_test',
        category: 'connector',
        status: 'done',
        title: `Connecteur vérifié : ${tested.name}`,
        detail: tested.lastDiagnostic?.detail ?? `${toolCount} outil(s) MCP prêt(s).`,
        viewTarget: 'connectors',
        quip:
          toolCount > 0
            ? `Connecteur « ${tested.name} » vérifié (${toolCount} outil(s) MCP prêt(s)) ⚡`
            : `Connecteur « ${tested.name} » vérifié et prêt à l’emploi ⚡`,
        crisisQuip: `Connecteur OK : ${tested.name}`,
      });
    }
    sendJson(res, 200, tested);
    return true;
  }

  const msGraphStartMatch = pathname.match(/^\/api\/connectors\/([^/]+)\/oauth\/ms-graph\/start$/);
  if (method === 'POST' && msGraphStartMatch) {
    const id = decodeURIComponent(msGraphStartMatch[1]);
    const body = await readJsonBody(req);
    const activeMode = parseMode(body.mode, orchestrator.getDefaultMode());
    const flow = await orchestrator.getConnectorManager().startMsGraphLogin(id, activeMode);
    sendJson(res, 200, flow);
    return true;
  }

  const msGraphPollMatch = pathname.match(/^\/api\/connectors\/([^/]+)\/oauth\/ms-graph\/poll$/);
  if (method === 'POST' && msGraphPollMatch) {
    const id = decodeURIComponent(msGraphPollMatch[1]);
    const body = await readJsonBody(req);
    const activeMode = parseMode(body.mode, orchestrator.getDefaultMode());
    const flowId = typeof body.flowId === 'string' ? body.flowId.trim() : '';
    if (!flowId) {
      sendJson(res, 400, { error: 'Le champ "flowId" est requis.' });
      return true;
    }
    const pollRes = await orchestrator
      .getConnectorManager()
      .pollMsGraphLogin(id, activeMode, flowId);
    if (pollRes.status === 'connected') {
      const tested = await orchestrator
        .getConnectorManager()
        .testConnector(id, activeMode)
        .catch(() => null);
      orchestrator.notifySolutionAdaptation({
        key: 'conn_ms365',
        category: 'connector',
        status: 'done',
        title: `Microsoft 365 connecté (${tested?.name ?? id})`,
        detail: tested?.lastDiagnostic?.detail ?? pollRes.detail,
        viewTarget: 'connectors',
        quip: 'Microsoft 365 connecté au coffre sécurisé — je peux lire tes mails, ton agenda et tes fichiers ! 🔌',
        crisisQuip: 'Microsoft 365 / Graph connecté',
      });
      sendJson(res, 200, { ...pollRes, connector: tested });
      return true;
    }
    sendJson(res, 200, pollRes);
    return true;
  }

  const msGraphDiscMatch = pathname.match(/^\/api\/connectors\/([^/]+)\/oauth\/ms-graph\/disconnect$/);
  if (method === 'POST' && msGraphDiscMatch) {
    const id = decodeURIComponent(msGraphDiscMatch[1]);
    const body = await readJsonBody(req);
    const activeMode = parseMode(body.mode, orchestrator.getDefaultMode());
    const updated = orchestrator.getConnectorManager().disconnectMsGraph(id, activeMode);
    orchestrator.notifySolutionAdaptation({
      key: 'conn_ms365',
      category: 'connector',
      status: 'warn',
      title: `Microsoft 365 déconnecté (${updated.name})`,
      detail: 'Tokens OAuth2 supprimés du coffre sécurisé.',
      viewTarget: 'connectors',
      quip: 'Compte Microsoft 365 déconnecté et jetons purgés du coffre 🔒',
      crisisQuip: 'Microsoft 365 déconnecté',
    });
    sendJson(res, 200, updated);
    return true;
  }

  const connExecMatch = pathname.match(/^\/api\/connectors\/([^/]+)\/execute$/);
  if (method === 'POST' && connExecMatch) {
    const id = decodeURIComponent(connExecMatch[1]);
    const body = await readJsonBody(req);
    const activeMode = parseMode(body.mode, orchestrator.getDefaultMode());
    const execReq: RestExecuteRequest = {
      method: ((body.method as string) || 'GET').toUpperCase() as RestExecuteRequest['method'],
      path: typeof body.path === 'string' ? body.path : '/',
      body: body.body,
      headers: body.headers as Record<string, string> | undefined,
      approved: Boolean(body.approved),
    };
    const result = await orchestrator
      .getConnectorManager()
      .executeRestCall(id, activeMode, execReq);
    sendJson(res, 200, result);
    return true;
  }

  const connToolsMatch = pathname.match(/^\/api\/connectors\/([^/]+)\/tools$/);
  if (method === 'GET' && connToolsMatch) {
    const id = decodeURIComponent(connToolsMatch[1]);
    const activeMode = parseMode(url.searchParams.get('mode'), orchestrator.getDefaultMode());
    const tools = await orchestrator.getConnectorManager().listMcpTools(id, activeMode);
    sendJson(res, 200, { connectorId: id, tools });
    return true;
  }

  const connDeleteMatch = pathname.match(/^\/api\/connectors\/([^/]+)$/);
  if (method === 'DELETE' && connDeleteMatch) {
    const id = decodeURIComponent(connDeleteMatch[1]);
    const deleted = orchestrator.getConnectorManager().remove(id);
    if (deleted) {
      orchestrator.notifySolutionAdaptation({
        key: 'conn',
        category: 'connector',
        status: 'warn',
        title: `Connecteur supprimé (${id})`,
        detail: 'Outils retirés de la conscience de Brad.',
        viewTarget: 'connectors',
        quip: `Connecteur retiré — j’ai mis à jour mes outils dispo 🔄`,
        crisisQuip: `Connecteur supprimé : ${id}`,
      });
    }
    sendJson(res, 200, { id, deleted });
    return true;
  }

  return false;
}
