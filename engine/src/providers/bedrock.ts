import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  SystemContentBlock,
  ToolConfiguration,
} from '@aws-sdk/client-bedrock-runtime';
import { discoverAwsProfiles } from '../auto-discovery.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  LlmToolCall,
} from '../types.js';
import { resolveBedrockRegionalModelId } from '../user-config.js';

export function formatBedrockError(err: unknown, profile?: string, region?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : '';
  const combined = `${name} ${raw}`;
  const profFlag = profile && profile !== 'default' ? ` --profile ${profile}` : '';
  if (
    /ExpiredToken|Token has expired|SSO|CredentialsProviderError|Could not load credentials|UnauthorizedException|security token included in the request is expired|UnrecognizedClientException/i.test(
      combined,
    )
  ) {
    return `Session AWS SSO / credentials expirés (${profile ?? region ?? 'AWS'}) — lance \`aws sso login${profFlag}\` puis réessaie.`;
  }
  if (/AccessDeniedException|not authorized to perform/i.test(combined)) {
    return `Accès AWS Bedrock refusé sur ${region ?? 'cette région'} (${profile ?? 'profil actif'}) : vérifie les permissions IAM Bedrock ou l'activation du modèle Claude dans la console AWS.`;
  }
  return raw;
}

export interface BedrockConfig {
  region?: string;
  getRegion?: () => string | undefined;
  getProfile?: () => string | undefined;
  enabled?: boolean;
  isEnabled?: () => boolean;
  awsDir?: string;
}

/**
 * Adaptateur AWS Bedrock (Converse API) — auto-détecte automatiquement
 * ~/.aws/config & ~/.aws/credentials pour une connexion zéro-clic.
 */
export class BedrockAdapter implements LlmProviderAdapter {
  readonly id = 'bedrock' as const;
  readonly isLocal = false;
  private readonly region?: string;
  private readonly getRegion?: () => string | undefined;
  private readonly getProfile?: () => string | undefined;
  private readonly enabled?: boolean;
  private readonly isEnabledFn?: () => boolean;
  private readonly awsDir?: string;
  private client: BedrockRuntimeClient | null = null;
  private clientCacheKey: string | null = null;

  constructor(config: BedrockConfig = {}) {
    this.region = config.region;
    this.getRegion = config.getRegion;
    this.getProfile = config.getProfile;
    this.enabled = config.enabled;
    this.isEnabledFn = config.isEnabled;
    this.awsDir = config.awsDir;
  }

  private getDiscovery() {
    return discoverAwsProfiles(this.awsDir);
  }

  private resolveRegion(): string {
    return (
      this.getRegion?.() ??
      this.region ??
      this.getDiscovery().region ??
      'eu-central-1'
    );
  }

  private resolveProfile(): string | undefined {
    return this.getProfile?.() ?? this.getDiscovery().activeProfile;
  }

  isConfigured(): boolean {
    if (this.isEnabledFn?.()) return true;
    if (this.enabled !== undefined) return this.enabled;
    return this.getDiscovery().detected;
  }

