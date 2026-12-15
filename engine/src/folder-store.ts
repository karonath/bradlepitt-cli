import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import {
  ContextPin,
  ContextPinKind,
  FolderRecord,
  Mode,
  PolicyError,
} from './types.js';

export const MAX_FOLDER_DEPTH = 3; // Racine (0) -> Sous-dossier (1) -> Sous-sous-dossier (2)

export interface CreateFolderInput {
  name: string;
  mode: Mode;
  parentId?: string | null;
  brief?: string;
  workspacePath?: string;
}

/**
 * Gestionnaire de Dossiers & Sous-dossiers hiérarchiques :
 * - Chaque dossier est définitivement verrouillé PRO ou PERSO.
 * - Un sous-dossier DOIT avoir le même mode que son parent (étanchéité PRO <-> PERSO en dur).
 * - Suppression en cascade récursive retournant tous les dossiers supprimés.
 */
export class FolderStore {
  private readonly filePath?: string;
  private readonly folders = new Map<string, FolderRecord>();

  constructor(stateDir?: string) {
    if (stateDir) {
      this.filePath = path.join(path.resolve(stateDir), 'folders.json');
      this.load();
    }
  }

  list(mode?: Mode): FolderRecord[] {
    const all = Array.from(this.folders.values());
    const filtered = mode ? all.filter((f) => f.mode === mode) : all;
    return filtered.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }

  get(folderId: string): FolderRecord | undefined {
    return this.folders.get(folderId);
  }

  getDepth(folderId: string): number {
    let depth = 0;
    let cur = this.folders.get(folderId);
    const seen = new Set<string>();
    while (cur && cur.parentId && !seen.has(cur.id)) {
      seen.add(cur.id);
      depth += 1;
      cur = this.folders.get(cur.parentId);
    }
    return depth;
  }

