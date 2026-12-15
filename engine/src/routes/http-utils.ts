import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BradOrchestrator } from '../orchestrator.js';
import { Mode, ResponseDepth } from '../types.js';

export const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

export interface RouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  pathname: string;
  rawUrl: string;
  url: URL;
  orchestrator: BradOrchestrator;
  server: http.Server;
  host: string;
}

export type RouteHandler = (ctx: RouteContext) => Promise<boolean> | boolean;

export const MAX_JSON_BODY_BYTES = 32 * 1024 * 1024; // 32 Mo max (PDF 20 Mo / images base64)

export class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Corps de requête trop volumineux (> ${Math.round(limitBytes / (1024 * 1024))} Mo max).`);
    this.name = 'PayloadTooLargeError';
  }
}

export class InvalidJsonBodyError extends Error {
  constructor() {
    super('Corps JSON invalide ou malformé.');
    this.name = 'InvalidJsonBodyError';
  }
}

export async function readJsonBody(
  req: http.IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new PayloadTooLargeError(MAX_JSON_BODY_BYTES);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new InvalidJsonBodyError();
  }
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(JSON.stringify(payload, null, 2));
}

export function serveStaticFile(
  res: http.ServerResponse,
  uiRoot: string,
  relativePath: string,
): boolean {
  const safeRoot = path.resolve(uiRoot);
  const normalized = path.normalize(relativePath).replace(/^(\.\.(\/|\\|$))+/, '');
  const candidate = path.resolve(safeRoot, normalized);

  if (candidate !== safeRoot && !candidate.startsWith(safeRoot + path.sep)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return true;
  }

  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    return false;
  }

  // Vérification canonique anti-traversée via lien symbolique hors uiRoot
  try {
    const realRoot = fs.realpathSync(safeRoot);
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + path.sep)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return true;
    }
  } catch {
    return false;
  }

  const ext = path.extname(candidate).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  });
  fs.createReadStream(candidate).pipe(res);
  return true;
}

export function parseDepth(raw: unknown): ResponseDepth | undefined {
  return raw === 'express' || raw === 'balanced' || raw === 'deep'
    ? raw
    : undefined;
}

export function parseMode(raw: unknown, fallback: Mode): Mode {
  return raw === 'pro' || raw === 'perso' ? raw : fallback;
}
