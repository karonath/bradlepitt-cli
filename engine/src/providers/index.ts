import { SecretsVault } from '../secrets-vault.js';
import { LlmProviderAdapter, ProviderId } from '../types.js';
import { AnthropicAdapter } from './anthropic.js';
import { BedrockAdapter } from './bedrock.js';
import { ClaudeCodeAdapter } from './claude-code.js';
import { GeminiAdapter } from './gemini.js';
import { OllamaAdapter } from './ollama.js';

export function createDefaultProviders(
  secrets?: SecretsVault,
): Record<ProviderId, LlmProviderAdapter> {
  return {
    'claude-code': new ClaudeCodeAdapter({
      getBinaryPath: () => secrets?.getRaw('llm:claude_code_bin'),
    }),
    anthropic: new AnthropicAdapter({
      getApiKey: () => secrets?.getRaw('llm:anthropic_api_key'),
    }),
    bedrock: new BedrockAdapter({
      getRegion: () => secrets?.getRaw('llm:bedrock_region'),
      getProfile: () => secrets?.getRaw('llm:bedrock_profile'),
      isEnabled: () =>
        secrets?.getRaw('llm:bedrock_enabled') === 'true' ||
        Boolean(secrets?.getRaw('llm:bedrock_region')) ||
        Boolean(secrets?.getRaw('llm:bedrock_profile')),
    }),
    gemini: new GeminiAdapter({
      getApiKey: () => secrets?.getRaw('llm:gemini_api_key'),
    }),
    ollama: new OllamaAdapter({
      getBaseUrl: () => secrets?.getRaw('llm:ollama_base_url'),
    }),
  };
}

export {
  AnthropicAdapter,
  BedrockAdapter,
  ClaudeCodeAdapter,
  GeminiAdapter,
  OllamaAdapter,
};
