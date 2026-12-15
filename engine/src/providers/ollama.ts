import { discoverOllamaModels } from '../auto-discovery.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  LlmToolCall,
} from '../types.js';

export interface OllamaConfig {
  baseUrl?: string;
  getBaseUrl?: () => string | undefined;
}

/**
 * Filtre streaming anti-fuite `<think>...</think>` pour les modèles locaux GGUF
 * qui émettent parfois leur raisonnement directement dans `message.content`.
 */
function createThinkTagStreamFilter(onClean: (delta: string) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let inThink = false;
  let pending = '';
  const OPEN = '<think>';
  const CLOSE = '</think>';

  const emitClean = (s: string) => {
    if (s) onClean(s);
  };

  return {
    push(chunk: string) {
      if (!chunk) return;
      pending += chunk;
      while (pending.length > 0) {
        if (inThink) {
          const closeIdx = pending.toLowerCase().indexOf(CLOSE);
          if (closeIdx >= 0) {
            pending = pending.slice(closeIdx + CLOSE.length).replace(/^\s+/, '');
            inThink = false;
          } else {
            // Garde au plus CLOSE.length - 1 caractères en fin au cas où </think> serait coupé
            if (pending.length > CLOSE.length) {
              pending = pending.slice(-(CLOSE.length - 1));
            }
            return;
          }
        } else {
          const openIdx = pending.toLowerCase().indexOf(OPEN);
          if (openIdx >= 0) {
            emitClean(pending.slice(0, openIdx));
            pending = pending.slice(openIdx + OPEN.length);
            inThink = true;
          } else {
            // Vérifie si la fin pourrait être un préfixe partiel de "<think>"
            const ltIdx = pending.lastIndexOf('<');
            if (ltIdx >= 0 && pending.length - ltIdx < OPEN.length) {
              const tail = pending.slice(ltIdx).toLowerCase();
              if (OPEN.startsWith(tail)) {
                emitClean(pending.slice(0, ltIdx));
                pending = pending.slice(ltIdx);
                return;
              }
            }
            emitClean(pending);
            pending = '';
          }
        }
      }
    },
    flush() {
      if (!inThink && pending) {
        emitClean(pending);
      }
      pending = '';
    },
  };
}

export function stripThinkBlocks(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim();
}

/**
 * Adaptateur Ollama local (Qwen 3 / Gemma 3 / tout modèle local) —
 * 100 % hors-ligne et souverain, avec auto-sélection du meilleur modèle installé.
 */
export class OllamaAdapter implements LlmProviderAdapter {
  readonly id = 'ollama' as const;
  readonly isLocal = true;
  private readonly baseUrl?: string;
  private readonly getBaseUrl?: () => string | undefined;

  constructor(config: OllamaConfig = {}) {
    this.baseUrl = config.baseUrl;
    this.getBaseUrl = config.getBaseUrl;
  }

  private resolveBaseUrl(): string {
    return (
      this.getBaseUrl?.() ??
      this.baseUrl ??
      process.env.OLLAMA_BASE_URL ??
      'http://127.0.0.1:11434'
    ).replace(/\/$/, '');
  }

  isConfigured(): boolean {
    return true;
  }

