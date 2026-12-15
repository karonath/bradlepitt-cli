import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import {
  AgentSkillSnapshot,
  ConnectorScope,
  CustomAgentOriginSnapshot,
  CustomAgentRelease,
  CustomAgentSpec,
  Mode,
  ModelTarget,
  PolicyError,
} from './types.js';

export interface CreateCustomAgentInput {
  id?: string;
  displayName: string;
  role: string;
  systemPrompt: string;
  scope: ConnectorScope;
  folderId?: string | null;
  skills?: string[];
  defaultModelTier?: 'primary' | 'fast_or_local';
  preferredTarget?: ModelTarget;
  toolsAccess?: 'none' | 'readonly';
  webAccess?: boolean;
}

function slugifyId(raw: string): string {
  const base = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return base || `agent-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Registre souverain d'agents dédiés créés sur-mesure par l'utilisateur ou forgés par Brad.
 * Stocké en chmod 0600 (state/agents.json) avec isolation stricte PRO / PERSO / common.
 */
export class CustomAgentStore {
  private readonly filePath?: string;
  private readonly agents = new Map<string, CustomAgentSpec>();

  constructor(stateDir?: string) {
    if (stateDir) {
      this.filePath = path.join(path.resolve(stateDir), 'agents.json');
      this.load();
    }
  }

  reload(): void {
    this.agents.clear();
    this.load();
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const items = JSON.parse(raw) as CustomAgentSpec[];
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (item?.id && item?.displayName && item?.systemPrompt) {
          this.agents.set(item.id, item);
        }
      }
    } catch {
      // Démarre proprement si fichier corrompu
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    atomicWriteJsonSync(this.filePath, Array.from(this.agents.values()));
  }

  isAllowedInMode(agent: CustomAgentSpec, mode: Mode): boolean {
    if (agent.scope === 'common') return true;
    return agent.scope === mode;
  }

  list(mode?: Mode): CustomAgentSpec[] {
    const all = Array.from(this.agents.values());
    const filtered = mode ? all.filter((a) => this.isAllowedInMode(a, mode)) : all;
    return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(agentId: string): CustomAgentSpec | undefined {
    return this.agents.get(agentId);
  }

  getForMode(agentId: string, mode: Mode): CustomAgentSpec | undefined {
    const found = this.agents.get(agentId);
    if (!found) return undefined;
    if (!this.isAllowedInMode(found, mode)) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Isolation stricte : l’agent dédié "${found.displayName}" (${found.scope.toUpperCase()}) est interdit en mode ${mode.toUpperCase()}.`,
        { agentId, agentScope: found.scope, mode },
      );
    }
    return found;
  }

  upsert(input: CreateCustomAgentInput): CustomAgentSpec {
    const displayName = input.displayName.trim().slice(0, 64);
    if (!displayName) {
      throw new Error('Le nom de l’agent dédié (displayName) est requis.');
    }
    const role = (input.role || displayName).trim().slice(0, 180);
    const systemPrompt = (input.systemPrompt || `Tu es ${displayName}. Rôle : ${role}`)
      .trim()
      .slice(0, 6000);
    const scope: ConnectorScope =
      input.scope === 'pro' || input.scope === 'perso' || input.scope === 'common'
        ? input.scope
        : 'perso';

    const id = input.id?.trim() ? slugifyId(input.id) : slugifyId(displayName);
    const existing = this.agents.get(id);
    const now = new Date().toISOString();

    const skills = Array.isArray(input.skills)
      ? Array.from(
          new Set(
            input.skills
              .map((s) => String(s).trim())
              .filter(Boolean)
              .slice(0, 8),
          ),
        )
      : existing?.skills ?? [];

    const webAccess =
      input.webAccess !== undefined
        ? Boolean(input.webAccess)
        : Boolean(existing?.webAccess ?? false);

    const toolsAccess = input.toolsAccess === 'none' ? 'none' : 'readonly';
    const defaultModelTier =
      input.defaultModelTier === 'fast_or_local' ? 'fast_or_local' : 'primary';

    // Capture le snapshot immuable v1 d'origine lors de la création (jamais écrasé par les releases)
    const origin: CustomAgentOriginSnapshot = existing?.origin ?? {
      displayName: existing?.displayName ?? displayName,
      role: existing?.role ?? role,
      systemPrompt: existing?.systemPrompt ?? systemPrompt,
      skills: [...(existing?.skills ?? skills)],
      defaultModelTier: existing?.defaultModelTier ?? defaultModelTier,
      toolsAccess: existing?.toolsAccess ?? toolsAccess,
      webAccess: Boolean(existing?.webAccess ?? webAccess),
      capturedAt: existing?.createdAt ?? now,
    };

    const record: CustomAgentSpec = {
      id,
      displayName,
      role,
      systemPrompt,
      scope,
      folderId:
        input.folderId !== undefined
          ? input.folderId || null
          : existing?.folderId ?? null,
      skills,
      defaultModelTier,
      preferredTarget: input.preferredTarget ?? existing?.preferredTarget,
      toolsAccess,
      webAccess,
      version: existing?.version ?? 1,
      lastEvalScore: existing?.lastEvalScore,
      lastOptimizedAt: existing?.lastOptimizedAt,
      origin,
      releases: existing?.releases ?? [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.agents.set(id, record);
    this.persist();
    return record;
  }

  /**
   * Publie une nouvelle release v(N+1) d'un agent dédié tout en archivant la version précédente
   * dans son historique (jusqu'à 10 releases conservées pour rollback 1-clic) + préserve `origin`.
   */
  publishRelease(
    agentId: string,
    input: {
      displayName?: string;
      role?: string;
      systemPrompt: string;
      skills?: string[];
      webAccess?: boolean;
      changelog: string;
      evalScore?: number;
      skillSnapshots?: AgentSkillSnapshot[];
    },
  ): CustomAgentSpec {
    const existing = this.agents.get(agentId);
    if (!existing) {
      throw new Error(`Agent dédié introuvable : "${agentId}".`);
    }
    const now = new Date().toISOString();
    const currentVersion = existing.version ?? 1;
    const origin: CustomAgentOriginSnapshot = existing.origin ?? {
      displayName: existing.displayName,
      role: existing.role,
      systemPrompt: existing.systemPrompt,
      skills: [...(existing.skills ?? [])],
      defaultModelTier: existing.defaultModelTier,
      toolsAccess: existing.toolsAccess,
      webAccess: Boolean(existing.webAccess ?? false),
      capturedAt: existing.createdAt || now,
    };

    const prevSnapshot: CustomAgentRelease = {
      version: currentVersion,
      displayName: existing.displayName,
      role: existing.role,
      systemPrompt: existing.systemPrompt,
      skills: [...(existing.skills ?? [])],
      webAccess: Boolean(existing.webAccess ?? false),
      changelog:
        currentVersion === 1
          ? 'Version initiale'
          : `Archive avant release v${currentVersion + 1}`,
      evalScore: existing.lastEvalScore,
      skillSnapshots:
        input.skillSnapshots && input.skillSnapshots.length > 0
          ? input.skillSnapshots
          : undefined,
      createdAt: existing.updatedAt || existing.createdAt || now,
    };
    const priorReleases = (existing.releases ?? []).filter((r) => r.version !== currentVersion);
    const nextReleases = [prevSnapshot, ...priorReleases].slice(0, 10);
    const nextSkills = Array.isArray(input.skills)
      ? Array.from(
          new Set(
            input.skills
              .map((s) => String(s).trim())
              .filter(Boolean)
              .slice(0, 8),
          ),
        )
      : existing.skills ?? [];

    const updated: CustomAgentSpec = {
      ...existing,
      displayName: (input.displayName ?? existing.displayName).trim().slice(0, 64) || existing.displayName,
      role: (input.role ?? existing.role).trim().slice(0, 180) || existing.role,
      systemPrompt: (input.systemPrompt || existing.systemPrompt).trim().slice(0, 6000),
      skills: nextSkills,
      webAccess:
        input.webAccess !== undefined
          ? Boolean(input.webAccess)
          : Boolean(existing.webAccess ?? false),
      version: currentVersion + 1,
      lastEvalScore:
        typeof input.evalScore === 'number' && Number.isFinite(input.evalScore)
          ? Math.max(0, Math.min(100, Math.round(input.evalScore)))
          : existing.lastEvalScore,
      lastOptimizedAt: now,
      origin,
      releases: nextReleases,
      updatedAt: now,
    };

    this.agents.set(agentId, updated);
    this.persist();
    return updated;
  }

  /**
   * Restaure une version précédente archivée dans `releases` de manière non destructive
   * (la version active avant rollback est archivée à son tour).
   */
  rollbackRelease(agentId: string, targetVersion: number): CustomAgentSpec {
    const existing = this.agents.get(agentId);
    if (!existing) {
      throw new Error(`Agent dédié introuvable : "${agentId}".`);
    }
    const target = (existing.releases ?? []).find((r) => r.version === targetVersion);
    if (!target) {
      throw new Error(`Release v${targetVersion} introuvable pour l’agent "${agentId}".`);
    }
    return this.publishRelease(agentId, {
      displayName: target.displayName,
      role: target.role,
      systemPrompt: target.systemPrompt,
      skills: target.skills,
      webAccess: target.webAccess ?? existing.webAccess ?? false,
      changelog: `Rollback vers v${target.version}`,
      evalScore: target.evalScore,
    });
  }

  /**
   * Réinitialise proprement l'agent à sa version v1 d'origine (snapshot `origin` immuable) :
   * remet `version = 1`, purge l'historique `releases = []` et efface `lastEvalScore` / `lastOptimizedAt`,
   * tout en renvoyant les snapshots de skills à restaurer/nettoyer.
   */
  resetToOrigin(agentId: string): {
    agent: CustomAgentSpec;
    snapshotsToRestore: AgentSkillSnapshot[];
  } {
    const existing = this.agents.get(agentId);
    if (!existing) {
      throw new Error(`Agent dédié introuvable : "${agentId}".`);
    }
    const now = new Date().toISOString();
    const oldestRelease = (existing.releases ?? [])
      .slice()
      .sort((a, b) => a.version - b.version)[0];
    const origin: CustomAgentOriginSnapshot = existing.origin ?? (oldestRelease
      ? {
          displayName: oldestRelease.displayName,
          role: oldestRelease.role,
          systemPrompt: oldestRelease.systemPrompt,
          skills: [...(oldestRelease.skills ?? [])],
          defaultModelTier: existing.defaultModelTier,
          toolsAccess: existing.toolsAccess,
          webAccess: oldestRelease.webAccess ?? false,
          capturedAt: oldestRelease.createdAt,
        }
      : {
          displayName: existing.displayName,
          role: existing.role,
          systemPrompt: existing.systemPrompt,
          skills: [...(existing.skills ?? [])],
          defaultModelTier: existing.defaultModelTier,
          toolsAccess: existing.toolsAccess,
          webAccess: Boolean(existing.webAccess ?? false),
          capturedAt: existing.createdAt,
        });

    // Collecte chronologiquement (du plus ancien au plus récent) le 1er état d'origine de chaque skill muté
    const earliestBySkill = new Map<string, AgentSkillSnapshot>();
    const orderedReleases = (existing.releases ?? [])
      .slice()
      .sort((a, b) => a.version - b.version);
    for (const rel of orderedReleases) {
      for (const snap of rel.skillSnapshots ?? []) {
        if (!earliestBySkill.has(snap.name)) {
          earliestBySkill.set(snap.name, snap);
        }
      }
    }

    const resetRecord: CustomAgentSpec = {
      ...existing,
      displayName: origin.displayName,
      role: origin.role,
      systemPrompt: origin.systemPrompt,
      skills: [...origin.skills],
      toolsAccess: origin.toolsAccess,
      defaultModelTier: origin.defaultModelTier,
      webAccess: Boolean(origin.webAccess),
      version: 1,
      lastEvalScore: undefined,
      lastOptimizedAt: undefined,
      origin,
      releases: [],
      updatedAt: now,
    };

    this.agents.set(agentId, resetRecord);
    this.persist();

    return {
      agent: resetRecord,
      snapshotsToRestore: Array.from(earliestBySkill.values()),
    };
  }

  update(
    agentId: string,
    patch: Partial<Omit<CreateCustomAgentInput, 'id'>>,
  ): CustomAgentSpec {
    const existing = this.agents.get(agentId);
    if (!existing) {
      throw new Error(`Agent dédié introuvable : "${agentId}".`);
    }
    return this.upsert({
      id: existing.id,
      displayName: patch.displayName ?? existing.displayName,
      role: patch.role ?? existing.role,
      systemPrompt: patch.systemPrompt ?? existing.systemPrompt,
      scope: patch.scope ?? existing.scope,
      folderId: patch.folderId !== undefined ? patch.folderId : existing.folderId,
      skills: patch.skills ?? existing.skills,
      defaultModelTier: patch.defaultModelTier ?? existing.defaultModelTier,
      preferredTarget: patch.preferredTarget ?? existing.preferredTarget,
      toolsAccess: patch.toolsAccess ?? existing.toolsAccess,
      webAccess: patch.webAccess !== undefined ? patch.webAccess : existing.webAccess,
    });
  }

  remove(agentId: string): boolean {
    const existed = this.agents.delete(agentId);
    if (existed) this.persist();
    return existed;
  }

  importRecord(agent: CustomAgentSpec, overwrite = false): 'created' | 'updated' | 'skipped' {
    const existing = this.agents.get(agent.id);
    if (existing) {
      if (!overwrite || existing.scope !== agent.scope) {
        return 'skipped';
      }
    }
    this.agents.set(agent.id, {
      ...agent,
      updatedAt: agent.updatedAt || new Date().toISOString(),
    });
    this.persist();
    return existing ? 'updated' : 'created';
  }

  detachDeletedFolders(removedFolderIds: string[]): number {
    if (removedFolderIds.length === 0) return 0;
    const set = new Set(removedFolderIds);
    let touched = 0;
    for (const a of this.agents.values()) {
      if (a.folderId && set.has(a.folderId)) {
        a.folderId = null;
        a.updatedAt = new Date().toISOString();
        touched += 1;
      }
    }
    if (touched > 0) this.persist();
    return touched;
  }
}
