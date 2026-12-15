import fs from 'node:fs';
import path from 'node:path';
import { CustomAgentStore } from '../agent-store.js';
import { AidlcBoltProof, AidlcPhase, AidlcProject, AidlcStore } from '../aidlc-store.js';
import { AutomationEngine, AutomationTrigger } from '../automation-engine.js';
import {
  applyLocalFileEditSafe,
  classifyBradActionTier,
  readLocalFileSmartAsync,
  resolveSafeFilePath,
} from '../brad-actions.js';
import { CheckpointScope, SystemCheckpointStore } from '../checkpoint-store.js';
import { TeamRunRecord } from '../team-dispatcher.js';
import { DlpShield } from '../dlp-shield.js';
import { FolderStore } from '../folder-store.js';
import { assertPathNotSensitive, expandUserPath } from '../input-resolver.js';
import { ForgeSkillInput, MemoryStore } from '../memory-store.js';
import { NativeAudioSourceMode } from '../native-audio-transcriber.js';
import { OllamaDeleteProof, OllamaManager } from '../ollama-manager.js';
import { PolicyGate } from '../policy-gate.js';
import { ForgedToolRuntime, ToolForgeStore } from '../tool-forge.js';
import { VaultIndexDb } from '../vault-index-db.js';
import {
  AdHocAgentInput,
  AutonomyTier,
  BradActionKind,
  ConnectorScope,
  ContextPin,
  ContextPinKind,
  ContextSnapshot,
  DlpMode,
  ExecutedBradActionSummary,
  FeatureFlags,
  FilesystemZones,
  FolderRecord,
  MeetingRecord,
  MemoryCategory,
  MemoryNote,
  PolicyError,
  ResponseDepth,
  SessionRecord,
  SkillSummary,
} from '../types.js';

export interface ActionExecutorDeps {
  workspaceRoot: string;
  coreSkillsDir: string;
  filesystemZones?: FilesystemZones;
  sessions: Map<string, SessionRecord>;
  policyGate: PolicyGate;
  folderStore: FolderStore;
  memoryStore: MemoryStore;
  agentStore: CustomAgentStore;
  dlpShield: DlpShield;
  ollamaManager: OllamaManager;
  deleteOllamaModelVerified?: (model: string) => Promise<OllamaDeleteProof>;
  checkpointStore?: SystemCheckpointStore;
  toolForge?: ToolForgeStore;
  automationEngine?: AutomationEngine;
  aidlcStore?: AidlcStore;
  vaultIndexDb?: VaultIndexDb;
  verifyAidlcBolt?: (
    folderId: string,
    boltId: string,
    overrideCommand?: string,
    approved?: boolean,
  ) => Promise<{ project: AidlcProject; proof: AidlcBoltProof }>;
  inspectSystem?: (
    mode: SessionRecord['mode'],
    options: { scope?: string; probe?: boolean },
  ) => Promise<Record<string, unknown>>;
  reloadRuntimeAfterRollback?: () => void;
  setRoutingPolicy?: (profile: 'opus_first' | 'balanced' | 'local_first', mode: SessionRecord['mode']) => string;
  onInfrastructureChanged?: (reason: string) => Promise<void>;
  persistSessions: () => void;
  reloadBrainAndSkills: () => void;
  assertFeatureEnabled: (feature: keyof FeatureFlags, label: string) => void;
  updateFeatureFlags: (patch: Partial<FeatureFlags>) => FeatureFlags;
  setCrisisMode: (enabled: boolean) => boolean;
  addPin: (sessionId: string, text: string, kind: ContextPinKind) => { pin: ContextPin; context: ContextSnapshot };
  removePin: (sessionId: string, pinId: string) => { deleted: boolean; context: ContextSnapshot };
  deleteFolderCascade: (folderId: string) => {
    deleted: boolean;
    removedFolderIds: string[];
    removedSessionIds: string[];
    removedMemories: number;
  };
  assignSessionToFolder: (sessionId: string, folderId: string | null) => SessionRecord;
  organizeSessionInFolder: (
    sessionId: string,
    options: { folderName: string; parentFolderName?: string; brief?: string },
  ) => { session: SessionRecord; folder: FolderRecord; createdFolder: boolean };
  compactSession: (sessionId: string) => Promise<{ savedPct: number; compactedMessages: number }>;
  capitalizeSession: (
    sessionId: string,
    options: { promoteToFolder?: boolean },
  ) => Promise<{ note: MemoryNote }>;
  forgeSkill: (input: ForgeSkillInput) => { name: string; filePath: string; skills: SkillSummary[] };
  startInlineSessionMeeting: (
    sessionId: string,
    options: { title?: string; consentConfirmed: boolean; sourceMode?: NativeAudioSourceMode },
  ) => { meeting: MeetingRecord; nativeCapture: { started: boolean; error?: string } };
  stopInlineSessionMeeting: (
    sessionId: string,
    options: { capitalizeToMemory?: boolean },
  ) => Promise<{ meeting: MeetingRecord | null; note?: MemoryNote }>;
  dispatchTeamFromAction: (
    sessionId: string,
    options: {
      task: string;
      archetypeIds?: string[];
      customAgents?: AdHocAgentInput[];
      saveAgents?: boolean;
      skipConsolidation?: boolean;
      skipSessionAppend?: boolean;
      signal?: AbortSignal;
    },
  ) => Promise<TeamRunRecord>;
}

export interface ActionExecutionResult {
  summary: ExecutedBradActionSummary;
  needsFollowUp?: boolean;
  followUpBlock?: string;
  data?: unknown;
}

/**
 * Exécuteur unifié de toutes les actions autonomes (Tier 0) et validées (Tier 2)
 * pilotables directement par Brad en langage naturel.
 */
