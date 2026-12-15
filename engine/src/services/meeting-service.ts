import { FolderStore } from '../folder-store.js';
import {
  discoverWhisperLocal,
  MeetingStore,
  parseImportedTranscript,
  transcribeLocalWavChunk,
} from '../meeting-copilot.js';
import { MemoryStore } from '../memory-store.js';
import {
  NativeAudioSourceMode,
  NativeMacAudioTranscriber,
  NativeTranscriptEvent,
} from '../native-audio-transcriber.js';
import { PolicyGate } from '../policy-gate.js';
import { MultiLlmRouter } from '../router.js';
import { SecretsVault } from '../secrets-vault.js';
import { buildSmartChain } from '../smart-router.js';
import { UsageTracker } from '../usage-tracker.js';
import {
  FeatureFlags,
  FolderRecord,
  LlmProviderAdapter,
  MeetingRecord,
  MeetingSegment,
  MemoryNote,
  MemoryRecallHit,
  Mode,
  PolicyError,
  ProviderId,
  ResponseDepth,
  SessionRecord,
  WhisperDiscovery,
} from '../types.js';

export interface MeetingServiceDeps {
  stateDir?: string;
  meetingStore: MeetingStore;
  nativeAudio: NativeMacAudioTranscriber;
  folderStore: FolderStore;
  memoryStore: MemoryStore;
  secrets: SecretsVault;
  policyGate: PolicyGate;
  providers: Record<ProviderId, LlmProviderAdapter>;
  router: MultiLlmRouter;
  usageTracker: UsageTracker;
  sessions: Map<string, SessionRecord>;
  persistSessions: () => void;
  assertFeatureEnabled: (feature: keyof FeatureFlags, label: string) => void;
  buildSystemPrompt: (
    mode: Mode,
    crisisMode: boolean,
    activateSkills: string[],
    options: {
      depth?: ResponseDepth;
      includeMetaProtocol?: boolean;
      folderAncestors?: FolderRecord[];
      recalledMemories?: MemoryRecallHit[];
    },
  ) => { systemPrompt: string };
}