  async healthCheck(model?: string): Promise<{
    ok: boolean;
    detail: string;
    models?: string[];
    latencyMs?: number;
  }> {
    const started = Date.now();
    const baseUrl = this.resolveBaseUrl();
    const disc = await discoverOllamaModels(baseUrl);
    const latencyMs = Date.now() - started;
    if (!disc.reachable) {
      return {
        ok: false,
        latencyMs,
        models: [],
        detail: `Ollama non détecté sur ${baseUrl} (démon headless arrêté ou non installé).`,
      };
    }
    if (disc.models.length === 0) {
      return {
        ok: false,
        latencyMs,
        models: [],
        detail: 'Ollama actif (headless) mais aucun modèle téléchargé.',
      };
    }
    if (model && !disc.models.some((n) => n === model || n.startsWith(`${model}:`))) {
      return {
        ok: true,
        latencyMs,
        models: disc.models,
        detail: `Auto-connecté (${disc.models.length} modèle(s) · meilleur détecté : ${disc.bestModel}).`,
      };
    }
    return {
      ok: true,
      latencyMs,
      models: disc.models,
      detail: `Actif en local (${disc.bestModel ?? disc.models[0]} · ${disc.models.length} modèle(s) : ${disc.models.slice(0, 8).join(', ')}).`,
    };
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const baseUrl = this.resolveBaseUrl();
    // Auto-sélection : si le modèle demandé n'est pas installé localement, prend le meilleur modèle Qwen/Gemma présent
    let targetModel = request.model;
    const disc = await discoverOllamaModels(baseUrl);
    if (
      disc.reachable &&
      disc.models.length > 0 &&
      !disc.models.some((n) => n === targetModel || n.startsWith(`${targetModel}:`)) &&
      disc.bestModel
    ) {
      targetModel = disc.bestModel;
    }

    const wantsStream = typeof request.onToken === 'function';
    const nativeTools =
      Array.isArray(request.tools) && request.tools.length > 0
        ? request.tools.map((t) => ({
            type: 'function' as const,
            function: {
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            },
          }))
        : undefined;

    // Désactive le mode reasoning verbeux par défaut hors effort=high (évite la latence et les monologues internes sur balanced/express)
    const wantsDisableThink = request.effort !== 'high';
    const buildBody = (includeTools: boolean, includeThinkFalse: boolean) =>
      JSON.stringify({
        model: targetModel,
        stream: wantsStream,
        ...(includeThinkFalse ? { think: false } : {}),
        ...(includeTools && nativeTools ? { tools: nativeTools } : {}),
        messages: [
          { role: 'system', content: request.systemPrompt },
          ...request.messages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.images && m.images.length > 0
              ? { images: m.images.map((img) => img.base64) }
              : {}),
          })),
        ],
        options: {
          num_ctx: Math.max(4096, Number(process.env.OLLAMA_NUM_CTX) || 32768),
          ...(request.temperature !== undefined
            ? { temperature: request.temperature }
            : {}),
          ...(request.maxTokens !== undefined
            ? { num_predict: request.maxTokens }
            : {}),
        },
      });

    let useTools = Boolean(nativeTools);
    let useThinkFalse = wantsDisableThink;
    let res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      signal: request.signal,
      headers: { 'content-type': 'application/json' },
      body: buildBody(useTools, useThinkFalse),
    });

    // Repli propre si le modèle Ollama choisi ne supporte pas `tools` ou `think`
    for (let retry = 0; retry < 2 && !res.ok && res.status === 400; retry += 1) {
      const errText = await res.text();
      if (useTools && /does not support tools|tool.?call/i.test(errText)) {
        useTools = false;
      } else if (useThinkFalse && /think/i.test(errText)) {
        useThinkFalse = false;
      } else {
        throw new Error(`Ollama HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }
      res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        signal: request.signal,
        headers: { 'content-type': 'application/json' },
        body: buildBody(useTools, useThinkFalse),
      });
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Ollama HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }

    const extractOllamaToolCalls = (
      rawCalls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: Record<string, unknown> | string };
      }>,
    ): LlmToolCall[] => {
      if (!Array.isArray(rawCalls)) return [];
      const out: LlmToolCall[] = [];
      for (let i = 0; i < rawCalls.length; i += 1) {
        const fn = rawCalls[i]?.function;
        if (!fn?.name) continue;
        let args: Record<string, unknown> = {};
        if (fn.arguments && typeof fn.arguments === 'object' && !Array.isArray(fn.arguments)) {
          args = fn.arguments;
        } else if (typeof fn.arguments === 'string') {
          try {
            const p = JSON.parse(fn.arguments);
            if (p && typeof p === 'object' && !Array.isArray(p)) {
              args = p as Record<string, unknown>;
            }
          } catch {
            // Ignore malformed args
          }
        }
        out.push({
          id: rawCalls[i]?.id ?? `ollama_tool_${i}`,
          name: fn.name,
          input: args,
        });
      }
      return out;
    };

    if (wantsStream && request.onToken && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let fullText = '';
      let resolvedModel = targetModel;
      let inputTokens = 0;
      let outputTokens = 0;
      const toolCalls: LlmToolCall[] = [];
      const thinkFilter = createThinkTagStreamFilter((cleanDelta) => {
        fullText += cleanDelta;
        request.onToken?.(cleanDelta);
      });

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const chunk = JSON.parse(trimmed) as {
            message?: {
              content?: string;
              thinking?: string;
              tool_calls?: Array<{
                id?: string;
                function?: { name?: string; arguments?: Record<string, unknown> | string };
              }>;
            };
            model?: string;
            done?: boolean;
            prompt_eval_count?: number;
            eval_count?: number;
          };
          if (chunk.model) resolvedModel = chunk.model;
          // Ne JAMAIS diffuser chunk.message.thinking à l'utilisateur (évite les fuites de monologue interne en anglais)
          if (chunk.message?.content) {
            thinkFilter.push(chunk.message.content);
          }
          if (chunk.message?.tool_calls && chunk.message.tool_calls.length > 0) {
            toolCalls.push(...extractOllamaToolCalls(chunk.message.tool_calls));
          }
          if (chunk.done) {
            inputTokens = chunk.prompt_eval_count ?? inputTokens;
            outputTokens = chunk.eval_count ?? outputTokens;
          }
        } catch {
          // Ignore malformed chunk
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
      thinkFilter.flush();

      return {
        text: fullText.trim(),
        provider: this.id,
        model: resolvedModel,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        usage: { inputTokens, outputTokens },
      };
    }

    const data = (await res.json()) as {
      message?: {
        content?: string;
        thinking?: string;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: Record<string, unknown> | string };
        }>;
      };
      model?: string;
      prompt_eval_count?: number;
      eval_count?: number;
    };
    const toolCalls = extractOllamaToolCalls(data.message?.tool_calls);

    const cleanContent = stripThinkBlocks(data.message?.content ?? '');
    const fallbackThinking =
      !cleanContent && toolCalls.length === 0 ? (data.message?.thinking ?? '').trim() : '';

    return {
      text: cleanContent || fallbackThinking,
      provider: this.id,
      model: data.model ?? targetModel,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      usage: {
        inputTokens: data.prompt_eval_count ?? 0,
        outputTokens: data.eval_count ?? 0,
      },
    };
  }
}
