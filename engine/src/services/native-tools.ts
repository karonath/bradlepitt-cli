import { classifyBradActionTier } from '../brad-actions.js';
import { classifyMcpToolTier } from '../connector-manager.js';
import { ParsedBradMeta } from '../context-coach.js';
import { classifyCommand } from '../terminal-runner.js';
import {
  BradActionKind,
  BradActionProposal,
  BradBatchToolItem,
  CommandProposal,
  ConnectorCallProposal,
  FeatureFlags,
  LlmToolCall,
  LlmToolDefinition,
  WebSearchProposal,
} from '../types.js';

const VALID_BRAD_ACTIONS = new Set<BradActionKind>([
  'memory_save',
  'memory_search',
  'memory_delete',
  'pin_add',
  'pin_remove',
  'folder_create',
  'folder_update',
  'folder_delete',
  'session_move',
  'session_compact',
  'session_capitalize',
  'set_crisis_mode',
  'set_depth',
  'set_routing_policy',
  'dlp_add_term',
  'dlp_update',
  'skill_forge',
  'file_read',
  'file_edit',
  'file_write',
  'ollama_install',
  'ollama_uninstall',
  'ollama_pull',
  'ollama_delete',
  'ollama_start',
  'ollama_stop',
  'ollama_update_runtime',
  'ollama_update_models',
  'ollama_catalog',
  'ollama_benchmark',
  'ollama_unload',
  'system_inspect',
  'checkpoint_create',
  'checkpoint_list',
  'checkpoint_rollback',
  'checkpoint_restore_baseline',
  'feature_toggle',
  'meeting_start',
  'meeting_stop',
  'agent_forge',
  'agent_update',
  'agent_delete',
  'team_dispatch',
  'tool_forge',
  'tool_run',
  'automation_list',
  'automation_create',
  'automation_run',
  'aidlc_upsert',
  'aidlc_add_bolt',
  'aidlc_verify_bolt',
  'aidlc_close_bolt',
  'vault_search',
]);

/**
 * Construit le jeu compact d'outils natifs (Anthropic / AWS Bedrock / Ollama)
 * filtré dynamiquement selon les Feature Flags actifs.
 * Chaque appel natif repasse ensuite par exactement les mêmes garde-fous PolicyGate,
 * DLP, classification Tier 0/1/2 et anti-taint que <brad_meta>.
 */
