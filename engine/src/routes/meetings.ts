import { Mode } from '../types.js';
import { parseMode, readJsonBody, RouteContext, sendJson } from './http-utils.js';

export async function handleMeetingsRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, method, pathname, url, orchestrator } = ctx;

  if (method === 'POST' && pathname === '/api/meetings/native/uninstall') {
    const result = orchestrator.getNativeAudio().uninstall();
    sendJson(res, 200, result);
    return true;
  }

  // --- Mode Réunion intégré DANS la fenêtre de Chat d'une session ---
  const sessMtgGetMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/meeting$/);
  if (method === 'GET' && sessMtgGetMatch) {
    const sessionId = decodeURIComponent(sessMtgGetMatch[1]);
    sendJson(res, 200, {
      meeting: orchestrator.getActiveMeetingForSession(sessionId),
      nativeAudio: {
        ...orchestrator.getNativeAudio().getActiveInfo(),
        installed: orchestrator.getNativeAudio().isInstalled(),
      },
    });
    return true;
  }

  const sessMtgStartMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/meeting\/start$/);
  if (method === 'POST' && sessMtgStartMatch) {
    const sessionId = decodeURIComponent(sessMtgStartMatch[1]);
    const body = await readJsonBody(req);
    const result = orchestrator.startInlineSessionMeeting(sessionId, {
      title: typeof body.title === 'string' ? body.title : undefined,
      consentConfirmed: body.consentConfirmed === true,
      sourceMode:
        body.sourceMode === 'mic' || body.sourceMode === 'system'
          ? body.sourceMode
          : 'both',
      lang: typeof body.lang === 'string' ? body.lang : 'fr-FR',
      startNativeCapture: body.startNativeCapture !== false,
    });
    sendJson(res, 201, result);
    return true;
  }

  const sessMtgStopMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/meeting\/stop$/);
  if (method === 'POST' && sessMtgStopMatch) {
    const sessionId = decodeURIComponent(sessMtgStopMatch[1]);
    const body = await readJsonBody(req);
    const result = await orchestrator.stopInlineSessionMeeting(sessionId, {
      capitalizeToMemory: body.capitalizeToMemory !== false,
    });
    sendJson(res, 200, result);
    return true;
  }

  // --- Mode Réunion sans bot 100 % local Apple Silicon (whisper.cpp / archive) ---
  if (method === 'GET' && pathname === '/api/meetings/status') {
    const modeParam = url.searchParams.get('mode') as Mode | null;
    const mode: Mode | undefined =
      modeParam === 'pro' || modeParam === 'perso' ? modeParam : undefined;
    sendJson(res, 200, {
      whisper: orchestrator.getWhisperStatus(),
      meetings: orchestrator.getMeetingStore().list(mode),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/meetings') {
    const body = await readJsonBody(req);
    const mode = parseMode(body.mode, orchestrator.getDefaultMode());
    const created = orchestrator.startMeeting({
      title: typeof body.title === 'string' ? body.title : '',
      mode,
      folderId:
        typeof body.folderId === 'string' && body.folderId.trim()
          ? body.folderId.trim()
          : null,
      consentConfirmed: body.consentConfirmed === true,
      asrEngine:
        body.asrEngine === 'whisper_cpp' ||
        body.asrEngine === 'browser_speech' ||
        body.asrEngine === 'manual'
          ? body.asrEngine
          : undefined,
    });
    sendJson(res, 201, created);
    return true;
  }

  const mtgSegMatch = pathname.match(/^\/api\/meetings\/([^/]+)\/segment$/);
  if (method === 'POST' && mtgSegMatch) {
    const meetingId = decodeURIComponent(mtgSegMatch[1]);
    const body = await readJsonBody(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) {
      sendJson(res, 400, { error: 'Le champ "text" est requis.' });
      return true;
    }
    const result = orchestrator.ingestMeetingTranscript(meetingId, {
      text,
      speaker: typeof body.speaker === 'string' ? body.speaker : undefined,
      source:
        body.source === 'browser_speech' ||
        body.source === 'import' ||
        body.source === 'whisper_cpp'
          ? body.source
          : 'manual',
      parseBulk: Boolean(body.parseBulk),
    });
    sendJson(res, 200, result);
    return true;
  }

  const mtgAudioMatch = pathname.match(/^\/api\/meetings\/([^/]+)\/audio-chunk$/);
  if (method === 'POST' && mtgAudioMatch) {
    const meetingId = decodeURIComponent(mtgAudioMatch[1]);
    const body = await readJsonBody(req);
    const wavBase64 = typeof body.wavBase64 === 'string' ? body.wavBase64 : '';
    if (!wavBase64) {
      sendJson(res, 400, { error: 'wavBase64 requis.' });
      return true;
    }
    const result = await orchestrator.ingestMeetingAudioChunk(meetingId, {
      wavBase64,
      language: typeof body.language === 'string' ? body.language : 'fr',
    });
    sendJson(res, 200, result);
    return true;
  }

  const mtgAssistMatch = pathname.match(/^\/api\/meetings\/([^/]+)\/assist$/);
  if (method === 'POST' && mtgAssistMatch) {
    const meetingId = decodeURIComponent(mtgAssistMatch[1]);
    const body = await readJsonBody(req);
    const kind = body.kind === 'summary' ? 'summary' : 'assist';
    const result = await orchestrator.askMeetingCopilot(meetingId, {
      kind,
      question: typeof body.question === 'string' ? body.question : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  const mtgFinishMatch = pathname.match(/^\/api\/meetings\/([^/]+)\/finish$/);
  if (method === 'POST' && mtgFinishMatch) {
    const meetingId = decodeURIComponent(mtgFinishMatch[1]);
    const body = await readJsonBody(req);
    const result = await orchestrator.finishMeeting(meetingId, {
      capitalizeToMemory: body.capitalizeToMemory !== false,
    });
    sendJson(res, 200, result);
    return true;
  }

  const mtgSingleMatch = pathname.match(/^\/api\/meetings\/([^/]+)$/);
  if (mtgSingleMatch && method === 'GET') {
    const mtg = orchestrator.getMeetingStore().get(decodeURIComponent(mtgSingleMatch[1]));
    if (!mtg) {
      sendJson(res, 404, { error: 'Réunion introuvable.' });
      return true;
    }
    sendJson(res, 200, mtg);
    return true;
  }

  if (mtgSingleMatch && method === 'DELETE') {
    const resDel = orchestrator.deleteMeeting(decodeURIComponent(mtgSingleMatch[1]));
    sendJson(res, 200, resDel);
    return true;
  }

  return false;
}