export async function executeBradActionWithDeps(
  deps: ActionExecutorDeps,
  sessionId: string,
  input: {
    kind: BradActionKind;
    params: Record<string, unknown>;
    approved: boolean;
    autonomous: boolean;
    signal?: AbortSignal;
  },
): Promise<ActionExecutionResult> {
  const session = deps.sessions.get(sessionId);
  if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);

  const tier = classifyBradActionTier(input.kind);
  if (tier === 'tier2_approval' && !input.approved) {
    throw new PolicyError(
      'POLICY_TIER2_APPROVAL_REQUIRED',
      `Validation explicite requise avant d'exécuter l'action "${input.kind}".`,
      { kind: input.kind },
    );
  }

  const p = input.params ?? {};

  switch (input.kind) {
    case 'memory_save': {
      const title = String(p.title ?? '').trim();
      const content = String(p.content ?? '').trim();
      if (!title || !content) throw new Error('memory_save requiert title et content.');
      const category = (
        ['decision', 'architecture', 'rex', 'process', 'fact', 'solution'].includes(String(p.category))
          ? String(p.category)
          : 'decision'
      ) as MemoryCategory;
      const tags = Array.isArray(p.tags)
        ? p.tags.map(String)
        : typeof p.tags === 'string'
          ? p.tags.split(',').map((t) => t.trim()).filter(Boolean)
          : [];
      const note = deps.memoryStore.create({
        mode: session.mode,
        title,
        category,
        tags,
        content,
        sourceSessionId: session.id,
        folderId: session.folderId ?? undefined,
      });
      return {
        summary: {
          kind: input.kind,
          label: `Mémoire enregistrée : ${note.title}`,
          ok: true,
          detail: `Fiche [${note.category}] vectorisée en local (${session.mode.toUpperCase()})`,
          autonomous: input.autonomous,
        },
        data: note,
      };
    }

    case 'memory_search': {
      const query = String(p.query ?? '').trim();
      const hits = await deps.memoryStore.searchRelevantHybrid(session.mode, query, {
        limit: 6,
        minScore: 0.1,
      });
      const formatted =
        hits.length > 0
          ? hits
            .map(
              (h) =>
                `- **[${h.category.toUpperCase()}] ${h.title}** (id=${h.id}, score=${h.score.toFixed(2)}) : ${h.excerpt}`,
            )
            .join('\n')
          : 'Aucune fiche correspondante trouvée dans la Mémoire Hybride.';
      return {
        summary: {
          kind: input.kind,
          label: `Recherche Mémoire : « ${query.slice(0, 32)} »`,
          ok: true,
          detail: `${hits.length} fiche(s) trouvée(s)`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `Résultats réels de ta recherche Mémoire Hybride (${session.mode.toUpperCase()}) pour « ${query} » :`,
          formatted,
          '',
          'Réponds maintenant à l’utilisateur en t’appuyant sur ces fiches réelles (ne relance pas memory_search).',
        ].join('\n'),
        data: hits,
      };
    }

    case 'memory_delete': {
      const noteId = String(p.noteId ?? '').trim();
      if (!noteId) throw new Error('memory_delete requiert noteId.');
      const deleted = deps.memoryStore.remove(session.mode, noteId);
      return {
        summary: {
          kind: input.kind,
          label: `Suppression fiche mémoire ${noteId}`,
          ok: deleted,
          detail: deleted ? 'Fiche et vecteur purgés.' : 'Fiche introuvable.',
          autonomous: input.autonomous,
        },
        data: { deleted },
      };
    }

    case 'pin_add': {
      const text = String(p.text ?? '').trim();
      const kind = (
        ['decision', 'constraint', 'fact', 'goal'].includes(String(p.kind))
          ? String(p.kind)
          : 'decision'
      ) as ContextPinKind;
      if (!text) throw new Error('pin_add requiert text.');
      if (p.target === 'folder' && session.folderId) {
        const updated = deps.folderStore.addPin(session.folderId, text, kind);
        return {
          summary: {
            kind: input.kind,
            label: `Épingle dossier ajoutée`,
            ok: true,
            detail: `[${kind}] ${text} → dossier « ${updated.name} »`,
            autonomous: input.autonomous,
          },
          data: updated,
        };
      }
      const added = deps.addPin(session.id, text, kind);
      return {
        summary: {
          kind: input.kind,
          label: `Épingle session ajoutée`,
          ok: true,
          detail: `[${kind}] ${added.pin.text}`,
          autonomous: input.autonomous,
        },
        data: added.pin,
      };
    }

    case 'pin_remove': {
      const pinId = String(p.pinId ?? '').trim();
      if (!pinId) throw new Error('pin_remove requiert pinId.');
      const removed = deps.removePin(session.id, pinId);
      return {
        summary: {
          kind: input.kind,
          label: `Épingle retirée`,
          ok: removed.deleted,
          detail: removed.deleted ? `Pin ${pinId} retiré.` : 'Pin introuvable.',
          autonomous: input.autonomous,
        },
        data: removed,
      };
    }

    case 'folder_create': {
      const name = String(p.name ?? p.folderName ?? '').trim();
      if (!name) throw new Error('folder_create requiert name.');
      let parentId: string | null =
        typeof p.parentId === 'string' && p.parentId.trim() ? p.parentId.trim() : null;
      if (!parentId && typeof p.parentFolderName === 'string' && p.parentFolderName.trim()) {
        const parent = deps.folderStore
          .list(session.mode)
          .find((f) => f.name.toLowerCase() === String(p.parentFolderName).trim().toLowerCase());
        parentId = parent?.id ?? null;
      }
      let safeWs: string | undefined;
      if (typeof p.workspacePath === 'string' && p.workspacePath.trim()) {
        const resolvedWs = expandUserPath(p.workspacePath);
        assertPathNotSensitive(resolvedWs);
        if (deps.filesystemZones) {
          deps.policyGate.assertFileAccessAllowed(session.mode, 'read', resolvedWs, deps.filesystemZones);
        }
        safeWs = resolvedWs;
      }
      const folder = deps.folderStore.create({
        name,
        mode: session.mode,
        parentId,
        brief: typeof p.brief === 'string' ? p.brief : '',
        workspacePath: safeWs,
      });
      return {
        summary: {
          kind: input.kind,
          label: `Dossier créé : ${folder.name}`,
          ok: true,
          detail: `Dossier ${session.mode.toUpperCase()} prêt (id=${folder.id})`,
          autonomous: input.autonomous,
        },
        data: folder,
      };
    }

    case 'folder_update': {
      const folderId =
        (typeof p.folderId === 'string' && p.folderId.trim()) || session.folderId || '';
      const folder = folderId ? deps.folderStore.get(folderId) : undefined;
      if (!folder) throw new Error('folder_update : dossier introuvable.');
      if (folder.mode !== session.mode) {
        throw new PolicyError(
          'POLICY_DENIED_SCOPE',
          `Isolation stricte : impossible de modifier un dossier ${folder.mode.toUpperCase()} depuis ${session.mode.toUpperCase()}.`,
        );
      }
      let safeWsPatch: string | undefined;
      const hasWsPatch = typeof p.workspacePath === 'string';
      if (hasWsPatch && String(p.workspacePath).trim()) {
        const resolvedWs = expandUserPath(String(p.workspacePath));
        assertPathNotSensitive(resolvedWs);
        if (deps.filesystemZones) {
          deps.policyGate.assertFileAccessAllowed(session.mode, 'read', resolvedWs, deps.filesystemZones);
        }
        safeWsPatch = resolvedWs;
      } else if (hasWsPatch) {
        safeWsPatch = '';
      }
      const updated = deps.folderStore.update(folder.id, {
        ...(typeof p.name === 'string' && p.name.trim() ? { name: p.name.trim() } : {}),
        ...(typeof p.brief === 'string' ? { brief: p.brief } : {}),
        ...(hasWsPatch ? { workspacePath: safeWsPatch } : {}),
      });
      return {
        summary: {
          kind: input.kind,
          label: `Dossier mis à jour : ${updated.name}`,
          ok: true,
          detail: updated.brief ? `Brief : ${updated.brief.slice(0, 120)}` : 'Nom mis à jour.',
          autonomous: input.autonomous,
        },
        data: updated,
      };
    }

    case 'folder_delete': {
      const rawId = typeof p.folderId === 'string' ? p.folderId.trim() : '';
      const rawName = typeof p.folderName === 'string' ? p.folderName.trim() : '';
      const target =
        (rawId ? deps.folderStore.get(rawId) : undefined) ??
        (rawName
          ? deps.folderStore
            .list(session.mode)
            .find((f) => f.name.toLowerCase() === rawName.toLowerCase())
          : undefined);
      if (!target) throw new Error('folder_delete : dossier introuvable.');
      if (target.mode !== session.mode) {
        throw new PolicyError('POLICY_DENIED_SCOPE', 'Suppression inter-mode interdite.');
      }
      const res = deps.deleteFolderCascade(target.id);
      return {
        summary: {
          kind: input.kind,
          label: `Dossier « ${target.name} » supprimé en cascade`,
          ok: true,
          detail: `${res.removedFolderIds.length} dossier(s), ${res.removedSessionIds.length} session(s), ${res.removedMemories} fiche(s) purgée(s).`,
          autonomous: input.autonomous,
        },
        data: res,
      };
    }

    case 'session_move': {
      const folderName = String(p.folderName ?? p.name ?? '').trim();
      if (p.folderId === null || p.toRoot === true) {
        deps.assignSessionToFolder(session.id, null);
        return {
          summary: {
            kind: input.kind,
            label: 'Session sortie du dossier',
            ok: true,
            detail: 'Session remise dans Sessions libres.',
            autonomous: input.autonomous,
          },
        };
      }
      if (typeof p.folderId === 'string' && p.folderId.trim()) {
        deps.assignSessionToFolder(session.id, p.folderId.trim());
        const f = deps.folderStore.get(p.folderId.trim());
        return {
          summary: {
            kind: input.kind,
            label: `Session rangée dans « ${f?.name ?? p.folderId} »`,
            ok: true,
            detail: 'Contexte hiérarchique actif.',
            autonomous: input.autonomous,
          },
        };
      }
      if (!folderName) throw new Error('session_move requiert folderName ou folderId.');
      const org = deps.organizeSessionInFolder(session.id, {
        folderName,
        parentFolderName:
          typeof p.parentFolderName === 'string' ? p.parentFolderName : undefined,
        brief: typeof p.brief === 'string' ? p.brief : undefined,
      });
      return {
        summary: {
          kind: input.kind,
          label: `Session rangée dans « ${org.folder.name} »`,
          ok: true,
          detail: org.createdFolder ? 'Dossier créé et session déplacée.' : 'Session déplacée.',
          autonomous: input.autonomous,
        },
        data: org.folder,
      };
    }

    case 'session_compact': {
      const res = await deps.compactSession(session.id);
      return {
        summary: {
          kind: input.kind,
          label: `Session compactée (-${res.savedPct}%)`,
          ok: true,
          detail: `${res.compactedMessages} message(s) condensé(s), Pins préservés.`,
          autonomous: input.autonomous,
        },
        data: res,
      };
    }

    case 'session_capitalize': {
      const res = await deps.capitalizeSession(session.id, {
        promoteToFolder: Boolean(p.promoteToFolder ?? p.promoteDecisionPin),
      });
      return {
        summary: {
          kind: input.kind,
          label: `Session capitalisée en Mémoire`,
          ok: true,
          detail: `Fiche « ${res.note.title} » enregistrée et vectorisée.`,
          autonomous: input.autonomous,
        },
        data: res,
      };
    }

    case 'set_crisis_mode': {
      const enabled = Boolean(p.enabled);
      deps.setCrisisMode(enabled);
      session.crisisMode = enabled;
      deps.persistSessions();
      return {
        summary: {
          kind: input.kind,
          label: enabled ? 'Mode Crise activé' : 'Sarcasme calibré réactivé',
          ok: true,
          detail: enabled ? 'Zéro sarcasme, exécution directe.' : 'Ton normal restauré.',
          autonomous: input.autonomous,
        },
      };
    }

    case 'set_depth': {
      const d =
        p.depth === 'express' || p.depth === 'balanced' || p.depth === 'deep'
          ? (p.depth as ResponseDepth)
          : 'balanced';
      session.defaultDepth = d;
      deps.persistSessions();
      return {
        summary: {
          kind: input.kind,
          label: `Degré défini : ${d}`,
          ok: true,
          detail: `Prochains échanges réglés en mode ${d}.`,
          autonomous: input.autonomous,
        },
      };
    }

    case 'set_routing_policy': {
      const raw = String(p.profile ?? p.policy ?? 'balanced').toLowerCase();
      const profile: 'opus_first' | 'balanced' | 'local_first' =
        raw === 'opus_first' || raw === 'local_first' ? raw : 'balanced';
      const detail =
        deps.setRoutingPolicy?.(profile, session.mode) ?? `Stratégie réglée sur ${profile}.`;
      return {
        summary: {
          kind: input.kind,
          label: `Routage multi-modèles : ${profile}`,
          ok: true,
          detail,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: `Stratégie de routage multi-modèles mise à jour : **${profile}** (${detail}).`,
        data: { profile, detail },
      };
    }

    case 'dlp_add_term': {
      const incoming = Array.isArray(p.terms)
        ? p.terms.map(String)
        : typeof p.term === 'string'
          ? [p.term]
          : [];
      const current = deps.dlpShield.getConfig();
      const merged = Array.from(new Set([...current.customTerms, ...incoming]));
      const updated = deps.dlpShield.updateConfig({ customTerms: merged });
      return {
        summary: {
          kind: input.kind,
          label: `Bouclier DLP enrichi`,
          ok: true,
          detail: `${updated.customTerms.length} terme(s) confidentiel(s) protégé(s) localement.`,
          autonomous: input.autonomous,
        },
        data: updated,
      };
    }

    case 'dlp_update': {
      const updated = deps.dlpShield.updateConfig({
        ...(typeof p.enabled === 'boolean' ? { enabled: p.enabled } : {}),
        ...(p.mode === 'redact' || p.mode === 'block' || p.mode === 'off'
          ? { mode: p.mode as DlpMode }
          : {}),
        ...(Array.isArray(p.customTerms) ? { customTerms: p.customTerms.map(String) } : {}),
      });
      return {
        summary: {
          kind: input.kind,
          label: `Configuration DLP mise à jour (${updated.mode})`,
          ok: true,
          detail: updated.enabled ? `Bouclier actif (${updated.mode})` : 'Bouclier désactivé',
          autonomous: input.autonomous,
        },
        data: updated,
      };
    }

    case 'skill_forge': {
      const name = String(p.name ?? '').trim();
      const description = String(p.description ?? '').trim();
      const body = String(p.body ?? '').trim();
      if (!name || !description || !body) {
        throw new Error('skill_forge requiert name, description et body.');
      }
      const scope = (
        p.scope === 'pro' || p.scope === 'perso' ? p.scope : 'common'
      ) as ConnectorScope;
      const tierVal = (
        p.tier === 'tier0_autonomous' || p.tier === 'tier2_strict_approval'
          ? p.tier
          : 'tier1_batch_approval'
      ) as AutonomyTier;
      const forged = deps.forgeSkill({ name, description, scope, tier: tierVal, body });
      return {
        summary: {
          kind: input.kind,
          label: `Skill forgé à chaud : ${forged.name}`,
          ok: true,
          detail: `Écrit dans ${forged.filePath} et disponible immédiatement.`,
          autonomous: input.autonomous,
        },
        data: forged,
      };
    }

    case 'file_read': {
      deps.assertFeatureEnabled('fileEditing', 'Lecture & Édition de fichiers');
      const filePath = String(p.path ?? '').trim();
      if (!filePath) throw new Error('file_read requiert path.');
      const effectiveRoot =
        deps.folderStore.getEffectiveWorkspacePath(session.folderId) ?? deps.workspaceRoot;
      const res = await readLocalFileSmartAsync({
        filePath,
        workspaceRoot: effectiveRoot,
        mode: session.mode,
        policyGate: deps.policyGate,
        zones: deps.filesystemZones,
        requireAuthorizedRoot: input.autonomous && !input.approved,
      });
      return {
        summary: {
          kind: input.kind,
          label: `Fichier lu : ${path.basename(res.resolvedPath)}`,
          ok: true,
          detail: `${res.resolvedPath} (${res.totalChars} car.${res.truncated ? ', tronqué' : ''})`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `Contenu réel du fichier \`${res.resolvedPath}\` (${res.totalChars} car.${res.truncated ? ', tronqué' : ''}) :`,
          `\`\`\`\n${res.content}\n\`\`\``,
          '',
          'Réponds maintenant à l’utilisateur ou propose un "file_edit" / "file_write" précis basé sur ce contenu réel (ne relance pas file_read sur le même fichier).',
        ].join('\n'),
        data: { resolvedPath: res.resolvedPath, totalChars: res.totalChars },
      };
    }

    case 'file_edit':
    case 'file_write': {
      deps.assertFeatureEnabled('fileEditing', 'Lecture & Édition de fichiers');
      const filePath = String(p.path ?? '').trim();
      if (!filePath) throw new Error(`${input.kind} requiert path.`);
      const effectiveRoot =
        deps.folderStore.getEffectiveWorkspacePath(session.folderId) ?? deps.workspaceRoot;

      // Auto-snapshot pré-vol avant toute écriture pour garantir un rollback immédiat
      let preCheckpointId: string | undefined;
      if (deps.checkpointStore && input.approved) {
        const targetAbs = resolveSafeFilePath(
          filePath,
          effectiveRoot,
          session.mode,
          'write',
          deps.policyGate,
          deps.filesystemZones,
        );
        const cp = deps.checkpointStore.createFilesCheckpoint({
          absPaths: [targetAbs],
          label: `Avant ${input.kind} sur ${path.basename(targetAbs)}`,
          trigger: input.kind,
          kind: 'auto_preflight',
        });
        preCheckpointId = cp.id;
      }

      const res = applyLocalFileEditSafe({
        kind: input.kind,
        filePath,
        workspaceRoot: effectiveRoot,
        mode: session.mode,
        policyGate: deps.policyGate,
        zones: deps.filesystemZones,
        target: typeof p.target === 'string' ? p.target : undefined,
        replacement: typeof p.replacement === 'string' ? p.replacement : undefined,
        content: typeof p.content === 'string' ? p.content : undefined,
        approved: input.approved,
      });

      // Garde-fou Anti-Casse ("Self-Healing Preflight Gate") : valide syntaxe / invariants / TS
      // et annule automatiquement si la modification casserait le système ou l'infrastructure !
      let preflightChecks: string[] = [];
      if (deps.checkpointStore && preCheckpointId) {
        const validation = deps.checkpointStore.validateModifiedFile(res.resolvedPath);
        preflightChecks = validation.checked;
        if (!validation.ok) {
          deps.checkpointStore.rollback(preCheckpointId, { skipPreRollbackSnapshot: true });
          const errText = validation.errors.join(' | ');
          return {
            summary: {
              kind: input.kind,
              label: `Auto-rollback anti-casse sur ${path.basename(res.resolvedPath)}`,
              ok: false,
              detail: `Validation échouée — fichier restauré automatiquement (${preCheckpointId}) : ${errText}`,
              autonomous: input.autonomous,
            },
            needsFollowUp: true,
            followUpBlock: [
              `⚠️ Garde-fou Anti-Casse déclenché sur \`${res.resolvedPath}\` : la modification a été **automatiquement annulée** (auto-rollback vers \`${preCheckpointId}\`).`,
              `Erreurs détectées :\n${validation.errors.map((e) => `- ${e}`).join('\n')}`,
              'Corrige la modification pour respecter les invariants avant de réessayer.',
            ].join('\n'),
            data: {
              ...res,
              autoRolledBack: true,
              checkpointId: preCheckpointId,
              errors: validation.errors,
            },
          };
        }
      }

      const rawBrainDir = path.resolve(deps.coreSkillsDir, '..');
      const brainDir = fs.existsSync(rawBrainDir) ? fs.realpathSync(rawBrainDir) : rawBrainDir;
      const rawForgedDir = deps.memoryStore.getForgedSkillsDir();
      const forgedDir = fs.existsSync(rawForgedDir) ? fs.realpathSync(rawForgedDir) : rawForgedDir;
      let reloadedBrain = false;
      if (
        res.resolvedPath.startsWith(brainDir + path.sep) ||
        res.resolvedPath.startsWith(forgedDir + path.sep)
      ) {
        deps.reloadBrainAndSkills();
        reloadedBrain = true;
      }

      const cpSuffix = preCheckpointId ? ` · Snapshot ${preCheckpointId}` : '';
      const checkSuffix = preflightChecks.length > 0 ? ` · Validé (${preflightChecks.join(', ')})` : '';
      return {
        summary: {
          kind: input.kind,
          label: `${res.created ? 'Fichier créé' : 'Fichier modifié'} : ${path.basename(res.resolvedPath)}`,
          ok: true,
          detail: `${res.resolvedPath} (${res.bytesWritten} o${reloadedBrain ? ' · Cerveau rechargé à chaud' : ''}${cpSuffix}${checkSuffix})\n${res.diffPreview}`,
          autonomous: input.autonomous,
        },
        needsFollowUp: input.autonomous,
        followUpBlock: input.autonomous
          ? [
            `Modification appliquée et vérifiée sur \`${res.resolvedPath}\` (${res.bytesWritten} o${reloadedBrain ? ' · Cerveau rechargé à chaud' : ''}${cpSuffix}) :`,
            `\`\`\`diff\n${res.diffPreview}\n\`\`\``,
          ].join('\n')
          : undefined,
        data: { ...res, reloadedBrain, checkpointId: preCheckpointId, preflightChecks },
      };
    }

    case 'ollama_install': {
      const job = deps.ollamaManager.startInstallOllama();
      return {
        summary: {
          kind: input.kind,
          label: 'Installation d’Ollama lancée',
          ok: true,
          detail: job.detail,
          autonomous: input.autonomous,
        },
        data: job,
      };
    }

    case 'ollama_uninstall': {
      const res = await deps.ollamaManager.uninstallOllama({
        removeModels: Boolean(p.removeModels),
      });
      return {
        summary: {
          kind: input.kind,
          label: 'Désinstallation d’Ollama effectuée',
          ok: true,
          detail: res.note,
          autonomous: input.autonomous,
        },
        data: res,
      };
    }

    case 'ollama_pull': {
      const model = String(p.model ?? '').trim();
      if (!model) throw new Error('ollama_pull requiert le nom du modèle (ex. qwen3:8b).');
      const job = deps.ollamaManager.startPullModel(model);
      return {
        summary: {
          kind: input.kind,
          label: `Téléchargement lancé : ${model}`,
          ok: true,
          detail: 'Suivi en direct dans Studio → Modèles.',
          autonomous: input.autonomous,
        },
        data: job,
      };
    }

    case 'ollama_delete': {
      const model = String(p.model ?? '').trim();
      if (!model) throw new Error('ollama_delete requiert le nom du modèle.');
      const proof = deps.deleteOllamaModelVerified
        ? await deps.deleteOllamaModelVerified(model)
        : await deps.ollamaManager.deleteModel(model);
      return {
        summary: {
          kind: input.kind,
          label: proof.deleted
            ? `Modèle local supprimé & vérifié : ${model}`
            : `Suppression incomplète : ${model}`,
          ok: proof.deleted,
          detail: proof.note,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: `Preuve de suppression Ollama (${model}) : ${proof.note} (${proof.remainingModelsCount} modèle(s) restant(s)).`,
        data: proof,
      };
    }

    case 'ollama_benchmark': {
      const model = String(p.model ?? '').trim();
      if (!model) throw new Error('ollama_benchmark requiert le nom du modèle.');
      const rec = await deps.ollamaManager.benchmarkModel(model);
      const speed = rec.tokensPerSec ? `${rec.tokensPerSec} tok/s` : 'débit n/a';
      return {
        summary: {
          kind: input.kind,
          label: rec.ok
            ? `Benchmark 0 $ (${model}) : ${rec.latencyMs} ms · ${speed}`
            : `Échec benchmark (${model})`,
          ok: rec.ok,
          detail: rec.ok
            ? `JSON strict : ${rec.jsonDisciplineOk ? 'OK ✅' : 'Échec ⚠️'} · RAM Mac : ${rec.hardwareRamGb} Go`
            : rec.error || 'Erreur benchmark',
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: rec.ok
          ? `Benchmark mesuré sur ce Mac (${rec.hardwareRamGb} Go RAM) pour "${model}" : latence ${rec.latencyMs} ms, débit ${speed}, discipline JSON ${rec.jsonDisciplineOk ? 'VALIDÉE' : 'ÉCHOUÉE'}, extrait="${rec.sampleReply ?? ''}".`
          : `Benchmark échoué sur "${model}" (${rec.latencyMs} ms) : ${rec.error ?? 'erreur inconnue'}.`,
        data: rec,
      };
    }

    case 'ollama_unload': {
      const model = String(p.model ?? '').trim();
      if (!model) throw new Error('ollama_unload requiert le nom du modèle.');
      const out = await deps.ollamaManager.unloadModel(model);
      return {
        summary: {
          kind: input.kind,
          label: out.unloaded
            ? `RAM libérée : ${model} déchargé`
            : `Déchargement partiel : ${model}`,
          ok: out.unloaded,
          detail: out.unloaded
            ? `${model} n’est plus chargé en RAM (/api/ps vérifié), poids conservés sur disque.`
            : `${model} apparaît encore dans /api/ps.`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: out.unloaded
          ? `Le modèle "${model}" a été déchargé de la RAM (keep_alive=0, vérifié absent de /api/ps).`
          : `Le modèle "${model}" semble encore présent en RAM.`,
        data: out,
      };
    }

    case 'ollama_start': {
      const running = await deps.ollamaManager.ensureRunning();
      if (running) await deps.onInfrastructureChanged?.('Moteur local Ollama démarré');
      return {
        summary: {
          kind: input.kind,
          label: running ? 'Moteur local Ollama démarré (headless)' : 'Impossible de démarrer Ollama',
          ok: running,
          detail: running
            ? 'Démon headless actif sur 127.0.0.1:11434 (zéro app GUI) · Brad recalibré.'
            : 'Moteur non installé ou indisponible — utilise ollama_install.',
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: running
          ? 'Moteur local Ollama headless démarré sur 127.0.0.1:11434 et matrice de capacités recalibrée.'
          : 'Impossible de démarrer Ollama headless (non installé).',
        data: { running },
      };
    }

    case 'ollama_stop': {
      const res = await deps.ollamaManager.stopDaemon();
      if (res.stopped) await deps.onInfrastructureChanged?.('Moteur local Ollama arrêté');
      return {
        summary: {
          kind: input.kind,
          label: res.stopped ? 'Moteur local Ollama arrêté (RAM libérée)' : 'Arrêt Ollama partiel',
          ok: res.stopped,
          detail: res.stopped ? 'Démon headless arrêté proprement · routage basculé cloud.' : 'Le démon répond encore.',
          autonomous: input.autonomous,
        },
        data: res,
      };
    }

    case 'ollama_update_runtime': {
      const job = deps.ollamaManager.startUpdateRuntime();
      return {
        summary: {
          kind: input.kind,
          label: 'Mise à jour moteur local headless lancée',
          ok: true,
          detail: job.detail,
          autonomous: input.autonomous,
        },
        data: job,
      };
    }

    case 'ollama_update_models': {
      const models = Array.isArray(p.models) ? p.models.map(String) : undefined;
      const job = deps.ollamaManager.startUpdateModels(models);
      return {
        summary: {
          kind: input.kind,
          label: job.target,
          ok: true,
          detail: job.detail,
          autonomous: input.autonomous,
        },
        data: job,
      };
    }

    case 'ollama_catalog': {
      const query = typeof p.query === 'string' ? p.query : '';
      const role = typeof p.role === 'string' ? p.role : 'all';
      const sourceMode = p.source === 'online' ? 'online' : 'advisor';
      const data = await deps.ollamaManager.searchOnlineCatalog({ query, role, sourceMode });
      const lines = data.models
        .slice(0, 10)
        .map(
          (m) =>
            `- ${m.bestTag} (${m.estimatedSizeGb} Go · ${m.fit}${m.isEssential ? ' · Pack Essentiel' : ''}) — ${m.usageTitle || m.roleBadge} : ${m.fitNote}`,
        );
      return {
        summary: {
          kind: input.kind,
          label: `Analyse matériel & catalogue Ollama (${data.models.length} modèle(s))`,
          ok: true,
          detail: data.hardware.summary,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `Matériel détecté : ${data.hardware.summary}`,
          `Recommandation Brad : ${data.hardware.advice}`,
          `Modèles (${data.source}) :\n${lines.join('\n')}`,
        ].join('\n\n'),
        data,
      };
    }

    case 'system_inspect': {
      const scope = typeof p.scope === 'string' ? p.scope.trim().toLowerCase() : 'all';
      const probe = p.probe !== false && (scope === 'models' || scope === 'all' || p.probe === true);
      if (!deps.inspectSystem) {
        throw new Error('Inspection système indisponible dans ce contexte.');
      }
      const report = await deps.inspectSystem(session.mode, { scope, probe });
      const serialized = JSON.stringify(report, null, 2);
      return {
        summary: {
          kind: input.kind,
          label: `Inspection système (${scope}${probe ? ' · sondes live' : ''})`,
          ok: true,
          detail: `État réel inspecté (${serialized.length} car.).`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `État réel vérifié de BradLePiTt (scope="${scope}", mode=${session.mode.toUpperCase()}) :`,
          `\`\`\`json\n${serialized.slice(0, 14_000)}\n\`\`\``,
          'Appuie-toi strictement sur ces faits vérifiés pour répondre à l’utilisateur (sans inventer de modèle ou d’état).',
        ].join('\n'),
        data: report,
      };
    }

    case 'checkpoint_create': {
      if (!deps.checkpointStore) throw new Error('Gestionnaire de checkpoints indisponible.');
      const rawScope = String(p.scope ?? 'all').toLowerCase();
      const scope: CheckpointScope =
        rawScope === 'config' || rawScope === 'brain' || rawScope === 'ui' || rawScope === 'engine'
          ? rawScope
          : 'all';
      const label =
        typeof p.label === 'string' && p.label.trim()
          ? p.label.trim().slice(0, 120)
          : `Snapshot manuel (${scope})`;
      const cp = deps.checkpointStore.createScopeCheckpoint({
        scope,
        label,
        trigger: 'brad_action:checkpoint_create',
        kind: 'manual',
      });
      return {
        summary: {
          kind: input.kind,
          label: `Checkpoint créé : ${cp.id}`,
          ok: true,
          detail: `${cp.label} (${cp.fileCount} fichier(s) · zones : ${cp.scopes.join(', ')})`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: `Checkpoint \`${cp.id}\` créé avec succès (${cp.fileCount} fichier(s) sauvegardés sur ${cp.scopes.join(', ')}).`,
        data: cp,
      };
    }

    case 'checkpoint_list': {
      if (!deps.checkpointStore) throw new Error('Gestionnaire de checkpoints indisponible.');
      deps.checkpointStore.ensureBaseline();
      const list = deps.checkpointStore.listCheckpoints().slice(0, 20);
      return {
        summary: {
          kind: input.kind,
          label: `${list.length} checkpoint(s) disponible(s)`,
          ok: true,
          detail: list.slice(0, 4).map((c) => `${c.id} (${c.label})`).join(' · '),
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: `Checkpoints disponibles :\n${list
          .map((c) => `- \`${c.id}\` [${c.kind}] ${c.createdAt} — ${c.label} (${c.fileCount} fichier(s), zones: ${c.scopes.join(',')})`)
          .join('\n')}`,
        data: { checkpoints: list },
      };
    }

    case 'checkpoint_rollback': {
      if (!deps.checkpointStore) throw new Error('Gestionnaire de checkpoints indisponible.');
      const checkpointId = String(p.checkpointId ?? '').trim();
      if (!checkpointId) throw new Error('checkpoint_rollback requiert checkpointId.');
      const res = deps.checkpointStore.rollback(checkpointId);
      deps.reloadRuntimeAfterRollback?.();
      return {
        summary: {
          kind: input.kind,
          label: `Rollback appliqué : ${checkpointId}`,
          ok: true,
          detail: `${res.restoredFiles.length} fichier(s) restauré(s), ${res.removedFiles.length} supprimé(s)${res.preRollbackCheckpointId ? ` (sauvegarde sécurité : ${res.preRollbackCheckpointId})` : ''}.`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: `Rollback vers \`${checkpointId}\` appliqué proprement (${res.restoredFiles.length} restauré(s), ${res.removedFiles.length} supprimé(s)). Le cerveau et la configuration ont été rechargés à chaud.`,
        data: res,
      };
    }

    case 'checkpoint_restore_baseline': {
      if (!deps.checkpointStore) throw new Error('Gestionnaire de checkpoints indisponible.');
      const rawScope = String(p.scope ?? 'all').toLowerCase();
      const scope: CheckpointScope =
        rawScope === 'config' || rawScope === 'brain' || rawScope === 'ui' || rawScope === 'engine'
          ? rawScope
          : 'all';
      const res = deps.checkpointStore.restoreBaseline(scope);
      deps.reloadRuntimeAfterRollback?.();
      return {
        summary: {
          kind: input.kind,
          label: `Retour à l’état initial (Baseline v0 · ${scope})`,
          ok: true,
          detail: `${res.restoredFiles.length} fichier(s) restauré(s), ${res.removedFiles.length} supprimé(s) · Conversations, mémoires, secrets et modèles Ollama préservés.`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: `Retour à l’état initial (\`baseline-v0\`, scope="${scope}") terminé (${res.restoredFiles.length} fichier(s) restauré(s), ${res.removedFiles.length} supprimé(s)). Tes conversations, mémoires, secrets et modèles Ollama sont intacts.`,
        data: res,
      };
    }

    case 'feature_toggle': {
      const feature = String(p.feature ?? '').trim() as keyof FeatureFlags;
      const enabled = Boolean(p.enabled);
      deps.checkpointStore?.createScopeCheckpoint({
        scope: 'config',
        label: `Avant feature_toggle (${feature}=${enabled})`,
        trigger: 'feature_toggle',
        kind: 'auto_preflight',
      });
      const updated = deps.updateFeatureFlags({ [feature]: enabled } as Partial<FeatureFlags>);
      return {
        summary: {
          kind: input.kind,
          label: `Feature « ${feature} » ${enabled ? 'activée' : 'désactivée'}`,
          ok: true,
          detail: JSON.stringify(updated),
          autonomous: input.autonomous,
        },
        data: updated,
      };
    }

    case 'meeting_start': {
      const sourceMode =
        p.sourceMode === 'mic' || p.sourceMode === 'system' ? p.sourceMode : 'both';
      const res = deps.startInlineSessionMeeting(session.id, {
        title: typeof p.title === 'string' ? p.title : undefined,
        consentConfirmed: input.approved === true,
        sourceMode,
      });
      return {
        summary: {
          kind: input.kind,
          label: `Mode Réunion démarré (${sourceMode})`,
          ok: true,
          detail: res.nativeCapture.started
            ? `Capture locale active (${sourceMode}) dans cette fenêtre.`
            : `Réunion ouverte (${res.nativeCapture.error ?? 'saisie/import prêts'}).`,
          autonomous: input.autonomous,
        },
        data: res,
      };
    }

    case 'meeting_stop': {
      const res = await deps.stopInlineSessionMeeting(session.id, {
        capitalizeToMemory: p.capitalizeToMemory !== false,
      });
      return {
        summary: {
          kind: input.kind,
          label: res.meeting ? `Réunion clôturée : ${res.meeting.title}` : 'Aucune réunion active',
          ok: Boolean(res.meeting),
          detail: res.note ? 'Compte-rendu capitalisé dans la Mémoire Hybride.' : 'Capture arrêtée.',
          autonomous: input.autonomous,
        },
        data: res,
      };
    }

    case 'agent_forge': {
      deps.assertFeatureEnabled('teamAgents', 'Équipe & Agents dédiés');
      const displayName = String(p.displayName ?? p.name ?? '').trim();
      const role = String(p.role ?? displayName).trim();
      const systemPrompt = String(p.systemPrompt ?? p.instructions ?? '').trim();
      if (!displayName) throw new Error('agent_forge requiert displayName (ou name).');

      const requestedScope =
        p.scope === 'pro' || p.scope === 'perso' || p.scope === 'common'
          ? (p.scope as ConnectorScope)
          : session.mode;
      if (requestedScope !== 'common' && requestedScope !== session.mode) {
        throw new PolicyError(
          'POLICY_DENIED_SCOPE',
          `Isolation stricte : impossible de forger un agent ${requestedScope.toUpperCase()} depuis une session ${session.mode.toUpperCase()}.`,
        );
      }

      const folderId =
        typeof p.folderId === 'string' && p.folderId.trim()
          ? p.folderId.trim()
          : p.bindFolder === true
            ? session.folderId ?? null
            : null;
      if (folderId) {
        const fld = deps.folderStore.get(folderId);
        if (fld && fld.mode !== session.mode) {
          throw new PolicyError(
            'POLICY_DENIED_SCOPE',
            `Isolation stricte : impossible de lier un agent à un dossier ${fld.mode.toUpperCase()} depuis ${session.mode.toUpperCase()}.`,
          );
        }
      }

      const skills = Array.isArray(p.skills)
        ? p.skills.map(String)
        : typeof p.skills === 'string'
          ? p.skills.split(',').map((s) => s.trim()).filter(Boolean)
          : [];

      const agent = deps.agentStore.upsert({
        id: typeof p.id === 'string' ? p.id : undefined,
        displayName,
        role,
        systemPrompt:
          systemPrompt ||
          `Tu es l’agent spécialisé ${displayName}. Rôle : ${role}. Fournis des analyses rigoureuses, sourcées et actionnables.`,
        scope: requestedScope,
        folderId,
        skills,
        defaultModelTier:
          p.defaultModelTier === 'fast_or_local' ? 'fast_or_local' : 'primary',
        toolsAccess: p.toolsAccess === 'none' ? 'none' : 'readonly',
      });

      return {
        summary: {
          kind: input.kind,
          label: `Agent dédié forgé : ${agent.displayName}`,
          ok: true,
          detail: `id=${agent.id} · scope=${agent.scope.toUpperCase()} · outils=${agent.toolsAccess}${agent.skills?.length ? ` · skills=${agent.skills.join(',')}` : ''}`,
          autonomous: input.autonomous,
        },
        data: agent,
      };
    }

    case 'agent_update': {
      deps.assertFeatureEnabled('teamAgents', 'Équipe & Agents dédiés');
      const agentId = String(p.agentId ?? p.id ?? '').trim();
      if (!agentId) throw new Error('agent_update requiert agentId.');
      const existing = deps.agentStore.getForMode(agentId, session.mode);
      if (!existing) throw new Error(`Agent dédié introuvable : "${agentId}".`);

      let nextSkills = existing.skills ? [...existing.skills] : [];
      if (Array.isArray(p.skills)) {
        nextSkills = p.skills.map(String).map((s) => s.trim()).filter(Boolean);
      } else if (typeof p.skills === 'string') {
        nextSkills = p.skills.split(',').map((s) => s.trim()).filter(Boolean);
      }
      const addList = Array.isArray(p.addSkills)
        ? p.addSkills.map(String)
        : typeof p.addSkills === 'string'
          ? p.addSkills.split(',')
          : [];
      for (const s of addList) {
        const clean = s.trim();
        if (clean && !nextSkills.includes(clean)) nextSkills.push(clean);
      }
      const remSet = new Set(
        (Array.isArray(p.removeSkills)
          ? p.removeSkills.map(String)
          : typeof p.removeSkills === 'string'
            ? p.removeSkills.split(',')
            : []
        )
          .map((s) => s.trim())
          .filter(Boolean),
      );
      if (remSet.size > 0) {
        nextSkills = nextSkills.filter((s) => !remSet.has(s));
      }

      if (typeof p.folderId === 'string' && p.folderId.trim()) {
        const fld = deps.folderStore.get(p.folderId.trim());
        if (fld && fld.mode !== session.mode) {
          throw new PolicyError(
            'POLICY_DENIED_SCOPE',
            `Isolation stricte : impossible de lier un agent à un dossier ${fld.mode.toUpperCase()} depuis ${session.mode.toUpperCase()}.`,
          );
        }
      }

      const updated = deps.agentStore.update(existing.id, {
        ...(typeof p.displayName === 'string' && p.displayName.trim()
          ? { displayName: p.displayName }
          : {}),
        ...(typeof p.role === 'string' && p.role.trim() ? { role: p.role } : {}),
        ...(typeof p.systemPrompt === 'string' && p.systemPrompt.trim()
          ? { systemPrompt: p.systemPrompt }
          : {}),
        ...(p.folderId !== undefined
          ? { folderId: typeof p.folderId === 'string' && p.folderId.trim() ? p.folderId.trim() : null }
          : {}),
        ...(p.defaultModelTier === 'primary' || p.defaultModelTier === 'fast_or_local'
          ? { defaultModelTier: p.defaultModelTier }
          : {}),
        ...(p.toolsAccess === 'none' || p.toolsAccess === 'readonly'
          ? { toolsAccess: p.toolsAccess }
          : {}),
        ...(typeof p.webAccess === 'boolean' ? { webAccess: p.webAccess } : {}),
        skills: nextSkills,
      });

      return {
        summary: {
          kind: input.kind,
          label: `Agent dédié mis à jour : ${updated.displayName}`,
          ok: true,
          detail: `id=${updated.id} · skills=[${(updated.skills ?? []).join(', ')}] · outils=${updated.toolsAccess}`,
          autonomous: input.autonomous,
        },
        data: updated,
      };
    }

    case 'agent_delete': {
      const agentId = String(p.agentId ?? p.id ?? '').trim();
      if (!agentId) throw new Error('agent_delete requiert agentId.');
      const existing = deps.agentStore.get(agentId);
      if (existing && existing.scope !== 'common' && existing.scope !== session.mode) {
        throw new PolicyError(
          'POLICY_DENIED_SCOPE',
          `Isolation stricte : impossible de supprimer un agent ${existing.scope.toUpperCase()} depuis ${session.mode.toUpperCase()}.`,
        );
      }
      const deleted = deps.agentStore.remove(agentId);
      return {
        summary: {
          kind: input.kind,
          label: `Suppression agent dédié : ${agentId}`,
          ok: deleted,
          detail: deleted ? 'Agent supprimé du registre.' : 'Agent introuvable.',
          autonomous: input.autonomous,
        },
        data: { deleted, agentId },
      };
    }

    case 'team_dispatch': {
      deps.assertFeatureEnabled('teamAgents', 'Équipe & Agents dédiés');
      const task = String(p.task ?? p.mission ?? '').trim();
      if (!task) throw new Error('team_dispatch requiert task.');

      const rawAgents = Array.isArray(p.agents)
        ? p.agents
        : Array.isArray(p.customAgents)
          ? p.customAgents
          : [];
      const customAgents: AdHocAgentInput[] = rawAgents
        .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
        .slice(0, 5)
        .map((a) => {
          let preferredTarget: { provider: 'claude-code' | 'anthropic' | 'bedrock' | 'gemini' | 'ollama'; model: string } | undefined;
          const rawPt = a.preferredTarget;
          if (rawPt && typeof rawPt === 'object' && !Array.isArray(rawPt)) {
            const ptObj = rawPt as Record<string, unknown>;
            const prov = String(ptObj.provider ?? '').trim();
            const mod = String(ptObj.model ?? '').trim();
            if (
              (prov === 'claude-code' ||
                prov === 'anthropic' ||
                prov === 'bedrock' ||
                prov === 'gemini' ||
                prov === 'ollama') &&
              mod.length > 0 &&
              deps.policyGate.isProviderAllowed(session.mode, prov)
            ) {
              preferredTarget = { provider: prov, model: mod };
            }
          }
          return {
            id: typeof a.id === 'string' ? a.id : undefined,
            displayName: String(a.displayName ?? a.name ?? 'Spécialiste').trim(),
            role: String(a.role ?? a.displayName ?? a.name ?? 'Expert dédié').trim(),
            systemPrompt:
              typeof a.systemPrompt === 'string'
                ? a.systemPrompt
                : typeof a.instructions === 'string'
                  ? a.instructions
                  : undefined,
            mission: typeof a.mission === 'string' ? a.mission : undefined,
            skills: Array.isArray(a.skills) ? a.skills.map(String) : undefined,
            defaultModelTier:
              a.defaultModelTier === 'fast_or_local' ? 'fast_or_local' : 'primary',
            preferredTarget,
            toolsAccess: a.toolsAccess === 'none' ? 'none' : 'readonly',
            webAccess: Boolean(a.webAccess),
          };
        });

      const archetypeIds = Array.isArray(p.archetypeIds)
        ? p.archetypeIds.map(String)
        : Array.isArray(p.archetypes)
          ? p.archetypes.map(String)
          : [];

      const saveAgents = Boolean(p.saveAgents);
      const run = await deps.dispatchTeamFromAction(session.id, {
        task,
        archetypeIds,
        customAgents,
        saveAgents,
        skipConsolidation: true,
        skipSessionAppend: true,
        signal: input.signal,
      });

      const reportsBlock = run.agents
        .map((a) => {
          const toolInfo =
            a.toolCalls && a.toolCalls.length > 0
              ? ` · ${a.toolCalls.length} vérification(s) réelle(s)`
              : '';
          const modelInfo = a.provider && a.model ? ` · ${a.provider}/${a.model}` : '';
          if (a.status === 'completed') {
            return `### Rapport — ${a.displayName} (${a.role}${modelInfo}${toolInfo})\n${a.output ?? ''}`;
          }
          return `### Rapport — ${a.displayName} (ÉCHEC)\n${a.error ?? 'Erreur inconnue'}`;
        })
        .join('\n\n---\n\n');

      const names = run.agents.map((a) => a.displayName).join(', ');
      const existingSaved = deps.agentStore.list(session.mode);
      const savedNamesSet = new Set(
        existingSaved.flatMap((a) => [a.id.toLowerCase(), a.displayName.trim().toLowerCase()]),
      );
      const unsavedAgents: AdHocAgentInput[] = saveAgents
        ? []
        : customAgents.filter((a) => {
          const nameKey = a.displayName.trim().toLowerCase();
          const idKey = a.id?.trim().toLowerCase();
          return !savedNamesSet.has(nameKey) && (!idKey || !savedNamesSet.has(idKey));
        });

      const saveProposalInstruction =
        unsavedAgents.length > 0
          ? `💡 Agents créés à la volée NON enregistrés dans la Fabrique d’Agents Dédiés : ${unsavedAgents.map((a) => `« ${a.displayName} »`).join(', ')}. À la toute fin de ta synthèse (1 courte phrase), demande explicitement à l’utilisateur s’il souhaite ajouter un ou plusieurs de ces agents dans sa Fabrique d’Agents Dédiés (des boutons 1-clic « + Ajouter à la Fabrique » s’afficheront automatiquement sous ta réponse).`
          : '';

      return {
        summary: {
          kind: input.kind,
          label: `Équipe dédiée mobilisée (${run.agents.length}) : ${names.slice(0, 64)}`,
          ok: run.status === 'completed',
          detail: `Run ${run.runId} · ${run.agents.filter((a) => a.status === 'completed').length}/${run.agents.length} agent(s) terminé(s)${saveAgents ? ' · agents sauvegardés' : ''}`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `Ton équipe dédiée (${names}) vient de livrer ses rapports en parallèle (Run ${run.runId}, visible dans le Mindmap Live) :`,
          '',
          reportsBlock,
          '',
          '⛔ RÈGLE STRICTE : l’équipe vient DÉJÀ d’être créée et exécutée sur ce tour. NE relance JAMAIS "team_dispatch" et N’émets PAS de proposition "team" dans <brad_meta>. Consolide directement ces apports en une réponse finale orientée résultat, fidèle à ta voix BradLePiTt.',
          ...(saveProposalInstruction ? ['', saveProposalInstruction] : []),
        ].join('\n'),
        data: {
          runId: run.runId,
          agentCount: run.agents.length,
          saved: saveAgents,
          unsavedAgents,
          usedExternalWeb: Boolean(run.usedExternalWeb),
        },
      };
    }

    case 'tool_forge': {
      if (!input.approved) {
        throw new PolicyError(
          'POLICY_TIER2_APPROVAL_REQUIRED',
          'Validation explicite (Tier 2) requise avant de tester, signer SHA-256 et enregistrer un micro-outil exécutable.',
          { kind: input.kind },
        );
      }
      if (!deps.toolForge) {
        throw new Error('Tool-Forge indisponible (stateDir non configuré).');
      }
      const name = String(p.name ?? p.id ?? '').trim();
      const description = String(p.description ?? '').trim();
      const runtime: ForgedToolRuntime = p.runtime === 'python3' ? 'python3' : 'node';
      const code = String(p.code ?? '').trim();
      const scopeRaw = String(p.scope ?? session.mode);
      const scope =
        scopeRaw === 'common' || scopeRaw === 'pro' || scopeRaw === 'perso'
          ? scopeRaw
          : session.mode;
      if (
        (session.mode === 'perso' && scope === 'pro') ||
        (session.mode === 'pro' && scope === 'perso')
      ) {
        throw new PolicyError(
          'POLICY_DENIED_SCOPE',
          `Étanchéité PRO/PERSO : impossible de forger un outil ${scope.toUpperCase()} depuis une session ${session.mode.toUpperCase()}.`,
          { scope, mode: session.mode },
        );
      }
      const testInputJson =
        typeof p.testInputJson === 'string'
          ? p.testInputJson
          : p.testInput !== undefined
            ? JSON.stringify(p.testInput)
            : '{}';
      const forged = await deps.toolForge.forgeAndSign({
        id: typeof p.id === 'string' ? p.id : undefined,
        name,
        description,
        runtime,
        scope,
        callerMode: session.mode,
        code,
        testInputJson,
      });
      return {
        summary: {
          kind: input.kind,
          label: `Outil forgé & signé SHA-256 : ${forged.tool.id} [${runtime}]`,
          ok: true,
          detail: `sha256=${forged.tool.sha256.slice(0, 12)}… · test sandbox OK (${forged.testResult.durationMs} ms)`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `Micro-outil "${forged.tool.id}" (${runtime}) testé en sandbox (${forged.testResult.durationMs} ms) et signé SHA-256 (${forged.tool.sha256.slice(0, 16)}…).`,
          `Sortie test : ${forged.testResult.stdout.slice(0, 800) || '(vide)'}`,
          'Tu peux désormais l’invoquer en autonomie Tier 0 via tool_run.',
        ].join('\n'),
        data: forged,
      };
    }

    case 'tool_run': {
      if (!deps.toolForge) {
        throw new Error('Tool-Forge indisponible (stateDir non configuré).');
      }
      const toolId = String(p.toolId ?? p.id ?? p.name ?? '').trim();
      if (!toolId) throw new Error('tool_run requiert toolId.');
      const runInput = p.input ?? p.args ?? {};
      const inputFile =
        typeof p.inputFile === 'string' && p.inputFile.trim()
          ? p.inputFile.trim()
          : typeof p.file === 'string' && p.file.trim()
            ? p.file.trim()
            : undefined;
      const { tool, result } = await deps.toolForge.runSignedTool(
        toolId,
        session.mode,
        runInput,
        {
          inputFile,
          policyGate: deps.policyGate,
          zones: deps.filesystemZones,
          baseDir: deps.workspaceRoot,
        },
      );
      return {
        summary: {
          kind: input.kind,
          label: `Outil sandboxé : ${tool.id} [${tool.runtime}]`,
          ok: result.ok,
          detail: `exit ${result.exitCode} · ${result.durationMs} ms · SHA-256 vérifié`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `Résultat de l’outil signé "${tool.id}" (${tool.runtime}, sandbox=${result.sandboxed ? 'sandbox-exec' : 'env'}, exit=${result.exitCode}, ${result.durationMs} ms) :`,
          '```',
          (result.stdout || result.stderr || '(sortie vide)').slice(0, 8000),
          '```',
          'Appuie-toi sur ce résultat réel pour répondre à l’utilisateur.',
        ].join('\n'),
        data: { toolId: tool.id, result },
      };
    }

    case 'automation_list': {
      if (!deps.automationEngine) {
        throw new Error('AutomationEngine indisponible.');
      }
      const list = deps.automationEngine.list(session.mode);
      const formatted =
        list.length > 0
          ? list
              .map(
                (a) =>
                  `- **${a.name}** (id=\`${a.id}\`, ${a.enabled ? 'active' : 'en pause'}, trigger=${a.trigger.kind === 'cron' ? `cron "${a.trigger.expression}"` : a.trigger.kind === 'interval' ? `${a.trigger.everyMinutes} min` : 'manuel'}, runs aujourd'hui=${a.runsToday}/${a.maxDailyRuns}${a.allowReadOnlyWebSearch ? ', web=opt-in' : ''})`,
              )
              .join('\n')
          : `Aucune automation configurée en mode ${session.mode.toUpperCase()}.`;
      return {
        summary: {
          kind: input.kind,
          label: `Automations (${session.mode.toUpperCase()})`,
          ok: true,
          detail: `${list.length} routine(s)`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `Liste réelle des Brad Automations (${session.mode.toUpperCase()}) :`,
          formatted,
        ].join('\n'),
        data: list,
      };
    }

    case 'automation_create': {
      if (!input.approved) {
        throw new PolicyError(
          'POLICY_TIER2_APPROVAL_REQUIRED',
          'Validation explicite (Tier 2) requise avant de créer ou modifier une Brad Automation planifiée.',
          { kind: input.kind },
        );
      }
      if (!deps.automationEngine) {
        throw new Error('AutomationEngine indisponible.');
      }
      const name = String(p.name ?? '').trim();
      const prompt = String(p.prompt ?? '').trim();
      let trigger: AutomationTrigger = { kind: 'manual' };
      if (typeof p.cron === 'string' && p.cron.trim()) {
        trigger = { kind: 'cron', expression: p.cron.trim() };
      } else if (typeof p.everyMinutes === 'number' && p.everyMinutes >= 5) {
        trigger = { kind: 'interval', everyMinutes: Math.floor(p.everyMinutes) };
      } else if (p.trigger && typeof p.trigger === 'object') {
        trigger = p.trigger as AutomationTrigger;
      }
      const folderId =
        typeof p.folderId === 'string' && p.folderId.trim()
          ? p.folderId.trim()
          : (session.folderId ?? null);
      const created = deps.automationEngine.upsert({
        id: typeof p.id === 'string' ? p.id : undefined,
        name,
        description: typeof p.description === 'string' ? p.description : '',
        mode: session.mode,
        enabled: p.enabled !== false,
        trigger,
        prompt,
        depth: p.depth === 'express' || p.depth === 'deep' ? p.depth : 'balanced',
        folderId,
        saveToMemory: Boolean(p.saveToMemory),
        allowReadOnlyWebSearch: Boolean(p.allowReadOnlyWebSearch),
        reuseSession: p.reuseSession !== false,
        maxDailyRuns: typeof p.maxDailyRuns === 'number' ? p.maxDailyRuns : 6,
      });
      return {
        summary: {
          kind: input.kind,
          label: `Automation créée : ${created.name}`,
          ok: true,
          detail: `${created.trigger.kind === 'cron' ? created.trigger.expression : created.trigger.kind} · ${created.mode.toUpperCase()}`,
          autonomous: input.autonomous,
        },
        data: created,
      };
    }

    case 'automation_run': {
      if (!deps.automationEngine) {
        throw new Error('AutomationEngine indisponible.');
      }
      const autoId = String(p.id ?? p.automationId ?? '').trim();
      if (!autoId) throw new Error('automation_run requiert id.');
      const run = await deps.automationEngine.runNow(autoId, session.mode, 'manual');
      return {
        summary: {
          kind: input.kind,
          label: `Automation exécutée : ${autoId}`,
          ok: run.status === 'ok',
          detail: run.status === 'ok' ? `${run.durationMs} ms` : (run.error || run.status),
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `Exécution de l’automation "${autoId}" (${run.status}, ${run.durationMs} ms) :`,
          run.replyPreview || run.error || '(aucune sortie)',
        ].join('\n'),
        data: run,
      };
    }

    case 'aidlc_upsert': {
      if (!deps.aidlcStore) throw new Error('AidlcStore indisponible.');
      const folderId = String(p.folderId ?? session.folderId ?? '').trim();
      if (!folderId) {
        throw new Error('aidlc_upsert requiert un dossier actif (folderId) : range d’abord la session dans un dossier projet.');
      }
      const folder = deps.folderStore.get(folderId);
      if (!folder || folder.mode !== session.mode) {
        throw new PolicyError(
          'POLICY_DENIED_SCOPE',
          'Dossier introuvable ou hors mode verrouillé pour AI-DLC.',
          { folderId },
        );
      }
      const phase: AidlcPhase | undefined =
        p.phase === 'inception' || p.phase === 'construction' || p.phase === 'operations'
          ? p.phase
          : undefined;
      const project = deps.aidlcStore.upsertProject({
        folderId,
        mode: session.mode,
        phase,
        intent: typeof p.intent === 'string' ? p.intent : undefined,
        units: Array.isArray(p.units)
          ? (p.units as Array<{ id?: string; name: string; description?: string }>)
          : undefined,
        adrs: Array.isArray(p.adrs)
          ? (p.adrs as Array<{ id?: string; title: string; decision: string }>)
          : undefined,
      });
      return {
        summary: {
          kind: input.kind,
          label: `Projet AI-DLC mis à jour (${project.phase})`,
          ok: true,
          detail: `${project.units.length} Unit(s) · ${project.bolts.length} Bolt(s) · ${project.adrs.length} ADR(s)`,
          autonomous: input.autonomous,
        },
        data: project,
      };
    }

    case 'aidlc_add_bolt': {
      if (!deps.aidlcStore) throw new Error('AidlcStore indisponible.');
      const folderId = String(p.folderId ?? session.folderId ?? '').trim();
      if (!folderId) {
        throw new Error('aidlc_add_bolt requiert un dossier actif (folderId).');
      }
      const folder = deps.folderStore.get(folderId);
      if (!folder || folder.mode !== session.mode) {
        throw new PolicyError('POLICY_DENIED_SCOPE', 'Dossier introuvable ou hors mode.', { folderId });
      }
      const created = deps.aidlcStore.addBolt(folderId, session.mode, {
        title: String(p.title ?? '').trim(),
        unitId: typeof p.unitId === 'string' ? p.unitId : undefined,
        acceptanceCriteria: Array.isArray(p.acceptanceCriteria)
          ? p.acceptanceCriteria.map(String)
          : undefined,
        verifyCommand: typeof p.verifyCommand === 'string' ? p.verifyCommand : undefined,
      });
      return {
        summary: {
          kind: input.kind,
          label: `Bolt AI-DLC créé : ${created.bolt.title}`,
          ok: true,
          detail: `id=${created.bolt.id}${created.bolt.verifyCommand ? ` · vérif: ${created.bolt.verifyCommand}` : ''}`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: `Bolt AI-DLC créé : id="${created.bolt.id}", titre="${created.bolt.title}", verifyCommand="${created.bolt.verifyCommand ?? ''}".`,
        data: created,
      };
    }

    case 'aidlc_verify_bolt': {
      if (!deps.verifyAidlcBolt) throw new Error('verifyAidlcBolt indisponible.');
      const folderId = String(p.folderId ?? session.folderId ?? '').trim();
      const boltId = String(p.boltId ?? p.id ?? '').trim();
      if (!folderId || !boltId) {
        throw new Error('aidlc_verify_bolt requiert folderId (ou dossier actif) et boltId.');
      }
      const folder = deps.folderStore.get(folderId);
      if (!folder || folder.mode !== session.mode) {
        throw new PolicyError('POLICY_DENIED_SCOPE', 'Dossier introuvable ou hors mode.', { folderId });
      }
      const out = await deps.verifyAidlcBolt(
        folderId,
        boltId,
        typeof p.command === 'string' ? p.command : undefined,
        input.approved,
      );
      return {
        summary: {
          kind: input.kind,
          label: `Preuve Bolt ${boltId} : ${out.proof.ok ? 'VERTE' : 'ROUGE'}`,
          ok: out.proof.ok,
          detail: `${out.proof.command} (exit ${out.proof.exitCode})`,
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `Preuve Proof-Carrying Bolt (${boltId}) : ${out.proof.ok ? 'VERTE ✅' : 'ROUGE ❌'} (exit ${out.proof.exitCode})`,
          `Commande : ${out.proof.command}`,
          '```',
          out.proof.outputPreview.slice(0, 2000),
          '```',
        ].join('\n'),
        data: out,
      };
    }

    case 'aidlc_close_bolt': {
      if (!deps.aidlcStore) throw new Error('AidlcStore indisponible.');
      const folderId = String(p.folderId ?? session.folderId ?? '').trim();
      const boltId = String(p.boltId ?? p.id ?? '').trim();
      if (!folderId || !boltId) {
        throw new Error('aidlc_close_bolt requiert folderId (ou dossier actif) et boltId.');
      }
      const folder = deps.folderStore.get(folderId);
      if (!folder || folder.mode !== session.mode) {
        throw new PolicyError('POLICY_DENIED_SCOPE', 'Dossier introuvable ou hors mode.', { folderId });
      }
      const closed = deps.aidlcStore.closeBolt(folderId, boltId);
      return {
        summary: {
          kind: input.kind,
          label: `Bolt AI-DLC clos : ${closed.bolt.title}`,
          ok: true,
          detail: 'Preuve vérifiée — Bolt verrouillé en closed',
          autonomous: input.autonomous,
        },
        data: closed,
      };
    }

    case 'vault_search': {
      if (!deps.vaultIndexDb) {
        throw new Error('Index documentaire SQLite FTS5 indisponible.');
      }
      const query = String(p.query ?? p.q ?? '').trim();
      if (!query) throw new Error('vault_search requiert le paramètre "query".');
      const requestedFolderId =
        typeof p.folderId === 'string' && p.folderId.trim() ? p.folderId.trim() : undefined;
      let folderIds: string[] | undefined;
      if (requestedFolderId) {
        const folder = deps.folderStore.get(requestedFolderId);
        if (!folder || folder.mode !== session.mode) {
          throw new PolicyError(
            'POLICY_DENIED_SCOPE',
            `Isolation stricte : dossier introuvable ou hors mode ${session.mode.toUpperCase()}.`,
            { folderId: requestedFolderId },
          );
        }
        folderIds = deps.folderStore.getSubtreeIds(requestedFolderId);
      } else if (session.folderId) {
        const ancestors = deps.folderStore.getAncestorChain(session.folderId);
        const rootId = ancestors[0]?.id ?? session.folderId;
        folderIds = deps.folderStore.getSubtreeIds(rootId);
      }
      const rawLimit = typeof p.limit === 'number' ? p.limit : 6;
      const limit = Math.max(1, Math.min(12, Math.floor(rawLimit)));
      const hits = deps.vaultIndexDb.search(session.mode, query, { folderIds, limit });
      const lines =
        hits.length > 0
          ? hits.map((h) => `- **${h.relPath}** (score ${h.score.toFixed(2)}) : ${h.excerpt}`)
          : ['Aucun document local indexé ne correspond à cette requête dans ce mode.'];
      return {
        summary: {
          kind: input.kind,
          label: `Recherche Coffre FTS5 : "${query.slice(0, 40)}" (${hits.length} extrait(s))`,
          ok: true,
          detail: hits.map((h) => h.fileName).slice(0, 4).join(', ') || 'Aucun résultat',
          autonomous: input.autonomous,
        },
        needsFollowUp: true,
        followUpBlock: [
          `Résultats de l’index documentaire local SQLite FTS5 (${session.mode.toUpperCase()} · 0 $) pour "${query}" :`,
          ...lines,
        ].join('\n'),
        data: { query, mode: session.mode, hits },
      };
    }
  }
}