export function buildBradNativeTools(flags: FeatureFlags): LlmToolDefinition[] {
  const tools: LlmToolDefinition[] = [];

  if (flags.terminalAccess) {
    tools.push({
      name: 'brad_terminal',
      description:
        'Exécute ou propose une commande shell locale (Tier 0 lecture seule exécuté automatiquement, Tier 1/2 validé selon la politique de session).',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Commande shell locale à exécuter.' },
          cwd: { type: 'string', description: 'Répertoire de travail optionnel.' },
          reason: { type: 'string', description: 'Pourquoi cette commande est utile.' },
        },
        required: ['command', 'reason'],
      },
    });
  }

  tools.push({
    name: 'brad_file',
    description: flags.fileEditing
      ? 'Lit un fichier local (op="read", autonome) ou propose une édition/création de fichier (op="edit"|"write").'
      : 'Lit un fichier local autorisé (op="read", lecture seule autonome).',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: flags.fileEditing ? ['read', 'edit', 'write'] : ['read'],
          description: 'Opération fichier.',
        },
        path: { type: 'string', description: 'Chemin relatif au workspace ou absolu autorisé.' },
        startLine: { type: 'number', description: 'Ligne de début optionnelle (read).' },
        endLine: { type: 'number', description: 'Ligne de fin optionnelle (read).' },
        target: { type: 'string', description: 'Bloc exact à remplacer (edit).' },
        replacement: { type: 'string', description: 'Nouveau contenu de remplacement (edit).' },
        content: { type: 'string', description: 'Contenu complet du fichier (write).' },
        reason: { type: 'string', description: 'Raison courte de l’opération.' },
      },
      required: ['op', 'path', 'reason'],
    },
  });

  if (flags.hybridMemory) {
    tools.push({
      name: 'brad_memory',
      description:
        'Recherche dans la mémoire hybride souveraine du mode actif (op="search", autonome), enregistre (op="save") ou propose une suppression (op="delete").',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['search', 'save', 'delete'] },
          query: { type: 'string', description: 'Requête de recherche mémoire (op="search").' },
          title: { type: 'string', description: 'Titre de la fiche (op="save").' },
          content: { type: 'string', description: 'Contenu de la fiche (op="save").' },
          category: {
            type: 'string',
            enum: ['decision', 'architecture', 'rex', 'process', 'fact', 'solution'],
          },
          noteId: { type: 'string', description: 'ID de la fiche (op="delete").' },
          reason: { type: 'string', description: 'Pourquoi cette opération mémoire.' },
        },
        required: ['op', 'reason'],
      },
    });
  }

  if (flags.mcpConnectors) {
    tools.push({
      name: 'brad_connector',
      description:
        'Appelle un connecteur MCP ou REST configuré dans le mode actif (lecture seule Tier 0 autonome, écriture soumise à validation).',
      inputSchema: {
        type: 'object',
        properties: {
          connectorId: { type: 'string', description: 'ID du connecteur configuré.' },
          action: { type: 'string', enum: ['mcp_tool', 'mcp_list_tools', 'rest'] },
          toolName: { type: 'string', description: 'Nom de l’outil MCP (action="mcp_tool").' },
          args: { type: 'object', description: 'Arguments JSON de l’outil MCP.' },
          method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] },
          path: { type: 'string', description: 'Chemin REST (action="rest").' },
          reason: { type: 'string', description: 'Pourquoi cet appel connecteur.' },
        },
        required: ['connectorId', 'action', 'reason'],
      },
    });
  }

  if (flags.webSearch) {
    tools.push({
      name: 'brad_web_search',
      description:
        'Propose une recherche Web anonymisée (zéro secret/donnée client) qui sera soumise à autorisation utilisateur avant exécution.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Requête Web courte et anonymisée.' },
          reason: { type: 'string', description: 'Pourquoi vérifier cette information en ligne.' },
        },
        required: ['query', 'reason'],
      },
    });
  }

  tools.push({
    name: 'brad_tool',
    description:
      'Exécute un micro-outil déjà signé SHA-256 dans la sandbox (op="run", Tier 0 autonome) ou propose de forger/signer un nouvel outil JS/Python (op="forge", Tier 2 validation humaine).',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['run', 'forge'] },
        toolId: { type: 'string', description: 'ID de l’outil signé à exécuter (op="run").' },
        input: { type: 'object', description: 'Entrée JSON passée sur stdin (op="run").' },
        inputFile: {
          type: 'string',
          description:
            'Chemin fichier local optionnel monté en lecture seule dans la sandbox via BRAD_INPUT_FILE (CSV/XLSX/logs, 0 token LLM, filtré PolicyGate).',
        },
        name: { type: 'string', description: 'Nom du nouvel outil (op="forge").' },
        description: { type: 'string', description: 'Rôle concis (op="forge").' },
        runtime: { type: 'string', enum: ['node', 'python3'] },
        scope: { type: 'string', enum: ['pro', 'perso', 'common'] },
        code: { type: 'string', description: 'Code JS ESM ou Python lisant stdin JSON et écrivant stdout.' },
        testInputJson: { type: 'string', description: 'Entrée JSON de test obligatoire (op="forge").' },
        reason: { type: 'string', description: 'Pourquoi utiliser ou forger cet outil.' },
      },
      required: ['op', 'reason'],
    },
  });

  tools.push({
    name: 'brad_action',
    description:
      'Exécute ou propose une action Cockpit/système Brad (vault_search, system_inspect, team_dispatch, checkpoint_create, checkpoint_list, set_routing_policy, pin_add, folder_create, skill_forge, ollama_*).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'Type d’action BradActionKind.' },
        params: { type: 'object', description: 'Paramètres JSON de l’action.' },
        reason: { type: 'string', description: 'Pourquoi cette action est utile.' },
      },
      required: ['kind', 'reason'],
    },
  });

  return tools;
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function convertSingleToolCall(call: LlmToolCall): {
  commandProposal?: CommandProposal;
  actionProposal?: BradActionProposal;
  connectorProposal?: ConnectorCallProposal;
  webSearchProposal?: WebSearchProposal;
  batchItem?: BradBatchToolItem;
} {
  const input = asRecord(call.input);
  const reason = asString(input.reason) || `Outil natif ${call.name}`;

  if (call.name === 'brad_terminal') {
    const command = asString(input.command);
    if (!command) return {};
    const cls = classifyCommand(command);
    if (cls.tier === 'blocked') return {};
    const prop: CommandProposal = {
      command,
      ...(asString(input.cwd) ? { cwd: asString(input.cwd) } : {}),
      reason,
      tier: cls.tier,
    };
    return {
      commandProposal: prop,
      ...(cls.tier === 'tier0_readonly' ? { batchItem: { type: 'command', proposal: prop } } : {}),
    };
  }

  if (call.name === 'brad_file') {
    const op = asString(input.op);
    const filePath = asString(input.path);
    if (!filePath) return {};
    const kind: BradActionKind =
      op === 'edit' ? 'file_edit' : op === 'write' ? 'file_write' : 'file_read';
    const targetText =
      typeof input.target === 'string'
        ? input.target
        : typeof input.oldText === 'string'
          ? input.oldText
          : undefined;
    const replacementText =
      typeof input.replacement === 'string'
        ? input.replacement
        : typeof input.newText === 'string'
          ? input.newText
          : undefined;
    const params: Record<string, unknown> = {
      path: filePath,
      ...(typeof input.startLine === 'number' ? { startLine: input.startLine } : {}),
      ...(typeof input.endLine === 'number' ? { endLine: input.endLine } : {}),
      ...(targetText !== undefined ? { target: targetText } : {}),
      ...(replacementText !== undefined ? { replacement: replacementText } : {}),
      ...(typeof input.content === 'string' ? { content: input.content } : {}),
    };
    const tier = classifyBradActionTier(kind);
    const prop: BradActionProposal = { kind, params, reason, tier };
    return {
      actionProposal: prop,
      ...(kind === 'file_read' ? { batchItem: { type: 'action', proposal: prop } } : {}),
    };
  }

  if (call.name === 'brad_memory') {
    const op = asString(input.op);
    const kind: BradActionKind =
      op === 'save' ? 'memory_save' : op === 'delete' ? 'memory_delete' : 'memory_search';
    const params: Record<string, unknown> = {
      ...(asString(input.query) ? { query: asString(input.query) } : {}),
      ...(asString(input.title) ? { title: asString(input.title) } : {}),
      ...(asString(input.content) ? { content: asString(input.content) } : {}),
      ...(asString(input.category) ? { category: asString(input.category) } : {}),
      ...(asString(input.noteId) ? { noteId: asString(input.noteId) } : {}),
    };
    const tier = classifyBradActionTier(kind);
    const prop: BradActionProposal = { kind, params, reason, tier };
    return {
      actionProposal: prop,
      ...(kind === 'memory_search' ? { batchItem: { type: 'action', proposal: prop } } : {}),
    };
  }

  if (call.name === 'brad_connector') {
    const connectorId = asString(input.connectorId);
    const action = asString(input.action);
    if (
      !connectorId ||
      (action !== 'mcp_tool' && action !== 'mcp_list_tools' && action !== 'rest')
    ) {
      return {};
    }
    const toolName = asString(input.toolName) || undefined;
    const methodRaw = asString(input.method).toUpperCase();
    const method =
      methodRaw === 'GET' ||
      methodRaw === 'HEAD' ||
      methodRaw === 'POST' ||
      methodRaw === 'PUT' ||
      methodRaw === 'PATCH' ||
      methodRaw === 'DELETE'
        ? methodRaw
        : undefined;
    const tier: 'tier0_readonly' | 'tier2_sensitive' =
      action === 'mcp_list_tools'
        ? 'tier0_readonly'
        : action === 'mcp_tool'
          ? classifyMcpToolTier(toolName ?? '')
          : method === 'GET' || method === 'HEAD' || !method
            ? 'tier0_readonly'
            : 'tier2_sensitive';
    const prop: ConnectorCallProposal = {
      connectorId,
      action,
      ...(toolName ? { toolName } : {}),
      ...(input.args && typeof input.args === 'object' ? { args: asRecord(input.args) } : {}),
      ...(method ? { method } : {}),
      ...(asString(input.path) ? { path: asString(input.path) } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      reason,
      tier,
    };
    return {
      connectorProposal: prop,
      ...(tier === 'tier0_readonly'
        ? { batchItem: { type: 'connector', proposal: prop } }
        : {}),
    };
  }

  if (call.name === 'brad_web_search') {
    const query = asString(input.query);
    if (!query) return {};
    return {
      webSearchProposal: { query, reason },
    };
  }

  if (call.name === 'brad_tool') {
    const op = asString(input.op);
    if (op === 'forge') {
      const prop: BradActionProposal = {
        kind: 'tool_forge',
        params: {
          name: asString(input.name),
          description: asString(input.description),
          runtime: asString(input.runtime) === 'python3' ? 'python3' : 'node',
          ...(asString(input.scope) ? { scope: asString(input.scope) } : {}),
          code: typeof input.code === 'string' ? input.code : '',
          ...(typeof input.testInputJson === 'string' ? { testInputJson: input.testInputJson } : {}),
        },
        reason,
        tier: 'tier2_approval',
      };
      return { actionProposal: prop };
    }
    const toolId = asString(input.toolId || input.id || input.name);
    if (!toolId) return {};
    const prop: BradActionProposal = {
      kind: 'tool_run',
      params: {
        toolId,
        input: input.input !== undefined ? input.input : {},
        ...(asString(input.inputFile) ? { inputFile: asString(input.inputFile) } : {}),
      },
      reason,
      tier: 'tier0_autonomous',
    };
    return {
      actionProposal: prop,
      batchItem: { type: 'action', proposal: prop },
    };
  }

  if (call.name === 'brad_action') {
    const kindRaw = asString(input.kind) as BradActionKind;
    if (!VALID_BRAD_ACTIONS.has(kindRaw)) return {};
    const params = asRecord(input.params);
    const tier = classifyBradActionTier(kindRaw);
    const prop: BradActionProposal = { kind: kindRaw, params, reason, tier };
    return {
      actionProposal: prop,
      ...(kindRaw === 'file_read' || kindRaw === 'memory_search'
        ? { batchItem: { type: 'action', proposal: prop } }
        : {}),
    };
  }

  return {};
}

/**
 * Fusionne les appels d'outils natifs (retournés par Anthropic / Bedrock / Ollama)
 * dans ParsedBradMeta afin que le ReAct Runner existant les exécute avec 100 % des
 * garde-fous PolicyGate, DLP, anti-taint et batching parallèle.
 *
 * - Si plusieurs outils lecture seule sont émis simultanément -> batch parallèle automatique.
 * - Si un seul outil natif est émis -> renseigne la proposition correspondante.
 * - Si aucun outil natif n'est émis -> laisse le parsing <brad_meta> intact (fallback transparent).
 */
export function mergeNativeToolCallsIntoMeta(
  parsedMeta: ParsedBradMeta,
  toolCalls?: LlmToolCall[],
): ParsedBradMeta {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return parsedMeta;
  }

  const converted = toolCalls.map(convertSingleToolCall);
  const batchItems = converted
    .map((c) => c.batchItem)
    .filter((b): b is BradBatchToolItem => Boolean(b));

  const next: ParsedBradMeta = {
    ...parsedMeta,
    metaParseStatus: 'native_tools',
  };

  if (batchItems.length >= 2) {
    next.batch = batchItems.slice(0, 4);
    return next;
  }

  for (const item of converted) {
    if (item.commandProposal && !next.commandProposal) {
      next.commandProposal = item.commandProposal;
    }
    if (item.actionProposal && !next.actionProposal) {
      next.actionProposal = item.actionProposal;
    }
    if (item.connectorProposal && !next.connectorProposal) {
      next.connectorProposal = item.connectorProposal;
    }
    if (item.webSearchProposal && !next.webSearchProposal) {
      next.webSearchProposal = item.webSearchProposal;
    }
  }

  return next;
}
