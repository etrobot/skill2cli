import { execFile } from 'node:child_process';
import { access, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { StageError } from '../../lib/errors.js';
import { createLlmClient, type LlmClient } from '../../lib/llm/index.js';
import type { PipelineConfig } from './config.js';

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Everything a stage needs from the outside world. Tests can replace it, so
 * stages stay free of process, network and model code.
 */
export interface PipelineDeps {
  /** Directory of the source skill, or null when config.source.skillDir is null. */
  skillRoot: string | null;
  /** AI access: the local codebuddy CLI when configured, otherwise pi-ai auth. */
  llm: LlmClient;
  /** Runs a command without a shell. A non-zero exit is returned, not thrown. */
  exec(command: string, args: readonly string[], options?: { cwd?: string }): Promise<ExecResult>;
  /** Runs one of the vendored skill scripts (`narrate.py`, `render.py`, ...). */
  runSkillScript(script: string, args: readonly string[], options?: { cwd?: string }): Promise<ExecResult>;
  readText(path: string): Promise<string>;
  writeText(path: string, content: string): Promise<void>;
  ensureDir(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  listDir(path: string): Promise<string[]>;
  fileSize(path: string): Promise<number>;
  fileMtimeMs(path: string): Promise<number>;
}

export function createRealDeps(config: PipelineConfig): PipelineDeps {
  function exec(command: string, args: readonly string[], options?: { cwd?: string }): Promise<ExecResult> {
    return new Promise<ExecResult>((resolvePromise, rejectPromise) => {
      execFile(
        command,
        [...args],
        { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', ...(options?.cwd ? { cwd: options.cwd } : {}) },
        (error, stdout, stderr) => {
          if (error === null) {
            resolvePromise({ stdout, stderr, exitCode: 0 });
            return;
          }
          const code = typeof error.code === 'number' ? error.code : null;
          if (code === null) {
            rejectPromise(
              new StageError(
                'EXEC_FAILED',
                'Command failed to start: ' + command + '.',
                { command, args: [...args], cwd: options?.cwd },
                { cause: error },
              ),
            );
            return;
          }
          resolvePromise({ stdout, stderr, exitCode: code });
        },
      );
    });
  }

  return {
    skillRoot: config.source.skillDir,
    llm: createLlmClient(config.llm),
    exec,
    runSkillScript(script, args, options) {
      if (config.source.skillDir === null) {
        return Promise.reject(
          new StageError('SKILL_DIR_UNREADABLE', 'config.source.skillDir is null; the vendored skill scripts are unavailable.', {}),
        );
      }
      const scripts = join(config.source.skillDir, 'scripts');
      return exec(join(scripts, 'py'), [join(scripts, script), ...args], options);
    },
    readText: (path) => readFile(path, 'utf8'),
    async writeText(path, content) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, 'utf8');
    },
    ensureDir: async (path) => {
      await mkdir(path, { recursive: true });
    },
    async exists(path) {
      try {
        await access(path);
        return true;
      } catch {
        return false;
      }
    },
    listDir: (path) => readdir(path),
    async fileSize(path) {
      return (await stat(path)).size;
    },
    async fileMtimeMs(path) {
      return (await stat(path)).mtimeMs;
    },
  };
}
