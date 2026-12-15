import fs from 'node:fs';
import path from 'node:path';
import { Mode } from './types.js';

export interface TraceEventEntry {
  timestamp: string;
  traceId: string;
  sessionId?: string;
  mode?: Mode;
  kind: string;
  label: string;
  status: 'ok' | 'warn' | 'error';
  provider?: string;
  model?: string;
  durationMs?: number;
  tokens?: number;
  detail?: string;
}

const MAX_RING_ENTRIES = 250;

/**
 * Journal d'observabilité structuré NDJSON (append-only chmod 0600 + ring-buffer mémoire).
 * Exposé via GET /api/trace?format=ndjson|json pour inspection directe (`curl | jq`) ou `brad trace`.
 */
export class TraceLog {
  private readonly filePath?: string;
  private readonly ring: TraceEventEntry[] = [];

  constructor(stateDir?: string) {
    if (stateDir) {
      const dir = path.resolve(stateDir);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      this.filePath = path.join(dir, 'trace.ndjson');
      this.loadTail();
    }
  }

  private loadTail(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const lines = fs
        .readFileSync(this.filePath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-MAX_RING_ENTRIES);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as TraceEventEntry;
          if (parsed?.traceId && parsed?.kind) this.ring.push(parsed);
        } catch {
          // Ignore ligne corrompue
        }
      }
    } catch {
      // Ignore
    }
  }

  record(entry: Omit<TraceEventEntry, 'timestamp'>): TraceEventEntry {
    const full: TraceEventEntry = {
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.ring.push(full);
    if (this.ring.length > MAX_RING_ENTRIES) {
      this.ring.splice(0, this.ring.length - MAX_RING_ENTRIES);
    }
    if (this.filePath) {
      try {
        fs.appendFileSync(this.filePath, `${JSON.stringify(full)}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        });
      } catch {
        // Non bloquant
      }
    }
    return full;
  }

  list(options: { limit?: number; sessionId?: string; mode?: Mode } = {}): TraceEventEntry[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    let items = this.ring;
    if (options.sessionId) {
      items = items.filter((e) => e.sessionId === options.sessionId);
    }
    if (options.mode) {
      items = items.filter((e) => e.mode === options.mode);
    }
    return items.slice(-limit);
  }
}
