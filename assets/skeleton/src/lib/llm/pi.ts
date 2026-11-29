import { randomUUID } from 'node:crypto';
import { contentText, type AuthInteraction, type Context } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { ConfigError, LlmError } from '../errors.js';
import type { LlmConfig } from './config.js';
import { JsonFileCredentialStore } from './credential-store.js';
import type { LlmClient, LlmRequest, LlmResponse, LlmStatus } from './types.js';

type ModelsCollection = ReturnType<typeof builtinModels>;
type ChatModel = ReturnType<ModelsCollection['getModel']>;

/** One collection per credential file, so OAuth refresh state is shared. */
const collections = new Map<string, ModelsCollection>();

function getModels(config: LlmConfig): ModelsCollection {
  const cached = collections.get(config.authFile);
  if (cached !== undefined) return cached;
  const models = builtinModels({ credentials: new JsonFileCredentialStore(config.authFile) });
  collections.set(config.authFile, models);
  return models;
}

function requireModel(config: LlmConfig): { models: ModelsCollection; model: NonNullable<ChatModel> } {
  const models = getModels(config);
  const model = models.getModel(config.provider, config.model);
  if (model === undefined) {
    throw new ConfigError(
      'LLM_MODEL_UNKNOWN',
      `Unknown model "${config.model}" for provider "${config.provider}". Set llm.provider and llm.model to ids from the pi-ai catalog.`,
      {
        provider: config.provider,
        model: config.model,
        knownProviders: models.getProviders().map((entry) => entry.id),
        knownModels: models.getModels(config.provider).slice(0, 12).map((entry) => entry.id),
      },
    );
  }
  return { models, model };
}

function notAuthenticatedDetail(config: LlmConfig): string {
  return [
    `no credentials for provider "${config.provider}"`,
    `run "npm run login" in an interactive terminal: the provider sign-in may open a browser or print a device code (writes ${config.authFile})`,
    `or set ${config.provider.toUpperCase()}_API_KEY`,
    `or set ${config.baseUrlEnv} and ${config.apiKeyEnv} and llm.mode "custom" to use your own endpoint`,
  ].join('; ');
}

/**
 * pi-ai backed client. pi resolves auth itself: the stored credential in
 * auth.json (written by `login` or by `npx @earendil-works/pi-ai login`),
 * provider environment variables, ambient sources, or OAuth refresh.
 */
export function createPiLlmClient(config: LlmConfig): LlmClient {
  return {
    backend: 'pi',

    async complete(request: LlmRequest, options: { signal?: AbortSignal } = {}): Promise<LlmResponse> {
      const { models, model } = requireModel(config);

      let authenticated = false;
      try {
        authenticated = (await models.getAuth(model)) !== undefined;
      } catch (err) {
        throw new LlmError(
          'LLM_AUTH_FAILED',
          `pi-ai could not resolve auth for "${config.provider}": ${err instanceof Error ? err.message : String(err)}`,
          { provider: config.provider, model: config.model, credentialFile: config.authFile },
          false,
          undefined,
          { cause: err },
        );
      }
      if (!authenticated) {
        throw new LlmError('LLM_NOT_AUTHENTICATED', notAuthenticatedDetail(config), {
          provider: config.provider,
          model: config.model,
          credentialFile: config.authFile,
        });
      }

      const temperature = request.temperature === undefined ? config.temperature : request.temperature;
      const context: Context = {
        ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
        messages: [{ role: 'user', content: request.prompt, timestamp: Date.now() }],
      };

      let message: Awaited<ReturnType<ModelsCollection['completeSimple']>>;
      try {
        message = await models.completeSimple(model, context, {
          maxTokens: request.maxTokens ?? config.maxTokens,
          ...(temperature === null ? {} : { temperature }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
      } catch (err) {
        throw new LlmError(
          'LLM_REQUEST_FAILED',
          `pi-ai request to ${config.provider}/${config.model} failed: ${err instanceof Error ? err.message : String(err)}`,
          { provider: config.provider, model: config.model },
          false,
          undefined,
          { cause: err },
        );
      }

      if (message.stopReason === 'error' || message.stopReason === 'aborted') {
        throw new LlmError(
          'LLM_REQUEST_FAILED',
          message.errorMessage ?? `pi-ai stopped with reason "${message.stopReason}".`,
          { provider: config.provider, model: config.model },
        );
      }
      if (message.stopReason === 'length') {
        throw new LlmError('LLM_TRUNCATED', 'The reply hit maxTokens; raise llm.maxTokens and re-run.', {
          provider: config.provider,
          model: config.model,
          maxTokens: request.maxTokens ?? config.maxTokens,
        });
      }

      const text = contentText(message.content).trim();
      if (text === '') {
        throw new LlmError('LLM_EMPTY', 'pi-ai returned an empty reply.', {
          provider: config.provider,
          model: config.model,
        });
      }

      return {
        text,
        provider: message.provider,
        model: message.model,
        finishReason: message.stopReason,
        usage: {
          input: message.usage.input,
          output: message.usage.output,
          total: message.usage.totalTokens,
          costUsd: message.usage.cost.total,
        },
      };
    },

    async status(options: { signal?: AbortSignal } = {}): Promise<LlmStatus> {
      const models = getModels(config);
      const model = models.getModel(config.provider, config.model);
      if (model === undefined) {
        return {
          backend: 'pi',
          provider: config.provider,
          model: config.model,
          authenticated: false,
          detail: `unknown model "${config.model}" for provider "${config.provider}"`,
        };
      }
      try {
        const auth = await models.getAuth(model);
        if (auth === undefined) {
          return {
            backend: 'pi',
            provider: config.provider,
            model: config.model,
            authenticated: false,
            detail: notAuthenticatedDetail(config),
          };
        }
        return {
          backend: 'pi',
          provider: config.provider,
          model: config.model,
          authenticated: true,
          detail: auth.source ?? 'provider auth',
        };
      } catch (err) {
        if (options.signal?.aborted) throw err;
        return {
          backend: 'pi',
          provider: config.provider,
          model: config.model,
          authenticated: false,
          detail: `auth resolution failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  };
}

/**
 * Runs pi-ai's provider-owned OAuth flow and persists the credential through
 * the shared auth.json store.
 */
export async function loginWithPi(
  config: LlmConfig,
  providerId: string,
  interaction: AuthInteraction,
): Promise<{ providerId: string; type: string; credentialFile: string }> {
  const models = getModels(config);
  const provider = models.getProvider(providerId);
  if (provider === undefined) {
    throw new ConfigError('LLM_PROVIDER_UNKNOWN', `Unknown provider "${providerId}".`, {
      provider: providerId,
      knownProviders: models.getProviders().map((entry) => entry.id),
    });
  }
  if (provider.auth.oauth === undefined) {
    throw new ConfigError(
      'LLM_PROVIDER_NO_OAUTH',
      `Provider "${providerId}" has no OAuth login. Set its API key environment variable, or configure llm.mode "custom".`,
      { provider: providerId },
    );
  }

  try {
    const credential = await models.login(providerId, 'oauth', interaction, { getDeviceId: () => randomUUID() });
    return { providerId, type: credential.type, credentialFile: config.authFile };
  } catch (err) {
    throw new LlmError(
      'LLM_LOGIN_FAILED',
      `pi-ai login for "${providerId}" failed: ${err instanceof Error ? err.message : String(err)}`,
      { provider: providerId },
      false,
      undefined,
      { cause: err },
    );
  }
}