  /**
   * Retourne la chaîne des ancêtres ordonnée du dossier racine jusqu'au dossier actif inclus.
   */
  getAncestorChain(folderId: string | null | undefined): FolderRecord[] {
    if (!folderId) return [];
    const chain: FolderRecord[] = [];
    const seen = new Set<string>();
    let cur = this.folders.get(folderId);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift(cur);
      cur = cur.parentId ? this.folders.get(cur.parentId) : undefined;
    }
    return chain;
  }

  /**
   * Retourne le workspacePath effectif d'un dossier (hérité en cascade depuis son parent le plus proche).
   */
  getEffectiveWorkspacePath(folderId: string | null | undefined): string | undefined {
    const chain = this.getAncestorChain(folderId);
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const ws = chain[i]?.workspacePath?.trim();
      if (ws) return ws;
    }
    return undefined;
  }

  /**
   * Retourne [folderId, ...tous les sous-dossiers récursifs].
   */
  getSubtreeIds(folderId: string): string[] {
    if (!this.folders.has(folderId)) return [];
    const result: string[] = [folderId];
    const queue: string[] = [folderId];
    while (queue.length > 0) {
      const parent = queue.shift()!;
      for (const f of this.folders.values()) {
        if (f.parentId === parent && !result.includes(f.id)) {
          result.push(f.id);
          queue.push(f.id);
        }
      }
    }
    return result;
  }

  create(input: CreateFolderInput): FolderRecord {
    const name = input.name.trim().slice(0, 80);
    if (!name) {
      throw new Error('Le nom du dossier est requis.');
    }

    const parentId = input.parentId || null;
    if (parentId) {
      const parent = this.folders.get(parentId);
      if (!parent) {
        throw new Error(`Dossier parent introuvable : "${parentId}".`);
      }
      if (parent.mode !== input.mode) {
        throw new PolicyError(
          'POLICY_SESSION_MODE_LOCKED',
          `Étanchéité PRO/PERSO : impossible de créer un sous-dossier ${input.mode.toUpperCase()} dans un dossier ${parent.mode.toUpperCase()}.`,
          { parentMode: parent.mode, targetMode: input.mode },
        );
      }
      if (this.getDepth(parentId) + 1 >= MAX_FOLDER_DEPTH) {
        throw new Error(`Profondeur maximale atteinte (${MAX_FOLDER_DEPTH} niveaux de dossiers).`);
      }
    }

    const now = new Date().toISOString();
    const ws = (input.workspacePath ?? '').trim().slice(0, 500);
    const record: FolderRecord = {
      id: `fld_${crypto.randomBytes(4).toString('hex')}`,
      name,
      mode: input.mode,
      locked: true,
      parentId,
      brief: (input.brief ?? '').trim().slice(0, 1500),
      ...(ws ? { workspacePath: ws } : {}),
      pins: [],
      createdAt: now,
      updatedAt: now,
    };

    this.folders.set(record.id, record);
    this.persist();
    return record;
  }

  update(
    folderId: string,
    patch: { name?: string; brief?: string; workspacePath?: string; liveWatch?: boolean },
  ): FolderRecord {
    const folder = this.folders.get(folderId);
    if (!folder) {
      throw new Error(`Dossier introuvable : "${folderId}".`);
    }
    if (typeof patch.name === 'string' && patch.name.trim().length > 0) {
      folder.name = patch.name.trim().slice(0, 80);
    }
    if (typeof patch.brief === 'string') {
      folder.brief = patch.brief.trim().slice(0, 1500);
    }
    if (typeof patch.workspacePath === 'string') {
      const ws = patch.workspacePath.trim().slice(0, 500);
      if (ws) folder.workspacePath = ws;
      else {
        delete folder.workspacePath;
        folder.liveWatch = false;
      }
    }
    if (typeof patch.liveWatch === 'boolean') {
      folder.liveWatch = Boolean(patch.liveWatch && folder.workspacePath);
    }
    folder.updatedAt = new Date().toISOString();
    this.persist();
    return folder;
  }

  addPin(folderId: string, text: string, kind: ContextPinKind = 'decision'): FolderRecord {
    const folder = this.folders.get(folderId);
    if (!folder) {
      throw new Error(`Dossier introuvable : "${folderId}".`);
    }
    const clean = text.trim().slice(0, 200);
    if (!clean) {
      throw new Error('Le texte de l’épingle est requis.');
    }
    const pin: ContextPin = {
      id: `fpin_${crypto.randomBytes(4).toString('hex')}`,
      text: clean,
      kind,
      createdAt: new Date().toISOString(),
    };
    folder.pins.push(pin);
    folder.updatedAt = new Date().toISOString();
    this.persist();
    return folder;
  }

  removePin(folderId: string, pinId: string): FolderRecord {
    const folder = this.folders.get(folderId);
    if (!folder) {
      throw new Error(`Dossier introuvable : "${folderId}".`);
    }
    folder.pins = folder.pins.filter((p) => p.id !== pinId);
    folder.updatedAt = new Date().toISOString();
    this.persist();
    return folder;
  }

  /**
   * Archive ou désarchive un dossier (et tout son sous-arbre).
   * Lors d'un désarchivage, restaure aussi les ancêtres archivés afin que le dossier redevienne visible.
   */
  setArchived(
    folderId: string,
    archived: boolean,
  ): { folder: FolderRecord; affectedFolderIds: string[] } {
    const target = this.folders.get(folderId);
    if (!target) {
      throw new Error(`Dossier introuvable : "${folderId}".`);
    }
    const now = new Date().toISOString();
    const affected = new Set<string>(this.getSubtreeIds(folderId));
    if (!archived) {
      for (const anc of this.getAncestorChain(folderId)) {
        affected.add(anc.id);
      }
    }
    for (const id of affected) {
      const f = this.folders.get(id);
      if (!f) continue;
      if (archived) {
        f.archived = true;
        f.archivedAt = now;
      } else {
        delete f.archived;
        delete f.archivedAt;
      }
      f.updatedAt = now;
    }
    this.persist();
    return { folder: target, affectedFolderIds: Array.from(affected) };
  }

  /**
   * Supprime récursivement le dossier et tous ses sous-dossiers.
   * Retourne le mode et tous les IDs supprimés pour déclencher la purge en cascade
   * des sessions, fiches mémoire et vecteurs associés.
   */
  removeCascade(folderId: string): { mode: Mode; removedFolderIds: string[] } | null {
    const target = this.folders.get(folderId);
    if (!target) return null;

    const subtreeIds = this.getSubtreeIds(folderId);
    for (const id of subtreeIds) {
      this.folders.delete(id);
    }
    this.persist();
    return { mode: target.mode, removedFolderIds: subtreeIds };
  }

  importRecord(record: FolderRecord, overwrite = false): 'created' | 'updated' | 'skipped' {
    const existing = this.folders.get(record.id);
    if (existing) {
      if (!overwrite || existing.mode !== record.mode) {
        return 'skipped';
      }
    }
    const clean: FolderRecord = {
      ...record,
      locked: true,
      parentId: record.parentId ?? null,
      brief: (record.brief ?? '').slice(0, 1500),
      liveWatch: false, // Opt-in explicite par machine lors d'une restauration
      pins: Array.isArray(record.pins) ? record.pins : [],
      createdAt: record.createdAt || new Date().toISOString(),
      updatedAt: record.updatedAt || new Date().toISOString(),
    };
    this.folders.set(clean.id, clean);
    this.persist();
    return existing ? 'updated' : 'created';
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const items = JSON.parse(raw) as FolderRecord[];
      for (const item of items) {
        if (item?.id && (item.mode === 'pro' || item.mode === 'perso')) {
          this.folders.set(item.id, {
            ...item,
            locked: true,
            parentId: item.parentId ?? null,
            brief: item.brief ?? '',
            pins: Array.isArray(item.pins) ? item.pins : [],
          });
        }
      }
    } catch {
      // Repart proprement
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    atomicWriteJsonSync(this.filePath, Array.from(this.folders.values()));
  }
}
