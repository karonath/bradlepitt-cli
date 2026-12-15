import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { AidlcProject } from './aidlc-store.js';
import {
  CustomAgentSpec,
  FolderRecord,
  MemoryNote,
  Mode,
  PolicyError,
  SessionRecord,
} from './types.js';

export const BACKUP_FORMAT = 'bradlepitt-vault-backup' as const;
export const BACKUP_VERSION = 1 as const;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;
const MIN_PASSPHRASE_LENGTH = 8;

export interface VaultBackupCounts {
  folders: number;
  sessions: number;
  memories: number;
  agents: number;
  aidlcProjects: number;
}

export interface VaultBackupPayload {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  mode: Mode;
  createdAt: string;
  folders: FolderRecord[];
  sessions: SessionRecord[];
  memories: MemoryNote[];
  agents: CustomAgentSpec[];
  aidlcProjects: AidlcProject[];
}

export interface BradBackupEnvelope {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  mode: Mode;
  createdAt: string;
  kdf: {
    algorithm: 'scrypt';
    saltB64: string;
    N: number;
    r: number;
    p: number;
    keyLen: number;
  };
  cipher: {
    algorithm: 'aes-256-gcm';
    ivB64: string;
    authTagB64: string;
  };
  aad: string;
  counts: VaultBackupCounts;
  ciphertextB64: string;
}

export interface VaultBackupImportReport {
  mode: Mode;
  createdAt: string;
  conflictPolicy: 'skip' | 'overwrite';
  folders: { created: number; updated: number; skipped: number };
  sessions: { created: number; updated: number; skipped: number };
  memories: { created: number; updated: number; skipped: number };
  agents: { created: number; updated: number; skipped: number };
  aidlcProjects: { created: number; updated: number; skipped: number };
}

function buildAad(version: number, mode: Mode): string {
  return `bradlepitt:v${version}:${mode}`;
}

function deriveKey(
  passphrase: string,
  salt: Buffer,
  N = SCRYPT_N,
  r = SCRYPT_R,
  p = SCRYPT_P,
  keyLen = KEY_LEN,
): Buffer {
  // Limite anti-DoS sur les paramètres KDF issus d'une archive externe
  if (N < 1024 || N > 65536 || (N & (N - 1)) !== 0 || r < 1 || r > 16 || p < 1 || p > 4 || keyLen !== 32) {
    throw new Error('Paramètres KDF scrypt invalides ou hors bornes dans l’archive .bradbackup.');
  }
  return crypto.scryptSync(passphrase, salt, keyLen, {
    N,
    r,
    p,
    maxmem: 128 * 1024 * 1024,
  });
}

export function assertValidPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(
      `Mot de passe trop court : ${MIN_PASSPHRASE_LENGTH} caractères minimum requis pour chiffrer/déchiffrer une sauvegarde .bradbackup.`,
    );
  }
}

/**
 * Chiffre un snapshot strictement mono-mode (PRO ou PERSO) en AES-256-GCM + scrypt + gzip.
 * Le mode est authentifié via AAD GCM : toute tentative de falsification PRO <-> PERSO
 * invalide immédiatement le tag d'authentification.
 */
export function encryptVaultBackup(
  payload: VaultBackupPayload,
  passphrase: string,
): BradBackupEnvelope {
  assertValidPassphrase(passphrase);
  if (payload.mode !== 'pro' && payload.mode !== 'perso') {
    throw new Error('Mode de sauvegarde invalide (pro ou perso requis).');
  }

  // Vérification défensive d'étanchéité avant chiffrement : zéro élément d'un autre mode
  const filtered: VaultBackupPayload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    mode: payload.mode,
    createdAt: payload.createdAt || new Date().toISOString(),
    folders: payload.folders.filter((f) => f.mode === payload.mode),
    sessions: payload.sessions.filter((s) => s.mode === payload.mode),
    memories: payload.memories.filter((m) => m.mode === payload.mode),
    agents: payload.agents.filter((a) => a.scope === payload.mode),
    aidlcProjects: payload.aidlcProjects.filter((p) => p.mode === payload.mode),
  };

  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const aad = buildAad(BACKUP_VERSION, filtered.mode);

  const plaintextJson = Buffer.from(JSON.stringify(filtered), 'utf8');
  const compressed = zlib.gzipSync(plaintextJson, { level: 6 });

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();
  key.fill(0);

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    mode: filtered.mode,
    createdAt: filtered.createdAt,
    kdf: {
      algorithm: 'scrypt',
      saltB64: salt.toString('base64'),
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      keyLen: KEY_LEN,
    },
    cipher: {
      algorithm: 'aes-256-gcm',
      ivB64: iv.toString('base64'),
      authTagB64: authTag.toString('base64'),
    },
    aad,
    counts: {
      folders: filtered.folders.length,
      sessions: filtered.sessions.length,
      memories: filtered.memories.length,
      agents: filtered.agents.length,
      aidlcProjects: filtered.aidlcProjects.length,
    },
    ciphertextB64: encrypted.toString('base64'),
  };
}

