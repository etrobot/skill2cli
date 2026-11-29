import { LlmError } from '../errors.js';
import type { LlmConfig } from './config.js';
import type { LlmClient, LlmRequest, LlmResponse, LlmStatus } from './types.js';

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

interface ChatCompletionPayload {
  choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part === null || typeof part !== 'object') return '';
        const block = part as { type?: unknown; text?: unknown };
        return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
      })
      .filter((part) => part !== '')
      .join('\n');
  }
  return '';
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LlmError('LLM_ABORTED', 'The AI request was aborted by the caller.', {}));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new LlmError('LLM_ABORTED', 'The AI request was aborted by the caller.', {}));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * OpenAI-compatible chat-completions client, used when the user supplies their
 * own gateway through LLM_BASE_URL and LLM_API_KEY. Retries transport errors,
 * timeouts, 429 and 5xx only, with exponential backoff.
 */
export function createCustomLlmClient(config: LlmConfig, baseUrl: string, apiKey: string): LlmClient {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;

  async function completeOnce(request: LlmRequest, signal?: AbortSignal): Promise<LlmResponse> {
    const timeout = AbortSignal.timeout(config.timeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    const temperature = request.temperature === undefined ? config.temperature : request.temperature;
    const body: Record<string, unknown> = {
      model: config.model,
      messages: [
        ...(request.systemPrompt === undefined ? [] : [{ role: 'system', content: request.systemPrompt }]),
        { role: 'user', content: request.prompt },
      ],
      max_tokens: request.maxTokens ?? config.maxTokens,
    };
    if (temperature !== null) body.temperature = temperature;

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: combined,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw new LlmError('LLM_ABORTED', 'The AI request was aborted by the caller.', { endpoint }, false, undefined, { cause: err });
      }
      throw new LlmError(
        'LLM_TIMEOUT',
        `AI endpoint sent no response within ${config.timeoutMs} ms.`,
        { endpoint, timeoutMs: config.timeoutMs },
        true,
        undefined,
        { cause: err },
      );
    }

    const raw = await response.text();
    if (!response.ok) {
      const retryable = RETRYABLE_STATUS.has(response.status);
      throw new LlmError(
        retryable ? 'LLM_REQUEST_FAILED' : 'LLM_HTTP_ERROR',
        `AI endpoint returned HTTP ${response.status}.`,
        { endpoint, status: response.status, body: raw.slice(0, 2000) },
        retryable,
        response.status,
      );
    }

    let payload: ChatCompletionPayload;
    try {
      payload = JSON.parse(raw) as ChatCompletionPayload;
    } catch (err) {
      throw new LlmError(
        'LLM_MALFORMED_RESPONSE',
        'AI endpoint returned invalid JSON.',
        { endpoint, body: raw.slice(0, 2000) },
        false,
        response.status,
        { cause: err },
      );
    }

    const choice = payload.choices?.[0];
    if (choice === undefined) {
      throw new LlmError('LLM_MALFORMED_RESPONSE', 'AI endpoint returned no choices.', { endpoint }, false, response.status);
    }
    if (choice.finish_reason === 'length') {
      throw new LlmError(
        'LLM_TRUNCATED',
        'The reply hit max_tokens; raise llm.maxTokens and re-run.',
        { endpoint, maxTokens: request.maxTokens ?? config.maxTokens },
        false,
        response.status,
      );
    }

    const text = contentToText(choice.message?.content).trim();
    if (text === '') {
      throw new LlmError('LLM_EMPTY', 'AI endpoint returned an empty reply.', { endpoint }, false, response.status);
    }

    return {
      text,
      provider: 'openai-compatible',
      model: config.model,
      ...(typeof choice.finish_reason === 'string' ? { finishReason: choice.finish_reason } : {}),
      usage: {
        input: numberOrZero(payload.usage?.prompt_tokens),
        output: numberOrZero(payload.usage?.completion_tokens),
        total: numberOrZero(payload.usage?.total_tokens),
      },
    };
  }

  return {
    backend: 'custom',

    async complete(request, options = {}) {
      let delayMs = 500;
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await completeOnce(request, options.signal);
        } catch (err) {
          const retryable = err instanceof LlmError && err.retryable && attempt < config.maxRetries;
          if (!retryable) throw err;
          await sleep(delayMs, options.signal);
          delayMs *= 2;
        }
      }
    },

    async status(): Promise<LlmStatus> {
      return {
        backend: 'custom',
        provider: 'openai-compatible',
        model: config.model,
        authenticated: true,
        detail: endpoint,
      };
    },
  };
}
