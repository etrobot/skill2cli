#!/usr/bin/env node
/**
 * Turns the IR produced by inspect-skill.mjs into a standalone TypeScript CLI:
 *
 *   node scripts/scaffold-cli.mjs skill-ir.json --out <dir> [--force]
 *
 * The static skeleton lives in assets/skeleton/. Everything that depends on the
 * source skill (config schema, stages, index, example config, MAPPING.md) is
 * generated here.
 *
 * --force only replaces a directory that skill2cli created before, proven by
 * the presence of .skill2cli.json.
 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SKELETON_DIR = join(SKILL_ROOT, 'assets', 'skeleton');
const PIPELINE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,49}$/;
const PLACEHOLDER = 'CHANGE_ME';

function usage() {
  return 'Usage: node scripts/scaffold-cli.mjs <skill-ir.json> (--out <new-cli-dir> | --into <existing-cli-dir>) [--force]';
}

function fail(message, code = 2) {
  process.stderr.write(`skill2cli: ${message}\n`);
  process.exit(code);
}

function parseArgv(argv) {
  const options = { irPath: null, out: null, into: null, force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--out' || arg === '--into') {
      const value = argv[index + 1] ?? null;
      if (value === null) fail(`${arg} requires a path`);
      if (arg === '--out') options.out = value;
      else options.into = value;
      index += 1;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    } else if (arg.startsWith('--')) {
      fail(`unknown flag ${arg}\n${usage()}`);
    } else if (options.irPath === null) {
      options.irPath = arg;
    } else {
      fail(`unexpected argument ${arg}\n${usage()}`);
    }
  }
  if (options.irPath === null) fail(usage());
  if (options.out !== null && options.into !== null) fail(`pass either --out or --into, not both\n${usage()}`);
  if (options.out === null && options.into === null) fail(`pass --out (new CLI) or --into (existing CLI)\n${usage()}`);
  return options;
}

async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files.sort();
}

async function prepareOutDir(outDir, force) {
  let existing = null;
  try {
    existing = await readdir(outDir);
  } catch {
    existing = null;
  }
  if (existing !== null) {
    if (existing.length > 0) {
      if (!force) {
        fail(`output directory is not empty: ${outDir}. Pass --force to replace a skill2cli output.`, 2);
      }
      let marker = null;
      try {
        marker = await readFile(join(outDir, '.skill2cli.json'), 'utf8');
      } catch {
        marker = null;
      }
      if (marker === null) {
        fail(`refusing to delete ${outDir}: it has no .skill2cli.json marker. Pick an empty path.`, 2);
      }
      await rm(outDir, { recursive: true, force: true });
    }
  }
  await mkdir(outDir, { recursive: true });
}

function zodFor(type) {
  if (type === 'number') return 'z.number().int().positive()';
  if (type === 'boolean') return 'z.boolean()';
  if (type === 'array') return 'z.array(z.string().min(1)).min(1)';
  return 'z.string().min(1)';
}

function defaultValueFor(type) {
  if (type === 'number') return 1;
  if (type === 'boolean') return false;
  if (type === 'array') return [PLACEHOLDER];
  return PLACEHOLDER;
}

function quoteKey(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : `'${key.replace(/'/g, "\\'")}'`;
}

function sourceRef(stage) {
  if (stage.sourceSection === null || stage.sourceSection === undefined) return 'generated preflight';
  const line = stage.sourceLine === null || stage.sourceLine === undefined ? '' : ` (line ${stage.sourceLine})`;
  return `SKILL.md section "${stage.sourceSection}"${line}`;
}

function renderModuleInputsTs() {
  return [
    '/**',
    ' * Pure input rules shared by every pipeline: no I/O, no process, no network.',
    ' * This is the module layer; it may import lib, never a pipeline.',
    ' */',
    `export const PLACEHOLDER_VALUE = ${JSON.stringify(PLACEHOLDER)};`,
    '',
    '/** Returns the input names whose value still contains the scaffold placeholder. */',
    'export function findPlaceholders(inputs: Record<string, unknown>): string[] {',
    '  const found: string[] = [];',
    '  for (const [key, value] of Object.entries(inputs)) {',
    '    const values = Array.isArray(value) ? value : [value];',
    '    if (values.some((item) => typeof item === \'string\' && item.includes(PLACEHOLDER_VALUE))) found.push(key);',
    '  }',
    '  return found;',
    '}',
    '',
  ].join('\n');
}

