import { ContextPinKind, ExecutionPolicy, MemoryCategory, Mode } from '../types.js';
import { readJsonBody, RouteContext, sendJson } from './http-utils.js';

export async function handleSessionsRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, method, pathname, url, orchestrator } = ctx;

  if (method === 'GET' && pathname === '/api/sessions') {
    sendJson(res, 200, { sessions: orchestrator.listSessions() });
    return true;
  }

  if (method === 'GET' && pathname === '/api/sessions/search') {
    const q = url.searchParams.get('q') ?? '';
    const modeParam = url.searchParams.get('mode');
    const mode = modeParam === 'pro' || modeParam === 'perso' ? (modeParam as Mode) : undefined;
    sendJson(res, 200, {
      query: q,
      results: orchestrator.searchSessions(q, mode),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/sessions') {
    const body = await readJsonBody(req);
    const mode = body.mode as Mode | undefined;
    if (mode !== undefined && mode !== 'pro' && mode !== 'perso') {
      sendJson(res, 400, { error: 'mode doit être "pro" ou "perso".' });
      return true;
    }
    const folderId =
      typeof body.folderId === 'string' && body.folderId.trim()
        ? body.folderId.trim()
        : null;
    const session = orchestrator.createSession(mode, undefined, folderId);
    sendJson(res, 201, {
      id: session.id,
      mode: session.mode,
      locked: session.locked,
      folderId: session.folderId ?? null,
      createdAt: session.createdAt,
      banner: `🔒 Session verrouillée : ${session.mode.toUpperCase()}`,
    });
    return true;
  }

  const sessionDetailMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (method === 'GET' && sessionDetailMatch) {
    const sessionId = decodeURIComponent(sessionDetailMatch[1]);
    const session = orchestrator.getSession(sessionId);
    if (!session) {
      sendJson(res, 404, { error: `Conversation inconnue : ${sessionId}` });
      return true;
    }
    sendJson(res, 200, session);
    return true;
  }

  if (method === 'DELETE' && sessionDetailMatch) {
    const sessionId = decodeURIComponent(sessionDetailMatch[1]);
    const resDel = orchestrator.deleteSession(sessionId);
    sendJson(res, 200, { id: sessionId, ...resDel });
    return true;
  }

  const sessionTitleMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/title$/);
  if (method === 'PATCH' && sessionTitleMatch) {
    const sessionId = decodeURIComponent(sessionTitleMatch[1]);
    const body = await readJsonBody(req);
    const title = typeof body.title === 'string' ? body.title : '';
    const updated = orchestrator.renameSession(sessionId, title);
    sendJson(res, 200, {
      id: updated.id,
      customTitle: updated.customTitle ?? null,
      title: updated.customTitle ?? null,
    });
    return true;
  }

  const sessionPolicyMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/policy$/);
  if (method === 'PATCH' && sessionPolicyMatch) {
    const sessionId = decodeURIComponent(sessionPolicyMatch[1]);
    const body = await readJsonBody(req);
    const rawPolicy = body.executionPolicy;
    if (rawPolicy !== 'ask' && rawPolicy !== 'flow' && rawPolicy !== 'auto') {
      sendJson(res, 400, {
        error: 'executionPolicy doit être "ask", "flow" ou "auto".',
      });
      return true;
    }
    const updated = orchestrator.setSessionExecutionPolicy(
      sessionId,
      rawPolicy as ExecutionPolicy,
    );
    sendJson(res, 200, {
      id: updated.id,
      executionPolicy: updated.executionPolicy ?? 'ask',
    });
    return true;
  }

  const sessionArchiveMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/archive$/);
  if (method === 'PATCH' && sessionArchiveMatch) {
    const sessionId = decodeURIComponent(sessionArchiveMatch[1]);
    const body = await readJsonBody(req);
    const archived = body.archived !== false;
    const updated = orchestrator.setSessionArchived(sessionId, archived);
    sendJson(res, 200, {
      id: updated.id,
      archived: Boolean(updated.archived),
      archivedAt: updated.archivedAt ?? null,
    });
    return true;
  }

  const sessionTruncateMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/truncate$/);
  if (method === 'POST' && sessionTruncateMatch) {
    const sessionId = decodeURIComponent(sessionTruncateMatch[1]);
    const body = await readJsonBody(req);
    const fromIndex = typeof body.fromIndex === 'number' ? body.fromIndex : -1;
    if (!Number.isInteger(fromIndex) || fromIndex < 0) {
      sendJson(res, 400, { error: 'Le champ "fromIndex" (entier >= 0) est requis.' });
      return true;
    }
    const updated = orchestrator.truncateSessionAtMessage(sessionId, fromIndex);
    sendJson(res, 200, updated);
    return true;
  }

  const sessionForkMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/fork$/);
  if (method === 'POST' && sessionForkMatch) {
    const sessionId = decodeURIComponent(sessionForkMatch[1]);
    const body = await readJsonBody(req);
    const upToIndex =
      typeof body.upToMessageIndex === 'number' ? body.upToMessageIndex : undefined;
    const forked = orchestrator.forkSession(sessionId, upToIndex);
    sendJson(res, 201, forked);
    return true;
  }

  const sessionExportMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/export$/);
  if (method === 'GET' && sessionExportMatch) {
    const sessionId = decodeURIComponent(sessionExportMatch[1]);
    const redactDlp = url.searchParams.get('redact') === '1';
    sendJson(res, 200, orchestrator.exportSessionMarkdown(sessionId, { redactDlp }));
    return true;
  }

  const sessionFolderMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/folder$/);
  if (method === 'PATCH' && sessionFolderMatch) {
    const sessionId = decodeURIComponent(sessionFolderMatch[1]);
    const body = await readJsonBody(req);
    const folderId =
      typeof body.folderId === 'string' && body.folderId.trim()
        ? body.folderId.trim()
        : null;
    sendJson(res, 200, orchestrator.assignSessionToFolder(sessionId, folderId));
    return true;
  }

  const sessionLinksMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/links$/);
  if (method === 'PATCH' && sessionLinksMatch) {
    const sessionId = decodeURIComponent(sessionLinksMatch[1]);
    const body = await readJsonBody(req);
    const linkedSessionIds = Array.isArray(body.linkedSessionIds)
      ? (body.linkedSessionIds as string[])
      : [];
    sendJson(res, 200, orchestrator.setSessionLinks(sessionId, linkedSessionIds));
    return true;
  }

  const capitalizeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/capitalize$/);
  if (method === 'POST' && capitalizeMatch) {
    const sessionId = decodeURIComponent(capitalizeMatch[1]);
    const body = await readJsonBody(req);
    const category = (
      body.category === 'architecture' ||
      body.category === 'rex' ||
      body.category === 'process' ||
      body.category === 'fact' ||
      body.category === 'solution'
        ? body.category
        : 'decision'
    ) as MemoryCategory;
    const result = await orchestrator.capitalizeSession(sessionId, {
      title: typeof body.title === 'string' ? body.title : undefined,
      category,
      tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
      promoteToFolder: Boolean(body.promoteToFolder),
      permanent: Boolean(body.permanent),
    });
    sendJson(res, 201, result);
    return true;
  }

  const modeSwitchMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/mode$/);
  if (method === 'POST' && modeSwitchMatch) {
    const sessionId = decodeURIComponent(modeSwitchMatch[1]);
    const body = await readJsonBody(req);
    const targetMode = body.mode as Mode;
    if (targetMode !== 'pro' && targetMode !== 'perso') {
      sendJson(res, 400, { error: 'mode doit être "pro" ou "perso".' });
      return true;
    }
    const session = orchestrator.attemptSwitchSessionMode(sessionId, targetMode);
    sendJson(res, 200, { id: session.id, mode: session.mode, locked: true });
    return true;
  }

  const contextMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/context$/);
  if (method === 'GET' && contextMatch) {
    const sessionId = decodeURIComponent(contextMatch[1]);
    const skillsParam = url.searchParams.get('skills') ?? '';
    const skills = skillsParam
      ? skillsParam.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    sendJson(res, 200, orchestrator.getContextSnapshot(sessionId, skills));
    return true;
  }

  const pinsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/pins$/);
  if (method === 'POST' && pinsMatch) {
    const sessionId = decodeURIComponent(pinsMatch[1]);
    const body = await readJsonBody(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const kind = (
      body.kind === 'constraint' || body.kind === 'fact' || body.kind === 'goal'
        ? body.kind
        : 'decision'
    ) as ContextPinKind;
    if (!text) {
      sendJson(res, 400, { error: 'Le champ "text" est requis.' });
      return true;
    }
    sendJson(res, 201, orchestrator.addPin(sessionId, text, kind));
    return true;
  }

  const pinDelMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/pins\/([^/]+)$/);
  if (method === 'DELETE' && pinDelMatch) {
    const sessionId = decodeURIComponent(pinDelMatch[1]);
    const pinId = decodeURIComponent(pinDelMatch[2]);
    sendJson(res, 200, orchestrator.removePin(sessionId, pinId));
    return true;
  }

  const msgExcludeMatch = pathname.match(
    /^\/api\/sessions\/([^/]+)\/messages\/(\d+)\/exclude$/,
  );
  if (method === 'PATCH' && msgExcludeMatch) {
    const sessionId = decodeURIComponent(msgExcludeMatch[1]);
    const index = Number(msgExcludeMatch[2]);
    const body = await readJsonBody(req);
    const excluded =
      typeof body.excluded === 'boolean' ? body.excluded : undefined;
    sendJson(res, 200, orchestrator.toggleMessageExcluded(sessionId, index, excluded));
    return true;
  }

  const compactMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/compact$/);
  if (method === 'POST' && compactMatch) {
    const sessionId = decodeURIComponent(compactMatch[1]);
    const compacted = await orchestrator.compactSession(sessionId);
    sendJson(res, 200, compacted);
    return true;
  }

  const handoverMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/handover$/);
  if (method === 'POST' && handoverMatch) {
    const sessionId = decodeURIComponent(handoverMatch[1]);
    const body = await readJsonBody(req);
    const targetMode =
      body.targetMode === 'pro' || body.targetMode === 'perso'
        ? (body.targetMode as Mode)
        : undefined;
    const carryContext =
      typeof body.carryContext === 'boolean' ? body.carryContext : true;
    const result = await orchestrator.handoverToNewSession(sessionId, {
      targetMode,
      carryContext,
    });
    sendJson(res, 201, result);
    return true;
  }

  const organizeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/organize$/);
  if (method === 'POST' && organizeMatch) {
    const sessionId = decodeURIComponent(organizeMatch[1]);
    const body = await readJsonBody(req);
    const folderName =
      typeof body.folderName === 'string' ? body.folderName.trim() : '';
    if (!folderName) {
      sendJson(res, 400, { error: 'Le champ "folderName" est requis.' });
      return true;
    }
    const result = orchestrator.organizeSessionInFolder(sessionId, {
      folderName,
      parentFolderName:
        typeof body.parentFolderName === 'string' ? body.parentFolderName : undefined,
      brief: typeof body.brief === 'string' ? body.brief : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
