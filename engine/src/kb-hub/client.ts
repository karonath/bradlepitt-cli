import fs from 'node:fs';
import path from 'node:path';
import { KbError } from './types.js';

export interface KbHubClientOptions {
  baseUrl: string;
  token: string;
  mcpPath?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Client HTTP léger (MCP Streamable HTTP + Data Plane) pour interroger un serveur Knowledge Hub
 * distant sans jamais cloner ni persister la KB sur le poste client.
 */
export class KbHubClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly mcpPath: string;
  private readonly fetchImpl: typeof fetch;
  private nextId = 1;

  constructor(options: KbHubClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.token.trim();
    this.mcpPath = (options.mcpPath ?? '/mcp').startsWith('/')
      ? options.mcpPath ?? '/mcp'
      : `/${options.mcpPath}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(extra ?? {}),
    };
  }

  async health(): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(`${this.baseUrl}/health`, {
      signal: AbortSignal.timeout(5000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new KbError('INTERNAL_ERROR', String(data.error || `HTTP ${res.status}`), res.status);
    return data;
  }

  async listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>> {
    const rpc = await this.rpc('tools/list', {});
    return Array.isArray(rpc.tools)
      ? (rpc.tools as Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>)
      : [];
  }

  async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.rpc('tools/call', { name, arguments: args });
    const content = Array.isArray(result.content)
      ? (result.content as Array<{ type?: string; text?: string }>)
      : [];
    const text = content.find((c) => c.type === 'text')?.text ?? '';
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { text };
      }
    }
    if (result.isError) {
      const code = typeof parsed.code === 'string' ? parsed.code : 'INTERNAL_ERROR';
      throw new KbError(
        code as KbError['code'],
        String(parsed.error || text || `Erreur outil MCP "${name}"`),
        undefined,
        typeof parsed.details === 'object' && parsed.details
          ? (parsed.details as Record<string, unknown>)
          : undefined,
      );
    }
    return parsed as T;
  }

  async uploadAssetFile(options: {
    tenant: string;
    filePath: string;
    zone?: 'inbox' | 'verified';
    mimeType?: string;
  }): Promise<Record<string, unknown>> {
    const abs = path.resolve(options.filePath);
    const bytes = fs.readFileSync(abs);
    const fileName = path.basename(abs);
    const res = await this.fetchImpl(`${this.baseUrl}/assets/upload`, {
      method: 'POST',
      headers: this.authHeaders({
        'content-type': options.mimeType || 'application/octet-stream',
        'x-kb-tenant': options.tenant,
        'x-kb-filename': fileName,
        'x-kb-zone': options.zone ?? 'inbox',
      }),
      body: bytes,
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const code = typeof data.code === 'string' ? data.code : 'INTERNAL_ERROR';
      throw new KbError(code as KbError['code'], String(data.error || `HTTP ${res.status}`), res.status);
    }
    return data;
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const res = await this.fetchImpl(`${this.baseUrl}${this.mcpPath}`, {
      method: 'POST',
      headers: this.authHeaders({
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      }),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const code =
        res.status === 401
          ? 'UNAUTHORIZED'
          : res.status === 403
            ? 'FORBIDDEN'
            : res.status === 429
              ? 'RATE_LIMITED'
              : 'INTERNAL_ERROR';
      throw new KbError(code, String(data.error || `HTTP ${res.status}`), res.status);
    }
    if (data.error && typeof data.error === 'object') {
      const errObj = data.error as { message?: string };
      throw new KbError('INTERNAL_ERROR', String(errObj.message || 'Erreur JSON-RPC MCP'));
    }
    return (data.result && typeof data.result === 'object'
      ? data.result
      : {}) as Record<string, unknown>;
  }
}
