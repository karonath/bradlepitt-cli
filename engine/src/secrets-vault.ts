import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';

export interface SecretMetadata {
  key: string;
  hasSecret: boolean;
  maskedPreview: string | null;
  updatedAt: string | null;
}

interface StoredSecretEntry {
  value: string;
  updatedAt: string;
}

/**
 * SecretsVault gère le stockage local sécurisé des clés API / tokens HORS GIT
 * et HORS CONTEXTE LLM (fichier chmod 0600 dans stateDir).
 * Aucune route publique ne doit jamais renvoyer la valeur brute d'un secret.
 */
export class SecretsVault {
  private readonly filePath?: string;
  private readonly store = new Map<string, StoredSecretEntry>();

  constructor(stateDir?: string) {
    if (stateDir) {
      this.filePath = path.join(path.resolve(stateDir), 'secrets.json');
      this.load();
    }
  }

  static mask(value: string): string {
    const trimmed = value.trim();
    if (trimmed.length <= 6) {
      return '••••••';
    }
    return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  }

  set(key: string, value: string): SecretMetadata {
    const cleanKey = key.trim();
    if (!cleanKey) {
      throw new Error('Clé de secret invalide.');
    }
    const cleanValue = value.trim();
    if (!cleanValue) {
      this.delete(cleanKey);
      return { key: cleanKey, hasSecret: false, maskedPreview: null, updatedAt: null };
    }

    const entry: StoredSecretEntry = {
      value: cleanValue,
      updatedAt: new Date().toISOString(),
    };
    this.store.set(cleanKey, entry);
    this.persist();
    return this.getMetadata(cleanKey);
  }

  /**
   * Usage interne backend uniquement (adaptateurs LLM & ConnectorManager).
   * Ne JAMAIS sérialiser vers l'UI ni injecter dans un prompt LLM.
   */
  getRaw(key: string): string | undefined {
    return this.store.get(key)?.value;
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  delete(key: string): boolean {
    const deleted = this.store.delete(key);
    if (deleted) {
      this.persist();
    }
    return deleted;
  }

  getMetadata(key: string): SecretMetadata {
    const entry = this.store.get(key);
    if (!entry) {
      return { key, hasSecret: false, maskedPreview: null, updatedAt: null };
    }
    return {
      key,
      hasSecret: true,
      maskedPreview: SecretsVault.mask(entry.value),
      updatedAt: entry.updatedAt,
    };
  }

  listMetadata(keys?: string[]): SecretMetadata[] {
    const targetKeys = keys
      ? Array.from(new Set([...keys, ...this.store.keys()]))
      : Array.from(this.store.keys());
    return targetKeys.sort().map((k) => this.getMetadata(k));
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw) as Record<string, StoredSecretEntry>;
      if (!parsed || typeof parsed !== 'object') return;
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v.value === 'string') {
          this.store.set(k, v);
        }
      }
    } catch (err) {
      console.warn(
        `[SecretsVault] Impossible de lire ${this.filePath} (JSON corrompu ignoré) : ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const obj: Record<string, StoredSecretEntry> = {};
    for (const [k, v] of this.store.entries()) {
      obj[k] = v;
    }
    atomicWriteJsonSync(this.filePath, obj);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Ignoré sur les systèmes ne supportant pas chmod POSIX
    }
  }
}
