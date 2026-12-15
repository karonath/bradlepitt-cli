import { DlpBlockedError } from '../dlp-shield.js';
import { BudgetSoftStopError } from '../usage-tracker.js';
import {
  ActivityTraceItem,
  BradActionKind,
  DlpMode,
  IdeContextPayload,
  IdeDiagnosticItem,
  ImageAttachment,
  ImageMimeType,
  ModelTarget,
  PolicyError,
  UserAttachmentInput,
} from '../types.js';
import { parseDepth, readJsonBody, RouteContext, sendJson } from './http-utils.js';

const ALLOWED_IMAGE_MIMES = new Set<ImageMimeType>([
  'image/png',
  'image/jpeg',
  'image/webp',
]);
const MAX_IMAGES_PER_TURN = 3;
const MAX_IMAGE_BASE64_LENGTH = 8_000_000; // ~6 Mo décodé

const activeAbortBySession = new Map<string, AbortController>();
const activeNudgeBySession = new Map<string, string[]>();

interface SseStreamCallbacks {
  signal: AbortSignal;
  onStatus: (st: { stage: string; label: string }) => void;
  onActivity: (act: ActivityTraceItem) => void;
  onToken: (delta: string) => void;
  onStreamReset: () => void;
  consumeNudges: () => string[];
}

async function runLockedSseTurn(
  ctx: RouteContext,
  sessionId: string,
  runner: (cb: SseStreamCallbacks) => Promise<unknown>,
): Promise<boolean> {
  const { req, res } = ctx;
  if (activeAbortBySession.has(sessionId)) {
    sendJson(res, 409, {
      error: 'Un tour est déjà en cours sur cette session. Attends la fin ou clique sur Arrêter.',
      code: 'SESSION_BUSY',
    });
    return true;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  const emit = (event: string, payload: unknown) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      // Flux déjà fermé côté client
    }
  };
  const abortCtrl = new AbortController();
  activeAbortBySession.set(sessionId, abortCtrl);
  activeNudgeBySession.set(sessionId, []);
  const onResClose = () => {
    if (!res.writableFinished) abortCtrl.abort();
  };
  res.on('close', onResClose);
  try {
    const result = await runner({
      signal: abortCtrl.signal,
      onStatus: (st) => emit('status', st),
      onActivity: (act) => emit('activity', act),
      onToken: (delta) => emit('delta', { text: delta }),
      onStreamReset: () => emit('reset', {}),
      consumeNudges: () => {
        const q = activeNudgeBySession.get(sessionId);
        if (!q || q.length === 0) return [];
        const items = q.splice(0, q.length);
        return items;
      },
    });
    emit('final', result);
  } catch (err) {
    if (abortCtrl.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      emit('aborted', { reason: 'Interrompu par l’utilisateur.' });
    } else if (err instanceof PolicyError) {
      emit('error', { error: err.message, code: err.code, details: err.details, status: 403 });
    } else if (err instanceof BudgetSoftStopError) {
      emit('error', { error: err.message, code: err.code, details: err.details, status: 402 });
    } else if (err instanceof DlpBlockedError) {
      emit('error', { error: err.message, code: err.code, details: err.details, status: 422 });
    } else {
      emit('error', {
        error: err instanceof Error ? err.message : String(err),
        status: 500,
      });
    }
  } finally {
    res.off('close', onResClose);
    if (activeAbortBySession.get(sessionId) === abortCtrl) {
      activeAbortBySession.delete(sessionId);
      activeNudgeBySession.delete(sessionId);
    }
    if (!res.writableEnded) res.end();
  }
  return true;
}

