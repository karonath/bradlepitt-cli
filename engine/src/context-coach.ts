import crypto from 'node:crypto';
import { PolicyGate } from './policy-gate.js';
import { findEscalationTarget, TaskComplexityTier } from './smart-router.js';
import {
  BradActionKind,
  BradActionProposal,
  BradBatchToolItem,
  CoachAdvice,
  CommandProposal,
  ConnectorCallProposal,
  ContextHealthLevel,
  ContextMessageMeta,
  ContextPinKind,
  ContextSnapshot,
  ExecutionPolicy,
  LlmProviderAdapter,
  Mode,
  ModelTarget,
  NextStepSuggestion,
  OrganizeProposal,
  ProviderId,
  ResponseDepth,
  SessionRecord,
  WebSearchProposal,
} from './types.js';
import {
  classifyBradActionTier,
  describeActionForUser,
} from './brad-actions.js';
import { classifyMcpToolTier } from './connector-manager.js';
import { classifyCommand } from './terminal-runner.js';

export interface ParsedBradMeta {
  cleanReply: string;
  nextSteps: NextStepSuggestion[];
  modelEscalationReason?: string;
  sessionSwitchReason?: string;
  suggestedPin?: { text: string; kind: ContextPinKind };
  suggestTeam?: { reason: string; archetypes: string[] };
  webSearchProposal?: WebSearchProposal;
  commandProposal?: CommandProposal;
  organizeProposal?: OrganizeProposal;
  connectorProposal?: ConnectorCallProposal;
  actionProposal?: BradActionProposal;
  batch?: BradBatchToolItem[];
  metaParseStatus?: 'ok' | 'repaired' | 'failed' | 'native_tools';
}

const bradMetaParseStats = {
  totalParsed: 0,
  cleanOk: 0,
  repairedOk: 0,
  failed: 0,
};

export function getBradMetaParseStats(): {
  totalParsed: number;
  cleanOk: number;
  repairedOk: number;
  failed: number;
} {
  return { ...bradMetaParseStats };
}

export function resetBradMetaParseStats(): void {
  bradMetaParseStats.totalParsed = 0;
  bradMetaParseStats.cleanOk = 0;
  bradMetaParseStats.repairedOk = 0;
  bradMetaParseStats.failed = 0;
}

/**
 * Répare les défauts JSON fréquents sur petits modèles (Haiku / Qwen / Gemma) :
 * - guillemets typographiques “ ”
 * - virgules finales (trailing commas) avant ] ou }
 * - sauts de ligne littéraux dans une chaîne
 * - troncature en fin de maxTokens (fermeture automatique des chaînes/crochets/accolades ouverts)
 */
export function repairBradMetaJson(raw: string): string {
  let s = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .replace(/[“”]/g, '"')
    .trim();

  // Échappe les sauts de ligne littéraux à l'intérieur des chaînes JSON
  let escaped = '';
  let inStr = false;
  let prevBs = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (ch === '\\' && !prevBs) {
        escaped += ch;
        prevBs = true;
        continue;
      }
      if (ch === '"' && !prevBs) {
        inStr = false;
        escaped += ch;
        continue;
      }
      if (ch === '\n') {
        escaped += '\\n';
        prevBs = false;
        continue;
      }
      if (ch === '\r') {
        prevBs = false;
        continue;
      }
      escaped += ch;
      prevBs = false;
    } else {
      if (ch === '"') inStr = true;
      escaped += ch;
    }
  }
  s = escaped;

  // Supprime les virgules finales avant ] ou }
  s = s.replace(/,\s*([}\]])/g, '$1');

  // Reconstruit en fermant les blocs manquants (y compris un '}' oublié avant ']' ou une troncature finale)
  const stack: string[] = [];
  let fixed = '';
  inStr = false;
  prevBs = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      fixed += ch;
      if (ch === '\\' && !prevBs) {
        prevBs = true;
      } else {
        if (ch === '"' && !prevBs) inStr = false;
        prevBs = false;
      }
    } else if (ch === '"') {
      inStr = true;
      fixed += ch;
    } else if (ch === '{') {
      stack.push('}');
      fixed += ch;
    } else if (ch === '[') {
      stack.push(']');
      fixed += ch;
    } else if (ch === '}' || ch === ']') {
      while (stack.length > 0 && stack[stack.length - 1] !== ch && stack.includes(ch)) {
        fixed += stack.pop();
      }
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        fixed += ch;
      }
    } else {
      fixed += ch;
    }
  }
  if (inStr) fixed += '"';
  fixed = fixed.replace(/,\s*$/, '');
  while (stack.length > 0) {
    fixed += stack.pop();
  }
  return fixed.replace(/,\s*([}\]])/g, '$1');
}

/**
 * Filtre de flux temps réel : laisse passer instantanément le texte visible
 * mais retient/masque proprement dès qu'un bloc `<brad_meta>` commence
 * afin de ne JAMAIS faire clignoter de JSON brut dans la bulle streaming.
 */
export function createMetaTagStreamFilter(
  onVisibleDelta: (delta: string) => void,
): { push: (chunk: string) => void; flush: () => void } {
  const OPEN_TAG = '<brad_meta>';
  let suppressed = false;
  let pending = '';

  return {
    push(chunk: string) {
      if (suppressed || !chunk) return;
      const combined = pending + chunk;
      const lower = combined.toLowerCase();
      const idx = lower.indexOf(OPEN_TAG);
      if (idx >= 0) {
        const before = combined.slice(0, idx);
        if (before) onVisibleDelta(before);
        pending = '';
        suppressed = true;
        return;
      }

      // Garde en tampon uniquement un éventuel préfixe partiel de `<brad_meta>` en fin de chunk
      let keep = 0;
      const maxCheck = Math.min(OPEN_TAG.length - 1, combined.length);
      for (let len = maxCheck; len >= 1; len -= 1) {
        if (OPEN_TAG.startsWith(lower.slice(combined.length - len))) {
          keep = len;
          break;
        }
      }
      const safeEmit = combined.slice(0, combined.length - keep);
      pending = combined.slice(combined.length - keep);
      if (safeEmit) onVisibleDelta(safeEmit);
    },
    flush() {
      if (!suppressed && pending) {
        onVisibleDelta(pending);
      }
      pending = '';
    },
  };
}

