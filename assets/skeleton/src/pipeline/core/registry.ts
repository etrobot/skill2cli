import { ConfigError } from '../../lib/errors.js';
import type { PipelineDefinition, RegisteredPipeline } from './types.js';

type AnyEntry = RegisteredPipeline<unknown, unknown, unknown>;

const registry = new Map<string, AnyEntry>();

/**
 * Registers a pipeline and its deps factory. `src/pipeline/index.ts` registers
 * every pipeline once; the CLI works for any number of them.
 */
export function registerPipeline<C, D, S>(
  definition: PipelineDefinition<C, D, S>,
  createDeps: (config: C) => D,
): void {
  if (registry.has(definition.id)) {
    throw new Error(`Pipeline "${definition.id}" is already registered.`);
  }
  registry.set(definition.id, { definition, createDeps } as unknown as AnyEntry);
}

export function getPipelineEntry<C, D, S>(id: string): RegisteredPipeline<C, D, S> {
  const entry = registry.get(id);
  if (!entry) {
    throw new ConfigError(
      'PIPELINE_UNKNOWN',
      `Unknown pipeline "${id}". Known pipelines: ${listPipelineIds().join(', ') || '<none>'}.`,
      { id, known: listPipelineIds() },
    );
  }
  return entry as unknown as RegisteredPipeline<C, D, S>;
}

export function listPipelineIds(): string[] {
  return [...registry.keys()].sort();
}

/** First registered id in sort order; used when the command omits one. */
export function defaultPipelineId(): string {
  const ids = listPipelineIds();
  const first = ids[0];
  if (first === undefined) {
    throw new ConfigError('PIPELINE_UNKNOWN', 'No pipeline is registered. Import a pipeline in src/pipeline/index.ts.', {
      known: [],
    });
  }
  return first;
}
