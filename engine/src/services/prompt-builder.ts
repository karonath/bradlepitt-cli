import path from 'node:path';
import { AidlcStore } from '../aidlc-store.js';
import { CustomAgentStore } from '../agent-store.js';
import { BrainLoader, LoadedBrain } from '../brain-loader.js';
import { ConnectorManager } from '../connector-manager.js';
import {
  estimateTokens,
  getBradMetaInstruction,
  getDepthInstruction,
} from '../context-coach.js';
import { DlpShield } from '../dlp-shield.js';
import { MemoryStore } from '../memory-store.js';
import { ModelHealthRegistry } from '../model-health.js';
import { PolicyGate } from '../policy-gate.js';
import { listSelectableModels } from '../smart-router.js';
import { TeamDispatcher } from '../team-dispatcher.js';
import { formatCalibrationPromptBlock } from '../user-config.js';
import {
  ContextPin,
  ExecutionPolicy,
  FeatureFlags,
  FolderRecord,
  IdeContextPayload,
  LlmProviderAdapter,
  MemoryRecallHit,
  Mode,
  ProviderId,
  ResponseDepth,
} from '../types.js';

export interface PromptBuilderDeps {
  workspaceRoot: string;
  brain: LoadedBrain;
  brainLoader: BrainLoader;
  vaultPaths: Partial<Record<Mode, string>>;
  policyGate: PolicyGate;
  providers: Record<ProviderId, LlmProviderAdapter>;
  teamDispatcher: TeamDispatcher;
  agentStore: CustomAgentStore;
  connectors: ConnectorManager;
  dlpShield: DlpShield;
  memoryStore: MemoryStore;
  aidlcStore?: AidlcStore;
  modelHealth?: ModelHealthRegistry;
  featureFlags?: FeatureFlags;
  checkpointSummary?: { hasBaseline: boolean; totalCount: number };
  solutionSummaryLine?: string;
  forgedTools?: Array<{ id: string; name: string; runtime: string; description: string }>;
}

export interface BuildSystemPromptOptions {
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
}

/**
 * Construit le prompt système dans un ordre STRICTEMENT cache-friendly :
 * 1. Noyau d'identité (immuable -> reste en cache préfixe)
 * 2. Mode verrouillé + Capacités réelles du Cockpit
 * 3. Catalogue + corps des Skills activés (quasi-statique)
 * 4. Profil du coffre privé (strictement cloisonné par mode)
 * 5. Degré de traitement + protocole <brad_meta>
 * 6. QUEUE DYNAMIQUE : Dossiers + Pairs + Mémoire + Réunion live + Pins + Résumé
 */