function renderConfigTs(ir) {
  const inputs = ir.suggestedInputs;
  const fields = inputs.map((input) => `        ${quoteKey(input.name)}: ${zodFor(input.type)},`).join('\n');
  return [
    "import { z } from 'zod';",
    "import { llmConfigSchema } from '../../lib/llm/config.js';",
    '',
    '/**',
    ' * Strict config schema generated from the source skill. Unknown keys are an',
    ' * error, not a warning: they are usually typos in config/*.json or --set.',
    ' */',
    'export const pipelineConfigSchema = z',
    '  .object({',
    '    storage: z.object({ root: z.string().min(1) }).strict(),',
    '    source: z',
    '      .object({',
    '        /** Directory of the skill this CLI was generated from, or null. */',
    '        skillDir: z.string().min(1).nullable(),',
    '      })',
    '      .strict(),',
    '    /** AI access: pi-ai by default, your own OpenAI-compatible endpoint when configured. */',
    '    llm: llmConfigSchema,',
    '    inputs: z',
    '      .object({',
    fields,
    '      })',
    '      .strict(),',
    '    logging: z.object({ saveRawOutputs: z.boolean() }).strict(),',
    '  })',
    '  .strict();',
    '',
    'export type PipelineConfig = z.infer<typeof pipelineConfigSchema>;',
    '',
  ].join('\n');
}

function renderStagesTs(ir) {
  const stubs = ir.suggestedStages.slice(1).map((stage) => {
    const ref = sourceRef(stage);
    return [
      '  {',
      `    id: ${JSON.stringify(stage.id)},`,
      `    description: ${JSON.stringify(stage.description)},`,
      '    async run(ctx, state) {',
      `      // TODO(skill2cli): implement from ${ref}.`,
      '      // ctx.deps.exec(...) runs the skill\'s scripts without a shell;',
      '      // ctx.run.writeArtifact(...) persists intermediate results.',
      '      throw new PipelineError(',
      "        'STAGE_NOT_IMPLEMENTED',",
      `        'Stage "${stage.id}" is not implemented yet.',`,
      `        { stage: ${JSON.stringify(stage.id)}, source: ${JSON.stringify(ref)} },`,
      '      );',
      '    },',
      '  },',
    ].join('\n');
  });

  return [
    "import { readdir } from 'node:fs/promises';",
    "import { PipelineError } from '../../lib/errors.js';",
    "import { findPlaceholders } from '../../module/inputs/index.js';",
    "import type { StageDefinition } from '../core/types.js';",
    "import type { PipelineConfig } from './config.js';",
    "import type { PipelineDeps } from './deps.js';",
    '',
    'export interface PipelineState {',
    '  /** ISO timestamp written by preflight. */',
    '  startedAt?: string;',
    '  /** Artifact paths recorded by stages. */',
    '  outputs?: string[];',
    '  [key: string]: unknown;',
    '}',
    '',
    'type Stage = StageDefinition<PipelineConfig, PipelineDeps, PipelineState>;',
    '',
    '/**',
    ' * Stages run in array order. Each stage must be safe to re-run and must write',
    ' * its result as an artifact before returning.',
    ' */',
    'export const pipelineStages: readonly Stage[] = [',
    '  {',
    "    id: 'preflight',",
    "    description: 'Validates config placeholders and records resolved inputs. No side effects.',",
    '    async run(ctx) {',
    '      const placeholders = findPlaceholders(ctx.config.inputs);',
    '      if (placeholders.length > 0) {',
    '        throw new PipelineError(',
    "          'CONFIG_PLACEHOLDER',",
    "          'Replace the CHANGE_ME placeholder for: ' + placeholders.join(', ') + '.',",
    '          { placeholders },',
    '        );',
    '      }',
    '      if (ctx.deps.skillRoot !== null) {',
    '        try {',
    '          await readdir(ctx.deps.skillRoot);',
    '        } catch (err) {',
    '          throw new PipelineError(',
    "            'SKILL_DIR_UNREADABLE',",
    "            'config.source.skillDir is not readable: ' + ctx.deps.skillRoot + '.',",
    '            { skillDir: ctx.deps.skillRoot },',
    '            { cause: err },',
    '          );',
    '        }',
    '      }',
    "      const resolved = await ctx.run.writeArtifact('config.resolved.json', { config: ctx.config });",
    '      ctx.recordOutput(resolved);',
    '      return { startedAt: new Date().toISOString() };',
    '    },',
    '  },',
    ...stubs,
    '];',
    '',
  ].join('\n');
}

