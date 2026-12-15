import { CustomAgentStore } from '../agent-store.js';
import { AidlcStore } from '../aidlc-store.js';
import { FolderStore } from '../folder-store.js';
import { MemoryStore } from '../memory-store.js';
import { SessionStore } from '../session-store.js';
import { Mode, SessionRecord } from '../types.js';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  BradBackupEnvelope,
  decryptVaultBackup,
  encryptVaultBackup,
  VaultBackupCounts,
  VaultBackupImportReport,
} from '../vault-backup.js';

export interface VaultBackupServiceDeps {
  folderStore: FolderStore;
  sessions: Map<string, SessionRecord>;
  sessionStore: SessionStore;
  memoryStore: MemoryStore;
  agentStore: CustomAgentStore;
  aidlcStore: AidlcStore;
}

export function exportEncryptedVaultBackupWithDeps(
  deps: VaultBackupServiceDeps,
  mode: Mode,
  passphrase: string,
): { fileName: string; envelope: BradBackupEnvelope } {
  const createdAt = new Date().toISOString();
  const folders = deps.folderStore.list(mode);
  const sessions = Array.from(deps.sessions.values()).filter((s) => s.mode === mode);
  const memories = deps.memoryStore.list(mode);
  const agents = deps.agentStore.list().filter((a) => a.scope === mode);
  const aidlcProjects = deps.aidlcStore.listByMode(mode);

  const envelope = encryptVaultBackup(
    {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      mode,
      createdAt,
      folders,
      sessions,
      memories,
      agents,
      aidlcProjects,
    },
    passphrase,
  );
  const stamp = createdAt.slice(0, 10);
  return {
    fileName: `bradlepitt-${mode}-${stamp}.bradbackup`,
    envelope,
  };
}

export function inspectEncryptedVaultBackupWithDeps(
  rawEnvelope: unknown,
  passphrase: string,
  expectedMode?: Mode,
): { mode: Mode; createdAt: string; counts: VaultBackupCounts } {
  const payload = decryptVaultBackup(rawEnvelope, passphrase, expectedMode);
  return {
    mode: payload.mode,
    createdAt: payload.createdAt,
    counts: {
      folders: payload.folders.length,
      sessions: payload.sessions.length,
      memories: payload.memories.length,
      agents: payload.agents.length,
      aidlcProjects: payload.aidlcProjects.length,
    },
  };
}

export function importEncryptedVaultBackupWithDeps(
  deps: VaultBackupServiceDeps,
  rawEnvelope: unknown,
  passphrase: string,
  targetMode: Mode,
  options: { conflictPolicy?: 'skip' | 'overwrite' } = {},
): VaultBackupImportReport {
  const conflictPolicy = options.conflictPolicy === 'overwrite' ? 'overwrite' : 'skip';
  const overwrite = conflictPolicy === 'overwrite';
  const payload = decryptVaultBackup(rawEnvelope, passphrase, targetMode);

  const report: VaultBackupImportReport = {
    mode: targetMode,
    createdAt: payload.createdAt,
    conflictPolicy,
    folders: { created: 0, updated: 0, skipped: 0 },
    sessions: { created: 0, updated: 0, skipped: 0 },
    memories: { created: 0, updated: 0, skipped: 0 },
    agents: { created: 0, updated: 0, skipped: 0 },
    aidlcProjects: { created: 0, updated: 0, skipped: 0 },
  };

  // 1. Dossiers (racines en premier pour préserver la hiérarchie parentId)
  const sortedFolders = [...payload.folders].sort((a, b) => {
    if (!a.parentId && b.parentId) return -1;
    if (a.parentId && !b.parentId) return 1;
    return a.createdAt.localeCompare(b.createdAt);
  });
  for (const f of sortedFolders) {
    const outcome = deps.folderStore.importRecord(f, overwrite);
    report.folders[outcome] += 1;
  }

  // 2. Sessions (uniquement celles du mode cible, jamais d'écrasement cross-mode)
  const importedSessions: SessionRecord[] = [];
  for (const s of payload.sessions) {
    if (s.mode !== targetMode) {
      report.sessions.skipped += 1;
      continue;
    }
    const existing = deps.sessions.get(s.id);
    if (existing) {
      if (!overwrite || existing.mode !== targetMode) {
        report.sessions.skipped += 1;
        continue;
      }
      report.sessions.updated += 1;
    } else {
      report.sessions.created += 1;
    }
    const cleanSession: SessionRecord = {
      ...s,
      mode: targetMode,
      locked: true,
      messages: Array.isArray(s.messages) ? s.messages : [],
      pins: Array.isArray(s.pins) ? s.pins : [],
    };
    deps.sessions.set(cleanSession.id, cleanSession);
    importedSessions.push(cleanSession);
  }
  if (importedSessions.length > 0) {
    deps.sessionStore.saveMany(importedSessions, deps.sessions.values());
  }

  // 3. Fiches Mémoire Hybride (réindexation locale automatique)
  for (const m of payload.memories) {
    const outcome = deps.memoryStore.importNote(m, overwrite);
    report.memories[outcome] += 1;
  }

  // 4. Agents dédiés du mode
  for (const a of payload.agents) {
    const outcome = deps.agentStore.importRecord(a, overwrite);
    report.agents[outcome] += 1;
  }

  // 5. Projets AI-DLC
  for (const p of payload.aidlcProjects) {
    const outcome = deps.aidlcStore.importProject(p, overwrite);
    report.aidlcProjects[outcome] += 1;
  }

  return report;
}
