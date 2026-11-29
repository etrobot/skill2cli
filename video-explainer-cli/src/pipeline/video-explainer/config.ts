import { z } from 'zod';
import { llmConfigSchema } from '../../lib/llm/config.js';

/**
 * Strict config schema generated from the source skill. Unknown keys are an
 * error, not a warning: they are usually typos in config/*.json or --set.
 */
export const pipelineConfigSchema = z
  .object({
    storage: z.object({ root: z.string().min(1) }).strict(),
    source: z
      .object({
        /** Directory of the skill this CLI was generated from, or null. */
        skillDir: z.string().min(1).nullable(),
      })
      .strict(),
    /** AI access: pi-ai by default, your own OpenAI-compatible endpoint when configured. */
    llm: llmConfigSchema,
    inputs: z
      .object({
        topic: z.string().min(1),
        slug: z.string().min(1),
        mode: z.string().min(1),
        audience: z.string().min(1),
        aspect: z.string().min(1),
        voice: z.string().min(1),
        captions: z.string().min(1),
        style: z.string().min(1),
        durationSeconds: z.number().int().positive(),
        share: z.boolean(),
      })
      .strict(),
    logging: z.object({ saveRawOutputs: z.boolean() }).strict(),
  })
  .strict();

export type PipelineConfig = z.infer<typeof pipelineConfigSchema>;