function renderDepsTs(ir) {
  return [
    "import { execFile } from 'node:child_process';",
    "import { StageError } from '../../lib/errors.js';",
    "import { createLlmClient, type LlmClient } from '../../lib/llm/index.js';",
    "import type { PipelineConfig } from './config.js';",
    '',
    'export interface ExecResult {',
    '  stdout: string;',
    '  stderr: string;',
    '  exitCode: number;',
    '}',
    '',
    '/**',
    ' * Everything a stage needs from the outside world. Tests can replace it, so',
    ' * stages stay free of process, network and model code.',
    ' */',
    'export interface PipelineDeps {',
    '  /** Directory of the source skill, or null when config.source.skillDir is null. */',
    '  skillRoot: string | null;',
    '  /** AI access: your own endpoint when configured, otherwise pi-ai auth. */',
    '  llm: LlmClient;',
    '  /** Runs a command without a shell. A non-zero exit is returned, not thrown. */',
    '  exec(command: string, args: readonly string[], options?: { cwd?: string }): Promise<ExecResult>;',
    '}',
    '',
    'export function createRealDeps(config: PipelineConfig): PipelineDeps {',
    '  return {',
    '    skillRoot: config.source.skillDir,',
    '    llm: createLlmClient(config.llm),',
    '    exec(command, args, options) {',
    '      return new Promise<ExecResult>((resolvePromise, rejectPromise) => {',
    '        execFile(',
    '          command,',
    '          [...args],',
    '          { maxBuffer: 64 * 1024 * 1024, encoding: \'utf8\', ...(options?.cwd ? { cwd: options.cwd } : {}) },',
    '          (error, stdout, stderr) => {',
    '            if (error === null) {',
    '              resolvePromise({ stdout, stderr, exitCode: 0 });',
    '              return;',
    '            }',
    "            const code = typeof error.code === 'number' ? error.code : null;",
    '            if (code === null) {',
    '              rejectPromise(',
    '                new StageError(',
    "                  'EXEC_FAILED',",
    "                  'Command failed to start: ' + command + '.',",
    '                  { command, args: [...args], cwd: options?.cwd },',
    '                  { cause: error },',
    '                ),',
    '              );',
    '              return;',
    '            }',
    '            resolvePromise({ stdout, stderr, exitCode: code });',
    '          },',
    '        );',
    '      });',
    '    },',
    '  };',
    '}',
    '',
  ].join('\n');
}

function renderIndexTs(ir) {
  return [
    "import { registerPipeline } from '../core/registry.js';",
    "import type { PipelineDefinition } from '../core/types.js';",
    "import { pipelineConfigSchema, type PipelineConfig } from './config.js';",
    "import { createRealDeps, type PipelineDeps } from './deps.js';",
    "import { pipelineStages, type PipelineState } from './stages.js';",
    '',
    `export const PIPELINE_ID = ${JSON.stringify(ir.pipelineId)};`,
    '',
    'export const pipeline: PipelineDefinition<PipelineConfig, PipelineDeps, PipelineState> = {',
    '  id: PIPELINE_ID,',
    '  configSchema: pipelineConfigSchema,',
    '  stages: pipelineStages,',
    '};',
    '',
    'registerPipeline(pipeline, createRealDeps);',
    '',
  ].join('\n');
}

