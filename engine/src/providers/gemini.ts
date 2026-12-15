import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
} from '../types.js';

export interface GeminiConfig {
  apiKey?: string;
  getApiKey?: () => string | undefined;
  baseUrl?: string;
}

/**
 * Adaptateur Google Gemini API — STRICTEMENT RÉSERVÉ AU MODE PERSO.
 * Bloqué physiquement en mode PRO par PolicyGate avant toute invocation.
 */
export class GeminiAdapter implements LlmProviderAdapter {
  readonly id = 'gemini' as const;
  readonly isLocal = false;
  private readonly apiKey?: string;
  private readonly getApiKey?: () => string | undefined;
  private readonly baseUrl: string;

  constructor(config: GeminiConfig = {}) {
    this.apiKey = config.apiKey;
    this.getApiKey = config.getApiKey;
    this.baseUrl = (
      config.baseUrl ?? 'https://generativelanguage.googleapis.com'
    ).replace(/\/$/, '');
  }

  private resolveKey(): string | undefined {
    return (
      this.getApiKey?.() ??
      this.apiKey ??
      process.env.GEMINI_API_KEY ??
      process.env.GOOGLE_API_KEY
    );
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
      return { ok: false, detail: 'Clé GEMINI_API_KEY non configurée (réservé mode PERSO).' };
    }
    const started = Date.now();
    try {
      const res = await fetch(
        `${this.baseUrl}/v1beta/models?key=${encodeURIComponent(key.trim())}`,
        { method: 'GET', signal: AbortSignal.timeout(4000) },
      );
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          return {
            ok: false,
            latencyMs,
            detail: `Clé API Gemini invalide ou accès refusé (HTTP ${res.status}).`,
          };
        }
        return {
          ok: false,
          latencyMs,
          detail: `Gemini API inaccessible (HTTP ${res.status}).`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        models?: Array<{ name?: string }>;
      };
      const models = (data.models ?? [])
        .map((m) => (m.name ?? '').replace(/^models\//, ''))
        .filter((id) => /^gemini-/i.test(id))
        .slice(0, 8);
      return {
        ok: true,
        latencyMs,
        models,
        detail: `API Gemini opérationnelle — mode PERSO uniquement (${latencyMs} ms · ${models.length} modèle(s)).`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        detail: `Impossible de joindre Gemini API : ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const key = this.resolveKey();
    if (!key) {
      throw new Error('GEMINI_API_KEY non configurée.');
    }

    const wantsStream = typeof request.onToken === 'function';
    const url = wantsStream
      ? `${this.baseUrl}/v1beta/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`
      : `${this.baseUrl}/v1beta/models/${encodeURIComponent(request.model)}:generateContent?key=${encodeURIComponent(key)}`;

    const res = await fetch(url, {
      method: 'POST',
      signal: request.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        system_instruction: {
          parts: [{ text: request.systemPrompt }],
        },
        contents: request.messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [
            ...(m.images ?? []).map((img) => ({
              inline_data: {
                mime_type: img.mimeType,
                data: img.base64,
              },
            })),
            { text: m.content },
          ],
        })),
        generationConfig: {
          maxOutputTokens: request.maxTokens ?? 4096,
          ...(request.temperature !== undefined
            ? { temperature: request.temperature }
            : {}),
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }

    if (wantsStream && request.onToken && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let fullText = '';
      let inputTokens = 0;
      let outputTokens = 0;

      const handleLine = (line: string) => {
        if (!line.startsWith('data:')) return;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') return;
        try {
          const data = JSON.parse(raw) as {
            candidates?: Array<{
              content?: { parts?: Array<{ text?: string }> };
            }>;
            usageMetadata?: {
              promptTokenCount?: number;
              candidatesTokenCount?: number;
            };
          };
          const chunkTxt = (data.candidates?.[0]?.content?.parts ?? [])
            .map((p) => p.text ?? '')
            .join('');
          if (chunkTxt) {
            fullText += chunkTxt;
            request.onToken?.(chunkTxt);
          }
          if (data.usageMetadata) {
            inputTokens = data.usageMetadata.promptTokenCount ?? inputTokens;
            outputTokens = data.usageMetadata.candidatesTokenCount ?? outputTokens;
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

      return {
        text: fullText.trim(),
        provider: this.id,
        model: request.model,
        usage: { inputTokens, outputTokens },
      };
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
      };
    };

    const text = (data.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? '')
      .filter(Boolean)
      .join('\n')
      .trim();

    return {
      text,
      provider: this.id,
      model: request.model,
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
      },
    };
  }
}
