import fs from 'node:fs';
import { ContextPinKind, MemoryCategory, Mode } from '../types.js';
import { parseMode, readJsonBody, RouteContext, sendJson } from './http-utils.js';

export async function handleFoldersMemoryRoutes(
  ctx: RouteContext,
): Promise<boolean> {
  const { req, res, method, pathname, url, orchestrator } = ctx;

  // --- Aperçu sécurisé (Quick Look) de fichiers locaux (PolicyGate + Anti-XSS) ---
  if (method === 'GET' && pathname === '/api/files/preview') {
    const rawPath = url.searchParams.get('path') ?? '';
    const mode = parseMode(url.searchParams.get('mode'), orchestrator.getDefaultMode());
    const sessionId = url.searchParams.get('sessionId') ?? undefined;
    const wantRaw = url.searchParams.get('raw') === '1';

    const info = orchestrator.resolveLocalFileForPreview(mode, rawPath, sessionId);

    if (wantRaw) {
      if (!info.inlineMime) {
        sendJson(res, 415, {
          error:
            'Aperçu binaire inline limité aux PDF et images (PNG/JPG/WEBP) pour prévenir tout XSS.',
        });
        return true;
      }
      const data = fs.readFileSync(info.resolvedPath);
      const safeFilename = info.name.replace(/["\r\n]/g, '_');
      res.writeHead(200, {
        'content-type': info.inlineMime,
        'content-length': String(data.length),
        'content-disposition': `inline; filename="${safeFilename}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      });
      res.end(data);
      return true;
    }

    const rawUrl = info.inlineMime
      ? `/api/files/preview?mode=${encodeURIComponent(mode)}&path=${encodeURIComponent(info.resolvedPath)}&raw=1`
      : null;

    sendJson(res, 200, {
      kind: info.kind,
      name: info.name,
      ext: info.ext,
      sizeBytes: info.sizeBytes,
      resolvedPath: info.resolvedPath,
      rawUrl,
      textContent: info.textContent,
      truncated: Boolean(info.truncated),
    });
    return true;
  }

  // --- Dossiers & Sous-dossiers hiérarchiques (étanches PRO / PERSO) ---
  if (method === 'GET' && pathname === '/api/folders') {
    const modeParam = url.searchParams.get('mode') as Mode | null;
    const mode = modeParam === 'pro' || modeParam === 'perso' ? modeParam : undefined;
    sendJson(res, 200, {
      folders: orchestrator.getFolderStore().list(mode),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/folders') {
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const mode = parseMode(body.mode, orchestrator.getDefaultMode());
    const parentId =
      typeof body.parentId === 'string' && body.parentId.trim()
        ? body.parentId.trim()
        : null;
    const brief = typeof body.brief === 'string' ? body.brief : '';
    const workspacePath = orchestrator.validateFolderWorkspacePath(
      mode,
      typeof body.workspacePath === 'string' ? body.workspacePath : undefined,
    );
    if (!name) {
      sendJson(res, 400, { error: 'Le nom du dossier est requis.' });
      return true;
    }
    const created = orchestrator.getFolderStore().create({
      name,
      mode,
      parentId,
      brief,
      workspacePath,
    });
    if (workspacePath) {
      orchestrator.notifySolutionAdaptation({
        key: 'folder',
        category: 'system',
        status: 'done',
        title: `Workspace lié au dossier « ${created.name} »`,
        detail: workspacePath,
        viewTarget: 'chat',
        quip: `Workspace lié à « ${created.name} » — je peux lire et auditer le projet ! 📁`,
        crisisQuip: `Workspace lié : ${created.name}`,
      });
    }
    sendJson(res, 201, created);
    return true;
  }

  // --- Mode Projet AI-DLC (« Proof-Carrying Bolt ») par dossier ---
  const aidlcMatch = pathname.match(/^\/api\/folders\/([^/]+)\/aidlc$/);
  if (method === 'GET' && aidlcMatch) {
    const folderId = decodeURIComponent(aidlcMatch[1]);
    const folder = orchestrator.getFolderStore().get(folderId);
    if (!folder) {
      sendJson(res, 404, { error: `Dossier introuvable : "${folderId}".` });
      return true;
    }
    sendJson(res, 200, { project: orchestrator.getAidlcStore().get(folderId) ?? null });
    return true;
  }

  if (method === 'PUT' && aidlcMatch) {
    const folderId = decodeURIComponent(aidlcMatch[1]);
    const folder = orchestrator.getFolderStore().get(folderId);
    if (!folder) {
      sendJson(res, 404, { error: `Dossier introuvable : "${folderId}".` });
      return true;
    }
    const body = await readJsonBody(req);
    const phase =
      body.phase === 'inception' || body.phase === 'construction' || body.phase === 'operations'
        ? body.phase
        : undefined;
    const project = orchestrator.getAidlcStore().upsertProject({
      folderId,
      mode: folder.mode,
      phase,
      intent: typeof body.intent === 'string' ? body.intent : undefined,
      units: Array.isArray(body.units) ? body.units : undefined,
      adrs: Array.isArray(body.adrs) ? body.adrs : undefined,
    });
    sendJson(res, 200, { project });
    return true;
  }

  const aidlcBoltsMatch = pathname.match(/^\/api\/folders\/([^/]+)\/aidlc\/bolts$/);
  if (method === 'POST' && aidlcBoltsMatch) {
    const folderId = decodeURIComponent(aidlcBoltsMatch[1]);
    const folder = orchestrator.getFolderStore().get(folderId);
    if (!folder) {
      sendJson(res, 404, { error: `Dossier introuvable : "${folderId}".` });
      return true;
    }
    const body = await readJsonBody(req);
    const created = orchestrator.getAidlcStore().addBolt(folderId, folder.mode, {
      title: typeof body.title === 'string' ? body.title : '',
      unitId: typeof body.unitId === 'string' ? body.unitId : undefined,
      acceptanceCriteria: Array.isArray(body.acceptanceCriteria)
        ? body.acceptanceCriteria.map(String)
        : undefined,
      verifyCommand: typeof body.verifyCommand === 'string' ? body.verifyCommand : undefined,
    });
    sendJson(res, 201, created);
    return true;
  }

  const aidlcBoltVerifyMatch = pathname.match(
    /^\/api\/folders\/([^/]+)\/aidlc\/bolts\/([^/]+)\/verify$/,
  );
  if (method === 'POST' && aidlcBoltVerifyMatch) {
    const folderId = decodeURIComponent(aidlcBoltVerifyMatch[1]);
    const boltId = decodeURIComponent(aidlcBoltVerifyMatch[2]);
    const body = await readJsonBody(req);
    const result = await orchestrator.verifyAidlcBolt(
      folderId,
      boltId,
      typeof body.command === 'string' ? body.command : undefined,
      body.approved === true,
    );
    sendJson(res, 200, result);
    return true;
  }

  const aidlcBoltCloseMatch = pathname.match(
    /^\/api\/folders\/([^/]+)\/aidlc\/bolts\/([^/]+)\/close$/,
  );
  if (method === 'POST' && aidlcBoltCloseMatch) {
    const folderId = decodeURIComponent(aidlcBoltCloseMatch[1]);
    const boltId = decodeURIComponent(aidlcBoltCloseMatch[2]);
    try {
      const result = orchestrator.getAidlcStore().closeBolt(folderId, boltId);
      sendJson(res, 200, result);
    } catch (err) {
      const code = (err as Error & { code?: string })?.code;
      sendJson(res, code === 'BOLT_PROOF_REQUIRED' ? 409 : 400, {
        error: err instanceof Error ? err.message : String(err),
        code: code ?? 'AIDLC_ERROR',
      });
    }
    return true;
  }

  const folderKbMatch = pathname.match(/^\/api\/folders\/([^/]+)\/knowledge$/);
  if (method === 'GET' && folderKbMatch) {
    const folderId = decodeURIComponent(folderKbMatch[1]);
    const folder = orchestrator.getFolderStore().get(folderId);
    if (!folder) {
      sendJson(res, 404, { error: `Dossier introuvable : "${folderId}".` });
      return true;
    }
    const folderIds = orchestrator.getFolderStore().getSubtreeIds(folderId);
    sendJson(res, 200, {
      folderId,
      mode: folder.mode,
      notes: orchestrator.getMemoryStore().list(folder.mode, { folderIds }),
      stats: orchestrator.getMemoryStore().getStats(folder.mode),
    });
    return true;
  }

  if (method === 'POST' && folderKbMatch) {
    const folderId = decodeURIComponent(folderKbMatch[1]);
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const base64 = typeof body.base64 === 'string' ? body.base64 : undefined;
    const textContent = typeof body.textContent === 'string' ? body.textContent : undefined;
    const mimeType = typeof body.mimeType === 'string' ? body.mimeType : undefined;
    if (!name || (!base64 && !textContent)) {
      sendJson(res, 400, {
        error: 'Les champs "name" et ("base64" ou "textContent") sont requis.',
      });
      return true;
    }
    const result = await orchestrator.ingestFolderKnowledge(folderId, {
      name,
      base64,
      textContent,
      mimeType,
    });
    sendJson(res, 201, result);
    return true;
  }

  const folderVaultMatch = pathname.match(/^\/api\/folders\/([^/]+)\/vault-index$/);
  if (method === 'GET' && folderVaultMatch) {
    const folderId = decodeURIComponent(folderVaultMatch[1]);
    const folder = orchestrator.getFolderStore().get(folderId);
    if (!folder) {
      sendJson(res, 404, { error: `Dossier introuvable : "${folderId}".` });
      return true;
    }
    const q = (url.searchParams.get('q') ?? '').trim();
    const subtreeIds = orchestrator.getFolderStore().getSubtreeIds(folderId);
    const db = orchestrator.getVaultIndexDb();
    const watcher = orchestrator.getVaultWatcher();
    const stats = db.getStats(folder.mode, folderId);
    const files = db.listIndexedFiles(folder.mode, folderId);
    const hits = q
      ? db.search(folder.mode, q, { folderIds: subtreeIds, limit: 8 })
      : undefined;
    sendJson(res, 200, {
      folderId,
      mode: folder.mode,
      workspacePath: folder.workspacePath ?? null,
      liveWatch: Boolean(folder.liveWatch),
      watching: watcher.isWatching(folderId),
      stats,
      files,
      ...(hits ? { hits } : {}),
    });
    return true;
  }

  const folderVaultSyncMatch = pathname.match(/^\/api\/folders\/([^/]+)\/vault-index\/sync$/);
  if (method === 'POST' && folderVaultSyncMatch) {
    const folderId = decodeURIComponent(folderVaultSyncMatch[1]);
    const folder = orchestrator.getFolderStore().get(folderId);
    if (!folder) {
      sendJson(res, 404, { error: `Dossier introuvable : "${folderId}".` });
      return true;
    }
    const result = await orchestrator.syncFolderVaultIndex(folderId);
    sendJson(res, 200, result);
    return true;
  }

  const folderVaultWatchMatch = pathname.match(/^\/api\/folders\/([^/]+)\/vault-index\/watch$/);
  if (method === 'PATCH' && folderVaultWatchMatch) {
    const folderId = decodeURIComponent(folderVaultWatchMatch[1]);
    const folder = orchestrator.getFolderStore().get(folderId);
    if (!folder) {
      sendJson(res, 404, { error: `Dossier introuvable : "${folderId}".` });
      return true;
    }
    const body = await readJsonBody(req);
    const enabled = body.enabled === true;
    const out = await orchestrator.setFolderLiveWatch(folderId, enabled);
    sendJson(res, 200, out);
    return true;
  }

  const folderPinMatch = pathname.match(/^\/api\/folders\/([^/]+)\/pins$/);
  if (method === 'POST' && folderPinMatch) {
    const folderId = decodeURIComponent(folderPinMatch[1]);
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
    sendJson(res, 201, orchestrator.getFolderStore().addPin(folderId, text, kind));
    return true;
  }

  const folderPinDelMatch = pathname.match(/^\/api\/folders\/([^/]+)\/pins\/([^/]+)$/);
  if (method === 'DELETE' && folderPinDelMatch) {
    const folderId = decodeURIComponent(folderPinDelMatch[1]);
    const pinId = decodeURIComponent(folderPinDelMatch[2]);
    sendJson(res, 200, orchestrator.getFolderStore().removePin(folderId, pinId));
    return true;
  }

  const folderArchiveMatch = pathname.match(/^\/api\/folders\/([^/]+)\/archive$/);
  if (method === 'PATCH' && folderArchiveMatch) {
    const folderId = decodeURIComponent(folderArchiveMatch[1]);
    const body = await readJsonBody(req);
    const archived = body.archived !== false;
    sendJson(res, 200, orchestrator.setFolderArchivedCascade(folderId, archived));
    return true;
  }

  const folderDetailMatch = pathname.match(/^\/api\/folders\/([^/]+)$/);
  if (method === 'PATCH' && folderDetailMatch) {
    const folderId = decodeURIComponent(folderDetailMatch[1]);
    const existing = orchestrator.getFolderStore().get(folderId);
    if (!existing) {
      sendJson(res, 404, { error: `Dossier introuvable : "${folderId}".` });
      return true;
    }
    const body = await readJsonBody(req);
    let validatedWs: string | undefined;
    const hasWs = typeof body.workspacePath === 'string';
    if (hasWs) {
      validatedWs =
        orchestrator.validateFolderWorkspacePath(existing.mode, body.workspacePath as string) ?? '';
    }
    const updated = orchestrator.getFolderStore().update(folderId, {
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.brief === 'string' ? { brief: body.brief } : {}),
      ...(hasWs ? { workspacePath: validatedWs } : {}),
      ...(typeof body.liveWatch === 'boolean' ? { liveWatch: body.liveWatch } : {}),
    });
    if (hasWs || typeof body.liveWatch === 'boolean') {
      if (updated.liveWatch && updated.workspacePath) {
        try {
          orchestrator.getVaultWatcher().watchFolder(updated);
        } catch {
          // Non bloquant si dossier inaccessible
        }
      } else {
        orchestrator.getVaultWatcher().unwatchFolder(folderId);
      }
    }
    sendJson(res, 200, updated);
    return true;
  }

  if (method === 'DELETE' && folderDetailMatch) {
    const folderId = decodeURIComponent(folderDetailMatch[1]);
    sendJson(res, 200, orchestrator.deleteFolderCascade(folderId));
    return true;
  }

  // --- Mémoire Interne Hybride (Markdown + Index Vectoriel local PRO / PERSO) ---
  if (method === 'GET' && pathname === '/api/memory') {
    const mode = parseMode(url.searchParams.get('mode'), orchestrator.getDefaultMode());
    const q = url.searchParams.get('q')?.trim() || undefined;
    const folderId = url.searchParams.get('folderId') ?? undefined;
    const folderIds = folderId
      ? orchestrator.getFolderStore().getSubtreeIds(folderId)
      : undefined;
    const memStore = orchestrator.getMemoryStore();
    let notes = memStore.list(mode, { folderIds });
    if (q) {
      const hits = await memStore.searchRelevantHybrid(mode, q, {
        limit: 25,
        minScore: 0.12,
        boostFolderIds: folderIds,
      });
      const byId = new Map(notes.map((n) => [n.id, n]));
      notes = hits.map((h) => byId.get(h.id)).filter((n): n is (typeof notes)[number] => Boolean(n));
    }
    sendJson(res, 200, {
      notes,
      stats: memStore.getStats(mode),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/memory') {
    const body = await readJsonBody(req);
    const mode = parseMode(body.mode, orchestrator.getDefaultMode());
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    const category = (
      body.category === 'architecture' ||
      body.category === 'rex' ||
      body.category === 'process' ||
      body.category === 'fact' ||
      body.category === 'solution'
        ? body.category
        : 'decision'
    ) as MemoryCategory;
    const tags = Array.isArray(body.tags)
      ? (body.tags as string[])
      : typeof body.tags === 'string'
        ? body.tags.split(',').map((t) => t.trim()).filter(Boolean)
        : [];
    const folderId =
      typeof body.folderId === 'string' && body.folderId.trim()
        ? body.folderId.trim()
        : undefined;
    if (!title || !content) {
      sendJson(res, 400, { error: 'Les champs title et content sont requis.' });
      return true;
    }
    const created = orchestrator.getMemoryStore().create({
      mode,
      title,
      category,
      tags,
      content,
      folderId,
      permanent: Boolean(body.permanent),
    });
    sendJson(res, 201, {
      note: created,
      stats: orchestrator.getMemoryStore().getStats(mode),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/memory/reindex') {
    const body = await readJsonBody(req);
    const mode = parseMode(body.mode, orchestrator.getDefaultMode());
    const force = Boolean(body.force);
    const result = await orchestrator.getMemoryStore().reindexDenseEmbeddings(mode, { force });
    sendJson(res, 200, {
      ...result,
      stats: orchestrator.getMemoryStore().getStats(mode),
    });
    return true;
  }

  const memDelMatch = pathname.match(/^\/api\/memory\/([^/]+)$/);
  if (method === 'DELETE' && memDelMatch) {
    const id = decodeURIComponent(memDelMatch[1]);
    const mode = parseMode(url.searchParams.get('mode'), orchestrator.getDefaultMode());
    const deleted = orchestrator.getMemoryStore().remove(mode, id);
    sendJson(res, 200, {
      id,
      deleted,
      stats: orchestrator.getMemoryStore().getStats(mode),
    });
    return true;
  }

  return false;
}