function renderExampleConfig(ir) {
  const inputs = {};
  for (const input of ir.suggestedInputs) inputs[input.name] = defaultValueFor(input.type);
  const requested = ir.llm ?? {};
  const mode = ['unset', 'custom', 'pi', 'off'].includes(requested.mode) ? requested.mode : 'unset';
  return `${JSON.stringify(
    {
      storage: { root: '../data' },
      source: { skillDir: ir.source.dir },
      llm: {
        mode,
        provider: typeof requested.provider === 'string' && requested.provider !== '' ? requested.provider : 'anthropic',
        model: typeof requested.model === 'string' && requested.model !== '' ? requested.model : 'claude-sonnet-4-5',
        maxTokens: 4096,
        temperature: null,
        timeoutMs: 180000,
        maxRetries: 2,
        baseUrlEnv: 'LLM_BASE_URL',
        apiKeyEnv: 'LLM_API_KEY',
        authFile: '../auth.json',
      },
      inputs,
      logging: { saveRawOutputs: false },
    },
    null,
    2,
  )}\n`;
}

function renderMappingMd(ir, generatedAt) {
  const rows = ir.suggestedStages.map((stage, index) => {
    const status = index === 0 ? 'implemented' : 'stub';
    return `| ${index + 1} | \`${stage.id}\` | ${stage.description.replace(/\|/g, '\\|')} | ${sourceRef(stage).replace(/\|/g, '\\|')} | ${status} |`;
  });
  const inputRows = ir.suggestedInputs.map(
    (input) => `| \`${input.name}\` | ${input.type} | \`--set ${input.name}=...\` | ${defaultValueFor(input.type) === PLACEHOLDER ? 'CHANGE_ME placeholder' : 'generated default'} |`,
  );
  const resourceRows =
    ir.resources.length === 0
      ? ['| _none_ | - | - |']
      : ir.resources.map((file) => `| \`${file.path}\` | ${file.kind} | ${file.referencedInSkill ? 'referenced in SKILL.md' : 'not referenced in SKILL.md'} |`);

  return [
    '# Skill to CLI mapping',
    '',
    `- Source skill: \`${ir.skill.name}\``,
    `- Source directory: \`${ir.source.dir}\``,
    `- Source file: \`${ir.source.skillFile}\` (sha256 \`${ir.source.sha256}\`)`,
    `- Pipeline id: \`${ir.pipelineId}\``,
    `- Generated: ${generatedAt} by skill2cli`,
    '',
    '## Stages',
    '',
    '| # | Stage | What it does | Derived from | Status |',
    '|---|-------|--------------|--------------|--------|',
    ...rows,
    '',
    '## Inputs (`config.inputs`, overridable with `--set key=value`)',
    '',
    '| Key | Type | CLI override | Default |',
    '|-----|------|--------------|---------|',
    ...inputRows,
    '',
    '## AI access',
    '',
    'Stages call models through `ctx.deps.llm.complete({ prompt, systemPrompt?, maxTokens? })`.',
    'Nothing is chosen implicitly: `llm.mode` ships as `unset` and any model call fails until a human picks a backend.',
    '',
    '| `llm.mode` | Behaviour |',
    '|------------|-----------|',
    '| `unset` | model calls fail with `LLM_MODE_UNSET` and an actionable message |',
    '| `custom` | your own OpenAI-compatible endpoint; requires `llm.baseUrlEnv` and `llm.apiKeyEnv` |',
    '| `pi` | pi-ai; auth from the credential file, provider env vars, or OAuth |',
    '| `off` | the CLI never calls a model; model calls fail with `LLM_DISABLED` |',
    '',
    'pi-ai credentials live in the file named by `llm.authFile`, shared with `npx @earendil-works/pi-ai login`.',
    '`npm run login` runs the provider sign-in, which may open a browser or print a device code, so it needs an interactive terminal.',
    '',
    '## Source skill resources',
    '',
    '| Path | Kind | Notes |',
    '|------|------|-------|',
    ...resourceRows,
    '',
    '## Constructs that were not converted',
    '',
    '- Prose rules, tone guidance and judgement calls stay in the source skill; a stage must be a deterministic, verifiable step.',
    '- Interactive questions (ask the user, confirm, choose) have no CLI equivalent. Encode the answer as a config input or `--set` value.',
    '- Long reference documents stay in the source skill and should be read through `config.source.skillDir`.',
    '',
    '## Commands the source skill mentions',
    '',
    ir.commands.length === 0 ? '_none detected_' : ir.commands.map((command) => `- \`${command}\``).join('\n'),
    '',
    '## Known gaps',
    '',
    ir.suggestedStages.length > 1
      ? `- ${ir.suggestedStages.length - 1} stage(s) still throw \`STAGE_NOT_IMPLEMENTED\`. Fill them in stages.ts before shipping.`
      : '- No workflow stages were derived; verify the mapping by hand.',
    ...(ir.warnings.length > 0 ? ir.warnings.map((warning) => `- ${warning}`) : []),
    '',
  ].join('\n');
}

