import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import {
  MeetingRecord,
  MeetingSegment,
  Mode,
  PolicyError,
  WhisperDiscovery,
} from './types.js';

const WHISPER_BIN_CANDIDATES = [
  '/opt/homebrew/bin/whisper-cli',
  '/opt/homebrew/bin/whisper-cpp',
  '/usr/local/bin/whisper-cli',
  '/usr/local/bin/whisper-cpp',
  path.join(os.homedir(), '.local/bin/whisper-cli'),
  path.join(os.homedir(), '.local/bin/whisper-cpp'),
];

function getWhisperModelDirs(stateDir?: string): string[] {
  const dirs = [
    path.join(os.homedir(), '.local/share/whisper'),
    path.join(os.homedir(), 'Library/Application Support/whisper'),
    '/opt/homebrew/share/whisper-cpp',
    '/opt/homebrew/share/whisper',
  ];
  if (stateDir) {
    dirs.unshift(path.join(path.resolve(stateDir), 'models', 'whisper'));
  }
  return dirs;
}

export function discoverWhisperLocal(options: {
  customBin?: string;
  customModel?: string;
  stateDir?: string;
} = {}): WhisperDiscovery {
  const binCandidates = [
    options.customBin,
    process.env.BRAD_WHISPER_BIN,
    ...WHISPER_BIN_CANDIDATES,
  ].filter((p): p is string => Boolean(p && p.trim()));

  let binaryPath: string | null = null;
  for (const candidate of binCandidates) {
    const resolved = candidate.startsWith('~/')
      ? path.join(os.homedir(), candidate.slice(2))
      : candidate;
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        fs.accessSync(resolved, fs.constants.X_OK);
        binaryPath = resolved;
        break;
      }
    } catch {
      // Ignore non-executable candidates
    }
  }

  const modelsFound: string[] = [];
  const customModels = [options.customModel, process.env.BRAD_WHISPER_MODEL].filter(
    (p): p is string => Boolean(p && p.trim()),
  );
  for (const m of customModels) {
    const resolved = m.startsWith('~/') ? path.join(os.homedir(), m.slice(2)) : m;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      modelsFound.push(resolved);
    }
  }

  for (const dir of getWhisperModelDirs(options.stateDir)) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.bin')) {
          const full = path.join(dir, entry.name);
          if (!modelsFound.includes(full)) modelsFound.push(full);
        }
      }
    } catch {
      // Ignore unreadable dirs
    }
  }

  // Préfère un modèle medium/small quantifié s'il existe
  const modelPath =
    modelsFound.find((m) => /medium/i.test(path.basename(m))) ??
    modelsFound.find((m) => /small/i.test(path.basename(m))) ??
    modelsFound[0] ??
    null;

  return {
    available: Boolean(binaryPath && modelPath),
    binaryPath,
    modelPath,
    modelsFound,
    installHint:
      'brew install whisper-cpp && mkdir -p ~/.local/share/whisper && curl -L -o ~/.local/share/whisper/ggml-small.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin',
  };
}

/**
 * Transcrit un chunk WAV 16 kHz mono 100 % en local via whisper.cpp (Apple Silicon Metal/CoreML).
 * GARANTIE CONFIDENTIALITÉ : aucun audio ne sort de la machine et le fichier WAV temporaire est
 * systématiquement détruit dans `finally` (zéro enregistrement audio persistant).
 */
export async function transcribeLocalWavChunk(options: {
  wavBuffer: Buffer;
  binaryPath: string;
  modelPath: string;
  language?: string;
}): Promise<{ text: string; durationMs: number }> {
  const { wavBuffer, binaryPath, modelPath } = options;
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) {
    throw new Error('Chunk audio WAV invalide ou trop court.');
  }
  if (wavBuffer.length > 15 * 1024 * 1024) {
    throw new Error('Chunk audio WAV trop volumineux (15 Mo max par segment).');
  }
  if (wavBuffer.subarray(0, 4).toString('ascii') !== 'RIFF') {
    throw new Error('Format audio refusé : WAV PCM 16 kHz (en-tête RIFF) requis.');
  }

  const tmpWav = path.join(
    os.tmpdir(),
    `brad-asr-${crypto.randomBytes(6).toString('hex')}.wav`,
  );
  const t0 = Date.now();
  fs.writeFileSync(tmpWav, wavBuffer, { mode: 0o600 });

  try {
    const lang = (options.language ?? 'fr').replace(/[^a-z]/gi, '').slice(0, 5) || 'fr';
    const args = ['-m', modelPath, '-f', tmpWav, '-l', lang, '--no-timestamps'];
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(binaryPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error('Timeout transcription locale whisper.cpp (45s).'));
      }, 45_000);

      child.stdout.on('data', (c: Buffer) => out.push(c));
      child.stderr.on('data', (c: Buffer) => err.push(c));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(
            new Error(
              `whisper.cpp exit ${code}: ${Buffer.concat(err).toString('utf8').slice(0, 260)}`,
            ),
          );
          return;
        }
        resolve(Buffer.concat(out).toString('utf8'));
      });
    });

    const cleaned = stdout
      .replace(/\[[0-9:.\s\->]+\]/g, '')
      .replace(/\(musique\)|\[musique\]|\[silence\]|\[BLANK_AUDIO\]/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    return { text: cleaned, durationMs: Date.now() - t0 };
  } finally {
    try {
      if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav);
    } catch {
      // Best-effort cleanup
    }
  }
}