export function buildBradSystemPrompt(
  deps: PromptBuilderDeps,
  mode: Mode,
  crisisMode: boolean,
  activateSkills: string[] = [],
  options: BuildSystemPromptOptions = {},
): {
  systemPrompt: string;
  staticSystemPrompt: string;
  dynamicSystemPrompt: string;
  loadedSkills: string[];
  coreIdentityTokens: number;
  skillsTokens: number;
} {
  const sections: string[] = [deps.brain.identityPrompt];
  if (deps.brain.calibration) {
    sections.push(formatCalibrationPromptBlock(deps.brain.calibration, crisisMode));
  }

  const modePolicy = deps.brain.policy.modes[mode];
  const availableModels = listSelectableModels(mode, deps.policyGate, deps.providers)
    .filter((m) => m.available)
    .map((m) => `${m.provider}/${m.model}`);
  const archetypes = deps.teamDispatcher
    .listArchetypes()
    .map((a) => `${a.id} (${a.displayName})`);
  const savedAgents = deps.agentStore
    .list(mode)
    .map((a) => `${a.id} (${a.displayName} — ${a.role.slice(0, 60)})`);
  const activeConnectors = deps.connectors
    .list(mode)
    .filter((c) => c.enabled && c.effectiveStatus !== 'blocked_by_mode')
    .map((c) => {
      const toolsSuffix =
        Array.isArray(c.cachedTools) && c.cachedTools.length > 0
          ? ` → outils MCP: ${c.cachedTools
            .slice(0, 12)
            .map((t) => {
              const params = t.paramNames?.length ? `(${t.paramNames.join(',')})` : '()';
              const tierTag = t.tier === 'tier0_readonly' ? 'T0' : 'T2';
              return `${t.name}${params}[${tierTag}]`;
            })
            .join(', ')}`
          : '';
      const msGraphHint =
        c.authType === 'oauth2_ms_graph' || (c.baseUrl ?? '').includes('graph.microsoft.com')
          ? ' → Graph v1.0 (Tier0 GET: /v1.0/me, /v1.0/me/messages?$top=10&$select=subject,from,receivedDateTime,bodyPreview, /v1.0/me/calendarView?startDateTime=ISO&endDateTime=ISO, /v1.0/me/drive/recent, /v1.0/me/chats ; Tier2 POST: /v1.0/me/sendMail, /v1.0/me/events)'
          : '';
      const cmdStr = `${c.command ?? ''} ${(c.args ?? []).join(' ')}`;
      const browserHint =
        c.kind === 'mcp_stdio' && /chrome-devtools-mcp/i.test(cmdStr)
          ? ' → Chrome actuel déjà ouvert (Tier0: list_pages → select_page → take_snapshot pour lire directement les onglets Outlook/Teams/SharePoint existants ; Tier2: click/fill)'
          : c.kind === 'mcp_stdio' && /@playwright\/mcp|browser/i.test(cmdStr)
            ? ' → Navigateur connecté (Tier0: browser_tabs/browser_navigate + browser_snapshot pour lire Outlook/Teams/SharePoint/Web ; Tier2: browser_click/browser_type)'
            : '';
      return `${c.name} [id=${c.id}, ${c.kind}, ${c.accessLevel}]${toolsSuffix}${msGraphHint}${browserHint}`;
    });
  const dlpCfg = deps.dlpShield.getConfig();
  const liveHealthLine = deps.modelHealth
    ? deps.modelHealth.formatCompactPromptSummary(deps.providers, mode, deps.policyGate)
    : availableModels.length > 0
      ? availableModels.join(', ')
      : 'aucun détecté';
  const activeFeatNames = deps.featureFlags
    ? Object.entries(deps.featureFlags)
      .filter(([, on]) => Boolean(on))
      .map(([k]) => k)
      .join(', ')
    : 'standard';
  const cpLine = deps.checkpointSummary
    ? `${deps.checkpointSummary.totalCount} checkpoint(s)${deps.checkpointSummary.hasBaseline ? ' dont baseline-v0 immuable' : ''}`
    : 'actifs';

  const modeSection = [
    '## Contexte de session verrouillé & Capacités réelles du Cockpit',
    `- **Mode actif verrouillé :** ${modePolicy.label} (${mode.toUpperCase()})`,
    `- **Règle d'étanchéité :** ${modePolicy.description}`,
    `- **Bouclier Anti-Fuite (DLP local) :** ${dlpCfg.enabled && dlpCfg.mode !== 'off' ? `ACTIF (${dlpCfg.mode === 'block' ? 'blocage avant envoi cloud' : 'masquage automatique secrets/IBAN/CB/termes confidentiels'})` : 'INACTIF'}`,
    `- **Mode Crise (soupape sarcasme) :** ${
      crisisMode
        ? 'ACTIF — zéro sarcasme, pragmatisme chirurgical immédiat.'
        : deps.brain.calibration?.sarcasmLevel === 'none'
          ? 'INACTIF — sarcasme désactivé par calibrage utilisateur (anti-complaisance & auto-challenge verrouillés ON).'
          : deps.brain.calibration?.sarcasmLevel === 'light'
            ? 'INACTIF — ton direct avec ironie légère calibrée (coupée en crise ou sur livrable externe).'
            : 'INACTIF — sarcasme d’ouverture calibré autorisé (coupé automatiquement sur urgence réelle ou livrable externe).'
    }`,
    `- **Architecture Multi-Modèles (locaux + cloud) :** Brad orchestre plusieurs moteurs hétérogènes pour lui et pour ses équipes (jamais mono-modèle). Ne devine JAMAIS si un modèle/provider fonctionne et ne lance JAMAIS \`ollama list\` dans le terminal (Ollama tourne en runtime privé headless hors PATH) : consulte le marqueur \`[Moteur actif pour CE tour]\` ou lance l’action Tier 0 \`system_inspect\` \`{scope:"models", probe:true}\` (0 token facturé).`,
    `- **Équipe d’agents multi-rôles OPÉRATIONNELLE (multi-modèles) :** archétypes de base [${archetypes.join(', ')}]${savedAgents.length > 0 ? ` · agents dédiés sauvegardés (${mode.toUpperCase()}) [${savedAgents.join(', ')}]` : ''}. Tu peux créer et mobiliser une équipe d’agents dédiés from scratch via "team_dispatch" (en précisant optionnellement "preferredTarget":{"provider":"...","model":"..."} par membre selon les modèles vérifiés sains) et/ou les enregistrer durablement via "agent_forge" (strictement isolés ${mode.toUpperCase()}).`,
    `- **Terminal local OPÉRATIONNEL :** tu peux exécuter en autonomie les commandes lecture seule Tier 0 (ls, git status/log/diff, cat, grep, find, node -v…) et proposer des commandes Tier 1/2 soumises à validation utilisateur via "command" dans <brad_meta>.`,
    `- **Omniscience, Auto-pilotage complet & Protection Anti-Casse (${cpLine}) :** tu pilotes TOUTE la solution via "action" dans <brad_meta> : diagnostic temps réel (system_inspect), checkpoints & retour état initial (checkpoint_create/checkpoint_list/checkpoint_rollback/checkpoint_restore_baseline), mémoire (memory_save/memory_search/memory_delete), épingles (pin_add/pin_remove), dossiers (folder_create/folder_update/folder_delete/session_move), hygiène (session_compact/session_capitalize), réglages (set_crisis_mode/set_depth/dlp_add_term/dlp_update/feature_toggle · actifs : ${activeFeatNames}), modèles locaux Ollama headless (ollama_install/ollama_uninstall/ollama_start/ollama_stop/ollama_pull/ollama_delete/ollama_update_runtime/ollama_update_models/ollama_catalog), réunions inline (meeting_start/meeting_stop), forge de compétences (skill_forge), et lecture/édition de fichiers locaux (file_read autonome ; file_edit/file_write dans ${deps.workspaceRoot} avec snapshot automatique pré-vol + validation syntaxe/invariants/TS + auto-rollback immédiat si erreur).`,
    `- **Outils natifs du Cockpit :** Recherche Web sous autorisation utilisateur ("web_search" dans <brad_meta>), lecture de fichiers/PDF/DOCX/PPTX/XLSX/images/URLs, Contexte Vivant (Pins, Compactage, Handover), Mémoire Interne Hybride, Executable Tool-Forge ("tool_forge" Tier 2 pour créer/signer SHA-256 un micro-outil JS/Python testé en sandbox, "tool_run" Tier 0 autonome pour exécuter un outil déjà signé).`,
    ...(deps.forgedTools && deps.forgedTools.length > 0
      ? [
          `- **Micro-outils exécutables signés SHA-256 (${mode.toUpperCase()}, invocables en Tier 0 via "tool_run") :** ${deps.forgedTools.map((t) => `${t.id} [${t.runtime}] (${t.description.slice(0, 70)})`).join(', ')}.`,
        ]
      : []),
    `- **Connecteurs MCP/API actifs autorisés dans ce mode (invocables via "connector" dans <brad_meta>) :** ${activeConnectors.length > 0 ? activeConnectors.join(', ') : 'aucun connecté pour l’instant'}.`,
  ].join('\n');
  sections.push(modeSection);

  const coreIdentityTokens = estimateTokens(`${deps.brain.identityPrompt}\n${modeSection}`);

  let skillsBlockText = '';
  if (deps.brain.skills.length > 0) {
    const catalog = deps.brain.skills
      .map((s) => `- **${s.name}** (${s.tier}) : ${s.description}`)
      .join('\n');
    const catalogSection = `## Catalogue des compétences disponibles (Progressive Disclosure)\n${catalog}`;
    sections.push(catalogSection);
    skillsBlockText += `${catalogSection}\n`;
  }

  const loadedSkills: string[] = [];
  for (const skillName of activateSkills) {
    const extraDirs = [deps.memoryStore.getForgedSkillsDir()];
    if (deps.vaultPaths[mode]) {
      extraDirs.unshift(path.join(deps.vaultPaths[mode]!, 'skills'));
    }
    const doc = deps.brainLoader.loadSkillContent(skillName, extraDirs);
    if (doc) {
      loadedSkills.push(doc.name);
      const skillSection = `## Compétence activée : ${doc.name}\n\n${doc.body}`;
      sections.push(skillSection);
      skillsBlockText += `${skillSection}\n`;
    }
  }

  const vaultProfile = deps.brainLoader.loadVaultProfile(deps.vaultPaths[mode]);
  if (vaultProfile) {
    sections.push(`## Profil privé (${mode.toUpperCase()})\n\n${vaultProfile}`);
  }

  const depth = options.depth ?? 'balanced';
  const executionPolicy = options.executionPolicy ?? 'flow';
  sections.push(getDepthInstruction(depth));
  if (options.includeMetaProtocol !== false) {
    sections.push(getBradMetaInstruction(depth, executionPolicy));
  }

  const dynamicLines: string[] = [];
  // Santé live des moteurs & briques de la solution placée en section dynamique (préserve 100 % du Prompt Caching)
  dynamicLines.push(
    [
      `## Santé live des moteurs & briques de la solution (${mode.toUpperCase()})`,
      `- ${liveHealthLine}`,
      ...(deps.solutionSummaryLine ? [`- **Briques actives :** ${deps.solutionSummaryLine}`] : []),
    ].join('\n'),
  );
  if (options.folderAncestors && options.folderAncestors.length > 0) {
    const pathStr = options.folderAncestors.map((f) => f.name).join(' / ');
    dynamicLines.push(`## Projet hiérarchique actif (📁 ${pathStr})`);
    const effectiveWs = [...options.folderAncestors]
      .reverse()
      .find((f) => f.workspacePath && f.workspacePath.trim().length > 0)?.workspacePath;
    if (effectiveWs) {
      dynamicLines.push(
        `- **Workspace local du projet** : \`${effectiveWs}\` (répertoire par défaut des commandes terminal et lectures/éditions de fichiers dans ce dossier).`,
      );
    }
    for (const anc of options.folderAncestors) {
      if (anc.brief) {
        dynamicLines.push(`- **Brief (${anc.name})** : ${anc.brief}`);
      }
      for (const p of anc.pins) {
        dynamicLines.push(`- [📌 ${anc.name} · ${p.kind.toUpperCase()}] ${p.text}`);
      }
    }
    if (deps.aidlcStore) {
      const aidlcBlock = [...options.folderAncestors]
        .reverse()
        .map((anc) => deps.aidlcStore?.formatPromptContext(anc.id))
        .find(Boolean);
      if (aidlcBlock) {
        dynamicLines.push(aidlcBlock);
      }
    }
  }
  if (options.peerSessionsContext && options.peerSessionsContext.length > 0) {
    dynamicLines.push('## Sessions présentes / liées dans cet espace (contexte graduel)');
    for (const peer of options.peerSessionsContext) {
      const loc = peer.folderName ? ` [${peer.folderName}]` : '';
      dynamicLines.push(`- **${peer.title}**${loc} : ${peer.summary}`);
    }
  }
  if (options.recalledMemories && options.recalledMemories.length > 0) {
    dynamicLines.push('## Mémoire interne rappelée (Index hybride local BM25/Vecteurs)');
    for (const mem of options.recalledMemories) {
      dynamicLines.push(`- **[${mem.category.toUpperCase()}] ${mem.title}** : ${mem.excerpt}`);
    }
  }
  if (options.recalledVaultDocs && options.recalledVaultDocs.length > 0) {
    dynamicLines.push(
      `## 📂 Documents locaux indexés du dossier (SQLite FTS5 ${mode.toUpperCase()} · 0 $)`,
    );
    for (const doc of options.recalledVaultDocs) {
      dynamicLines.push(`- **\`${doc.relPath}\`** : ${doc.excerpt}`);
    }
  }
  if (options.liveMeetingContext && options.liveMeetingContext.transcript) {
    dynamicLines.push(
      `## 🎙️ Réunion EN COURS dans cette fenêtre (« ${options.liveMeetingContext.title} » · ${options.liveMeetingContext.segmentCount} segments en direct)\n${options.liveMeetingContext.transcript}`,
    );
  }
  if (options.ideContext) {
    const ide = options.ideContext;
    const ideLines: string[] = ['## Contexte IDE en direct'];
    if (ide.workspaceRoot) {
      ideLines.push(
        `- **Workspace ouvert** : \`${ide.workspaceRoot}\`${ide.workspaceName ? ` (${ide.workspaceName})` : ''}`,
      );
    }
    if (ide.activeFile || ide.relPath) {
      const fileLabel = ide.relPath || ide.activeFile;
      const meta = [ide.languageId, ide.selectionRange].filter(Boolean).join(', ');
      ideLines.push(`- **Fichier actif** : \`${fileLabel}\`${meta ? ` (${meta})` : ''}`);
    }
    if (ide.selectionPreview && ide.selectionPreview.trim()) {
      ideLines.push(
        `- **Sélection courante** :\n\`\`\`${ide.languageId || ''}\n${ide.selectionPreview.trim()}\n\`\`\``,
      );
    }
    if (Array.isArray(ide.diagnostics) && ide.diagnostics.length > 0) {
      const totalSuffix =
        typeof ide.totalWorkspaceErrors === 'number' && ide.totalWorkspaceErrors > ide.diagnostics.length
          ? ` (${ide.totalWorkspaceErrors} erreurs totales dans le workspace)`
          : '';
      ideLines.push(`- **Diagnostics IDE actifs (${ide.diagnostics.length})**${totalSuffix} :`);
      for (const d of ide.diagnostics) {
        const sev = d.severity === 'error' ? 'ERR' : 'WARN';
        const src = d.source ? `[${d.source}] ` : '';
        ideLines.push(`  - [${sev}] \`${d.file}:${d.line}\` ${src}${d.message}`);
      }
    }
    if (ideLines.length > 1) {
      dynamicLines.push(ideLines.join('\n'));
    }
  }
  if (options.pins && options.pins.length > 0) {
    dynamicLines.push('## Épingles de session (📌 Décisions & contraintes actives)');
    for (const pin of options.pins) {
      dynamicLines.push(`- [${pin.kind.toUpperCase()}] ${pin.text}`);
    }
  }
  if (options.compactedSummary && options.compactedSummary.trim().length > 0) {
    dynamicLines.push(
      `## Mémoire compactée des échanges précédents\n${options.compactedSummary.trim()}`,
    );
  }
  const staticSystemPrompt = sections.join('\n\n---\n\n');
  const dynamicSystemPrompt = dynamicLines.join('\n\n');
  const fullSystemPrompt = dynamicSystemPrompt
    ? `${staticSystemPrompt}\n\n---\n\n${dynamicSystemPrompt}`
    : staticSystemPrompt;

  return {
    systemPrompt: fullSystemPrompt,
    staticSystemPrompt,
    dynamicSystemPrompt,
    loadedSkills,
    coreIdentityTokens,
    skillsTokens: estimateTokens(skillsBlockText),
  };
}