  async healthCheck(): Promise<{
    ok: boolean;
    detail: string;
    models?: string[];
    latencyMs?: number;
  }> {
    const started = Date.now();
    const disc = this.getDiscovery();
    const configured = this.isConfigured();
    if (!configured) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        models: [],
        detail:
          'Aucun profil ~/.aws ni identifiant AWS détecté (lancez aws sso login ou configurez une région).',
      };
    }
    const prof = this.resolveProfile();
    const reg = this.resolveRegion();
    try {
      const client = this.getClient();
      const creds = await Promise.race([
        client.config.credentials(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timeout résolution credentials AWS (1.2s)')), 1200),
        ),
      ]);
      const latencyMs = Date.now() - started;
      if (!creds?.accessKeyId) {
        const profFlag = prof && prof !== 'default' ? ` --profile ${prof}` : '';
        return {
          ok: false,
          latencyMs,
          models: [],
          detail: `Profil AWS (${prof ?? disc.source}) sans credentials actifs — lance \`aws sso login${profFlag}\`.`,
        };
      }
      if (creds.expiration && creds.expiration.getTime() <= Date.now()) {
        const profFlag = prof && prof !== 'default' ? ` --profile ${prof}` : '';
        return {
          ok: false,
          latencyMs,
          models: [],
          detail: `Session AWS SSO expirée (${prof ?? reg}) — relance \`aws sso login${profFlag}\`.`,
        };
      }
      return {
        ok: true,
        latencyMs,
        models: [
          resolveBedrockRegionalModelId('anthropic.claude-sonnet-4-5-20250929-v1:0', reg),
          resolveBedrockRegionalModelId('anthropic.claude-haiku-4-5-20251001-v1:0', reg),
        ],
        detail: `Credentials AWS valides (${disc.source}${prof ? ` · profil ${prof}` : ''} · ${reg} · ${latencyMs} ms).`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        models: [],
        detail: formatBedrockError(err, prof, reg),
      };
    }
  }

  private getClient(): BedrockRuntimeClient {
    const region = this.resolveRegion();
    const profile = this.resolveProfile();
    const cacheKey = `${region}:${profile ?? ''}`;
    if (!this.client || this.clientCacheKey !== cacheKey) {
      if (profile && !process.env.AWS_PROFILE) {
        process.env.AWS_PROFILE = profile;
      }
      this.client = new BedrockRuntimeClient({ region });
      this.clientCacheKey = cacheKey;
    }
    return this.client;
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    if (!this.isConfigured()) {
      throw new Error(
        'AWS Bedrock non configuré (activez Bedrock dans Modèles & Sécurité ou définissez AWS_PROFILE).',
      );
    }

    const staticSys = (request.staticSystemPrompt ?? request.systemPrompt).trim();
    const dynamicSys = (request.dynamicSystemPrompt ?? '').trim();
    const systemBlocks: SystemContentBlock[] = [
      { text: staticSys },
      { cachePoint: { type: 'default' } },
      ...(dynamicSys ? [{ text: dynamicSys }] : []),
    ];

    const toolConfig: ToolConfiguration | undefined =
      Array.isArray(request.tools) && request.tools.length > 0
        ? ({
            tools: [
              ...request.tools.map((t) => ({
                toolSpec: {
                  name: t.name,
                  description: t.description,
                  inputSchema: {
                    json: t.inputSchema,
                  },
                },
              })),
              { cachePoint: { type: 'default' } },
            ],
          } as unknown as ToolConfiguration)
        : undefined;

    const region = this.resolveRegion();
    const profile = this.resolveProfile();
    const effectiveModelId = resolveBedrockRegionalModelId(request.model, region);

    const payload = {
      modelId: effectiveModelId,
      system: systemBlocks,
      ...(toolConfig ? { toolConfig } : {}),
      messages: request.messages.map((m, idx) => {
        const isCacheAnchor =
          request.messages.length >= 3 && idx === request.messages.length - 2;
        return {
          role: m.role,
          content: [
            ...(m.images ?? []).map((img) => ({
              image: {
                format: (img.mimeType === 'image/png'
                  ? 'png'
                  : img.mimeType === 'image/webp'
                    ? 'webp'
                    : 'jpeg') as 'png' | 'jpeg' | 'webp',
                source: {
                  bytes: Buffer.from(img.base64, 'base64'),
                },
              },
            })),
            { text: m.content },
            ...(isCacheAnchor ? [{ cachePoint: { type: 'default' as const } }] : []),
          ],
        };
      }),
      inferenceConfig: {
        maxTokens: request.maxTokens ?? 4096,
        ...(request.temperature !== undefined
          ? { temperature: request.temperature }
          : {}),
      },
    };

    const sendOpts = request.signal ? { abortSignal: request.signal } : undefined;

    if (typeof request.onToken === 'function') {
      const streamCmd = new ConverseStreamCommand(payload);
      let response;
      try {
        response = await this.getClient().send(streamCmd, sendOpts);
      } catch (err) {
        throw new Error(formatBedrockError(err, profile, region));
      }
      let fullText = '';
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadInputTokens = 0;
      let cacheCreationInputTokens = 0;
      const streamedTools = new Map<number, { id: string; name: string; jsonBuf: string }>();
      const toolCalls: LlmToolCall[] = [];

      if (response.stream) {
        for await (const event of response.stream) {
          if (request.signal?.aborted) {
            const abortErr = new Error('Génération Bedrock interrompue par l’utilisateur.');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          const idx = event.contentBlockStart?.contentBlockIndex;
          const startTool = event.contentBlockStart?.start?.toolUse;
          if (typeof idx === 'number' && startTool?.name) {
            streamedTools.set(idx, {
              id: startTool.toolUseId ?? `bedrock_tool_${idx}`,
              name: startTool.name,
              jsonBuf: '',
            });
          }
          const deltaIdx = event.contentBlockDelta?.contentBlockIndex;
          const deltaToolInput = event.contentBlockDelta?.delta?.toolUse?.input;
          if (typeof deltaIdx === 'number' && typeof deltaToolInput === 'string') {
            const blk = streamedTools.get(deltaIdx);
            if (blk) blk.jsonBuf += deltaToolInput;
          }
          const stopIdx = event.contentBlockStop?.contentBlockIndex;
          if (typeof stopIdx === 'number') {
            const blk = streamedTools.get(stopIdx);
            if (blk) {
              streamedTools.delete(stopIdx);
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
          }
          const delta = event.contentBlockDelta?.delta?.text;
          if (typeof delta === 'string' && delta.length > 0) {
            fullText += delta;
            request.onToken(delta);
          }
          if (event.metadata?.usage) {
            inputTokens = event.metadata.usage.inputTokens ?? inputTokens;
            outputTokens = event.metadata.usage.outputTokens ?? outputTokens;
            cacheReadInputTokens =
              event.metadata.usage.cacheReadInputTokens ?? cacheReadInputTokens;
            cacheCreationInputTokens =
              event.metadata.usage.cacheWriteInputTokens ?? cacheCreationInputTokens;
          }
        }
      }

      return {
        text: fullText.trim(),
        provider: this.id,
        model: request.model,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        usage: {
          inputTokens,
          outputTokens,
          ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
          ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
        },
      };
    }

    const command = new ConverseCommand(payload);
    let response;
    try {
      response = await this.getClient().send(command, sendOpts);
    } catch (err) {
      throw new Error(formatBedrockError(err, profile, region));
    }
    const blocks = response.output?.message?.content ?? [];
    const text = blocks
      .map((b) => ('text' in b && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();

    const toolCalls: LlmToolCall[] = [];
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i];
      if ('toolUse' in b && b.toolUse?.name) {
        const rawInput = b.toolUse.input;
        toolCalls.push({
          id: b.toolUse.toolUseId ?? `bedrock_tool_${i}`,
          name: b.toolUse.name,
          input:
            rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
              ? (rawInput as Record<string, unknown>)
              : {},
        });
      }
    }

    return {
      text,
      provider: this.id,
      model: request.model,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      usage: {
        inputTokens: response.usage?.inputTokens ?? 0,
        outputTokens: response.usage?.outputTokens ?? 0,
        ...(response.usage?.cacheReadInputTokens
          ? { cacheReadInputTokens: response.usage.cacheReadInputTokens }
          : {}),
        ...(response.usage?.cacheWriteInputTokens
          ? { cacheCreationInputTokens: response.usage.cacheWriteInputTokens }
          : {}),
      },
    };
  }
}
