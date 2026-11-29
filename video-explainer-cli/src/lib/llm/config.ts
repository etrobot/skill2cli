import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';

/**
 * AI access. There is deliberately no implicit provider choice: `unset` is the
 * scaffolded value and fails with an actionable error until a human picks
 * `custom` (own endpoint), `pi` (pi-ai login, may need browser sign-in) or
 * `off` (the CLI never calls a model).
 */
export const llmConfigSchema = z
  .object({
    mode: z.enum(['unset', 'custom', 'pi', 'off']),
    provider: z.string().min(1),
    model: z.string().min(1),
    maxTokens: z.number().int().positive(),
    temperature: z.number().min(0).max(2).nullable(),
    timeoutMs: z.number().int().positive(),
    maxRetries: z.number().int().min(0),
    /** Environment variable holding the custom OpenAI-compatible gateway root. */
    baseUrlEnv: z.string().min(1),
    /** Environment variable holding the custom gateway key. */
    apiKeyEnv: z.string().min(1),
    /** pi-ai credential file (auth.json); written by the `login` command. */
    authFile: z.string().min(1),
  })
  .strict();

export type LlmConfig = z.infer<typeof llmConfigSchema>;

export function resolveLlmAuthFile(config: LlmConfig, baseDir: string): string {
  return isAbsolute(config.authFile) ? config.authFile : resolve(baseDir, config.authFile);
}