export function parseImportedTranscript(
  rawText: string,
): Array<{ speaker?: string; text: string }> {
  const lines = rawText
    .replace(/^WEBVTT.*$/im, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => {
      if (!l) return false;
      if (/^\d+$/.test(l)) return false; // SRT index
      if (/^\d{2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->/.test(l)) return false; // VTT/SRT timestamp
      return true;
    });

  const out: Array<{ speaker?: string; text: string }> = [];
  for (const line of lines) {
    const m = line.match(/^([A-Za-zÀ-ÿ0-9 _.-]{2,32})\s*:\s*(.+)$/);
    if (m) {
      out.push({ speaker: m[1].trim(), text: m[2].trim() });
    } else {
      out.push({ text: line });
    }
  }
  return out;
}

export class MeetingStore {
  private readonly filePath?: string;
  private readonly meetings = new Map<string, MeetingRecord>();

  constructor(stateDir?: string) {
    if (stateDir) {
      this.filePath = path.join(path.resolve(stateDir), 'meetings.json');
      this.load();
    }
  }

  list(mode?: Mode): MeetingRecord[] {
    return Array.from(this.meetings.values())
      .filter((m) => (!mode ? true : m.mode === mode))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  get(id: string): MeetingRecord | undefined {
    return this.meetings.get(id);
  }

  start(input: {
    title: string;
    mode: Mode;
    folderId?: string | null;
    consentConfirmed: boolean;
    asrEngine?: MeetingRecord['asrEngine'];
  }): MeetingRecord {
    if (!input.consentConfirmed) {
      throw new PolicyError(
        'POLICY_TIER2_APPROVAL_REQUIRED',
        'Transparence RGPD requise : confirme avoir informé les participants avant de démarrer le Mode Réunion.',
      );
    }
    const id = `mtg_${crypto.randomBytes(5).toString('hex')}`;
    const now = new Date().toISOString();
    const record: MeetingRecord = {
      id,
      title: input.title.trim().slice(0, 120) || `Réunion ${input.mode.toUpperCase()} · ${now.slice(11, 16)}`,
      mode: input.mode,
      locked: true,
      folderId: input.folderId ?? null,
      consentConfirmed: true,
      status: 'active',
      asrEngine: input.asrEngine ?? 'browser_speech',
      startedAt: now,
      segments: [],
      liveNotes: [],
    };
    this.meetings.set(id, record);
    this.persist();
    return record;
  }

  appendSegment(
    meetingId: string,
    segment: {
      text: string;
      speaker?: string;
      source: MeetingSegment['source'];
    },
  ): MeetingSegment {
    const mtg = this.meetings.get(meetingId);
    if (!mtg) throw new Error(`Réunion introuvable : "${meetingId}".`);
    const clean = segment.text.trim();
    if (!clean) throw new Error('Segment de transcription vide.');
    const item: MeetingSegment = {
      id: `seg_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: new Date().toISOString(),
      speaker: segment.speaker?.trim().slice(0, 48) || undefined,
      text: clean.slice(0, 4000),
      source: segment.source,
    };
    mtg.segments.push(item);
    this.persist();
    return item;
  }

  appendLiveNote(
    meetingId: string,
    note: { kind: 'assist' | 'summary'; prompt: string; reply: string },
  ): MeetingRecord {
    const mtg = this.meetings.get(meetingId);
    if (!mtg) throw new Error(`Réunion introuvable : "${meetingId}".`);
    mtg.liveNotes.push({
      id: `mn_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: new Date().toISOString(),
      kind: note.kind,
      prompt: note.prompt,
      reply: note.reply,
    });
    this.persist();
    return mtg;
  }

  finish(
    meetingId: string,
    finalSummary: string,
    capitalizedNoteId?: string,
  ): MeetingRecord {
    const mtg = this.meetings.get(meetingId);
    if (!mtg) throw new Error(`Réunion introuvable : "${meetingId}".`);
    mtg.status = 'ended';
    mtg.endedAt = new Date().toISOString();
    mtg.finalSummary = finalSummary;
    if (capitalizedNoteId) mtg.capitalizedNoteId = capitalizedNoteId;
    this.persist();
    return mtg;
  }

  remove(meetingId: string): boolean {
    const deleted = this.meetings.delete(meetingId);
    if (deleted) this.persist();
    return deleted;
  }

  detachFolders(folderIds: string[]): void {
    const set = new Set(folderIds);
    let dirty = false;
    for (const mtg of this.meetings.values()) {
      if (mtg.folderId && set.has(mtg.folderId)) {
        mtg.folderId = null;
        dirty = true;
      }
    }
    if (dirty) this.persist();
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const items = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as MeetingRecord[];
      for (const item of items) {
        this.meetings.set(item.id, item);
      }
    } catch {
      // Ignore corrupt file
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    atomicWriteJsonSync(this.filePath, Array.from(this.meetings.values()));
  }
}