const WEB_SEARCH_INTENT_PATTERNS = [
  /\b(cherche sur le web|recherche web|v[eé]rifie en ligne|v[eé]rifie sur internet|actualit[eé]|derni[eè]re version|tarif[s]? actuels?|prix actuels?|en 202[5-9]|nouveaut[eé]s?)\b/i,
];

const FRICTION_PATTERNS = [
  /\b(pas assez pr[eé]cis|trop superficiel|trop vague|non mais|tu n['’]as pas compris|creuse davantage|pousse le raisonnement|plus pouss[eé]|va plus loin|sois plus concret|incomplet)\b/i,
];

const PRO_HINT_PATTERNS = [
  /\b(client|prospect|rfp|appel d['’]offre|offre commerciale|proposition commerciale|cahier des charges|avant-vente|comex|codir|chiffrage|contrat client|aws bedrock|gitlab pro|sprint|facturation client|devis client)\b/i,
];

const PERSO_HINT_PATTERNS = [
  /\b(vacances|recette de cuisine|maison perso|imp[oô]ts perso|voyage famille|cadeau anniversaire|week-end en famille)\b/i,
];

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Ratio conservateur adapté au français + code (~3.6 caractères / token)
  return Math.ceil(text.length / 3.6);
}

export function getModelContextWindow(provider?: ProviderId, model?: string): number {
  const m = (model ?? '').toLowerCase();
  if (provider === 'gemini' || m.includes('gemini')) return 1_000_000;
  if (provider === 'ollama' || m.includes('qwen') || m.includes('gemma')) return 32_768;
  return 200_000; // Claude (Haiku / Sonnet / Opus via Claude Code, Bedrock, Anthropic)
}

export function getDepthInstruction(depth: ResponseDepth): string {
  switch (depth) {
    case 'express':
      return [
        '## Degré de traitement demandé : EXPRESS',
        '- **3 à 6 lignes maximum.** Réponse directe, zéro intro, zéro paraphrase.',
        '- Bullets ultra-courts uniquement. Pas d’auto-challenge long (1 ligne si critique).',
      ].join('\n');
    case 'deep':
      return [
        '## Degré de traitement demandé : APPROFONDI',
        '- Traitement exhaustif et rigoureux : architecture, arbitrages chiffrés, risques, plan d’action et bloc **Faille / Contre-argument** solide.',
        '- Reste dense et structuré (pas de remplissage vide).',
      ].join('\n');
    case 'balanced':
    default:
      return [
        '## Degré de traitement demandé : ÉQUILIBRÉ (défaut — orienté résultat)',
        '- **4 à 8 lignes maximum** hors livrable explicite demandé par l’utilisateur. Zéro remplissage ni annonce inutile avant d’agir.',
        '- Résultat d’abord, faits clés en puces courtes ; n’ajoute **Faille / Contre-argument** (2 lignes max) que sur une vraie décision structurante.',
      ].join('\n');
  }
}

export function getBradMetaInstruction(
  depth: ResponseDepth,
  executionPolicy: ExecutionPolicy = 'flow',
): string {
  const maxSteps = depth === 'express' ? 2 : 3;
  const autonomyGuidance =
    executionPolicy === 'auto'
      ? 'Mode **AUTONOME** actif : enchaîne jusqu’à **12 actions d’affilée** sans interrompre l’utilisateur jusqu’au résultat vérifié (terminal Tier 0/1, file_read, file_edit, file_write hors cœur Brad, mémoire, dossiers, connecteurs autorisés) ; seules les commandes Tier 2 sensibles, le cœur Brad, les suppressions et les garde-fous demandent validation.'
      : executionPolicy === 'flow'
        ? 'Mode **FLUX CONTINU** actif (défaut) : résous de bout en bout en enchaînant jusqu’à **10 actions d’affilée** sans déranger l’utilisateur (lectures parallèles, diagnostic, commandes locales Tier 0/1 build/test/node/python, file_read/file_edit/file_write dans le workspace, mémoire). Ne sollicite l’utilisateur que pour les actions Tier 2 sensibles, suppressions ou cœur Brad.'
        : 'Mode **PAS À PAS** : enchaîne jusqu’à **7 vérifications lecture seule Tier 0** en autonomie (privilégie `batch` parallèle) pour diagnostiquer et contourner les obstacles avant de demander une validation 1-clic sur une écriture ou commande Tier 1/2.';
  return [
    '## Métadonnées d’orchestration & Règle Débrouillardise (OBLIGATOIRE, ultra-compact)',
    '- **Agis avant de parler** : si une information manque ou qu’un outil échoue, enquête et tente une piste alternative en autonomie au lieu de demander à l’utilisateur. Lorsque tu appelles un outil autonome, garde le texte visible ultra-bref (1 ligne max) — la vraie réponse vient après le résultat.',
    `À la toute fin de ta réponse (jamais au milieu), ajoute exactement un bloc <brad_meta>{...}</brad_meta> en JSON minifié sur une seule ligne :`,
    `- "next": tableau de 2 à ${maxSteps} prochaines étapes concrètes anticipées (la 1re est la recommandée) : [{"label":"4-6 mots max","prompt":"instruction précise","depth":"express|balanced|deep","recommended":true}]`,
    '- Champs OPTIONNELS (n’ajoute que si vraiment pertinent, sinon OMets-les) :',
    `  - "action": {"kind":"memory_save|memory_search|memory_delete|vault_search|pin_add|pin_remove|folder_create|folder_update|folder_delete|session_move|session_compact|session_capitalize|set_crisis_mode|set_depth|set_routing_policy|dlp_add_term|dlp_update|skill_forge|tool_forge|tool_run|automation_list|automation_create|automation_run|aidlc_upsert|aidlc_add_bolt|aidlc_verify_bolt|aidlc_close_bolt|file_read|file_edit|file_write|system_inspect|checkpoint_create|checkpoint_list|checkpoint_rollback|checkpoint_restore_baseline|ollama_install|ollama_uninstall|ollama_pull|ollama_delete|ollama_start|ollama_stop|ollama_update_runtime|ollama_update_models|ollama_catalog|ollama_benchmark|ollama_unload|feature_toggle|meeting_start|meeting_stop|agent_forge|agent_update|agent_delete|team_dispatch","params":{...},"reason":"courte raison"} pour piloter TOI-MÊME tout le Cockpit (dont "vault_search" {query,folderId?} dans l’index SQLite FTS5 des dossiers locaux, "system_inspect" {scope:"all|models|ollama|hardware|features|config|agents|skills|checkpoints|files",probe?:true}, "set_routing_policy" {profile:"opus_first|balanced|local_first"}, "checkpoint_*", "agent_forge"/"agent_update", "skill_forge", "tool_forge"/"tool_run", "automation_list"/"automation_create"/"automation_run", "aidlc_upsert"/"aidlc_add_bolt"/"aidlc_verify_bolt"/"aidlc_close_bolt", et "team_dispatch"). ${autonomyGuidance}`,
    '  - "command": {"cmd":"commande terminal locale exacte","cwd":"chemin optionnel","reason":"pourquoi"} si tu dois exécuter ou proposer une commande shell (en modes Flux continu et Autonome, les commandes locales Tier 1 autorisées s’exécutent en autonomie hors contexte tainté ; les commandes Tier 2 sensibles demandent TOUJOURS une validation humaine explicite).',
    '  - "batch": tableau de 2 à 4 lectures/vérifications indépendantes exécutées EN PARALLÈLE en 1 seul aller-retour (gain x2–x4 de latence) : [{"type":"action","kind":"file_read|memory_search","params":{...}},{"type":"command","cmd":"git status"},{"type":"connector","connectorId":"...","action":"mcp_tool","toolName":"...","args":{}}]. Réservé aux lectures sûres (jamais d’écriture/édition/suppression en batch).',
    '  - "connector": {"connectorId":"id exact d’un connecteur actif autorisé","action":"mcp_tool|mcp_list_tools|rest","toolName":"nom outil MCP","method":"GET|POST|...","path":"/chemin","args":{},"reason":"pourquoi appeler ce connecteur"} si tu dois interroger ou agir sur un connecteur MCP/API listé dans tes capacités.',
    '  - "organize": {"folderName":"Nom dossier","parentFolderName":"Parent optionnel","brief":"objectif court","reason":"pourquoi ranger ici"} si tu proposes de créer/ranger cette session dans un dossier projet.',
    '  - "web_search": {"query":"requête web courte et anonymisée (zéro donnée confidentielle)","reason":"pourquoi vérifier en ligne"} si une recherche Web est nécessaire pour vérifier un fait récent/évolutif (tu ne cherches JAMAIS sans l’accord de l’utilisateur).',
    '  - "escalate": courte raison si tu estimes qu’un modèle plus puissant (Opus/Sonnet) pousserait mieux le raisonnement.',
    '  - "new_session": courte raison si l’utilisateur vient clairement de changer de sujet et gagnerait à ouvrir une nouvelle session.',
    '  - "pin": {"text":"décision ou contrainte clé à retenir (<= 110 car.)","kind":"decision|constraint|fact|goal"} si une décision structurante vient d’être actée.',
    '  - "team": {"reason":"courte raison","archetypes":["architect","red-team"]} si un vrai travail multi-angles apporterait un gain net.',
    'Ne commente jamais ce bloc dans le texte visible.',
  ].join('\n');
}

function normalizeDepth(val: unknown): ResponseDepth | undefined {
  if (val === 'express' || val === 'balanced' || val === 'deep') return val;
  return undefined;
}

function normalizePinKind(val: unknown): ContextPinKind {
  if (val === 'decision' || val === 'constraint' || val === 'fact' || val === 'goal') {
    return val;
  }
  return 'decision';
}

/**
 * Extrait proprement le bloc <brad_meta>...</brad_meta> sans jamais laisser
 * fuiter de JSON brut dans le chat, même si un petit modèle tronque la balise.
 */
export function parseBradResponseMeta(rawText: string): ParsedBradMeta {
  const tagRegex = /<brad_meta>\s*([\s\S]*?)\s*<\/brad_meta>/i;
  const match = rawText.match(tagRegex);

  let cleanReply: string;
  let rawPayload: string;

  if (!match) {
    // Si un modèle (ex. express/Ollama) a ouvert <brad_meta> mais a été tronqué avant </brad_meta>, tente une réparation !
    const unclosedMatch = rawText.match(/<brad_meta>\s*([\s\S]*)$/i);
    if (!unclosedMatch) {
      return { cleanReply: rawText.trim(), nextSteps: [] };
    }
    cleanReply = rawText.slice(0, unclosedMatch.index ?? 0).trim();
    rawPayload = unclosedMatch[1].trim();
    if (!rawPayload) {
      return { cleanReply, nextSteps: [] };
    }
  } else {
    cleanReply = rawText.replace(tagRegex, '').trim();
    rawPayload = match[1]
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
  }

  bradMetaParseStats.totalParsed += 1;
  let metaParseStatus: 'ok' | 'repaired' | 'failed' = 'ok';

  try {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawPayload) as Record<string, unknown>;
      bradMetaParseStats.cleanOk += 1;
    } catch {
      const repaired = repairBradMetaJson(rawPayload);
      parsed = JSON.parse(repaired) as Record<string, unknown>;
      metaParseStatus = 'repaired';
      bradMetaParseStats.repairedOk += 1;
    }
    const rawNext = Array.isArray(parsed.next) ? parsed.next : [];
    const nextSteps: NextStepSuggestion[] = rawNext
      .slice(0, 4)
      .map((item, i) => {
        if (!item || typeof item !== 'object') return null;
        const obj = item as Record<string, unknown>;
        const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 56) : '';
        const prompt = typeof obj.prompt === 'string' ? obj.prompt.trim().slice(0, 400) : '';
        if (!label || !prompt) return null;
        const step: NextStepSuggestion = {
          id: `ns_${i}_${crypto.randomBytes(2).toString('hex')}`,
          label,
          prompt,
          kind:
            obj.kind === 'team' || obj.kind === 'depth' || obj.kind === 'skill'
              ? obj.kind
              : 'prompt',
          recommended: Boolean(obj.recommended) || i === 0,
          recommendedDepth: normalizeDepth(obj.depth),
        };
        return step;
      })
      .filter((x): x is NextStepSuggestion => x !== null);

    let webSearchProposal: WebSearchProposal | undefined;
    if (parsed.web_search && typeof parsed.web_search === 'object') {
      const ws = parsed.web_search as Record<string, unknown>;
      if (typeof ws.query === 'string' && ws.query.trim().length > 0) {
        webSearchProposal = {
          query: ws.query.trim().slice(0, 220),
          reason:
            typeof ws.reason === 'string' && ws.reason.trim().length > 0
              ? ws.reason.trim().slice(0, 200)
              : 'Vérifier des informations récentes sur le Web.',
        };
      }
    }

    let commandProposal: CommandProposal | undefined;
    if (parsed.command && typeof parsed.command === 'object') {
      const c = parsed.command as Record<string, unknown>;
      const rawCmd =
        typeof c.cmd === 'string'
          ? c.cmd
          : typeof c.command === 'string'
            ? c.command
            : '';
      if (rawCmd.trim().length > 0) {
        const cls = classifyCommand(rawCmd);
        if (cls.tier !== 'blocked') {
          commandProposal = {
            command: rawCmd.trim().slice(0, 600),
            cwd: typeof c.cwd === 'string' && c.cwd.trim() ? c.cwd.trim().slice(0, 500) : undefined,
            reason:
              typeof c.reason === 'string' && c.reason.trim().length > 0
                ? c.reason.trim().slice(0, 200)
                : cls.reason,
            tier: cls.tier,
          };
        }
      }
    }

    let organizeProposal: OrganizeProposal | undefined;
    if (parsed.organize && typeof parsed.organize === 'object') {
      const o = parsed.organize as Record<string, unknown>;
      if (typeof o.folderName === 'string' && o.folderName.trim().length > 0) {
        organizeProposal = {
          folderName: o.folderName.trim().slice(0, 80),
          parentFolderName:
            typeof o.parentFolderName === 'string' && o.parentFolderName.trim()
              ? o.parentFolderName.trim().slice(0, 80)
              : undefined,
          brief: typeof o.brief === 'string' ? o.brief.trim().slice(0, 300) : undefined,
          reason:
            typeof o.reason === 'string' && o.reason.trim()
              ? o.reason.trim().slice(0, 200)
              : 'Structurer cette conversation dans un dossier dédié.',
        };
      }
    }

    const modelEscalationReason =
      typeof parsed.escalate === 'string' && parsed.escalate.trim().length > 0
        ? parsed.escalate.trim().slice(0, 220)
        : undefined;

    const sessionSwitchReason =
      typeof parsed.new_session === 'string' && parsed.new_session.trim().length > 0
        ? parsed.new_session.trim().slice(0, 220)
        : undefined;

    let suggestedPin: { text: string; kind: ContextPinKind } | undefined;
    if (parsed.pin && typeof parsed.pin === 'object') {
      const p = parsed.pin as Record<string, unknown>;
      if (typeof p.text === 'string' && p.text.trim().length > 0) {
        suggestedPin = {
          text: p.text.trim().slice(0, 140),
          kind: normalizePinKind(p.kind),
        };
      }
    }

    let suggestTeam: { reason: string; archetypes: string[] } | undefined;
    if (parsed.team && typeof parsed.team === 'object') {
      const t = parsed.team as Record<string, unknown>;
      if (typeof t.reason === 'string' && t.reason.trim().length > 0) {
        const archetypes = Array.isArray(t.archetypes)
          ? t.archetypes.filter((a): a is string => typeof a === 'string').slice(0, 3)
          : ['architect', 'red-team'];
        suggestTeam = {
          reason: t.reason.trim().slice(0, 200),
          archetypes: archetypes.length > 0 ? archetypes : ['architect', 'red-team'],
        };
      }
    }

    let connectorProposal: ConnectorCallProposal | undefined;
    if (parsed.connector && typeof parsed.connector === 'object') {
      const conn = parsed.connector as Record<string, unknown>;
      const connectorId =
        typeof conn.connectorId === 'string'
          ? conn.connectorId.trim().slice(0, 120)
          : typeof conn.id === 'string'
            ? conn.id.trim().slice(0, 120)
            : '';
      if (connectorId) {
        const rawAction = conn.action;
        const action: ConnectorCallProposal['action'] =
          rawAction === 'mcp_tool' || rawAction === 'mcp_list_tools' || rawAction === 'rest'
            ? rawAction
            : typeof conn.toolName === 'string' && conn.toolName.trim()
              ? 'mcp_tool'
              : 'rest';
        const methodRaw =
          typeof conn.method === 'string' ? conn.method.toUpperCase() : 'GET';
        const method = (['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(methodRaw)
          ? methodRaw
          : 'GET') as ConnectorCallProposal['method'];
        const toolName =
          typeof conn.toolName === 'string' && conn.toolName.trim()
            ? conn.toolName.trim().slice(0, 120)
            : undefined;
        const tier: 'tier0_readonly' | 'tier2_sensitive' =
          action === 'mcp_list_tools'
            ? 'tier0_readonly'
            : action === 'mcp_tool'
              ? classifyMcpToolTier(toolName ?? '')
              : method === 'GET' || method === 'HEAD'
                ? 'tier0_readonly'
                : 'tier2_sensitive';
        connectorProposal = {
          connectorId,
          action,
          toolName,
          method: action === 'rest' ? method : undefined,
          path:
            action === 'rest' && typeof conn.path === 'string'
              ? conn.path.trim().slice(0, 400)
              : action === 'rest'
                ? '/'
                : undefined,
          args:
            conn.args && typeof conn.args === 'object' && !Array.isArray(conn.args)
              ? (conn.args as Record<string, unknown>)
              : undefined,
          body: conn.body,
          reason:
            typeof conn.reason === 'string' && conn.reason.trim()
              ? conn.reason.trim().slice(0, 200)
              : 'Interroger le connecteur configuré.',
          tier,
        };
      }
    }

    const VALID_ACTION_KINDS = new Set<BradActionKind>([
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
    let actionProposal: BradActionProposal | undefined;
    if (parsed.action && typeof parsed.action === 'object') {
      const a = parsed.action as Record<string, unknown>;
      const kind = typeof a.kind === 'string' ? (a.kind.trim() as BradActionKind) : null;
      if (kind && VALID_ACTION_KINDS.has(kind)) {
        const params =
          a.params && typeof a.params === 'object' && !Array.isArray(a.params)
            ? (a.params as Record<string, unknown>)
            : {};
        actionProposal = {
          kind,
          params,
          reason:
            typeof a.reason === 'string' && a.reason.trim()
              ? a.reason.trim().slice(0, 220)
              : `Exécuter l’action ${kind}.`,
          tier: classifyBradActionTier(kind),
        };
      }
    }

    let batch: BradBatchToolItem[] | undefined;
    if (Array.isArray(parsed.batch) && parsed.batch.length > 0) {
      const parsedBatch: BradBatchToolItem[] = [];
      for (const rawItem of parsed.batch.slice(0, 4)) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
        const item = rawItem as Record<string, unknown>;
        const rawType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
        const inferredType =
          rawType ||
          (typeof item.kind === 'string'
            ? 'action'
            : typeof item.cmd === 'string' || typeof item.command === 'string'
              ? 'command'
              : typeof item.connectorId === 'string'
                ? 'connector'
                : '');

        if (inferredType === 'action') {
          const kind = typeof item.kind === 'string' ? (item.kind.trim() as BradActionKind) : null;
          if (kind && VALID_ACTION_KINDS.has(kind)) {
            const params =
              item.params && typeof item.params === 'object' && !Array.isArray(item.params)
                ? (item.params as Record<string, unknown>)
                : {};
            parsedBatch.push({
              type: 'action',
              proposal: {
                kind,
                params,
                reason:
                  typeof item.reason === 'string' && item.reason.trim()
                    ? item.reason.trim().slice(0, 220)
                    : `Exécuter l’action ${kind}.`,
                tier: classifyBradActionTier(kind),
              },
            });
          }
        } else if (inferredType === 'command') {
          const rawCmd =
            typeof item.cmd === 'string'
              ? item.cmd
              : typeof item.command === 'string'
                ? item.command
                : '';
          if (rawCmd.trim().length > 0) {
            const cls = classifyCommand(rawCmd);
            if (cls.tier !== 'blocked') {
              parsedBatch.push({
                type: 'command',
                proposal: {
                  command: rawCmd.trim().slice(0, 600),
                  cwd:
                    typeof item.cwd === 'string' && item.cwd.trim()
                      ? item.cwd.trim().slice(0, 500)
                      : undefined,
                  reason:
                    typeof item.reason === 'string' && item.reason.trim()
                      ? item.reason.trim().slice(0, 200)
                      : cls.reason,
                  tier: cls.tier,
                },
              });
            }
          }
        } else if (inferredType === 'connector') {
          const connectorId =
            typeof item.connectorId === 'string'
              ? item.connectorId.trim().slice(0, 120)
              : typeof item.id === 'string'
                ? item.id.trim().slice(0, 120)
                : '';
          if (connectorId) {
            const rawAct = item.action;
            const action: ConnectorCallProposal['action'] =
              rawAct === 'mcp_tool' || rawAct === 'mcp_list_tools' || rawAct === 'rest'
                ? rawAct
                : typeof item.toolName === 'string' && item.toolName.trim()
                  ? 'mcp_tool'
                  : 'rest';
            const methodRaw =
              typeof item.method === 'string' ? item.method.toUpperCase() : 'GET';
            const method = (['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(methodRaw)
              ? methodRaw
              : 'GET') as ConnectorCallProposal['method'];
            const toolName =
              typeof item.toolName === 'string' && item.toolName.trim()
                ? item.toolName.trim().slice(0, 120)
                : undefined;
            const tier: 'tier0_readonly' | 'tier2_sensitive' =
              action === 'mcp_list_tools'
                ? 'tier0_readonly'
                : action === 'mcp_tool'
                  ? classifyMcpToolTier(toolName ?? '')
                  : method === 'GET' || method === 'HEAD'
                    ? 'tier0_readonly'
                    : 'tier2_sensitive';
            parsedBatch.push({
              type: 'connector',
              proposal: {
                connectorId,
                action,
                toolName,
                method: action === 'rest' ? method : undefined,
                path:
                  action === 'rest' && typeof item.path === 'string'
                    ? item.path.trim().slice(0, 400)
                    : action === 'rest'
                      ? '/'
                      : undefined,
                args:
                  item.args && typeof item.args === 'object' && !Array.isArray(item.args)
                    ? (item.args as Record<string, unknown>)
                    : undefined,
                body: item.body,
                reason:
                  typeof item.reason === 'string' && item.reason.trim()
                    ? item.reason.trim().slice(0, 200)
                    : 'Interroger le connecteur configuré.',
                tier,
              },
            });
          }
        }
      }
      if (parsedBatch.length > 0) {
        batch = parsedBatch;
      }
    }

    return {
      cleanReply,
      nextSteps,
      modelEscalationReason,
      sessionSwitchReason,
      suggestedPin,
      suggestTeam,
      webSearchProposal,
      commandProposal,
      organizeProposal,
      connectorProposal,
      actionProposal,
      batch,
      metaParseStatus,
    };
  } catch {
    bradMetaParseStats.failed += 1;
    return { cleanReply, nextSteps: [], metaParseStatus: 'failed' };
  }
}

export function buildContextSnapshot(input: {
  session: SessionRecord;
  coreIdentityTokens: number;
  skillsTokens: number;
  provider?: ProviderId;
  model?: string;
}): ContextSnapshot {
  const { session, coreIdentityTokens, skillsTokens } = input;
  const compactedUpTo = session.compactedUpToIndex ?? 0;
  const pins = session.pins ?? [];

  const pinsText = pins.map((p) => `[${p.kind}] ${p.text}`).join('\n');
  const pinsAndSummaryTokens =
    estimateTokens(pinsText) + estimateTokens(session.compactedSummary ?? '');

  let historyTokens = 0;
  let activeMessagesCount = 0;
  let excludedCount = 0;
  let compactedCount = 0;

  const messagesMeta: ContextMessageMeta[] = session.messages.map((m, index) => {
    const compacted = index < compactedUpTo;
    const excluded = Boolean(m.excluded);
    const tok = estimateTokens(m.content);
    if (compacted) {
      compactedCount += 1;
    } else if (excluded) {
      excludedCount += 1;
    } else {
      historyTokens += tok;
      activeMessagesCount += 1;
    }
    const cleanPreview = m.content.replace(/\s+/g, ' ').trim();
    return {
      index,
      role: m.role,
      preview: cleanPreview.length > 96 ? `${cleanPreview.slice(0, 96)}…` : cleanPreview,
      estimatedTokens: tok,
      excluded,
      compacted,
      timestamp: m.timestamp,
    };
  });

  const total = coreIdentityTokens + skillsTokens + pinsAndSummaryTokens + historyTokens;
  const modelWindowTokens = getModelContextWindow(input.provider, input.model);
  const usagePct = Math.min(100, Math.round((total / modelWindowTokens) * 100));
  const activeTurns = Math.ceil(activeMessagesCount / 2);

  // Seuils d'attention réelle (plus réalistes que les 90 % trompeurs d'une jauge brute)
  let health: ContextHealthLevel = 'fresh';
  let healthReason = 'Contexte léger et précis — attention optimale.';

  if (total >= 60_000 || usagePct >= 60 || activeTurns >= 18) {
    health = 'saturated';
    healthReason = `Contexte lourd (${activeTurns} tours actifs, ~${Math.round(total / 1000)}k tok) : risque de dilution et coût élevé par message.`;
  } else if (total >= 25_000 || usagePct >= 30 || activeTurns >= 10) {
    health = 'loaded';
    healthReason = `Session bien remplie (${activeTurns} tours actifs) : compacter ou repartir avec Handover améliorera netteté et coût.`;
  }

  return {
    sessionId: session.id,
    mode: session.mode,
    modelWindowTokens,
    estimatedTokens: total,
    usagePct,
    health,
    healthReason,
    activeTurns,
    totalMessages: session.messages.length,
    excludedCount,
    compactedCount,
    hasCompactedSummary: Boolean(session.compactedSummary),
    compactedSummary: session.compactedSummary,
    pins,
    layers: {
      coreIdentity: coreIdentityTokens,
      skills: skillsTokens,
      pinsAndSummary: pinsAndSummaryTokens,
      history: historyTokens,
      total,
    },
    messagesMeta,
  };
}

/**
 * Produit AU PLUS UNE recommandation proactive à haute valeur (zéro spam),
 * dans l'ordre de priorité :
 * 1. Étanchéité PRO/PERSO (signal fort d'un autre mode)
 * 2. Autocritique modèle / Escalade (signal Brad ou friction détectée sur modèle léger)
 * 3. Hygiène de session (dérive de sujet signalée par Brad ou contexte chargé/saturé)
 * 4. Suggestion d'équipe multi-agents
 * 5. Surdimensionnement manuel (Opus forcé sur une question Express)
 */
export function evaluateProactiveCoach(input: {
  session: SessionRecord;
  userMessage: string;
  depth: ResponseDepth;
  routingStrategy: 'auto' | 'manual';
  routingTier: TaskComplexityTier | 'manual';
  usedProvider: ProviderId;
  usedModel: string;
  parsedMeta: ParsedBradMeta;
  contextSnapshot: ContextSnapshot;
  policyGate: PolicyGate;
  providers: Record<ProviderId, LlmProviderAdapter>;
  skipWebSearchProposal?: boolean;
}): CoachAdvice | null {
  const {
    session,
    userMessage,
    depth,
    routingStrategy,
    routingTier,
    usedProvider,
    usedModel,
    parsedMeta,
    contextSnapshot,
    policyGate,
    providers,
    skipWebSearchProposal,
  } = input;

  // 1. Étanchéité PRO <-> PERSO
  if (session.mode === 'perso' && PRO_HINT_PATTERNS.some((re) => re.test(userMessage))) {
    return {
      id: `coach_mode_${Date.now()}`,
      kind: 'new_session_mode',
      title: 'Sujet PRO détecté dans une session PERSO',
      reason:
        'Pour garantir une étanchéité stricte (Claude + Local uniquement, zéro Gemini), ouvre une session PRO dédiée.',
      actionLabel: '🔒 Ouvrir une session PRO',
      payload: { targetMode: 'pro', carryContext: false },
    };
  }
  if (session.mode === 'pro' && PERSO_HINT_PATTERNS.some((re) => re.test(userMessage))) {
    return {
      id: `coach_mode_${Date.now()}`,
      kind: 'new_session_mode',
      title: 'Sujet PERSO détecté dans une session PRO',
      reason:
        'Séparer ce sujet dans une session PERSO propre évite de mélanger les contextes et garde le fil PRO net.',
      actionLabel: '🔒 Ouvrir une session PERSO',
      payload: { targetMode: 'perso', carryContext: false },
    };
  }

  // 1a-ter. Approbation action Cockpit / Édition fichier (Tier 2 Glass-Box avec aperçu diff)
  if (
    parsedMeta.actionProposal &&
    parsedMeta.actionProposal.tier === 'tier2_approval'
  ) {
    const ap = parsedMeta.actionProposal;
    const desc = describeActionForUser(ap);
    return {
      id: `coach_act_${Date.now()}`,
      kind: 'action_approval',
      title: desc.title,
      reason: ap.reason,
      actionLabel:
        ap.kind === 'file_edit' || ap.kind === 'file_write'
          ? '✓ Appliquer la modification'
          : '✓ Valider & Exécuter',
      payload: {
        kind: ap.kind,
        params: ap.params,
        preview: desc.preview,
        originalQuestion: userMessage,
      },
    };
  }

  // 1a-bis. Approbation appel Connecteur MCP/API (Tier 2 / écriture)
  if (
    parsedMeta.connectorProposal &&
    parsedMeta.connectorProposal.tier !== 'tier0_readonly'
  ) {
    const cp = parsedMeta.connectorProposal;
    const actionSummary =
      cp.action === 'mcp_tool'
        ? `MCP tool "${cp.toolName ?? '?'}"`
        : `${cp.method ?? 'POST'} ${cp.path ?? '/'}`;
    return {
      id: `coach_conn_${Date.now()}`,
      kind: 'connector_approval',
      title: `🔌 Autoriser l’appel Connecteur (${actionSummary}) ?`,
      reason: cp.reason,
      actionLabel: '🔌 Autoriser & Exécuter',
      payload: {
        connectorId: cp.connectorId,
        action: cp.action,
        toolName: cp.toolName ?? '',
        method: cp.method ?? 'POST',
        path: cp.path ?? '/',
        argsJson: JSON.stringify(cp.args ?? cp.body ?? {}, null, 2),
        originalQuestion: userMessage,
      },
    };
  }

  // 1a. Approbation commande terminal (Tier 1 / Tier 2) si proposée par Brad
  if (parsedMeta.commandProposal && parsedMeta.commandProposal.tier !== 'tier0_readonly') {
    const cp = parsedMeta.commandProposal;
    const tierLbl = cp.tier === 'tier2_sensitive' ? 'Tier 2 · Sensible' : 'Tier 1 · Local';
    return {
      id: `coach_cmd_${Date.now()}`,
      kind: 'command_approval',
      title: `💻 Exécuter une commande terminal ? (${tierLbl})`,
      reason: cp.reason,
      actionLabel: '▶ Autoriser & Exécuter',
      payload: {
        command: cp.command,
        cwd: cp.cwd ?? '',
        tier: cp.tier,
        originalQuestion: userMessage,
      },
    };
  }

  // 1b. Demande d'autorisation Recherche Web (si Brad la propose OU si l'utilisateur demande explicitement une vérif web)
  if (!skipWebSearchProposal) {
    const proposed =
      parsedMeta.webSearchProposal ??
      (WEB_SEARCH_INTENT_PATTERNS.some((re) => re.test(userMessage)) &&
      !/https?:\/\//i.test(userMessage)
        ? {
            query: userMessage.replace(/\s+/g, ' ').trim().slice(0, 140),
            reason:
              'Vérification Web demandée — édite la requête ci-dessous avant d’autoriser la sortie Internet.',
          }
        : undefined);

    if (proposed) {
      return {
        id: `coach_web_${Date.now()}`,
        kind: 'web_search_approval',
        title: '🌐 Autoriser une recherche Web ?',
        reason:
          session.mode === 'pro'
            ? `${proposed.reason} (Mode PRO : vérifie qu’aucun nom client ou secret n’apparaît dans la requête.)`
            : proposed.reason,
        actionLabel: '🌐 Autoriser & Chercher',
        secondaryActionLabel: 'Chercher + lire 2 sources',
        payload: {
          query: proposed.query,
          originalQuestion: userMessage,
        },
      };
    }
  }

  // 2. Autocritique modèle (signal Brad OU friction objective sur modèle léger)
  const modelLower = usedModel.toLowerCase();
  const isLightModel =
    modelLower.includes('haiku') ||
    modelLower.includes('flash') ||
    usedProvider === 'ollama';

  const recentUserMsgs = session.messages
    .filter((m) => m.role === 'user' && !m.excluded)
    .slice(-2)
    .map((m) => m.content);
  const frictionDetected =
    FRICTION_PATTERNS.some((re) => re.test(userMessage)) ||
    recentUserMsgs.filter((t) => FRICTION_PATTERNS.some((re) => re.test(t))).length >= 2;

  const shouldConsiderUpgrade =
    Boolean(parsedMeta.modelEscalationReason) ||
    (isLightModel && (frictionDetected || depth === 'deep' || userMessage.length >= 450));

  if (shouldConsiderUpgrade) {
    const upgrade = findEscalationTarget(
      session.mode,
      usedProvider,
      usedModel,
      policyGate,
      providers,
    );
    if (upgrade) {
      const reason =
        parsedMeta.modelEscalationReason ??
        (frictionDetected
          ? `Friction détectée sur ${usedModel} : passer sur ${upgrade.label} poussera nettement le raisonnement.`
          : `Ce sujet mérite plus de profondeur que ${usedModel} : je te conseille ${upgrade.label}.`);

      return {
        id: `coach_up_${Date.now()}`,
        kind: 'escalate_model',
        title: `Autocritique modèle : passer sur ${upgrade.label}`,
        reason,
        actionLabel: `🚀 Relancer ce tour en ${upgrade.shortName}`,
        secondaryActionLabel: `Utiliser ${upgrade.shortName} ensuite`,
        payload: {
          target: upgrade.target,
          label: upgrade.label,
        },
      };
    }
  }

  // 3. Hygiène de session : changement de sujet signalé par Brad ou contexte chargé/saturé
  if (parsedMeta.sessionSwitchReason) {
    return {
      id: `coach_switch_${Date.now()}`,
      kind: 'new_session_handover',
      title: 'Nouveau sujet détecté : repartir propre ?',
      reason: parsedMeta.sessionSwitchReason,
      actionLabel: '✨ Nouvelle session vierge',
      secondaryActionLabel: 'Avec Handover (Pins)',
      payload: { targetMode: session.mode, defaultCarry: false },
    };
  }

  if (contextSnapshot.health === 'saturated' || contextSnapshot.health === 'loaded') {
    const isSaturated = contextSnapshot.health === 'saturated';
    return {
      id: `coach_ctx_${Date.now()}`,
      kind: isSaturated ? 'new_session_handover' : 'compact_context',
      title: isSaturated
        ? 'Contexte saturé — nouvelle session recommandée'
        : 'Session chargée — optimiser le contexte',
      reason: contextSnapshot.healthReason,
      actionLabel: '✨ Nouvelle session + Handover',
      secondaryActionLabel: '🗜 Compacter ici',
      payload: { targetMode: session.mode, defaultCarry: true },
    };
  }

  // 4. Suggestion d'équipe multi-agents (uniquement si Brad l'a explicitement jugé utile)
  if (parsedMeta.suggestTeam) {
    return {
      id: `coach_team_${Date.now()}`,
      kind: 'use_team',
      title: 'Sujet multi-angles : mobiliser l’équipe ?',
      reason: parsedMeta.suggestTeam.reason,
      actionLabel: `⚡ Lancer Team (${parsedMeta.suggestTeam.archetypes.join(' + ')})`,
      payload: {
        archetypes: parsedMeta.suggestTeam.archetypes,
        task: userMessage,
      },
    };
  }

  // 4b. Proposition d'organisation de dossier par Brad (validation 1-clic)
  if (parsedMeta.organizeProposal) {
    const org = parsedMeta.organizeProposal;
    const labelPath = org.parentFolderName
      ? `${org.parentFolderName} / ${org.folderName}`
      : org.folderName;
    return {
      id: `coach_org_${Date.now()}`,
      kind: 'organize_folder',
      title: `📁 Ranger cette session dans « ${labelPath} » ?`,
      reason: org.reason,
      actionLabel: `📁 Valider & Ranger`,
      payload: {
        folderName: org.folderName,
        parentFolderName: org.parentFolderName ?? '',
        brief: org.brief ?? '',
      },
    };
  }

  // 5. Surdimensionnement manuel (Opus forcé sur une demande Express/courte)
  if (
    routingStrategy === 'manual' &&
    modelLower.includes('opus') &&
    (depth === 'express' || (userMessage.length <= 100 && routingTier === 'manual'))
  ) {
    return {
      id: `coach_down_${Date.now()}`,
      kind: 'downgrade_model',
      title: 'Opus est surdimensionné pour ce type d’échange',
      reason:
        'Repasser en ✦ Auto économisera tes tokens sur les questions rapides tout en gardant Opus pour les vrais sujets complexes.',
      actionLabel: '✦ Repasser en Auto',
      payload: { modelId: 'auto' },
    };
  }

  return null;
}

/**
 * Résumé de secours déterministe (0 appel LLM) si aucun moteur n'est joignable
 * lors d'un compactage ou d'un Handover.
 */
export function buildDeterministicSummary(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  maxLines = 6,
): string {
  const recent = messages.slice(-maxLines);
  const bullets = recent.map((m) => {
    const prefix = m.role === 'user' ? 'Demande' : 'Brad';
    const oneLine = m.content.replace(/\s+/g, ' ').trim().slice(0, 150);
    return `- **${prefix}** : ${oneLine}${m.content.length > 150 ? '…' : ''}`;
  });
  return bullets.join('\n');
}
