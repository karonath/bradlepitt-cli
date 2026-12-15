import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverClaudeCodeCli } from '../auto-discovery.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
} from '../types.js';

const SYSTEM_PROMPT_FILE_THRESHOLD_CHARS = 32_000;
const SAFE_CLI_ARG_MAX_CHARS = 96_000;
const systemPromptFileSupportCache = new Map<string, boolean>();

export function detectClaudeSystemPromptFileSupport(bin: string): boolean {
  const cached = systemPromptFileSupportCache.get(bin);
  if (cached !== undefined) return cached;
  let supported = false;
  try {
    const res = spawnSync(bin, ['--help'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    supported = /--system-prompt-file\b/.test(combined);
  } catch {
    supported = false;
  }
  systemPromptFileSupportCache.set(bin, supported);
  return supported;
}

export function prepareClaudeSystemPromptArg(options: {
  systemPrompt: string;
  bin: string;
  supportsFileFlag?: boolean;
  thresholdChars?: number;
}): {
  flagArgs: string[];
  overflowPrefix?: string;
  cleanup: () => void;
  tempFilePath?: string;
} {
  const threshold = options.thresholdChars ?? SYSTEM_PROMPT_FILE_THRESHOLD_CHARS;
  if (options.systemPrompt.length <= threshold) {
    return {
      flagArgs: ['--system-prompt', options.systemPrompt],
      cleanup: () => {},
    };
  }
  const canUseFile = options.supportsFileFlag ?? detectClaudeSystemPromptFileSupport(options.bin);
  if (canUseFile) {
    const tmpPath = path.join(
      os.tmpdir(),
      `brad-sysprompt-${process.pid}-${crypto.randomBytes(6).toString('hex')}.txt`,
    );
    fs.writeFileSync(tmpPath, options.systemPrompt, { encoding: 'utf8', mode: 0o600 });
    return {
      flagArgs: ['--system-prompt-file', tmpPath],
      tempFilePath: tmpPath,
      cleanup: () => {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // Non bloquant
        }
      },
    };
  }
  if (options.systemPrompt.length <= SAFE_CLI_ARG_MAX_CHARS) {
    return {
      flagArgs: ['--system-prompt', options.systemPrompt],
      cleanup: () => {},
    };
  }
  // Garde-fou anti-E2BIG sur les anciennes versions de Claude CLI sans --system-prompt-file
  const head = options.systemPrompt.slice(0, SAFE_CLI_ARG_MAX_CHARS);
  const overflow = options.systemPrompt.slice(SAFE_CLI_ARG_MAX_CHARS);
  return {
    flagArgs: ['--system-prompt', head],
    overflowPrefix: `[Suite du contexte système BradLePiTt]\n${overflow}\n\n---\n\n`,
    cleanup: () => {},
  };
}

export interface ClaudeCodeConfig {
  binaryPath?: string;
  getBinaryPath?: () => string | undefined;
}

/**
 * Adaptateur Claude Code CLI (officiel, mode non-interactif `-p --output-format json`).
 * Permet une connexion zéro-clic en mode PRO si Claude Code est déjà connecté sur le Mac,
 * sans jamais extraire ni manipuler de token interne.
 */
export class ClaudeCodeAdapter implements LlmProviderAdapter {
  readonly id = 'claude-code' as const;
  readonly isLocal = false;
  private readonly binaryPath?: string;
  private readonly getBinaryPath?: () => string | undefined;

  constructor(config: ClaudeCodeConfig = {}) {
    this.binaryPath = config.binaryPath;
    this.getBinaryPath = config.getBinaryPath;
  }

  private resolveBinary(): string | undefined {
    const custom = this.getBinaryPath?.() ?? this.binaryPath;
    if (custom) return custom;
    return discoverClaudeCodeCli().binaryPath;
  }

  isConfigured(): boolean {
    return Boolean(this.resolveBinary());
  }

  async healthCheck(): Promise<{
    ok: boolean;
    detail: string;
    models?: string[];
    latencyMs?: number;
  }> {
    const started = Date.now();
    const bin = this.resolveBinary();
    if (!bin) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        models: [],
        detail: 'CLI Claude Code (`claude`) non détecté sur cette machine.',
      };
    }

    const probeAuth = await new Promise<{ exitCode: number | null; out: string }>((resolve) => {
      let out = '';
      let done = false;
      const child = spawn(bin, ['auth', 'status'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
        resolve({ exitCode: null, out });
      }, 900);
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString('utf8');
      });
      child.stderr.on('data', (c: Buffer) => {
        out += c.toString('utf8');
      });
      child.on('error', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ exitCode: -1, out });
      });
      child.on('close', (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ exitCode: code, out });
      });
    });

    const latencyMs = Date.now() - started;
    const low = probeAuth.out.toLowerCase();
    if (
      /logged\s*in\s*[:=]\s*false|"loggedin"\s*:\s*false|not logged in|login required|session expired|unauthorized/i.test(
        low,
      )
    ) {
      return {
        ok: false,
        latencyMs,
        models: [],
        detail: `CLI Claude Code détecté (${bin}) mais session non connectée ou expirée (lance \`claude login\`).`,
      };
    }

    if (probeAuth.exitCode === null || probeAuth.exitCode < 0) {
      return {
        ok: false,
        latencyMs,
        models: [],
        detail: `CLI Claude Code (${bin}) ne répond pas (timeout ou erreur lancement).`,
      };
    }

    if (probeAuth.exitCode !== 0 && !/unknown command|unrecognized/i.test(low)) {
      return {
        ok: false,
        latencyMs,
        models: [],
        detail: `CLI Claude Code (${bin}) en erreur d’authentification (code ${probeAuth.exitCode}).`,
      };
    }

    return {
      ok: true,
      latencyMs,
      models: ['opus', 'sonnet', 'haiku'],
      detail: `Prêt & authentifié (${bin} · ${latencyMs} ms · opus/sonnet/haiku).`,
    };
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const bin = this.resolveBinary();
    if (!bin) {
      throw new Error('CLI Claude Code (`claude`) introuvable.');
    }

    // Si la requête contient des images, Claude Code `-p` pur texte passe la main au fallback (Bedrock/Anthropic/Ollama Vision)
    const hasImages = request.messages.some(
      (m) => m.images && m.images.length > 0,
    );
    if (hasImages) {
      throw new Error(
        'Claude Code CLI `-p` ne prend pas en charge les captures base64 inline (bascule vers Bedrock/Anthropic/Ollama Vision).',
      );
    }

    const sysPromptPrep = prepareClaudeSystemPromptArg({
      systemPrompt: request.systemPrompt,
      bin,
    });
    const baseTranscript = request.messages
      .map((m) =>
        m.role === 'assistant'
          ? `Assistant:\n${m.content}`
          : `Utilisateur:\n${m.content}`,
      )
      .join('\n\n---\n\n');
    const transcript = sysPromptPrep.overflowPrefix
      ? `${sysPromptPrep.overflowPrefix}${baseTranscript}`
      : baseTranscript;

    const wantsStream = typeof request.onToken === 'function';
    const args = [
      '-p',
      '--output-format',
      wantsStream ? 'stream-json' : 'json',
      ...(wantsStream ? ['--verbose', '--include-partial-messages'] : []),
      '--no-session-persistence',
      '--no-chrome',
      '--tools',
      '',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--setting-sources',
      '',
      ...(request.effort ? ['--effort', request.effort] : []),
      ...sysPromptPrep.flagArgs,
      '--model',
      request.model,
    ];

    if (request.signal?.aborted) {
      sysPromptPrep.cleanup();
      const abortErr = new Error('Génération interrompue par l’utilisateur.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    if (wantsStream && request.onToken) {
      const onToken = request.onToken;
      return new Promise<LlmGenerateResponse>((resolve, reject) => {
        const child = spawn(bin, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let settled = false;
        const cleanupAll = () => {
          request.signal?.removeEventListener('abort', onAbort);
          sysPromptPrep.cleanup();
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanupAll();
          try {
            child.kill('SIGTERM');
          } catch {
            // Ignore
          }
          const abortErr = new Error('Génération interrompue par l’utilisateur.');
          abortErr.name = 'AbortError';
          reject(abortErr);
        };
        request.signal?.addEventListener('abort', onAbort, { once: true });
        const cleanupSignal = cleanupAll;
        let lineBuf = '';
        let streamedText = '';
        let finalResultText = '';
        let totalInputTokens = 0;
        let cacheReadInputTokens = 0;
        let cacheCreationInputTokens = 0;
        let outputTokens = 0;
        let costUsd: number | undefined;
        const errChunks: Buffer[] = [];

        const killChild = (sig: NodeJS.Signals) => {
          try {
            child.kill(sig);
          } catch {
            // Ignore
          }
        };

        let timer: ReturnType<typeof setTimeout>;
        const resetTimer = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            killChild('SIGTERM');
            setTimeout(() => killChild('SIGKILL'), 300).unref();
            reject(new Error('Claude Code CLI timeout (inactivité 90s).'));
          }, 90_000);
        };
        timer = setTimeout(() => {
          killChild('SIGTERM');
          setTimeout(() => killChild('SIGKILL'), 300).unref();
          reject(new Error('Claude Code CLI timeout (inactivité 90s).'));
        }, 90_000);

        const processLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          try {
            const ev = JSON.parse(trimmed) as {
              type?: string;
              event?: {
                type?: string;
                delta?: { type?: string; text?: string };
              };
              result?: string;
              total_cost_usd?: number;
              usage?: {
                input_tokens?: number;
                cache_creation_input_tokens?: number;
                cache_read_input_tokens?: number;
                output_tokens?: number;
              };
            };
            if (
              ev.type === 'stream_event' &&
              ev.event?.type === 'content_block_delta' &&
              ev.event.delta?.type === 'text_delta' &&
              typeof ev.event.delta.text === 'string'
            ) {
              streamedText += ev.event.delta.text;
              onToken(ev.event.delta.text);
            } else if (ev.type === 'result') {
              if (typeof ev.result === 'string') {
                finalResultText = ev.result;
                if (!streamedText && finalResultText) {
                  onToken(finalResultText);
                }
              }
              if (ev.usage) {
                cacheCreationInputTokens = ev.usage.cache_creation_input_tokens ?? 0;
                cacheReadInputTokens = ev.usage.cache_read_input_tokens ?? 0;
                totalInputTokens =
                  (ev.usage.input_tokens ?? 0) +
                  cacheCreationInputTokens +
                  cacheReadInputTokens;
                outputTokens = ev.usage.output_tokens ?? 0;
              }
              if (typeof ev.total_cost_usd === 'number') {
                costUsd = ev.total_cost_usd;
              }
            }
          } catch {
            // Ligne non-JSON ignorée en mode stream
          }
        };

        child.stdin.on('error', () => {
          // Évite un crash EPIPE si le CLI ferme avant d'avoir lu stdin
        });
        child.stdout.on('data', (c: Buffer) => {
          resetTimer();
          lineBuf += c.toString('utf8');
          let nl = lineBuf.indexOf('\n');
          while (nl >= 0) {
            processLine(lineBuf.slice(0, nl));
            lineBuf = lineBuf.slice(nl + 1);
            nl = lineBuf.indexOf('\n');
          }
        });
        child.stderr.on('data', (c: Buffer) => errChunks.push(c));
        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanupSignal();
          reject(err);
        });
        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanupSignal();
          if (lineBuf.trim()) processLine(lineBuf);
          const err = Buffer.concat(errChunks).toString('utf8').trim();
          if (code !== 0) {
            reject(
              new Error(`Claude Code exit ${code}: ${(err || finalResultText).slice(0, 300)}`),
            );
            return;
          }
          resolve({
            text: (finalResultText || streamedText).trim(),
            provider: this.id,
            model: request.model,
            usage: {
              inputTokens: totalInputTokens,
              outputTokens,
              ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
              ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
              ...(costUsd !== undefined ? { costUsd } : {}),
            },
          });
        });

        try {
          child.stdin.write(transcript);
          child.stdin.end();
        } catch {
          // Ignore EPIPE
        }
      });
    }

    const stdout = await new Promise<string>((resolve, reject) => {
      if (request.signal?.aborted) {
        const abortErr = new Error('Génération interrompue par l’utilisateur.');
        abortErr.name = 'AbortError';
        reject(abortErr);
        return;
      }
      const child = spawn(bin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let settled = false;

      const killChild = (sig: NodeJS.Signals) => {
        try {
          child.kill(sig);
        } catch {
          // Ignore
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killChild('SIGTERM');
        setTimeout(() => killChild('SIGKILL'), 300).unref();
        const abortErr = new Error('Génération interrompue par l’utilisateur.');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };
      request.signal?.addEventListener('abort', onAbort, { once: true });
      const cleanupSignal = () => {
        request.signal?.removeEventListener('abort', onAbort);
        sysPromptPrep.cleanup();
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        killChild('SIGTERM');
        setTimeout(() => killChild('SIGKILL'), 300).unref();
        reject(new Error('Claude Code CLI timeout (60s).'));
      }, 60_000);

      child.stdin.on('error', () => {
        // Évite un crash EPIPE
      });
      child.stdout.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr.on('data', (c: Buffer) => errChunks.push(c));
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupSignal();
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupSignal();
        const out = Buffer.concat(outChunks).toString('utf8').trim();
        const err = Buffer.concat(errChunks).toString('utf8').trim();
        if (code !== 0) {
          reject(new Error(`Claude Code exit ${code}: ${(err || out).slice(0, 300)}`));
          return;
        }
        resolve(out);
      });

      try {
        child.stdin.write(transcript);
        child.stdin.end();
      } catch {
        // Ignore EPIPE
      }
    });

    try {
      const parsed = JSON.parse(stdout) as {
        result?: string;
        total_cost_usd?: number;
        usage?: {
          input_tokens?: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
          output_tokens?: number;
        };
      };
      const cacheCreationInputTokens = parsed.usage?.cache_creation_input_tokens ?? 0;
      const cacheReadInputTokens = parsed.usage?.cache_read_input_tokens ?? 0;
      const totalInputTokens =
        (parsed.usage?.input_tokens ?? 0) +
        cacheCreationInputTokens +
        cacheReadInputTokens;
      return {
        text: (parsed.result ?? stdout).trim(),
        provider: this.id,
        model: request.model,
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: parsed.usage?.output_tokens ?? 0,
          ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
          ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
          ...(typeof parsed.total_cost_usd === 'number'
            ? { costUsd: parsed.total_cost_usd }
            : {}),
        },
      };
    } catch {
      return {
        text: stdout.trim(),
        provider: this.id,
        model: request.model,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    }
  }
}
