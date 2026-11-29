import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LlmConfig } from '../src/lib/llm/config.js';
import { resolveLlmBackend } from '../src/lib/llm/resolve.js';

function config(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    mode: 'unset',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    maxTokens: 1024,
    temperature: null,
    timeoutMs: 1000,
    maxRetries: 0,
    baseUrlEnv: 'LLM_BASE_URL',
    apiKeyEnv: 'LLM_API_KEY',
    authFile: '/tmp/auth.json',
    ...overrides,
  };
}

describe('resolveLlmBackend', () => {
  it('refuses to pick a backend when llm.mode is unset', () => {
    assert.throws(() => resolveLlmBackend(config(), {}), /llm\.mode is "unset"/);
  });

  it('does not fall back to pi-ai just because endpoint env vars are missing', () => {
    assert.throws(() => resolveLlmBackend(config(), {}), /LLM_MODE_UNSET|unset/);
  });

  it('uses the custom endpoint in mode "custom" when both env vars are set', () => {
    const resolved = resolveLlmBackend(config({ mode: 'custom' }), {
      LLM_BASE_URL: 'https://gateway.internal/v1',
      LLM_API_KEY: 'sk-test',
    });
    assert.equal(resolved.backend, 'custom');
    assert.equal(resolved.baseUrl, 'https://gateway.internal/v1');
    assert.equal(resolved.apiKey, 'sk-test');
  });

  it('ignores a custom endpoint unless mode is "custom"', () => {
    const resolved = resolveLlmBackend(config({ mode: 'pi' }), {
      LLM_BASE_URL: 'https://gateway.internal/v1',
      LLM_API_KEY: 'sk-test',
    });
    assert.equal(resolved.backend, 'pi');
  });

  it('fails mode "custom" when an env var is missing', () => {
    assert.throws(() => resolveLlmBackend(config({ mode: 'custom' }), { LLM_API_KEY: 'sk-test' }), /must be set/);
  });

  it('treats blank env values as missing', () => {
    assert.throws(
      () => resolveLlmBackend(config({ mode: 'custom' }), { LLM_BASE_URL: '   ', LLM_API_KEY: 'sk-test' }),
      /must be set/,
    );
  });

  it('rejects the placeholder gateway host', () => {
    assert.throws(
      () =>
        resolveLlmBackend(config({ mode: 'custom' }), {
          LLM_BASE_URL: 'https://example-gateway/v1',
          LLM_API_KEY: 'sk-test',
        }),
      /placeholder host/,
    );
  });

  it('returns off for mode "off"', () => {
    assert.equal(resolveLlmBackend(config({ mode: 'off' }), {}).backend, 'off');
  });

  it('uses the local codebuddy CLI without an endpoint or key', () => {
    const resolved = resolveLlmBackend(config({ mode: 'custom', provider: 'codebuddy' }), {});
    assert.equal(resolved.backend, 'custom');
    assert.equal(resolved.baseUrl, 'codebuddy://local');
    assert.equal(resolved.apiKey, undefined);
  });

  it('accepts the explicit codebuddy scheme and rejects another endpoint', () => {
    assert.equal(
      resolveLlmBackend(config({ mode: 'custom', provider: 'codebuddy' }), { LLM_BASE_URL: 'codebuddy://local' }).baseUrl,
      'codebuddy://local',
    );
    assert.throws(
      () =>
        resolveLlmBackend(config({ mode: 'custom', provider: 'codebuddy' }), {
          LLM_BASE_URL: 'https://gateway.internal/v1',
        }),
      /codebuddy:\/\/local/,
    );
  });
});
