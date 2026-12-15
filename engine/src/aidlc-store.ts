import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { Mode } from './types.js';

export type AidlcPhase = 'inception' | 'construction' | 'operations';
export type AidlcBoltStatus = 'planned' | 'in_progress' | 'verified' | 'closed';

export interface AidlcUnit {
  id: string;
  name: string;
  description: string;
}

export interface AidlcAdr {
  id: string;
  title: string;
  decision: string;
  createdAt: string;
}

export interface AidlcBoltProof {
  ok: boolean;
  exitCode: number;
  command: string;
  outputPreview: string;
  gitDiffStat?: string;
  verifiedAt: string;
}

export interface AidlcBolt {
  id: string;
  unitId?: string;
  title: string;
  acceptanceCriteria: string[];
  status: AidlcBoltStatus;
  verifyCommand?: string;
  lastProof?: AidlcBoltProof;
  createdAt: string;
  updatedAt: string;
}

export interface AidlcProject {
  folderId: string;
  mode: Mode;
  phase: AidlcPhase;
  intent: string;
  units: AidlcUnit[];
  bolts: AidlcBolt[];
  adrs: AidlcAdr[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Registre souverain AI-DLC (« Proof-Carrying Bolt ») par dossier projet.
 * Stocké en chmod 0600 dans state/aidlc.json avec isolation PRO / PERSO.
 * Règle dure : un Bolt ne peut jamais passer en `closed` sans `lastProof.ok === true`.
 */
export class AidlcStore {
  private readonly filePath?: string;
  private readonly projects = new Map<string, AidlcProject>();

  constructor(stateDir?: string) {
    if (stateDir) {
      this.filePath = path.join(path.resolve(stateDir), 'aidlc.json');
      this.load();
    }
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const items = JSON.parse(raw) as AidlcProject[];
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (item?.folderId && (item.mode === 'pro' || item.mode === 'perso')) {
          this.projects.set(item.folderId, item);
        }
      }
    } catch {
      // Ignore fichier corrompu
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    atomicWriteJsonSync(this.filePath, Array.from(this.projects.values()));
  }

  get(folderId: string): AidlcProject | undefined {
    return this.projects.get(folderId);
  }

  listByMode(mode: Mode): AidlcProject[] {
    return Array.from(this.projects.values()).filter((p) => p.mode === mode);
  }

  importProject(project: AidlcProject, overwrite = false): 'created' | 'updated' | 'skipped' {
    const existing = this.projects.get(project.folderId);
    if (existing) {
      if (!overwrite || existing.mode !== project.mode) {
        return 'skipped';
      }
    }
    this.projects.set(project.folderId, {
      ...project,
      updatedAt: project.updatedAt || new Date().toISOString(),
    });
    this.persist();
    return existing ? 'updated' : 'created';
  }

  upsertProject(input: {
    folderId: string;
    mode: Mode;
    phase?: AidlcPhase;
    intent?: string;
    units?: Array<{ id?: string; name: string; description?: string }>;
    adrs?: Array<{ id?: string; title: string; decision: string }>;
  }): AidlcProject {
    const existing = this.projects.get(input.folderId);
    const now = new Date().toISOString();

    const units: AidlcUnit[] = Array.isArray(input.units)
      ? input.units
          .filter((u) => typeof u?.name === 'string' && u.name.trim())
          .slice(0, 20)
          .map((u, idx) => ({
            id: u.id?.trim() || `unit_${idx + 1}`,
            name: u.name.trim().slice(0, 100),
            description: (u.description ?? '').trim().slice(0, 400),
          }))
      : existing?.units ?? [];

    const adrs: AidlcAdr[] = Array.isArray(input.adrs)
      ? input.adrs
          .filter((a) => typeof a?.title === 'string' && a.title.trim())
          .slice(0, 30)
          .map((a) => ({
            id: a.id?.trim() || `adr_${crypto.randomBytes(3).toString('hex')}`,
            title: a.title.trim().slice(0, 120),
            decision: (a.decision ?? '').trim().slice(0, 600),
            createdAt: now,
          }))
      : existing?.adrs ?? [];

    const project: AidlcProject = {
      folderId: input.folderId,
      mode: existing?.mode ?? input.mode,
      phase: input.phase ?? existing?.phase ?? 'inception',
      intent: input.intent !== undefined ? input.intent.trim().slice(0, 2000) : existing?.intent ?? '',
      units,
      bolts: existing?.bolts ?? [],
      adrs,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.projects.set(input.folderId, project);
    this.persist();
    return project;
  }

  addBolt(
    folderId: string,
    mode: Mode,
    input: {
      title: string;
      unitId?: string;
      acceptanceCriteria?: string[];
      verifyCommand?: string;
    },
  ): { project: AidlcProject; bolt: AidlcBolt } {
    const title = input.title.trim().slice(0, 140);
    if (!title) throw new Error('Le titre du Bolt AI-DLC est requis.');
    const project = this.projects.get(folderId) ?? this.upsertProject({ folderId, mode });
    const now = new Date().toISOString();
    const bolt: AidlcBolt = {
      id: `bolt_${crypto.randomBytes(3).toString('hex')}`,
      unitId: input.unitId?.trim() || undefined,
      title,
      acceptanceCriteria: (input.acceptanceCriteria ?? [])
        .map((c) => String(c).trim().slice(0, 240))
        .filter(Boolean)
        .slice(0, 12),
      status: 'planned',
      verifyCommand: input.verifyCommand?.trim().slice(0, 400) || undefined,
      createdAt: now,
      updatedAt: now,
    };
    project.bolts.push(bolt);
    if (project.phase === 'inception') {
      project.phase = 'construction';
    }
    project.updatedAt = now;
    this.persist();
    return { project, bolt };
  }

  recordBoltProof(
    folderId: string,
    boltId: string,
    proof: AidlcBoltProof,
  ): { project: AidlcProject; bolt: AidlcBolt } {
    const project = this.projects.get(folderId);
    if (!project) throw new Error(`Aucun projet AI-DLC pour le dossier "${folderId}".`);
    const bolt = project.bolts.find((b) => b.id === boltId);
    if (!bolt) throw new Error(`Bolt introuvable : "${boltId}".`);
    bolt.lastProof = proof;
    bolt.status = proof.ok ? 'verified' : 'in_progress';
    bolt.updatedAt = proof.verifiedAt;
    project.updatedAt = proof.verifiedAt;
    this.persist();
    return { project, bolt };
  }

  /**
   * Clôture un Bolt UNIQUEMENT si la dernière preuve automatisée (`lastProof.ok`) est verte.
   */
  closeBolt(
    folderId: string,
    boltId: string,
  ): { project: AidlcProject; bolt: AidlcBolt } {
    const project = this.projects.get(folderId);
    if (!project) throw new Error(`Aucun projet AI-DLC pour le dossier "${folderId}".`);
    const bolt = project.bolts.find((b) => b.id === boltId);
    if (!bolt) throw new Error(`Bolt introuvable : "${boltId}".`);
    if (!bolt.lastProof?.ok) {
      const err = new Error(
        `Clôture refusée (Proof-Carrying Bolt) : le Bolt "${bolt.title}" n’a aucune preuve verte (build/tests exit 0). Exécute d’abord bolt_verify.`,
      ) as Error & { code?: string };
      err.code = 'BOLT_PROOF_REQUIRED';
      throw err;
    }
    const now = new Date().toISOString();
    bolt.status = 'closed';
    bolt.updatedAt = now;
    project.updatedAt = now;
    this.persist();
    return { project, bolt };
  }

  removeFolders(folderIds: string[]): number {
    let removed = 0;
    for (const id of folderIds) {
      if (this.projects.delete(id)) removed += 1;
    }
    if (removed > 0) this.persist();
    return removed;
  }

  formatPromptContext(folderId: string): string | null {
    const p = this.projects.get(folderId);
    if (!p) return null;
    const lines: string[] = [
      `## Projet AI-DLC actif (Phase : ${p.phase.toUpperCase()})`,
      ...(p.intent ? [`- **Intent :** ${p.intent}`] : []),
    ];
    if (p.units.length > 0) {
      lines.push(`- **Units (${p.units.length}) :** ${p.units.map((u) => u.name).join(', ')}`);
    }
    if (p.bolts.length > 0) {
      lines.push('- **Bolts (Proof-Carrying) :**');
      for (const b of p.bolts.slice(-6)) {
        const badge =
          b.status === 'closed'
            ? '✅ CLOS'
            : b.lastProof?.ok
              ? '✓ VÉRIFIÉ'
              : b.lastProof
                ? `❌ ÉCHEC (exit ${b.lastProof.exitCode})`
                : '⏳ NON VÉRIFIÉ';
        lines.push(`  - [${badge}] ${b.title} (id=${b.id})`);
      }
    }
    if (p.adrs.length > 0) {
      lines.push('- **ADRs validés :**');
      for (const a of p.adrs.slice(-5)) {
        lines.push(`  - ${a.title} : ${a.decision}`);
      }
    }
    return lines.join('\n');
  }
}