export async function handleChatRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, method, pathname, url, orchestrator } = ctx;

  // --- Nudge en plein vol : injecter une consigne humaine entre deux étapes ReAct sans interrompre ---
  const nudgeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/nudge$/);
  if (method === 'POST' && nudgeMatch) {
    const sessionId = decodeURIComponent(nudgeMatch[1]);
    const body = await readJsonBody(req);
    const msg = typeof body.message === 'string' ? body.message.trim().slice(0, 1200) : '';
    if (!msg) {
      sendJson(res, 400, { error: 'Le champ "message" est requis.' });
      return true;
    }
    const queue = activeNudgeBySession.get(sessionId);
    if (!queue || !activeAbortBySession.has(sessionId)) {
      sendJson(res, 200, { ok: true, queued: false, count: 0 });
      return true;
    }
    queue.push(msg);
    orchestrator.notifySolutionAdaptation({
      key: `nudge_${sessionId}`,
      category: 'chat',
      status: 'done',
      title: `Consigne en vol reçue (#${queue.length})`,
      detail: 'Injectée automatiquement dès la prochaine étape ReAct.',
      viewTarget: 'chat',
      quip: 'Bien reçu ! J’intègre ta consigne en vol dès la prochaine étape 💬',
      crisisQuip: 'Consigne en vol enregistrée',
    });
    sendJson(res, 200, { ok: true, queued: true, count: queue.length });
    return true;
  }

  // --- Arrêt immédiat du travail en cours de Brad sur une session ---
  const abortMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/abort$/);
  if (method === 'POST' && abortMatch) {
    const sessionId = decodeURIComponent(abortMatch[1]);
    const ctrl = activeAbortBySession.get(sessionId);
    if (ctrl) {
      activeNudgeBySession.delete(sessionId);
      ctrl.abort();
      sendJson(res, 200, { ok: true, aborted: true });
      return true;
    }
    sendJson(res, 200, { ok: true, aborted: false });
    return true;
  }

  const chatMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/chat(\/stream)?$/);
  if (method === 'POST' && chatMatch) {
    const sessionId = decodeURIComponent(chatMatch[1]);
    const isStream = Boolean(chatMatch[2]);
    const body = await readJsonBody(req);
    const retryLastTurn = Boolean(body.retryLastTurn);
    let message = typeof body.message === 'string' ? body.message.trim() : '';

    let attachments: UserAttachmentInput[] | undefined;
    if (Array.isArray(body.attachments) && body.attachments.length > 0) {
      if (body.attachments.length > 5) {
        sendJson(res, 400, { error: 'Maximum 5 pièces jointes par tour.' });
        return true;
      }
      attachments = [];
      for (const rawAtt of body.attachments) {
        const att = rawAtt as Partial<UserAttachmentInput>;
        if (!att || (att.kind !== 'file' && att.kind !== 'url' && att.kind !== 'local_path')) {
          sendJson(res, 400, { error: 'Type de pièce jointe invalide.' });
          return true;
        }
        if (typeof att.base64 === 'string' && att.base64.length > 28_000_000) {
          sendJson(res, 400, { error: 'Pièce jointe trop volumineuse (20 Mo max).' });
          return true;
        }
        attachments.push({
          kind: att.kind,
          name: typeof att.name === 'string' ? att.name.slice(0, 140) : undefined,
          mimeType: typeof att.mimeType === 'string' ? att.mimeType.slice(0, 80) : undefined,
          base64: typeof att.base64 === 'string' ? att.base64 : undefined,
          textContent: typeof att.textContent === 'string' ? att.textContent : undefined,
          path: typeof att.path === 'string' ? att.path.slice(0, 1024) : undefined,
          url: typeof att.url === 'string' ? att.url.slice(0, 2048) : undefined,
        });
      }
    }

    const hasRawImages = Array.isArray(body.images) && body.images.length > 0;
    if (!message && !retryLastTurn) {
      if ((attachments && attachments.length > 0) || hasRawImages) {
        message = 'Analyse les éléments joints et dis-moi les points clés et prochaines étapes.';
      } else {
        sendJson(res, 400, { error: 'Le champ "message" est requis.' });
        return true;
      }
    }

    const depth = parseDepth(body.depth);

    let images: ImageAttachment[] | undefined;
    if (Array.isArray(body.images) && body.images.length > 0) {
      if (body.images.length > MAX_IMAGES_PER_TURN) {
        sendJson(res, 400, {
          error: `Maximum ${MAX_IMAGES_PER_TURN} captures par message.`,
        });
        return true;
      }
      images = [];
      for (const rawImg of body.images) {
        const img = rawImg as Partial<ImageAttachment>;
        if (
          !img ||
          !img.mimeType ||
          !ALLOWED_IMAGE_MIMES.has(img.mimeType) ||
          typeof img.base64 !== 'string' ||
          img.base64.length === 0 ||
          img.base64.length > MAX_IMAGE_BASE64_LENGTH
        ) {
          sendJson(res, 400, {
            error: 'Image invalide (formats acceptés : PNG, JPEG, WebP ; taille max 6 Mo).',
          });
          return true;
        }
        images.push({
          mimeType: img.mimeType,
          base64: img.base64,
          label: typeof img.label === 'string' ? img.label.slice(0, 80) : undefined,
        });
      }
    }

    const dlpModeOverride: DlpMode | undefined =
      body.dlpModeOverride === 'redact' ||
      body.dlpModeOverride === 'block' ||
      body.dlpModeOverride === 'off'
        ? body.dlpModeOverride
        : undefined;

    let ideContext: IdeContextPayload | undefined;
    if (body.ideContext && typeof body.ideContext === 'object' && !Array.isArray(body.ideContext)) {
      const rawIde = body.ideContext as Record<string, unknown>;
      const rawDiags = Array.isArray(rawIde.diagnostics) ? rawIde.diagnostics.slice(0, 15) : [];
      const diagnostics: IdeDiagnosticItem[] = [];
      for (const d of rawDiags) {
        if (!d || typeof d !== 'object') continue;
        const dd = d as Record<string, unknown>;
        const message = typeof dd.message === 'string' ? dd.message.trim().slice(0, 260) : '';
        const file = typeof dd.file === 'string' ? dd.file.trim().slice(0, 260) : '';
        if (!message || !file) continue;
        diagnostics.push({
          file,
          line: Math.max(1, Math.floor(Number(dd.line) || 1)),
          severity: dd.severity === 'warning' ? 'warning' : 'error',
          message,
          ...(typeof dd.source === 'string' && dd.source.trim()
            ? { source: dd.source.trim().slice(0, 40) }
            : {}),
        });
      }
      ideContext = {
        ...(typeof rawIde.workspaceRoot === 'string' && rawIde.workspaceRoot.trim()
          ? { workspaceRoot: rawIde.workspaceRoot.trim().slice(0, 512) }
          : {}),
        ...(typeof rawIde.workspaceName === 'string' && rawIde.workspaceName.trim()
          ? { workspaceName: rawIde.workspaceName.trim().slice(0, 120) }
          : {}),
        ...(typeof rawIde.activeFile === 'string' && rawIde.activeFile.trim()
          ? { activeFile: rawIde.activeFile.trim().slice(0, 512) }
          : {}),
        ...(typeof rawIde.relPath === 'string' && rawIde.relPath.trim()
          ? { relPath: rawIde.relPath.trim().slice(0, 320) }
          : {}),
        ...(typeof rawIde.languageId === 'string' && rawIde.languageId.trim()
          ? { languageId: rawIde.languageId.trim().slice(0, 40) }
          : {}),
        ...(typeof rawIde.selectionRange === 'string' && rawIde.selectionRange.trim()
          ? { selectionRange: rawIde.selectionRange.trim().slice(0, 40) }
          : {}),
        ...(typeof rawIde.selectionPreview === 'string' && rawIde.selectionPreview.trim()
          ? { selectionPreview: rawIde.selectionPreview.slice(0, 1800) }
          : {}),
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
        ...(typeof rawIde.totalWorkspaceErrors === 'number' && Number.isFinite(rawIde.totalWorkspaceErrors)
          ? { totalWorkspaceErrors: Math.max(0, Math.floor(rawIde.totalWorkspaceErrors)) }
          : {}),
      };
    }

    const baseOpts = {
      sessionId,
      message,
      images,
      attachments,
      ideContext,
      activateSkills: Array.isArray(body.activateSkills)
        ? (body.activateSkills as string[])
        : undefined,
      preferredTarget: body.preferredTarget as ModelTarget | undefined,
      autoProfile:
        body.autoProfile === 'balanced' ||
        body.autoProfile === 'opus_first' ||
        body.autoProfile === 'local_first'
          ? (body.autoProfile as 'balanced' | 'opus_first' | 'local_first')
          : undefined,
      crisisModeOverride:
        typeof body.crisisMode === 'boolean' ? body.crisisMode : undefined,
      depth,
      retryLastTurn,
      bypassBudgetStop: Boolean(body.bypassBudgetStop),
      dlpModeOverride,
    };

    if (!isStream) {
      if (activeAbortBySession.has(sessionId)) {
        sendJson(res, 409, {
          error: 'Un tour est déjà en cours sur cette session.',
          code: 'SESSION_BUSY',
        });
        return true;
      }
      const ctrl = new AbortController();
      activeAbortBySession.set(sessionId, ctrl);
      try {
        const result = await orchestrator.chat({ ...baseOpts, signal: ctrl.signal });
        sendJson(res, 200, result);
      } finally {
        if (activeAbortBySession.get(sessionId) === ctrl) {
          activeAbortBySession.delete(sessionId);
        }
      }
      return true;
    }

    // Mode SSE temps réel : /api/sessions/:id/chat/stream
    return runLockedSseTurn(ctx, sessionId, (cb) =>
      orchestrator.chat({
        ...baseOpts,
        ...cb,
      }),
    );
  }

  const connCallMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/connector-call$/);
  if (method === 'POST' && connCallMatch) {
    const sessionId = decodeURIComponent(connCallMatch[1]);
    const body = await readJsonBody(req);
    const connectorId =
      typeof body.connectorId === 'string' ? body.connectorId.trim() : '';
    if (!connectorId) {
      sendJson(res, 400, { error: 'Le champ "connectorId" est requis.' });
      return true;
    }
    const action: 'mcp_tool' | 'mcp_list_tools' | 'rest' =
      body.action === 'mcp_tool' ||
      body.action === 'mcp_list_tools' ||
      body.action === 'rest'
        ? body.action
        : body.toolName
          ? 'mcp_tool'
          : 'rest';
    const connOpts = {
      sessionId,
      connectorId,
      action,
      toolName: typeof body.toolName === 'string' ? body.toolName : undefined,
      args:
        body.args && typeof body.args === 'object' && !Array.isArray(body.args)
          ? (body.args as Record<string, unknown>)
          : undefined,
      method:
        typeof body.method === 'string'
          ? (body.method.toUpperCase() as 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE')
          : undefined,
      path: typeof body.path === 'string' ? body.path : undefined,
      body: body.body,
      approved: body.approved === true,
      enableAutoFlow:
        body.enableAutoFlow === 'flow' || body.enableAutoFlow === 'auto'
          ? (body.enableAutoFlow as 'flow' | 'auto')
          : undefined,
      originalQuestion:
        typeof body.originalQuestion === 'string' ? body.originalQuestion : undefined,
      depth: parseDepth(body.depth),
      preferredTarget: body.preferredTarget as ModelTarget | undefined,
      activateSkills: Array.isArray(body.activateSkills)
        ? (body.activateSkills as string[])
        : undefined,
      crisisModeOverride:
        typeof body.crisisMode === 'boolean' ? body.crisisMode : undefined,
      bypassBudgetStop: Boolean(body.bypassBudgetStop),
    };
    if (url.searchParams.get('stream') === '1') {
      return runLockedSseTurn(ctx, sessionId, (cb) =>
        orchestrator.runAuthorizedConnectorCall({ ...connOpts, ...cb }),
      );
    }
    const result = await orchestrator.runAuthorizedConnectorCall(connOpts);
    sendJson(res, 200, result);
    return true;
  }

  const actionMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/action$/);
  if (method === 'POST' && actionMatch) {
    const sessionId = decodeURIComponent(actionMatch[1]);
    const body = await readJsonBody(req);
    const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
    if (!kind) {
      sendJson(res, 400, { error: 'Le champ "kind" est requis.' });
      return true;
    }
    const actOpts = {
      sessionId,
      kind: kind as BradActionKind,
      params:
        body.params && typeof body.params === 'object' && !Array.isArray(body.params)
          ? (body.params as Record<string, unknown>)
          : {},
      approved: body.approved === true,
      enableAutoFlow:
        body.enableAutoFlow === 'flow' || body.enableAutoFlow === 'auto'
          ? (body.enableAutoFlow as 'flow' | 'auto')
          : undefined,
      originalQuestion:
        typeof body.originalQuestion === 'string' ? body.originalQuestion : undefined,
      depth: parseDepth(body.depth),
      preferredTarget: body.preferredTarget as ModelTarget | undefined,
      activateSkills: Array.isArray(body.activateSkills)
        ? (body.activateSkills as string[])
        : undefined,
      crisisModeOverride:
        typeof body.crisisMode === 'boolean' ? body.crisisMode : undefined,
      bypassBudgetStop: Boolean(body.bypassBudgetStop),
    };
    if (url.searchParams.get('stream') === '1') {
      return runLockedSseTurn(ctx, sessionId, (cb) =>
        orchestrator.runAuthorizedAction({ ...actOpts, ...cb }),
      );
    }
    const result = await orchestrator.runAuthorizedAction(actOpts);
    sendJson(res, 200, result);
    return true;
  }

  const commandMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/command$/);
  if (method === 'POST' && commandMatch) {
    const sessionId = decodeURIComponent(commandMatch[1]);
    const body = await readJsonBody(req);
    const command = typeof body.command === 'string' ? body.command.trim() : '';
    if (!command) {
      sendJson(res, 400, { error: 'Le champ "command" est requis.' });
      return true;
    }
    const cmdOpts = {
      sessionId,
      command,
      cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
      approved: body.approved === true,
      enableAutoFlow:
        body.enableAutoFlow === 'flow' || body.enableAutoFlow === 'auto'
          ? (body.enableAutoFlow as 'flow' | 'auto')
          : undefined,
      originalQuestion:
        typeof body.originalQuestion === 'string' ? body.originalQuestion : undefined,
      depth: parseDepth(body.depth),
      preferredTarget: body.preferredTarget as ModelTarget | undefined,
      activateSkills: Array.isArray(body.activateSkills)
        ? (body.activateSkills as string[])
        : undefined,
      crisisModeOverride:
        typeof body.crisisMode === 'boolean' ? body.crisisMode : undefined,
      bypassBudgetStop: Boolean(body.bypassBudgetStop),
    };
    if (url.searchParams.get('stream') === '1') {
      return runLockedSseTurn(ctx, sessionId, (cb) =>
        orchestrator.runAuthorizedCommand({ ...cmdOpts, ...cb }),
      );
    }
    const result = await orchestrator.runAuthorizedCommand(cmdOpts);
    sendJson(res, 200, result);
    return true;
  }

  const webSearchMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/web-search$/);
  if (method === 'POST' && webSearchMatch) {
    const sessionId = decodeURIComponent(webSearchMatch[1]);
    const body = await readJsonBody(req);
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    if (!query) {
      sendJson(res, 400, { error: 'Le champ "query" est requis.' });
      return true;
    }
    const wsOpts = {
      sessionId,
      query,
      approved: body.approved === true,
      originalQuestion:
        typeof body.originalQuestion === 'string' ? body.originalQuestion : undefined,
      readTopPages: typeof body.readTopPages === 'number' ? body.readTopPages : 0,
      depth: parseDepth(body.depth),
      preferredTarget: body.preferredTarget as ModelTarget | undefined,
      activateSkills: Array.isArray(body.activateSkills)
        ? (body.activateSkills as string[])
        : undefined,
      crisisModeOverride:
        typeof body.crisisMode === 'boolean' ? body.crisisMode : undefined,
      bypassBudgetStop: Boolean(body.bypassBudgetStop),
    };
    if (url.searchParams.get('stream') === '1') {
      return runLockedSseTurn(ctx, sessionId, (cb) =>
        orchestrator.runAuthorizedWebSearch({ ...wsOpts, ...cb }),
      );
    }
    const result = await orchestrator.runAuthorizedWebSearch(wsOpts);
    sendJson(res, 200, result);
    return true;
  }

  const teamMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/team$/);
  if (method === 'POST' && teamMatch) {
    const sessionId = decodeURIComponent(teamMatch[1]);
    const body = await readJsonBody(req);
    const task = typeof body.task === 'string' ? body.task.trim() : '';
    const archetypeIds = Array.isArray(body.archetypeIds)
      ? (body.archetypeIds as string[])
      : [];
    const customAgents = Array.isArray(body.customAgents)
      ? (body.customAgents as Array<Record<string, unknown>>)
          .filter((a) => a && typeof a === 'object' && typeof a.displayName === 'string')
          .slice(0, 5)
          .map((a) => ({
            id: typeof a.id === 'string' ? a.id : undefined,
            displayName: String(a.displayName),
            role: typeof a.role === 'string' ? a.role : String(a.displayName),
            systemPrompt: typeof a.systemPrompt === 'string' ? a.systemPrompt : undefined,
            mission: typeof a.mission === 'string' ? a.mission : undefined,
            skills: Array.isArray(a.skills) ? a.skills.map(String) : undefined,
            defaultModelTier:
              a.defaultModelTier === 'fast_or_local'
                ? ('fast_or_local' as const)
                : ('primary' as const),
            toolsAccess:
              a.toolsAccess === 'none' ? ('none' as const) : ('readonly' as const),
          }))
      : undefined;
    if (!task) {
      sendJson(res, 400, { error: 'Le champ "task" est requis.' });
      return true;
    }
    const effectiveArchs =
      archetypeIds.length > 0 || (customAgents && customAgents.length > 0)
        ? archetypeIds
        : ['scout', 'red-team'];
    const run = await orchestrator.dispatchTeam({
      sessionId,
      task,
      archetypeIds: effectiveArchs,
      customAgents,
      saveAgents: Boolean(body.saveAgents),
      activateSkills: Array.isArray(body.activateSkills)
        ? (body.activateSkills as string[])
        : undefined,
      crisisModeOverride:
        typeof body.crisisMode === 'boolean' ? body.crisisMode : undefined,
      bypassBudgetStop: Boolean(body.bypassBudgetStop),
    });
    sendJson(res, 200, run);
    return true;
  }

  return false;
}
