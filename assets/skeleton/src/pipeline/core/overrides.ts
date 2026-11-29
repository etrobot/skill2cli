import { isAbsolute, resolve } from 'node:path';
import type { ZodType } from 'zod';
import { ConfigError } from '../../lib/errors.js';

/**
 * Applies `--set key=value` overrides to the `inputs` object, coercing each
 * value to the type already present in the config, then re-validates with the
 * pipeline's own schema. Overrides are recorded verbatim in run.json.
 */
export function applyOverrides<C extends { inputs: Record<string, unknown> }>(
  config: C,
  schema: ZodType<C>,
  pairs: readonly string[],
): { config: C; recorded: Record<string, unknown> } {
  const next = structuredClone(config) as C;
  const recorded: Record<string, unknown> = {};

  for (const pair of pairs) {
    const separator = pair.indexOf('=');
    if (separator <= 0) {
      throw new ConfigError('CONFIG_INVALID', `--set expects key=value, got ${JSON.stringify(pair)}.`, { pair });
    }
    const key = pair.slice(0, separator).trim();
    const raw = pair.slice(separator + 1);
    if (!(key in next.inputs)) {
      throw new ConfigError(
        'CONFIG_INVALID',
        `Unknown input "${key}". Known inputs: ${Object.keys(next.inputs).join(', ') || '<none>'}.`,
        { key, known: Object.keys(next.inputs) },
      );
    }
    next.inputs[key] = coerceLike(next.inputs[key], raw, key);
    recorded[key] = next.inputs[key];
  }

  const parsed = schema.safeParse(next);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    throw new ConfigError(
      'CONFIG_INVALID',
      `Invalid overrides: ${issues.map((issue) => `${issue.path || '<root>'}: ${issue.message}`).join('; ')}`,
      { issues, overrides: recorded },
    );
  }
  return { config: parsed.data, recorded };
}

function coerceLike(current: unknown, raw: string, key: string): unknown {
  if (typeof current === 'number') {
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      throw new ConfigError('CONFIG_INVALID', `--set ${key} expects a number, got ${JSON.stringify(raw)}.`, {
        key,
        value: raw,
      });
    }
    return value;
  }
  if (typeof current === 'boolean') {
    if (raw !== 'true' && raw !== 'false') {
      throw new ConfigError('CONFIG_INVALID', `--set ${key} expects true or false, got ${JSON.stringify(raw)}.`, {
        key,
        value: raw,
      });
    }
    return raw === 'true';
  }
  if (Array.isArray(current)) {
    const parts = raw.split(',').map((part) => part.trim());
    if (parts.some((part) => part === '')) {
      throw new ConfigError('CONFIG_INVALID', `--set ${key} expects a comma separated list without empty items.`, {
        key,
        value: raw,
      });
    }
    const numeric = current.length > 0 && current.every((item) => typeof item === 'number');
    return numeric ? parts.map(Number) : parts;
  }
  return raw;
}

/** Resolves config-relative paths against the config file's directory. */
export function resolveConfigPaths<
  C extends {
    storage: { root: string };
    source: { skillDir: string | null };
    llm?: { authFile: string };
  },
>(config: C, baseDir: string): C {
  const resolvePath = (value: string): string => (isAbsolute(value) ? value : resolve(baseDir, value));
  const resolved = {
    ...config,
    storage: { ...config.storage, root: resolvePath(config.storage.root) },
    source: {
      ...config.source,
      skillDir: config.source.skillDir === null ? null : resolvePath(config.source.skillDir),
    },
  };
  if (config.llm === undefined) return resolved as C;
  return { ...resolved, llm: { ...config.llm, authFile: resolvePath(config.llm.authFile) } } as C;
}
