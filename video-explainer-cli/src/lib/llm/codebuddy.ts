import { execFile } from 'node:child_process';
import { LlmError } from '../errors.js';
import type { LlmConfig } from './config.js';
import type { LlmClient, LlmRequest, LlmResponse, LlmStatus } from './types.js';

const CODEBUDDY_CLI = 'codebuddy';

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runCodebuddy(args: readonly string[], input: string | null, signal?: AbortSignal): Promise<CliResult> {
  return new Promise<CliResult>((resolvePromise, rejectPromise) => {
    const child = execFile(
      CODEBUDDY_CLI,
      [...args],
      { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort);
        if (error === null) {
          resolvePromise({ stdout, stderr, exitCode: 0 });
          return;
        }
        if (signal?.aborted) {
          rejectPromise(new LlmError('LLM_ABORTED', 'The codebuddy call was aborted.', {}));
          return;
        }
        const code = typeof error.code === 'number' ? error.code : null;
        if (code === null) {
          rejectPromise(
            new LlmError(
              'LLM_REQUEST_FAILED',
              `Could not start "${CODEBUDDY_CLI}". Install the CodeBuddy CLI and run "codebuddy login".`,
              { command: CODEBUDDY_CLI },
              false,
              undefined,
              { cause: error },
            ),
          );
          return;
        }
        resolvePromise({ stdout, stderr, exitCode: code });
      },
    );

    const onAbort = (): void => {
      child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin?.end(input ?? '');
  });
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
 * CodeBuddy backend: reuses the local `codebuddy` CLI and the credentials it
 * already stores, exactly like the pi-codebuddy-sdk extension does. No endpoint
 * and no API key are read by this CLI.
 *
 * Tools are disabled and the turn count is capped, so a stage gets a plain text
 * completion instead of an agentic session that edits files.
 */
export function createCodebuddyLlmClient(config: LlmConfig): LlmClient {
  async function completeOnce(request: LlmRequest, signal?: AbortSignal): Promise<LlmResponse> {
    const timeoutController = new AbortController();
    const timeout = setTimeout(() => timeoutController.abort(), config.timeoutMs);
    const combined = signal === undefined ? timeoutController.signal : AbortSignal.any([signal, timeoutController.signal]);

    const args = [
      '--print',
      '--output-format',
      'text',
      '--model',
      config.model,
      '--tools',
      '',
      '--max-turns',
      '1',
      '--permission-mode',
      'dontAsk',
    ];
    if (request.systemPrompt !== undefined) args.push('--system-prompt', request.systemPrompt);

    let result: CliResult;
    try {
      result = await runCodebuddy(args, request.prompt, combined);
    } catch (err) {
      if (timeoutController.signal.aborted && !(signal?.aborted ?? false)) {
        throw new LlmError(
          'LLM_TIMEOUT',
          `codebuddy sent no response within ${config.timeoutMs} ms.`,
          { timeoutMs: config.timeoutMs, model: config.model },
          true,
          undefined,
          { cause: err },
        );
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }

    if (result.exitCode !== 0) {
      const detail = `${result.stdout}\n${result.stderr}`.trim().slice(0, 2000);
      const retryable = /429|credit|rate.?limit|overload|try again/i.test(detail);
      throw new LlmError(
        retryable ? 'LLM_REQUEST_FAILED' : 'LLM_HTTP_ERROR',
        `codebuddy exited with code ${result.exitCode}: ${detail || 'no output'}`,
        { model: config.model, exitCode: result.exitCode },
        retryable,
      );
    }

    const text = result.stdout.trim();
    if (text === '') {
      const detail = result.stderr.trim();
      if (detail !== '') {
        const retryable = /429|credit|rate.?limit|overload|try again/i.test(detail);
        throw new LlmError(
          retryable ? 'LLM_REQUEST_FAILED' : 'LLM_EMPTY',
          `codebuddy returned no text: ${detail.slice(0, 1000)}`,
          { model: config.model },
          retryable,
        );
      }
      throw new LlmError('LLM_EMPTY', 'codebuddy returned an empty reply.', { model: config.model });
    }
    if (/^\s*429\b|credits exhausted|rate.?limit/i.test(text)) {
      throw new LlmError(
        'LLM_REQUEST_FAILED',
        `codebuddy refused the request: ${text.slice(0, 500)}`,
        { model: config.model },
        true,
      );
    }

    return { text, provider: 'codebuddy', model: config.model, finishReason: 'stop' };
  }

  return {
    backend: 'custom',

    async complete(request, options = {}) {
      let delayMs = 1000;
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
      try {
        const result = await runCodebuddy(['--version'], null);
        const version = result.stdout.trim() || result.stderr.trim() || 'unknown version';
        return {
          backend: 'custom',
          provider: 'codebuddy',
          model: config.model,
          authenticated: result.exitCode === 0,
          detail:
            result.exitCode === 0
              ? `local CLI ${version} (auth owned by codebuddy)`
              : `codebuddy --version exited ${result.exitCode}`,
        };
      } catch (err) {
        return {
          backend: 'custom',
          provider: 'codebuddy',
          model: config.model,
          authenticated: false,
          detail: `${CODEBUDDY_CLI} is not installed or not on PATH: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  };
}
