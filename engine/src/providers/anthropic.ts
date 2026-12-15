import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  LlmToolCall,
} from '../types.js';

export interface AnthropicConfig {
  apiKey?: string;
  getApiKey?: () => string | undefined;
  baseUrl?: string;
}

export class AnthropicAdapter implements LlmProviderAdapter {
  readonly id = 'anthropic' as const;
  readonly isLocal = false;
  private readonly apiKey?: string;
  private readonly getApiKey?: () => string | undefined;
  private readonly baseUrl: string;

  constructor(config: AnthropicConfig = {}) {
    this.apiKey = config.apiKey;
    this.getApiKey = config.getApiKey;
    this.baseUrl = (config.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '');
  }

  private resolveKey(): string | undefined {
    return this.getApiKey?.() ?? this.apiKey ?? process.env.ANTHROPIC_API_KEY;
  }

  isConfigured(): boolean {
    const key = this.resolveKey();
    return Boolean(key && key.trim().length > 0);
  }

  async healthCheck(): Promise<{
    ok: boolean;
    detail: string;
    models?: string[];
    latencyMs?: number;
  }> {
    const key = this.resolveKey();
    if (!key || !key.trim()) {
      return { ok: false, detail: 'Clé ANTHROPIC_API_KEY non configurée.' };
    }
    const started = Date.now();
    try {
      const res = await fetch(`${this.baseUrl}/v1/models`, {
        method: 'GET',
        headers: {
          'x-api-key': key.trim(),
          'anthropic-version': '2023-06-01',
        },
        signal: AbortSignal.timeout(4000),
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            latencyMs,
            detail: `Clé API Anthropic invalide ou accès refusé (HTTP ${res.status}).`,
          };
        }
        return {
          ok: false,
          latencyMs,
          detail: `Anthropic API inaccessible (HTTP ${res.status}).`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        data?: Array<{ id?: string }>;
      };
      const models = (data.data ?? [])
        .map((m) => m.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
        .slice(0, 8);
      return {
        ok: true,
        latencyMs,
        models,
        detail: `API Anthropic opérationnelle (${latencyMs} ms${models.length > 0 ? ` · ${models.length} modèle(s)` : ''}).`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        detail: `Impossible de joindre Anthropic API : ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const key = this.resolveKey();
    if (!key) {
      throw new Error('ANTHROPIC_API_KEY non configurée.');
    }

    const wantsStream = typeof request.onToken === 'function';
    // Prompt Caching Anthropic : met en cache le préfixe système stable (÷10 sur les tokens en boucle ReAct)
    const staticSys = (request.staticSystemPrompt ?? request.systemPrompt).trim();
    const dynamicSys = (request.dynamicSystemPrompt ?? '').trim();
    const systemBlocks: Array<{
      type: 'text';
      text: string;
      cache_control?: { type: 'ephemeral' };
    }> = [
      {
        type: 'text',
        text: staticSys,
        cache_control: { type: 'ephemeral' },
      },
      ...(dynamicSys ? [{ type: 'text' as const, text: dynamicSys }] : []),
    ];

    const formattedMessages = request.messages.map((m, idx) => {
      const isCacheAnchor =
        request.messages.length >= 3 && idx === request.messages.length - 2;
      if (!m.images || m.images.length === 0) {
        if (isCacheAnchor) {
          return {
            role: m.role,
            content: [
              {
                type: 'text',
                text: m.content,
                cache_control: { type: 'ephemeral' },
              },
            ],
          };
        }
        return { role: m.role, content: m.content };
      }
      return {
        role: m.role,
        content: [
          ...m.images.map((img) => ({
            type: 'image',
            source: {
              type: 'base64',
              media_type: img.mimeType,
              data: img.base64,
            },
          })),
          {
            type: 'text',
            text: m.content,
            ...(isCacheAnchor ? { cache_control: { type: 'ephemeral' } } : {}),
          },
        ],
      };
    });

    const nativeTools =
      Array.isArray(request.tools) && request.tools.length > 0
        ? request.tools.map((t, idx) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema,
            ...(idx === request.tools!.length - 1
              ? { cache_control: { type: 'ephemeral' as const } }
              : {}),
          }))
        : undefined;

    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: 'POST',
      signal: request.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: request.model,
        max_tokens: request.maxTokens ?? 4096,
        temperature: request.temperature,
        stream: wantsStream,
        system: systemBlocks,
        messages: formattedMessages,
        ...(nativeTools ? { tools: nativeTools } : {}),
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Anthropic HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }

    if (wantsStream && request.onToken && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let fullText = '';
      let resolvedModel = request.model;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadInputTokens = 0;
      let cacheCreationInputTokens = 0;
      const streamedToolBlocks = new Map<
        number,
        { id: string; name: string; jsonBuf: string }
      >();
      const toolCalls: LlmToolCall[] = [];

      const handleLine = (line: string) => {
        if (!line.startsWith('data:')) return;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') return;
        try {
          const ev = JSON.parse(raw) as {
            type?: string;
            index?: number;
            content_block?: {
              type?: string;
              id?: string;
              name?: string;
              input?: Record<string, unknown>;
            };
            message?: {
              model?: string;
              usage?: {
                input_tokens?: number;
                cache_read_input_tokens?: number;
                cache_creation_input_tokens?: number;
              };
            };
            delta?: { type?: string; text?: string; partial_json?: string };
            usage?: { output_tokens?: number };
          };
          if (ev.type === 'message_start') {
            if (ev.message?.model) resolvedModel = ev.message.model;
            inputTokens = ev.message?.usage?.input_tokens ?? inputTokens;
            cacheReadInputTokens =
              ev.message?.usage?.cache_read_input_tokens ?? cacheReadInputTokens;
            cacheCreationInputTokens =
              ev.message?.usage?.cache_creation_input_tokens ?? cacheCreationInputTokens;
          } else if (
            ev.type === 'content_block_start' &&
            typeof ev.index === 'number' &&
            ev.content_block?.type === 'tool_use' &&
            ev.content_block.name
          ) {
            streamedToolBlocks.set(ev.index, {
              id: ev.content_block.id ?? `tool_${ev.index}`,
              name: ev.content_block.name,
              jsonBuf: '',
            });
          } else if (
            ev.type === 'content_block_delta' &&
            ev.delta?.type === 'input_json_delta' &&
            typeof ev.index === 'number' &&
            typeof ev.delta.partial_json === 'string'
          ) {
            const blk = streamedToolBlocks.get(ev.index);
            if (blk) blk.jsonBuf += ev.delta.partial_json;
          } else if (ev.type === 'content_block_stop' && typeof ev.index === 'number') {
            const blk = streamedToolBlocks.get(ev.index);
            if (blk) {
              streamedToolBlocks.delete(ev.index);
              let parsedInput: Record<string, unknown> = {};
              try {
                if (blk.jsonBuf.trim()) {
                  const p = JSON.parse(blk.jsonBuf);
                  if (p && typeof p === 'object' && !Array.isArray(p)) {
                    parsedInput = p as Record<string, unknown>;
                  }
                }
              } catch {
                // Ignore JSON incomplet
              }
              toolCalls.push({ id: blk.id, name: blk.name, input: parsedInput });
            }
          } else if (
            ev.type === 'content_block_delta' &&
            ev.delta?.type === 'text_delta' &&
            typeof ev.delta.text === 'string'
          ) {
            fullText += ev.delta.text;
            request.onToken?.(ev.delta.text);
          } else if (ev.type === 'message_delta' && ev.usage?.output_tokens) {
            outputTokens = ev.usage.output_tokens;
          }
        } catch {
          // Ignore malformed SSE line
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf('\n');
        while (nl >= 0) {
          handleLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
        }
      }
      if (buf.trim()) handleLine(buf);

      return {
        text: fullText.trim(),
        provider: this.id,
        model: resolvedModel,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        usage: {
          inputTokens,
          outputTokens,
          ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
          ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
        },
      };
    }

    const data = (await res.json()) as {
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
      model?: string;
    };

    const text = (data.content ?? [])
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
      .trim();

    const toolCalls: LlmToolCall[] = (data.content ?? [])
      .filter((c) => c.type === 'tool_use' && typeof c.name === 'string')
      .map((c, idx) => ({
        id: c.id ?? `tool_${idx}`,
        name: c.name!,
        input:
          c.input && typeof c.input === 'object' && !Array.isArray(c.input)
            ? c.input
            : {},
      }));

    return {
      text,
      provider: this.id,
      model: data.model ?? request.model,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      usage: {
        inputTokens: data.usage?.input_tokens ?? 0,
        outputTokens: data.usage?.output_tokens ?? 0,
        ...(data.usage?.cache_read_input_tokens
          ? { cacheReadInputTokens: data.usage.cache_read_input_tokens }
          : {}),
        ...(data.usage?.cache_creation_input_tokens
          ? { cacheCreationInputTokens: data.usage.cache_creation_input_tokens }
          : {}),
      },
    };
  }
}