function renderReadmeMd(ir) {
  return [
    `# ${ir.pipelineId}`,
    '',
    `Standalone CLI generated from the \`${ir.skill.name}\` skill by skill2cli.`,
    '',
    `Source: \`${ir.source.dir}\``,
    '',
    '## Quick start',
    '',
    '```bash',
    'npm install',
    `# edit config/${ir.pipelineId}.json: inputs ship with CHANGE_ME placeholders`,
    'npm run plan    # validate config and print stages, LLM auth status, resolved config',
    'npm run login   # only when you have no endpoint or key: authenticates via pi-ai',
    'npm run run     # execute the stages, one run directory per invocation',
    'npm run runs    # list previous runs',
    '```',
    '',
    '## Commands',
    '',
    '```bash',
    `npx tsx src/cli.ts plan  ${ir.pipelineId} --config config/${ir.pipelineId}.json [--set key=value]...`,
    `npx tsx src/cli.ts run   ${ir.pipelineId} --config config/${ir.pipelineId}.json [--set key=value]...`,
    `npx tsx src/cli.ts runs  ${ir.pipelineId} [--config config/${ir.pipelineId}.json]`,
    `npx tsx src/cli.ts login ${ir.pipelineId} --config config/${ir.pipelineId}.json [--provider <id>]`,
    '```',
    '',
    'Exit codes: `0` success, `1` failed run, `2` usage or config error.',
    '',
    '## AI access',
    '',
    'Provider calls go through `ctx.deps.llm.complete(...)` in a stage. No model is',
    'called unless a stage needs one, and no backend is chosen implicitly:',
    '`llm.mode` ships as `unset` and model calls fail until you pick one.',
    '',
    '| `llm.mode` | Behaviour |',
    '|------------|-----------|',
    '| `unset` | model calls fail with `LLM_MODE_UNSET`; pick one of the modes below |',
    '| `custom` | your own OpenAI-compatible endpoint; requires `LLM_BASE_URL` and `LLM_API_KEY` (or the env var names in `llm.baseUrlEnv` / `llm.apiKeyEnv`) |',
    '| `pi` | pi-ai, no endpoint or key needed |',
    '| `off` | AI calls fail with `LLM_DISABLED`; use this when no stage calls a model |',
    '',
    'With `llm.mode: "pi"`, pi-ai (`@earendil-works/pi-ai`) resolves auth in this',
    'order: the credential file named by `llm.authFile` (written by',
    '`npm run login` or `npx @earendil-works/pi-ai login`), then provider',
    'environment variables (for example `ANTHROPIC_API_KEY`), then ambient sources',
    'such as AWS profiles. `npm run login` runs the provider-owned OAuth flow,',
    'which may open a browser or print a device code, so run it in an interactive',
    'terminal. `plan` prints the resolved auth source without sending a prompt.',
    '',
    '## Storage',
    '',
    'Every run writes one directory under the configured `storage.root`:',
    '',
    '```',
    'data/pipelines/<pipelineId>/runs/<runId>/',
    '  run.json        # manifest: status, resolved config, per-stage status',
    '  events.jsonl    # append-only event log, secrets redacted',
    '  artifacts/      # stage outputs, including state-<stage>.json',
    '  evidence/       # reserved for failure evidence',
    '```',
    '',
    '## Implementing the stages',
    '',
    '`src/pipeline/' + ir.pipelineId + '/stages.ts` ships with stubs that throw `STAGE_NOT_IMPLEMENTED`.',
    'Replace each stub with the real step, keeping one stage per verifiable action.',
    'See `MAPPING.md` for the source section behind every stage.',
    '',
    '## Layout',
    '',
    '```',
    'src/cli.ts                  entry point: plan, run, runs, login',
    'src/pipeline/core/          types, registry, runner, override handling',
    'src/module/                 pure domain rules shared by pipelines (no I/O)',
    'src/lib/                    errors, config loading, storage, logging, cleanup',
    `src/pipeline/${ir.pipelineId}/  config schema, deps, stages, registration`,
    'tests/architecture.test.ts  layer and placeholder checks',
    '```',
    '',
  ].join('\n');
}

