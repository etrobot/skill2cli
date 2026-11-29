import { readFile } from 'node:fs/promises';
import type { ZodType } from 'zod';
import { ConfigError } from '../errors.js';

function jsonErrorLocation(raw: string, message: string): { line?: number; column?: number; position?: number } {
  const lineColumn = /line (\d+) column (\d+)/.exec(message);
  if (lineColumn) return { line: Number(lineColumn[1]), column: Number(lineColumn[2]) };
  const positionMatch = /position (\d+)/.exec(message);
  if (!positionMatch) return {};
  const position = Number(positionMatch[1]);
  const before = raw.slice(0, position);
  return { line: before.split('\n').length, column: position - before.lastIndexOf('\n'), position };
}

/**
 * Reads and validates a JSON config file. A missing file, unreadable file,
 * malformed JSON or schema violation is a ConfigError; nothing is defaulted.
 */
export async function readJsonConfig<T>(file: string, schema: ZodType<T>): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ConfigError('CONFIG_NOT_FOUND', `Config file not found: ${file}`, { path: file }, { cause: err });
    }
    throw new ConfigError('CONFIG_READ_FAILED', `Cannot read config file ${file}.`, { path: file }, { cause: err });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const location = jsonErrorLocation(raw, message);
    const where = location.line !== undefined ? ` at line ${location.line}, column ${location.column}` : '';
    throw new ConfigError(
      'CONFIG_PARSE',
      `Invalid JSON in ${file}${where}: ${message}`,
      { path: file, ...location },
      { cause: err },
    );
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
      code: issue.code,
    }));
    const summary = issues.map((issue) => `${issue.path || '<root>'}: ${issue.message}`).join('; ');
    throw new ConfigError('CONFIG_INVALID', `Invalid config ${file}: ${summary}`, { path: file, issues });
  }
  return result.data;
}

/** Reads a required environment variable. Empty values count as missing. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    throw new ConfigError(
      'ENV_MISSING',
      `Environment variable ${name} is not set. Add it to .env (see .env.example).`,
      { name },
    );
  }
  return value;
}
