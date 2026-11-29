import { ConfigError } from '../errors.js';
import type { LlmConfig } from './config.js';

export type LlmEnv = Readonly<Record<string, string | undefined>>;

export interface ResolvedLlmBackend {
  backend: 'custom' | 'pi' | 'off';
  /** Why this backend was chosen; printed by `plan` and written to run.json. */
  reason: string;
  baseUrl?: string;
  apiKey?: string;
}

function readEnv(env: LlmEnv, name: string): string | undefined {
  const value = env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function validateBaseUrl(value: string, envName: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (err) {
    throw new ConfigError('CONFIG_INVALID', `${envName} is not a valid URL: ${JSON.stringify(value)}.`, { envName }, { cause: err });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError('CONFIG_INVALID', `${envName} must be an http or https URL, got ${url.protocol}.`, { envName });
  }
  if (url.hostname === 'example-gateway' || url.hostname.endsWith('.example-gateway')) {
    throw new ConfigError(
      'LLM_PLACEHOLDER_CONFIG',
      `${envName} still points at the placeholder host ${url.hostname}. Set a real gateway or unset it to use pi-ai auth.`,
      { envName, host: url.hostname },
    );
  }
  return value;
}

/**
 * Decides how AI calls are routed. There is no implicit fallback: mode `unset`
 * fails until a human chooses a backend.
 *
 * - `unset`: nothing chosen yet; raises LLM_MODE_UNSET.
 * - `off`: no AI calls.
 * - `custom`: the OpenAI-compatible endpoint named by baseUrlEnv/apiKeyEnv.
 * - `pi`: `@earendil-works/pi-ai`, which resolves auth from its credential file
 *   (written by `login`, possibly through a browser sign-in), provider
 *   environment variables, or OAuth.
 *
 * Pure function: the environment is a parameter so it can be tested without
 * touching process.env or the network.
 */
export function resolveLlmBackend(config: LlmConfig, env: LlmEnv = process.env): ResolvedLlmBackend {
  if (config.mode === 'unset') {
    throw new ConfigError(
      'LLM_MODE_UNSET',
      'llm.mode is "unset". Choose one explicitly: "custom" (set ' +
        config.baseUrlEnv +
        ' and ' +
        config.apiKeyEnv +
        '), "pi" (run "npm run login", which may open a browser sign-in), or "off" if this CLI never calls a model.',
      { mode: config.mode, options: ['custom', 'pi', 'off'] },
    );
  }

  if (config.mode === 'off') {
    return { backend: 'off', reason: 'llm.mode is "off"' };
  }

  const baseUrl = readEnv(env, config.baseUrlEnv);
  const apiKey = readEnv(env, config.apiKeyEnv);

  if (config.mode === 'custom' && config.provider === 'codebuddy') {
    // The CodeBuddy backend is the local CLI, not an HTTP gateway: it owns its
    // own login, so no endpoint and no API key are required.
    if (baseUrl !== undefined && baseUrl !== 'codebuddy://local') {
      throw new ConfigError(
        'CONFIG_INVALID',
        `${config.baseUrlEnv} must be "codebuddy://local" or unset when llm.provider is "codebuddy".`,
        { baseUrlEnv: config.baseUrlEnv, provider: config.provider },
      );
    }
    return { backend: 'custom', reason: 'local codebuddy CLI', baseUrl: 'codebuddy://local' };
  }

  if (config.mode === 'custom') {
    const missing = [baseUrl === undefined ? config.baseUrlEnv : null, apiKey === undefined ? config.apiKeyEnv : null].filter(
      (name): name is string => name !== null,
    );
    if (missing.length > 0) {
      throw new ConfigError(
        'ENV_MISSING',
        `llm.mode is "custom" but ${missing.join(' and ')} must be set. Alternatively set llm.mode to "pi" and run "npm run login".`,
        { missing },
      );
    }
    const validated = validateBaseUrl(baseUrl as string, config.baseUrlEnv);
    return { backend: 'custom', reason: `custom endpoint from ${config.baseUrlEnv}`, baseUrl: validated, apiKey: apiKey as string };
  }

  return { backend: 'pi', reason: 'llm.mode is "pi"' };
}
