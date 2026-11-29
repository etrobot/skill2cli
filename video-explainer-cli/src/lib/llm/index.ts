import type { AuthInteraction } from '@earendil-works/pi-ai';
import { LlmError } from '../errors.js';
import { createCodebuddyLlmClient } from './codebuddy.js';
import type { LlmConfig } from './config.js';
import { createCustomLlmClient } from './custom.js';
import { resolveLlmBackend, type LlmEnv } from './resolve.js';
import type { LlmClient, LlmRequest, LlmResponse, LlmStatus } from './types.js';

export type { LlmBackend, LlmClient, LlmRequest, LlmResponse, LlmStatus, LlmUsage } from './types.js';
export { llmConfigSchema, resolveLlmAuthFile, type LlmConfig } from './config.js';
export { resolveLlmBackend, type LlmEnv, type ResolvedLlmBackend } from './resolve.js';
export { JsonFileCredentialStore } from './credential-store.js';

function createOffClient(): LlmClient {
  return {
    backend: 'off',
    async complete(): Promise<LlmResponse> {
      throw new LlmError('LLM_DISABLED', 'AI calls are disabled because llm.mode is "off".', {});
    },
    async status(): Promise<LlmStatus> {
      return { backend: 'off', provider: null, model: null, authenticated: false, detail: 'llm.mode is "off"' };
    },
  };
}

/**
 * pi-ai is imported lazily so a CLI whose stages never call a model does not
 * pay for loading the provider catalogs and SDKs.
 */
function createLazyPiClient(config: LlmConfig): LlmClient {
  let instance: LlmClient | null = null;
  const load = async (): Promise<LlmClient> => {
    if (instance === null) {
      const { createPiLlmClient } = await import('./pi.js');
      instance = createPiLlmClient(config);
    }
    return instance;
  };
  return {
    backend: 'pi',
    async complete(request: LlmRequest, options?: { signal?: AbortSignal }): Promise<LlmResponse> {
      return (await load()).complete(request, options);
    },
    async status(options?: { signal?: AbortSignal }): Promise<LlmStatus> {
      return (await load()).status(options);
    },
  };
}

/**
 * Builds the AI client for this config: the user's own OpenAI-compatible
 * endpoint when configured, otherwise pi-ai auth.
 */
export function createLlmClient(config: LlmConfig, env: LlmEnv = process.env): LlmClient {
  const resolved = resolveLlmBackend(config, env);
  if (resolved.backend === 'off') return createOffClient();
  if (resolved.backend === 'custom') {
    if (resolved.baseUrl !== undefined && resolved.baseUrl.startsWith('codebuddy://')) {
      return createCodebuddyLlmClient(config);
    }
    if (resolved.baseUrl === undefined || resolved.apiKey === undefined) {
      throw new LlmError('LLM_CONFIG_INVALID', 'custom llm backend is missing endpoint credentials.', {});
    }
    return createCustomLlmClient(config, resolved.baseUrl, resolved.apiKey);
  }
  return createLazyPiClient(config);
}

/** Auth status without sending a prompt; used by the `plan` command. */
export async function describeLlm(config: LlmConfig, env: LlmEnv = process.env): Promise<LlmStatus> {
  const resolved = resolveLlmBackend(config, env);
  if (resolved.backend === 'off') return createOffClient().status();
  if (resolved.backend === 'custom') {
    if (resolved.baseUrl !== undefined && resolved.baseUrl.startsWith('codebuddy://')) {
      return createCodebuddyLlmClient(config).status();
    }
    if (resolved.baseUrl === undefined || resolved.apiKey === undefined) {
      return {
        backend: 'custom',
        provider: 'openai-compatible',
        model: config.model,
        authenticated: false,
        detail: 'custom endpoint is missing credentials',
      };
    }
    return createCustomLlmClient(config, resolved.baseUrl, resolved.apiKey).status();
  }
  const { createPiLlmClient } = await import('./pi.js');
  return createPiLlmClient(config).status();
}

/**
 * Same as describeLlm but never throws: a config error becomes an
 * unauthenticated status, so `plan` can report the problem instead of failing.
 */
export async function describeLlmSafe(config: LlmConfig, env: LlmEnv = process.env): Promise<LlmStatus> {
  try {
    return await describeLlm(config, env);
  } catch (err) {
    return {
      backend: 'unresolved',
      provider: config.provider,
      model: config.model,
      authenticated: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Provider-owned OAuth login; credentials land in config.authFile. */
export async function loginLlm(
  config: LlmConfig,
  providerId: string,
  interaction: AuthInteraction,
): Promise<{ providerId: string; type: string; credentialFile: string }> {
  const { loginWithPi } = await import('./pi.js');
  return loginWithPi(config, providerId, interaction);
}