function normalizeForDedup(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Déduplique les segments de transcription live (fréquent lors des rotations
 * SFSpeechRecognizer ou des pauses) :
 * 1. Doublon exact (insensible à la casse/ponctuation) -> null (ignoré)
 * 2. Extension cumulative ("A" suivi de "A B") -> retourne uniquement "B"
 * 3. Chevauchement de frontière (>= 3 mots identiques fin/début) -> coupe le doublon
 */
export function deduplicateTranscriptText(
  previousText: string | undefined,
  incomingText: string,
): string | null {
  const cleanIncoming = incomingText.replace(/\s+/g, ' ').trim();
  if (!cleanIncoming) return null;
  if (!previousText || !previousText.trim()) return cleanIncoming;

  const prevNorm = normalizeForDedup(previousText);
  const incNorm = normalizeForDedup(cleanIncoming);
  if (!incNorm) return null;

  // 1. Doublon exact ou sous-chaîne déjà entièrement incluse dans le segment précédent
  if (incNorm === prevNorm || (incNorm.length >= 8 && prevNorm.endsWith(incNorm))) {
    return null;
  }

  const prevWords = prevNorm.split(' ');
  const incWordsRaw = cleanIncoming.split(' ');
  const incWordsNorm = incWordsRaw.map((w) => normalizeForDedup(w));

  // 2. Extension cumulative : le nouveau segment recommence par tout le segment précédent
  if (prevWords.length >= 2 && incWordsNorm.length > prevWords.length) {
    let allMatch = true;
    for (let i = 0; i < prevWords.length; i += 1) {
      if (incWordsNorm[i] !== prevWords[i]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      const remainder = incWordsRaw.slice(prevWords.length).join(' ').trim();
      return remainder.length > 0 ? remainder : null;
    }
  }

  // 3. Chevauchement de frontière (>= 3 mots consécutifs en fin de précédent / début de nouveau)
  const maxOverlap = Math.min(prevWords.length, incWordsNorm.length, 16);
  for (let k = maxOverlap; k >= 3; k -= 1) {
    let matches = true;
    for (let i = 0; i < k; i += 1) {
      if (prevWords[prevWords.length - k + i] !== incWordsNorm[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const remainder = incWordsRaw.slice(k).join(' ').trim();
      return remainder.length > 0 ? remainder : null;
    }
  }

  return cleanIncoming;
}

/**
 * Service dédié au cycle de vie complet du Mode Réunion 100 % local
 * (capture native macOS Micro + Teams/Meet, whisper.cpp, Copilote live,
 * injection dans le fil Chat et capitalisation/purge en cascade).
 */
export class MeetingService {
  private readonly deps: MeetingServiceDeps;
  private readonly liveListeners = new Set<(ev: Record<string, unknown>) => void>();
  private readonly activeMeetingBySession = new Map<string, string>();
  private readonly latestPartialsByMeeting = new Map<
    string,
    Map<string, { speaker: string; text: string }>
  >();

  constructor(deps: MeetingServiceDeps) {
    this.deps = deps;
  }

  subscribeLive(listener: (ev: Record<string, unknown>) => void): () => void {
    this.liveListeners.add(listener);
    return () => this.liveListeners.delete(listener);
  }

  private emitLive(ev: Record<string, unknown>): void {
    for (const fn of this.liveListeners) {
      try {
        fn(ev);
      } catch {
        // Ignore subscriber error
      }
    }
  }

  getWhisperStatus(): WhisperDiscovery {
    return discoverWhisperLocal({
      customBin: this.deps.secrets.getRaw('asr:whisper_bin'),
      customModel: this.deps.secrets.getRaw('asr:whisper_model'),
      stateDir: this.deps.stateDir,
    });
  }

  getActiveMeetingForSession(sessionId: string): MeetingRecord | null {
    const mappedId = this.activeMeetingBySession.get(sessionId);
    if (mappedId) {
      const m = this.deps.meetingStore.get(mappedId);
      if (m && m.status === 'active') return m;
      this.activeMeetingBySession.delete(sessionId);
    }
    const sess = this.deps.sessions.get(sessionId);
    if (!sess) return null;
    return (
      this.deps.meetingStore
        .list(sess.mode)
        .find((m) => m.status === 'active') ?? null
    );
  }

  startMeeting(input: {
    title: string;
    mode: Mode;
    folderId?: string | null;
    consentConfirmed: boolean;
    asrEngine?: MeetingRecord['asrEngine'];
  }): MeetingRecord {
    this.deps.assertFeatureEnabled('meetingMode', 'Mode Réunion');
    if (input.folderId) {
      const folder = this.deps.folderStore.get(input.folderId);
      if (!folder) throw new Error(`Dossier introuvable : "${input.folderId}".`);
      if (folder.mode !== input.mode) {
        throw new PolicyError(
          'POLICY_DENIED_SCOPE',
          `Isolation stricte : une réunion ${input.mode.toUpperCase()} ne peut pas être rattachée à un dossier ${folder.mode.toUpperCase()}.`,
        );
      }
    }
    const whisper = this.getWhisperStatus();
    const engine =
      input.asrEngine ?? (whisper.available ? 'whisper_cpp' : 'browser_speech');
    return this.deps.meetingStore.start({
      ...input,
      asrEngine: engine,
    });
  }

  startInlineSessionMeeting(
    sessionId: string,
    options: {
      title?: string;
      consentConfirmed: boolean;
      sourceMode?: NativeAudioSourceMode;
      lang?: string;
      startNativeCapture?: boolean;
    },
  ): {
    meeting: MeetingRecord;
    nativeCapture: { started: boolean; sourceMode: NativeAudioSourceMode; error?: string };
  } {
    this.deps.assertFeatureEnabled('meetingMode', 'Mode Réunion');
    const session = this.deps.sessions.get(sessionId);
    if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);

    const sourceMode: NativeAudioSourceMode =
      options.sourceMode === 'mic' || options.sourceMode === 'system'
        ? options.sourceMode
        : 'both';

    const mtg = this.startMeeting({
      title:
        options.title?.trim() ||
        `Réunion ${session.mode.toUpperCase()} · ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`,
      mode: session.mode,
      folderId: session.folderId ?? null,
      consentConfirmed: options.consentConfirmed,
    });
    this.activeMeetingBySession.set(sessionId, mtg.id);
    this.latestPartialsByMeeting.set(mtg.id, new Map());

    const appendTranscriptToSessionChat = (seg: MeetingSegment) => {
      const icon = seg.speaker?.includes('Teams') ? '🔊' : '🎙️';
      const label = seg.speaker || 'Réunion';
      const msg = {
        role: 'user' as const,
        content: `[${icon} ${label}] ${seg.text}`,
        timestamp: seg.timestamp,
      };
      session.messages.push(msg);
      session.updatedAt = seg.timestamp;
      this.deps.persistSessions();
      return msg;
    };

    let captureStarted = false;
    let captureError: string | undefined;

    if (options.startNativeCapture !== false && this.deps.nativeAudio.isMacPlatform()) {
      try {
        this.deps.nativeAudio.start({
          meetingId: mtg.id,
          sourceMode,
          lang: options.lang ?? 'fr-FR',
          onEvent: (ev: NativeTranscriptEvent) => {
            const srcKey = ev.source ?? 'mic';
            const partialsMap = this.latestPartialsByMeeting.get(mtg.id);

            if (ev.type === 'partial' && ev.text?.trim()) {
              partialsMap?.set(srcKey, {
                speaker:
                  ev.speaker ||
                  (srcKey === 'system' ? 'Interlocuteurs (Teams/Meet)' : 'Moi / Salle'),
                text: ev.text.trim(),
              });
              this.emitLive({
                type: 'meeting_live',
                kind: 'partial',
                sessionId,
                meetingId: mtg.id,
                source: ev.source,
                speaker: ev.speaker,
                text: ev.text.trim(),
              });
              return;
            }

            if (ev.type === 'final' && ev.text?.trim()) {
              partialsMap?.delete(srcKey);
              try {
                const currentMtg = this.deps.meetingStore.get(mtg.id);
                const lastSameSpeaker = currentMtg?.segments
                  .slice()
                  .reverse()
                  .find((s) => (s.speaker ?? '') === (ev.speaker ?? ''));
                const deduped = deduplicateTranscriptText(lastSameSpeaker?.text, ev.text);
                if (!deduped) return;
                const seg = this.deps.meetingStore.appendSegment(mtg.id, {
                  speaker: ev.speaker,
                  text: deduped,
                  source: 'whisper_cpp',
                });
                const chatMsg = appendTranscriptToSessionChat(seg);
                this.emitLive({
                  type: 'meeting_live',
                  kind: 'final',
                  sessionId,
                  meetingId: mtg.id,
                  segment: seg,
                  chatMessage: chatMsg,
                  segmentCount: this.deps.meetingStore.get(mtg.id)?.segments.length ?? 0,
                });
              } catch {
                // Ignore if meeting ended
              }
            } else {
              this.emitLive({
                type: 'meeting_live',
                kind: ev.type,
                sessionId,
                meetingId: mtg.id,
                source: ev.source,
                speaker: ev.speaker,
                text: ev.text,
                message: ev.message,
              });
            }
          },
          onExit: () => {
            this.emitLive({
              type: 'meeting_live',
              kind: 'stopped',
              sessionId,
              meetingId: mtg.id,
            });
          },
        });
        captureStarted = true;
      } catch (err) {
        captureError = err instanceof Error ? err.message : String(err);
      }
    }

    this.emitLive({
      type: 'meeting_live',
      kind: 'started',
      sessionId,
      meetingId: mtg.id,
      meeting: mtg,
      sourceMode,
      captureStarted,
    });

    return {
      meeting: mtg,
      nativeCapture: { started: captureStarted, sourceMode, error: captureError },
    };
  }

  async stopInlineSessionMeeting(
    sessionId: string,
    options: { capitalizeToMemory?: boolean } = {},
  ): Promise<{ meeting: MeetingRecord | null; note?: MemoryNote; chatMessageAppended: boolean }> {
    const active = this.getActiveMeetingForSession(sessionId);
    const session = this.deps.sessions.get(sessionId);

    this.deps.nativeAudio.stop();
    this.activeMeetingBySession.delete(sessionId);
    if (!active) {
      return { meeting: null, chatMessageAppended: false };
    }

    const pendingPartials = this.latestPartialsByMeeting.get(active.id);
    if (pendingPartials && pendingPartials.size > 0) {
      for (const item of pendingPartials.values()) {
        if (!item.text.trim()) continue;
        const freshMtg = this.deps.meetingStore.get(active.id);
        const lastSameSpeaker = freshMtg?.segments
          .slice()
          .reverse()
          .find((s) => (s.speaker ?? '') === (item.speaker ?? ''));
        const deduped = deduplicateTranscriptText(lastSameSpeaker?.text, item.text);
        if (deduped) {
          const seg = this.deps.meetingStore.appendSegment(active.id, {
            speaker: item.speaker,
            text: deduped,
            source: 'whisper_cpp',
          });
          if (session) {
            const icon = seg.speaker?.includes('Teams') ? '🔊' : '🎙️';
            session.messages.push({
              role: 'user',
              content: `[${icon} ${seg.speaker || 'Réunion'}] ${seg.text}`,
              timestamp: seg.timestamp,
            });
          }
        }
      }
    }
    this.latestPartialsByMeeting.delete(active.id);

    const res = await this.finishMeeting(active.id, {
      capitalizeToMemory: options.capitalizeToMemory !== false,
    });

    let chatMessageAppended = false;
    if (session && res.meeting.finalSummary) {
      const now = new Date().toISOString();
      session.messages.push({
        role: 'assistant',
        content: `### 🏁 Compte-rendu — ${res.meeting.title}\n\n${res.meeting.finalSummary}${res.note ? `\n\n> 📚 Capitalisé et vectorisé dans ta Mémoire Hybride (${res.meeting.mode.toUpperCase()}).` : ''}`,
        timestamp: now,
        mood: 'crisis',
        meta: `🎙️ Réunion clôturée · ${res.meeting.segments.length} segment(s)`,
      });
      session.updatedAt = now;
      this.deps.persistSessions();
      chatMessageAppended = true;
    }

    this.emitLive({
      type: 'meeting_live',
      kind: 'finished',
      sessionId,
      meetingId: active.id,
      meeting: res.meeting,
    });

    return { ...res, chatMessageAppended };
  }

  async ingestMeetingAudioChunk(
    meetingId: string,
    input: { wavBase64: string; language?: string },
  ): Promise<{ segment: MeetingSegment | null; durationMs: number; engine: 'whisper_cpp' }> {
    const mtg = this.deps.meetingStore.get(meetingId);
    if (!mtg) throw new Error(`Réunion introuvable : "${meetingId}".`);
    if (mtg.status !== 'active') throw new Error('Cette réunion est déjà clôturée.');
    const whisper = this.getWhisperStatus();
    if (!whisper.available || !whisper.binaryPath || !whisper.modelPath) {
      throw new Error(
        `whisper.cpp local non prêt. Installe-le en local : ${whisper.installHint}`,
      );
    }
    const wavBuffer = Buffer.from(input.wavBase64, 'base64');
    const transcribed = await transcribeLocalWavChunk({
      wavBuffer,
      binaryPath: whisper.binaryPath,
      modelPath: whisper.modelPath,
      language: input.language ?? 'fr',
    });
    if (!transcribed.text) {
      return { segment: null, durationMs: transcribed.durationMs, engine: 'whisper_cpp' };
    }
    const seg = this.deps.meetingStore.appendSegment(meetingId, {
      text: transcribed.text,
      source: 'whisper_cpp',
    });
    return { segment: seg, durationMs: transcribed.durationMs, engine: 'whisper_cpp' };
  }

  ingestMeetingTranscript(
    meetingId: string,
    input: {
      text: string;
      speaker?: string;
      source?: MeetingSegment['source'];
      parseBulk?: boolean;
    },
  ): { added: MeetingSegment[]; meeting: MeetingRecord } {
    const mtg = this.deps.meetingStore.get(meetingId);
    if (!mtg) throw new Error(`Réunion introuvable : "${meetingId}".`);
    const added: MeetingSegment[] = [];
    if (input.parseBulk) {
      const parsed = parseImportedTranscript(input.text);
      for (const item of parsed.slice(0, 400)) {
        added.push(
          this.deps.meetingStore.appendSegment(meetingId, {
            speaker: item.speaker,
            text: item.text,
            source: 'import',
          }),
        );
      }
    } else {
      added.push(
        this.deps.meetingStore.appendSegment(meetingId, {
          speaker: input.speaker,
          text: input.text,
          source: input.source ?? 'manual',
        }),
      );
    }
    return { added, meeting: this.deps.meetingStore.get(meetingId)! };
  }

  async askMeetingCopilot(
    meetingId: string,
    input: { kind: 'assist' | 'summary'; question?: string },
  ): Promise<{ reply: string; provider: ProviderId; model: string; meeting: MeetingRecord }> {
    const mtg = this.deps.meetingStore.get(meetingId);
    if (!mtg) throw new Error(`Réunion introuvable : "${meetingId}".`);

    const transcript = mtg.segments
      .slice(-60)
      .map((s) => `${s.speaker ? `[${s.speaker}] ` : ''}${s.text}`)
      .join('\n');
    if (!transcript.trim()) {
      throw new Error('Aucun propos transcrit pour le moment — dicte ou colle un extrait d’abord.');
    }

    const folderAncestors = this.deps.folderStore.getAncestorChain(mtg.folderId);
    const recalled = await this.deps.memoryStore.searchRelevantHybrid(
      mtg.mode,
      `${mtg.title} ${input.question ?? ''} ${transcript.slice(-600)}`,
      {
        limit: 3,
        minScore: 0.25,
        boostFolderIds: folderAncestors.map((f) => f.id),
      },
    );

    const { systemPrompt } = this.deps.buildSystemPrompt(mtg.mode, true, [], {
      depth: input.kind === 'assist' ? 'express' : 'balanced',
      includeMetaProtocol: false,
      folderAncestors,
      recalledMemories: recalled,
    });

    const userPrompt =
      input.kind === 'assist'
        ? [
            `Réunion en cours : "${mtg.title}" (${mtg.mode.toUpperCase()}).`,
            input.question?.trim()
              ? `Question live de l’utilisateur : ${input.question.trim()}`
              : 'Donne-moi en 4 lignes max : 1) la meilleure réponse ou position à tenir maintenant, 2) l’angle mort / risque à signaler, 3) 1 question chirurgicale à poser.',
            '',
            `Transcription récente :\n${transcript.slice(-8000)}`,
          ].join('\n')
        : [
            `Réunion en cours : "${mtg.title}" (${mtg.mode.toUpperCase()}).`,
            'Produis un point d’avancement ultra-structuré : **Points clés**, **Décisions actées**, **Risques / Points ouverts**.',
            '',
            `Transcription :\n${transcript.slice(-12000)}`,
          ].join('\n');

    const chain = buildSmartChain(
      mtg.mode,
      input.kind === 'assist' ? 'fast' : 'standard',
      this.deps.policyGate,
      this.deps.providers,
      'opus_first',
    );
    const routed = await this.deps.router.route({
      mode: mtg.mode,
      systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      customChain: chain,
      maxTokens: input.kind === 'assist' ? 500 : 1200,
      effort: input.kind === 'assist' ? 'low' : 'medium',
    });

    this.deps.usageTracker.record({
      sessionId: mtg.id,
      sessionTitle: `Réunion : ${mtg.title}`,
      mode: mtg.mode,
      provider: routed.response.provider,
      model: routed.response.model,
      usage: routed.response.usage,
      source: 'direct',
      routingTier: input.kind === 'assist' ? 'fast' : 'standard',
    });

    const reply = routed.response.text.trim();
    const updated = this.deps.meetingStore.appendLiveNote(meetingId, {
      kind: input.kind,
      prompt:
        input.question?.trim() ||
        (input.kind === 'assist' ? 'Que répondre / Angle mort ?' : 'Résumé en cours'),
      reply,
    });
    return {
      reply,
      provider: routed.response.provider,
      model: routed.response.model,
      meeting: updated,
    };
  }

  async finishMeeting(
    meetingId: string,
    options: { capitalizeToMemory?: boolean } = {},
  ): Promise<{ meeting: MeetingRecord; note?: MemoryNote }> {
    const mtg = this.deps.meetingStore.get(meetingId);
    if (!mtg) throw new Error(`Réunion introuvable : "${meetingId}".`);

    const transcript = mtg.segments
      .map((s) => `${s.speaker ? `[${s.speaker}] ` : ''}${s.text}`)
      .join('\n');

    let summary = 'Réunion clôturée sans transcription.';
    if (transcript.trim()) {
      try {
        const folderAncestors = this.deps.folderStore.getAncestorChain(mtg.folderId);
        const { systemPrompt } = this.deps.buildSystemPrompt(mtg.mode, true, [], {
          depth: 'balanced',
          includeMetaProtocol: false,
          folderAncestors,
        });
        const chain = buildSmartChain(
          mtg.mode,
          'standard',
          this.deps.policyGate,
          this.deps.providers,
          'opus_first',
        );
        const routed = await this.deps.router.route({
          mode: mtg.mode,
          systemPrompt,
          messages: [
            {
              role: 'user',
              content: [
                `Clôture de la réunion "${mtg.title}" (${mtg.mode.toUpperCase()}).`,
                'Rédige un compte-rendu exécutif concis en Markdown avec exactement 4 sections :',
                '1. **Synthèse (3 lignes max)**',
                '2. **Décisions actées**',
                '3. **Actions & Prochaines étapes**',
                '4. **Risques / Angles morts**',
                '',
                `Transcription complète :\n${transcript.slice(-16000)}`,
              ].join('\n'),
            },
          ],
          customChain: chain,
          maxTokens: 1500,
          effort: 'medium',
        });
        summary = routed.response.text.trim();
        this.deps.usageTracker.record({
          sessionId: mtg.id,
          sessionTitle: `CR Réunion : ${mtg.title}`,
          mode: mtg.mode,
          provider: routed.response.provider,
          model: routed.response.model,
          usage: routed.response.usage,
          source: 'direct',
          routingTier: 'standard',
        });
      } catch {
        summary = `Compte-rendu brut (${mtg.segments.length} segments) :\n${transcript.slice(0, 2000)}`;
      }
    }

    let note: MemoryNote | undefined;
    if (options.capitalizeToMemory !== false && transcript.trim()) {
      note = this.deps.memoryStore.create({
        mode: mtg.mode,
        title: `CR Réunion — ${mtg.title}`,
        category: 'rex',
        tags: ['reunion', 'compte-rendu'],
        content: summary,
        folderId: mtg.folderId ?? undefined,
      });
    }

    const updated = this.deps.meetingStore.finish(meetingId, summary, note?.id);
    return { meeting: updated, note };
  }

  deleteMeeting(meetingId: string): { deleted: boolean; removedMemories: number } {
    const mtg = this.deps.meetingStore.get(meetingId);
    if (!mtg) return { deleted: false, removedMemories: 0 };
    let removedMemories = 0;
    if (mtg.capitalizedNoteId) {
      if (this.deps.memoryStore.remove(mtg.mode, mtg.capitalizedNoteId)) {
        removedMemories += 1;
      }
    }
    const deleted = this.deps.meetingStore.remove(meetingId);
    return { deleted, removedMemories };
  }
}