export function parseBackupEnvelope(raw: unknown): BradBackupEnvelope {
  const obj =
    typeof raw === 'string'
      ? (JSON.parse(raw) as Record<string, unknown>)
      : (raw as Record<string, unknown>);
  if (!obj || typeof obj !== 'object') {
    throw new Error('Archive .bradbackup invalide (objet JSON attendu).');
  }
  if (obj.format !== BACKUP_FORMAT || obj.version !== BACKUP_VERSION) {
    throw new Error('Format ou version .bradbackup non reconnu.');
  }
  if (obj.mode !== 'pro' && obj.mode !== 'perso') {
    throw new Error('Mode manquant ou invalide dans l’archive .bradbackup.');
  }
  const kdf = obj.kdf as BradBackupEnvelope['kdf'] | undefined;
  const cipher = obj.cipher as BradBackupEnvelope['cipher'] | undefined;
  if (
    !kdf ||
    kdf.algorithm !== 'scrypt' ||
    typeof kdf.saltB64 !== 'string' ||
    !cipher ||
    cipher.algorithm !== 'aes-256-gcm' ||
    typeof cipher.ivB64 !== 'string' ||
    typeof cipher.authTagB64 !== 'string' ||
    typeof obj.ciphertextB64 !== 'string'
  ) {
    throw new Error('En-tête cryptographique .bradbackup incomplet ou corrompu.');
  }
  return obj as unknown as BradBackupEnvelope;
}

/**
 * Déchiffre et authentifie une archive .bradbackup.
 * Si `expectedMode` est fourni et diffère du mode de l'archive, lève un PolicyError dur
 * avant même tout import.
 */
export function decryptVaultBackup(
  rawEnvelope: unknown,
  passphrase: string,
  expectedMode?: Mode,
): VaultBackupPayload {
  assertValidPassphrase(passphrase);
  const env = parseBackupEnvelope(rawEnvelope);

  if (expectedMode && env.mode !== expectedMode) {
    throw new PolicyError(
      'POLICY_DENIED_SCOPE',
      `Étanchéité PRO/PERSO : cette archive appartient au mode ${env.mode.toUpperCase()} et ne peut pas être importée dans ${expectedMode.toUpperCase()}.`,
      { archiveMode: env.mode, targetMode: expectedMode },
    );
  }

  const expectedAad = buildAad(env.version, env.mode);
  if (env.aad !== expectedAad) {
    throw new Error('Intégrité .bradbackup compromise (AAD incohérent avec le mode déclaré).');
  }

  const salt = Buffer.from(env.kdf.saltB64, 'base64');
  const iv = Buffer.from(env.cipher.ivB64, 'base64');
  const authTag = Buffer.from(env.cipher.authTagB64, 'base64');
  const ciphertext = Buffer.from(env.ciphertextB64, 'base64');

  if (salt.length < 16 || iv.length !== 12 || authTag.length !== 16) {
    throw new Error('Paramètres binaires AES-256-GCM invalides.');
  }

  const key = deriveKey(passphrase, salt, env.kdf.N, env.kdf.r, env.kdf.p, env.kdf.keyLen);
  let decompressed: Buffer;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(expectedAad, 'utf8'));
    decipher.setAuthTag(authTag);
    const gz = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    // Protection anti-gzip bomb (32 Mo max décompressé)
    decompressed = zlib.gunzipSync(gz, { maxOutputLength: 32 * 1024 * 1024 });
  } catch {
    throw new Error(
      'Déchiffrement impossible : mot de passe incorrect ou archive .bradbackup altérée.',
    );
  } finally {
    key.fill(0);
  }

  const payload = JSON.parse(decompressed.toString('utf8')) as VaultBackupPayload;
  if (
    !payload ||
    payload.format !== BACKUP_FORMAT ||
    payload.version !== BACKUP_VERSION ||
    payload.mode !== env.mode
  ) {
    throw new Error('Contenu déchiffré .bradbackup incohérent.');
  }
  if (expectedMode && payload.mode !== expectedMode) {
    throw new PolicyError(
      'POLICY_DENIED_SCOPE',
      `Étanchéité PRO/PERSO : payload interne ${payload.mode.toUpperCase()} refusé en mode ${expectedMode.toUpperCase()}.`,
      { archiveMode: payload.mode, targetMode: expectedMode },
    );
  }

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    mode: payload.mode,
    createdAt: payload.createdAt || env.createdAt,
    folders: Array.isArray(payload.folders)
      ? payload.folders.filter((f) => f?.id && f.mode === payload.mode)
      : [],
    sessions: Array.isArray(payload.sessions)
      ? payload.sessions.filter((s) => s?.id && s.mode === payload.mode)
      : [],
    memories: Array.isArray(payload.memories)
      ? payload.memories.filter((m) => m?.id && m.mode === payload.mode)
      : [],
    agents: Array.isArray(payload.agents)
      ? payload.agents.filter((a) => a?.id && a.scope === payload.mode)
      : [],
    aidlcProjects: Array.isArray(payload.aidlcProjects)
      ? payload.aidlcProjects.filter((p) => p?.folderId && p.mode === payload.mode)
      : [],
  };
}