function pipelineMarkerEntry(ir, generatedAt, mapping) {
  return {
    pipelineId: ir.pipelineId,
    stageIds: ir.suggestedStages.map((stage) => stage.id),
    source: ir.source,
    generatedAt,
    mapping,
    warnings: ir.warnings ?? [],
  };
}

/** src/pipeline/index.ts: one side-effect import per registered pipeline. */
function renderPipelineRegistry(ids) {
  return [
    '// Generated by skill2cli: one import per pipeline, each module registers itself.',
    ...ids.map((id) => `import './${id}/index.js';`),
    '',
  ].join('\n');
}

function renderPipelinesMd(marker) {
  return [
    '# Pipelines',
    '',
    'One CLI hosts one or more pipelines. Each has its own config, stages and mapping.',
    '',
    '| Pipeline | Stages | Config | Mapping |',
    '|----------|--------|--------|---------|',
    ...marker.pipelines.map(
      (entry) => `| \`${entry.pipelineId}\` | ${entry.stageIds.length} | \`config/${entry.pipelineId}.json\` | \`${entry.mapping}\` |`,
    ),
    '',
    'The first id in sort order is the default when a command omits the pipeline.',
    '',
    '```bash',
    ...marker.pipelines.map(
      (entry) => `npx tsx src/cli.ts plan ${entry.pipelineId} --config config/${entry.pipelineId}.json`,
    ),
    '```',
    '',
  ].join('\n');
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function normalizeMarker(marker) {
  if (Array.isArray(marker.pipelines)) {
    return {
      schemaVersion: 2,
      generatedBy: 'skill2cli',
      updatedAt: marker.updatedAt ?? new Date().toISOString(),
      pipelines: marker.pipelines,
    };
  }
  return {
    schemaVersion: 2,
    generatedBy: 'skill2cli',
    updatedAt: new Date().toISOString(),
    pipelines: [
      {
        pipelineId: marker.pipelineId,
        stageIds: marker.stageIds ?? [],
        source: marker.source ?? {},
        generatedAt: marker.generatedAt ?? new Date().toISOString(),
        mapping: 'MAPPING.md',
        warnings: marker.warnings ?? [],
      },
    ],
  };
}

async function readMarker(dir) {
  let raw;
  try {
    raw = await readFile(join(dir, '.skill2cli.json'), 'utf8');
  } catch {
    fail(`${dir} is not a skill2cli CLI (no .skill2cli.json). Use --out to create a new CLI.`);
  }
  try {
    return normalizeMarker(JSON.parse(raw));
  } catch (err) {
    fail(`.skill2cli.json in ${dir} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Adds one pipeline to an existing CLI. The shared infrastructure (cli.ts,
 * lib, core) is never touched, so other pipelines keep working.
 */
async function addPipeline(ir, intoDirArg, force, generatedAt) {
  const dir = resolve(intoDirArg);
  if (!(await pathExists(dir))) fail(`existing CLI directory not found: ${dir}`);

  const marker = await readMarker(dir);
  const required = ['src/cli.ts', 'src/pipeline/index.ts', 'src/pipeline/core/registry.ts', 'src/module/inputs/index.ts', 'package.json', 'tsconfig.json'];
  const missing = [];
  for (const rel of required) {
    if (!(await pathExists(join(dir, rel)))) missing.push(rel);
  }
  if (missing.length > 0) {
    fail(
      `${dir} predates multi-pipeline support (missing ${missing.join(', ')}). Re-scaffold that CLI, or add the pipeline by hand.`,
    );
  }

  const pipelineDir = join(dir, 'src', 'pipeline', ir.pipelineId);
  const configFile = join(dir, 'config', `${ir.pipelineId}.json`);
  const mappingName = `MAPPING-${ir.pipelineId}.md`;
  const mappingFile = join(dir, mappingName);

  const existing = marker.pipelines.find((entry) => entry.pipelineId === ir.pipelineId);
  if (existing !== undefined) {
    if (!force) {
      fail(
        `pipeline "${ir.pipelineId}" already exists in ${dir} (${existing.mapping}). Pass --force to replace just that pipeline.`,
      );
    }
    await rm(pipelineDir, { recursive: true, force: true });
    await rm(configFile, { force: true });
    await rm(mappingFile, { force: true });
    marker.pipelines = marker.pipelines.filter((entry) => entry.pipelineId !== ir.pipelineId);
  }

  await mkdir(join(dir, 'config'), { recursive: true });
  await mkdir(pipelineDir, { recursive: true });
  const moduleFile = join(dir, 'src', 'module', 'inputs', 'index.ts');
  const moduleMissing = !(await pathExists(moduleFile));
  if (moduleMissing) {
    await mkdir(dirname(moduleFile), { recursive: true });
    await writeFile(moduleFile, renderModuleInputsTs(), 'utf8');
  }
  const pipelineFiles = [
    [join(pipelineDir, 'config.ts'), renderConfigTs(ir)],
    [join(pipelineDir, 'deps.ts'), renderDepsTs(ir)],
    [join(pipelineDir, 'stages.ts'), renderStagesTs(ir)],
    [join(pipelineDir, 'index.ts'), renderIndexTs(ir)],
    [configFile, renderExampleConfig(ir)],
    [mappingFile, renderMappingMd(ir, generatedAt)],
  ];
  for (const [file, content] of pipelineFiles) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
  }

  const registryFile = join(dir, 'src', 'pipeline', 'index.ts');
  const registrySource = await readFile(registryFile, 'utf8');
  const importLine = `import './${ir.pipelineId}/index.js';`;
  if (!registrySource.includes(importLine)) {
    const separator = registrySource.endsWith('\n') ? '' : '\n';
    await writeFile(registryFile, `${registrySource}${separator}${importLine}\n`, 'utf8');
  }

  marker.pipelines.push(pipelineMarkerEntry(ir, generatedAt, mappingName));
  marker.pipelines.sort((left, right) => left.pipelineId.localeCompare(right.pipelineId));
  marker.updatedAt = generatedAt;
  await writeFile(join(dir, '.skill2cli.json'), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  await writeFile(join(dir, 'PIPELINES.md'), renderPipelinesMd(marker), 'utf8');

  const ids = marker.pipelines.map((entry) => entry.pipelineId);
  process.stdout.write(
    [
      `Added pipeline ${ir.pipelineId} to ${dir} (${pipelineFiles.length + 2 + (moduleMissing ? 1 : 0)} files).`,
      `  config: config/${ir.pipelineId}.json`,
      `  mapping: ${mappingName}`,
      `  pipelines: ${ids.join(', ')}`,
      ...(ir.llm?.mode === undefined || ir.llm?.mode === 'unset'
        ? ['  ! llm.mode is unset: ask the user to choose custom (own endpoint and key), pi (browser sign-in via login), or off.']
        : []),
      '',
      'Next:',
      `  1. implement the stubs in src/pipeline/${ir.pipelineId}/stages.ts (see ${mappingName})`,
      `  2. node ${join(SKILL_ROOT, 'scripts', 'validate-cli.mjs')} ${dir} --typecheck`,
      `  3. cd ${dir} && npx tsx src/cli.ts plan ${ir.pipelineId} --config config/${ir.pipelineId}.json`,
      '',
    ].join('\n'),
  );
}

async function main() {
  const options = parseArgv(process.argv.slice(2));
  const irPath = resolve(options.irPath);
  let ir;
  try {
    ir = JSON.parse(await readFile(irPath, 'utf8'));
  } catch (err) {
    fail(`cannot read IR ${irPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (ir.schemaVersion !== 1) fail(`unsupported IR schemaVersion ${JSON.stringify(ir.schemaVersion)}; re-run inspect-skill.mjs`);
  if (typeof ir.pipelineId !== 'string' || !PIPELINE_ID_PATTERN.test(ir.pipelineId)) {
    fail(`pipelineId ${JSON.stringify(ir.pipelineId)} is not a valid CLI id (lowercase a-z, 0-9, dot, dash)`);
  }
  if (!Array.isArray(ir.suggestedStages) || ir.suggestedStages.length === 0) fail('IR has no suggestedStages');
  if (!Array.isArray(ir.suggestedInputs) || ir.suggestedInputs.length === 0) fail('IR has no suggestedInputs');

  const generatedAt = new Date().toISOString();
  if (options.into !== null) {
    await addPipeline(ir, options.into, options.force, generatedAt);
    return;
  }
  const outDir = resolve(options.out);
  await prepareOutDir(outDir, options.force);

  const description = ir.skill.description === '' ? `CLI generated from the ${ir.skill.name} skill.` : ir.skill.description;
  const vars = {
    __PIPELINE_ID__: ir.pipelineId,
    __SKILL_NAME__: ir.skill.name,
    __SKILL_DESCRIPTION_JSON__: JSON.stringify(description),
    __SKILL_DESCRIPTION__: description,
    __SKILL_SOURCE__: ir.source.dir,
    __SKILL_SHA256__: ir.source.sha256,
    __SCAFFOLDED_AT__: generatedAt,
  };

  const files = await listFiles(SKELETON_DIR);
  let written = 0;
  for (const file of files) {
    const rel = relative(SKELETON_DIR, file).split(sep).join('/');
    const targetRel = replaceAll(rel, vars);
    const target = join(outDir, targetRel);
    const content = replaceAll(await readFile(file, 'utf8'), vars);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
    written += 1;
  }

  const pipelineDir = join(outDir, 'src', 'pipeline', ir.pipelineId);
  await mkdir(join(outDir, 'config'), { recursive: true });
  await mkdir(pipelineDir, { recursive: true });

  const marker = {
    schemaVersion: 2,
    generatedBy: 'skill2cli',
    updatedAt: generatedAt,
    pipelines: [pipelineMarkerEntry(ir, generatedAt, 'MAPPING.md')],
  };

  const generated = [
    [join(pipelineDir, 'config.ts'), renderConfigTs(ir)],
    [join(pipelineDir, 'deps.ts'), renderDepsTs(ir)],
    [join(pipelineDir, 'stages.ts'), renderStagesTs(ir)],
    [join(pipelineDir, 'index.ts'), renderIndexTs(ir)],
    [join(outDir, 'src', 'pipeline', 'index.ts'), renderPipelineRegistry([ir.pipelineId])],
    [join(outDir, 'src', 'module', 'inputs', 'index.ts'), renderModuleInputsTs()],
    [join(outDir, 'config', `${ir.pipelineId}.json`), renderExampleConfig(ir)],
    [join(outDir, 'MAPPING.md'), renderMappingMd(ir, generatedAt)],
    [join(outDir, 'PIPELINES.md'), renderPipelinesMd(marker)],
    [join(outDir, 'README.md'), renderReadmeMd(ir)],
    [join(outDir, '.skill2cli.json'), `${JSON.stringify(marker, null, 2)}\n`],
  ];

  for (const [file, content] of generated) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
    written += 1;
  }

  process.stdout.write(
    [
      `Generated ${ir.pipelineId} in ${outDir} (${written} files).`,
      `  stages: ${ir.suggestedStages.map((stage) => stage.id).join(', ')}`,
      `  inputs: ${ir.suggestedInputs.map((input) => input.name).join(', ')}`,
      `  llm.mode: ${ir.llm?.mode ?? 'unset'}`,
      `  add another skill later with: node ${join(SKILL_ROOT, 'scripts', 'scaffold-cli.mjs')} <ir.json> --into ${outDir}`,
      ...(ir.llm?.mode === undefined || ir.llm?.mode === 'unset'
        ? ['  ! llm.mode is unset: ask the user to choose custom (own endpoint and key), pi (browser sign-in via login), or off.']
        : []),
      '',
      'Next:',
      `  1. cd ${outDir} && npm install`,
      `  2. implement the stubs in src/pipeline/${ir.pipelineId}/stages.ts (see MAPPING.md)`,
      `  3. node ${join(SKILL_ROOT, 'scripts', 'validate-cli.mjs')} ${outDir} --typecheck`,
      '',
    ].join('\n'),
  );
}

function replaceAll(text, vars) {
  let result = text;
  for (const [token, value] of Object.entries(vars)) {
    result = result.split(token).join(value);
  }
  return result;
}

main().catch((err) => {
  fail(err instanceof Error ? (err.stack ?? err.message) : String(err), 1);
});
