import { registerPipeline } from '../core/registry.js';
import type { PipelineDefinition } from '../core/types.js';
import { pipelineConfigSchema, type PipelineConfig } from './config.js';
import type { PipelineDeps } from './deps.js';
import { pipelineStages, type PipelineState } from './stages.js';

export const PIPELINE_ID = "video-explainer";

export const pipeline: PipelineDefinition<PipelineConfig, PipelineDeps, PipelineState> = {
  id: PIPELINE_ID,
  configSchema: pipelineConfigSchema,
  stages: pipelineStages,
};

registerPipeline(pipeline);
