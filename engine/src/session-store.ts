import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { Mode, SessionRecord } from './types.js';

export interface SessionIndexEntry {
  id: string;
  mode: Mode;
  folderId: string | null;
  customTitle?: string;
  archived?: boolean;
  updatedAt: string;
  messageCount: number;
}

const EPHEMERAL_KB_PLACEHOLDER =
  '[contenu KB distant éphémère — consulté en RAM uniquement, non persisté localement]';

/**
 * Empêche toute copie locale silencieuse sur disque (`state/sessions/*.json`)
 * des contenus lus depuis un Knowledge Hub distant (règle zéro-copie locale).
 */
export function sanitizeSessionForPersistence(session: SessionRecord): SessionRecord {
  let mutated = false;
  const sanitizedMessages = session.messages.map((msg) => {
    if (!msg.executedConnectors || msg.executedConnectors.length === 0) return msg;
    const hasEphemeral = msg.executedConnectors.some((c) => c.ephemeralRemote);
    if (!hasEphemeral) return msg;
    mutated = true;
    return {
      ...msg,
      executedConnectors: msg.executedConnectors.map((c) =>
        c.ephemeralRemote
          ? { ...c, outputPreview: EPHEMERAL_KB_PLACEHOLDER }
          : c,
      ),
    };
  });

  let sanitizedCheckpoint = session.lastReActCheckpoint;
  if (sanitizedCheckpoint?.agenticTail?.length) {
    const hasKbBlock = sanitizedCheckpoint.agenticTail.some((item) =>
      /\bkb_(?:read|grep|search|tree|history|get_download_url)\b/.test(item.content),
    );
    if (hasKbBlock) {
      mutated = true;
      sanitizedCheckpoint = {
        ...sanitizedCheckpoint,
        agenticTail: sanitizedCheckpoint.agenticTail.map((item) =>
          /\bkb_(?:read|grep|search|tree|history|get_download_url)\b/.test(item.content)
            ? { ...item, content: EPHEMERAL_KB_PLACEHOLDER }
            : item,
        ),
      };
    }
  }

  if (!mutated) return session;
  return {
    ...session,
    messages: sanitizedMessages,
    ...(sanitizedCheckpoint ? { lastReActCheckpoint: sanitizedCheckpoint } : {}),
  };
}

function safeSessionFilename(sessionId: string): string {
  const clean = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!clean || clean === '.' || clean === '..') {
    throw new Error(`Identifiant de session invalide : "${sessionId}".`);
  }
  return `${clean}.json`;
}

/**
 * Stockage souverain 1 fichier par session (state/sessions/<id>.json + sessions-index.json)
 * avec migration transparente et non destructive depuis l'ancien state/sessions.json monolithique.
 * Évite toute réécriture globale synchrone à chaque tour de conversation.
 */
export class SessionStore {
  private readonly stateDir?: string;
  private readonly sessionsDir?: string;
  private readonly indexFile?: string;
  private readonly legacyFile?: string;

  constructor(stateDir?: string) {
    if (stateDir) {
      this.stateDir = path.resolve(stateDir);
      this.sessionsDir = path.join(this.stateDir, 'sessions');
      this.indexFile = path.join(this.stateDir, 'sessions-index.json');
      this.legacyFile = path.join(this.stateDir, 'sessions.json');
    }
  }

  private ensureDir(): void {
    if (!this.sessionsDir) return;
    if (!fs.existsSync(this.sessionsDir)) {
      fs.mkdirSync(this.sessionsDir, { recursive: true, mode: 0o700 });
    }
  }

  private buildIndexEntry(rec: SessionRecord): SessionIndexEntry {
    return {
      id: rec.id,
      mode: rec.mode,
      folderId: rec.folderId ?? null,
      ...(rec.customTitle ? { customTitle: rec.customTitle } : {}),
      ...(rec.archived ? { archived: true } : {}),
      updatedAt: rec.updatedAt,
      messageCount: rec.messages.length,
    };
  }

  private writeIndex(sessions: Iterable<SessionRecord>): void {
    if (!this.indexFile) return;
    const entries: SessionIndexEntry[] = [];
    for (const s of sessions) {
      entries.push(this.buildIndexEntry(s));
    }
    entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    atomicWriteJsonSync(this.indexFile, entries);
  }

  /**
   * Charge toutes les sessions depuis state/sessions/*.json.
   * Si l'ancien state/sessions.json existe encore et que sessions/ est vide/absent,
   * migre automatiquement chaque session vers son fichier individuel et renomme
   * l'ancien fichier en sessions.json.migrated.
   */
  loadAll(): SessionRecord[] {
    if (!this.stateDir || !this.sessionsDir) return [];
    const results = new Map<string, SessionRecord>();

    if (fs.existsSync(this.sessionsDir)) {
      const files = fs
        .readdirSync(this.sessionsDir)
        .filter((f) => f.endsWith('.json') && !f.endsWith('.tmp'));
      for (const file of files) {
        try {
          const raw = fs.readFileSync(path.join(this.sessionsDir, file), 'utf8');
          const rec = JSON.parse(raw) as SessionRecord;
          if (rec?.id && (rec.mode === 'pro' || rec.mode === 'perso')) {
            results.set(rec.id, rec);
          }
        } catch {
          // Ignore un fichier corrompu isolé sans bloquer les autres sessions
        }
      }
    }

    // Migration transparente depuis l'ancien fichier monolithique sessions.json
    if (this.legacyFile && fs.existsSync(this.legacyFile)) {
      try {
        const raw = fs.readFileSync(this.legacyFile, 'utf8');
        const legacyRecords = JSON.parse(raw) as SessionRecord[];
        if (Array.isArray(legacyRecords)) {
          this.ensureDir();
          for (const rec of legacyRecords) {
            if (rec?.id && (rec.mode === 'pro' || rec.mode === 'perso') && !results.has(rec.id)) {
              results.set(rec.id, rec);
              const target = path.join(this.sessionsDir, safeSessionFilename(rec.id));
              atomicWriteJsonSync(target, rec);
            }
          }
          this.writeIndex(results.values());
          const backupPath = `${this.legacyFile}.migrated`;
          if (!fs.existsSync(backupPath)) {
            fs.renameSync(this.legacyFile, backupPath);
          } else {
            fs.unlinkSync(this.legacyFile);
          }
        }
      } catch {
        // Ne bloque jamais le démarrage si l'ancien fichier est illisible
      }
    }

    return Array.from(results.values());
  }

  saveOne(session: SessionRecord, allSessions: Iterable<SessionRecord>): void {
    if (!this.sessionsDir) return;
    this.ensureDir();
    const target = path.join(this.sessionsDir, safeSessionFilename(session.id));
    atomicWriteJsonSync(target, sanitizeSessionForPersistence(session));
    this.writeIndex(allSessions);
  }

  saveMany(dirtySessions: Iterable<SessionRecord>, allSessions: Iterable<SessionRecord>): void {
    if (!this.sessionsDir) return;
    this.ensureDir();
    for (const s of dirtySessions) {
      const target = path.join(this.sessionsDir, safeSessionFilename(s.id));
      atomicWriteJsonSync(target, sanitizeSessionForPersistence(s));
    }
    this.writeIndex(allSessions);
  }

  removeOne(sessionId: string, remainingSessions: Iterable<SessionRecord>): void {
    if (!this.sessionsDir) return;
    const target = path.join(this.sessionsDir, safeSessionFilename(sessionId));
    if (fs.existsSync(target)) {
      try {
        fs.unlinkSync(target);
      } catch {
        // Ignore
      }
    }
    this.writeIndex(remainingSessions);
  }
}
