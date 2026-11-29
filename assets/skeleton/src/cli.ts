#!/usr/bin/env node
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import type { ZodType } from 'zod';
import { readJsonConfig } from './lib/config/load.js';
import { ConfigError, LlmError, PipelineError, toLogError } from './lib/errors.js';
import type { LlmConfig } from './lib/llm/config.js';
import { describeLlmSafe, loginLlm } from './lib/llm/index.js';
import { processCleanup } from './lib/process/cleanup.js';
import { RunStore } from './lib/storage/run-store.js';
import { applyOverrides, resolveConfigPaths } from './pipeline/core/overrides.js';
import { defaultPipelineId, getPipelineEntry, listPipelineIds } from './pipeline/core/registry.js';
import { runPipeline } from './pipeline/core/runner.js';
import type { RegisteredPipeline } from './pipeline/core/types.js';
// Registers every pipeline in src/pipeline/index.ts.
import './pipeline/index.js';

const USAGE = `Usage:
  cli plan  [pipeline] --config <path> [--set key=value]...
  cli run   [pipeline] --config <path> [--set key=value]...
  cli runs  [pipeline] [--config <path>]
  cli login [pipeline] --config <path> [--provider <providerId>]

Pipelines: ${listPipelineIds().join(', ') || '<none>'}. Default: ${listPipelineIds().length > 0 ? defaultPipelineId() : '<none>'}.`;

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

/**
 * The CLI is pipeline-agnostic. Each pipeline validates its own config with its
 * own zod schema; this shape is the common part every pipeline config has.
 */
interface CliConfig {
  storage: { root: string };
  source: { skillDir: string | null };
  llm?: LlmConfig;
  inputs: Record<string, unknown>;
  [key: string]: unknown;
}

type Entry = RegisteredPipeline<CliConfig, unknown, Record<string, unknown>>;

interface ParsedCli {
  command: string;
  pipelineId: string;
  configPath?: string;
  sets: string[];
  provider?: string;
}

function parseCli(argv: string[]): ParsedCli | string {
  let values: { config?: string; set?: string[]; help?: boolean; provider?: string };
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        config: { type: 'string' },
        set: { type: 'string', multiple: true },
        provider: { type: 'string' },
        help: { type: 'boolean' },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (err) {
    return `${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`;
  }

  if (values.help === true) return 'help';

  const [command, pipelineArg] = positionals;
  if (!command) return USAGE;
  if (positionals.length > 2) return `Unexpected argument "${positionals[2]}".\n\n${USAGE}`;

  return {
    command,
    pipelineId: pipelineArg ?? defaultPipelineId(),
    ...(values.config ? { configPath: values.config } : {}),
    sets: values.set ?? [],
    ...(values.provider ? { provider: values.provider } : {}),
  };
}

function printError(err: unknown): number {
  if (!(err instanceof PipelineError)) {
    process.stderr.write(`Unexpected error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    return EXIT_FAILURE;
  }
  process.stderr.write(`${err.code}: ${err.message}\n`);
  for (const [key, value] of Object.entries(err.context)) {
    if (value === undefined) continue;
    process.stderr.write(`  ${key}: ${JSON.stringify(value)}\n`);
  }
  return err instanceof ConfigError ? EXIT_USAGE : EXIT_FAILURE;
}

function entryFor(pipelineId: string): Entry {
  return getPipelineEntry<CliConfig, unknown, Record<string, unknown>>(pipelineId);
}

async function load(
  entry: Entry,
  configPath: string,
  sets: readonly string[],
): Promise<{ config: CliConfig; overrides: Record<string, unknown> }> {
  const raw = (await readJsonConfig(configPath, entry.definition.configSchema)) as CliConfig;
  const schema = entry.definition.configSchema as unknown as ZodType<CliConfig>;
  const applied = applyOverrides(raw, schema, sets);
  return { config: resolveConfigPaths(applied.config, dirname(configPath)), overrides: applied.recorded };
}

async function planCommand(cli: ParsedCli): Promise<number> {
  if (!cli.configPath) {
    process.stderr.write(`--config is required.\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const configPath = resolve(cli.configPath);
  const entry = entryFor(cli.pipelineId);
  const { config, overrides } = await load(entry, configPath, cli.sets);

  process.stdout.write(`Pipeline ${entry.definition.id} (${entry.definition.stages.length} stages)\n`);
  entry.definition.stages.forEach((stage, index) => {
    process.stdout.write(`  ${String(index + 1).padStart(2, ' ')}. ${stage.id} — ${stage.description}\n`);
  });
  process.stdout.write(`Config: ${configPath}\n`);

  if (config.llm === undefined) {
    process.stdout.write('LLM: none (this pipeline has no llm config)\n');
  } else {
    const llm = await describeLlmSafe(config.llm);
    process.stdout.write(
      `LLM: ${llm.backend} ${llm.provider ?? '-'}/${llm.model ?? '-'} auth=${llm.authenticated ? 'ok' : 'missing'} — ${llm.detail}\n`,
    );
    if (config.llm.mode === 'unset') {
      process.stdout.write(
        'LLM mode is unset: choose "custom" (own endpoint and key), "pi" (npm run login, may open a browser) or "off" before shipping.\n',
      );
    }
  }

  process.stdout.write(`${JSON.stringify({ config, overrides }, null, 2)}\n`);
  return EXIT_OK;
}

async function execute(
  configPath: string,
  entry: Entry,
  config: CliConfig,
  overrides: Record<string, unknown>,
): Promise<number> {
  let activeRun: RunStore | undefined;
  processCleanup.install({
    onInterrupt: async (signal) => {
      if (!activeRun) return;
      await activeRun.updateManifest({
        status: 'failed',
        finishedAt: new Date().toISOString(),
        error: toLogError(new PipelineError('RUN_INTERRUPTED', `Run interrupted by ${signal}.`, { signal })),
      });
    },
  });

  try {
    const outcome = await runPipeline<CliConfig, unknown, Record<string, unknown>>({
      definition: entry.definition,
      configPath,
      config,
      overrides,
      deps: entry.createDeps(config),
      storageRoot: config.storage.root,
      mirror: true,
      onRunCreated: (run) => {
        activeRun = run;
      },
    });
    process.stdout.write(`Run ${outcome.runId} succeeded.\n`);
    process.stdout.write(`Run directory: ${outcome.runDir}\n`);
    return EXIT_OK;
  } finally {
    activeRun = undefined;
    processCleanup.uninstall();
  }
}

async function runCommand(cli: ParsedCli): Promise<number> {
  if (!cli.configPath) {
    process.stderr.write(`--config is required.\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const configPath = resolve(cli.configPath);
  const entry = entryFor(cli.pipelineId);
  const { config, overrides } = await load(entry, configPath, cli.sets);
  return execute(configPath, entry, config, overrides);
}

interface LoginPrompt {
  type?: string;
  message?: string;
  placeholder?: string;
  options?: ReadonlyArray<{ id: string; label: string; description?: string }>;
}

interface LoginEvent {
  type?: string;
  url?: string;
  verificationUri?: string;
  userCode?: string;
  message?: string;
  instructions?: string;
}

async function askPrompt(rl: Interface, raw: unknown): Promise<string> {
  const prompt = (raw ?? {}) as LoginPrompt;
  const message = prompt.message ?? 'Input';
  const options = prompt.options;
  if (prompt.type === 'select' && options !== undefined && options.length > 0) {
    options.forEach((option, index) => {
      const description = option.description === undefined ? '' : ` — ${option.description}`;
      process.stdout.write(`  ${index + 1}. ${option.label}${description}\n`);
    });
    const answer = (await rl.question(`${message} (1-${options.length}): `)).trim();
    const index = Number.parseInt(answer, 10) - 1;
    const chosen = options[index];
    if (chosen === undefined) {
      throw new LlmError('LLM_LOGIN_FAILED', `Invalid selection ${JSON.stringify(answer)}.`, { answer });
    }
    return chosen.id;
  }
  const suffix = prompt.placeholder === undefined ? '' : ` (${prompt.placeholder})`;
  return rl.question(`${message}${suffix}: `);
}

function showAuthEvent(raw: unknown): void {
  const event = (raw ?? {}) as LoginEvent;
  if (event.type === 'auth_url' && event.url !== undefined) {
    process.stdout.write(`\nOpen this URL in your browser:\n${event.url}\n`);
    if (event.instructions !== undefined) process.stdout.write(`${event.instructions}\n`);
    return;
  }
  if (event.type === 'device_code' && event.verificationUri !== undefined) {
    process.stdout.write(`\nOpen this URL in your browser:\n${event.verificationUri}\n`);
    process.stdout.write(`Enter code: ${event.userCode ?? ''}\n`);
    return;
  }
  if (event.message !== undefined) process.stdout.write(`${event.message}\n`);
}

/**
 * Delegates to the provider's own OAuth flow through pi-ai and stores the
 * credential in llm.authFile, the same file `npx @earendil-works/pi-ai login`
 * writes.
 */
async function loginCommand(cli: ParsedCli): Promise<number> {
  if (!cli.configPath) {
    process.stderr.write(`--config is required.\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const configPath = resolve(cli.configPath);
  const entry = entryFor(cli.pipelineId);
  const { config } = await load(entry, configPath, cli.sets);
  const llm = config.llm;
  if (llm === undefined) {
    throw new ConfigError('CONFIG_INVALID', 'This pipeline has no llm config, so there is nothing to log in to.', {
      pipelineId: entry.definition.id,
    });
  }
  if (llm.mode === 'off') {
    throw new ConfigError('CONFIG_INVALID', 'llm.mode is "off"; set it to "pi" or "custom" before logging in.', {});
  }
  if (process.stdin.isTTY !== true) {
    throw new ConfigError(
      'LOGIN_TTY_REQUIRED',
      'login needs an interactive terminal because the provider sign-in can ask for input or open a browser. Run it in a terminal, or run "npx @earendil-works/pi-ai login <provider>" and point llm.authFile at the auth.json it writes.',
      { provider: cli.provider ?? llm.provider },
    );
  }
  const providerId = cli.provider ?? llm.provider;
  const controller = new AbortController();
  processCleanup.install({
    onInterrupt: async () => {
      controller.abort();
    },
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write(
      `Signing in to ${providerId}. The provider may open a browser or print a device code; follow the prompts.\n`,
    );
    const result = await loginLlm(llm, providerId, {
      signal: controller.signal,
      prompt: (prompt) => askPrompt(rl, prompt),
      notify: (event) => showAuthEvent(event),
    });
    process.stdout.write(`\nLogged in to ${result.providerId} (${result.type}).\n`);
    process.stdout.write(`Credentials: ${result.credentialFile}\n`);
    return EXIT_OK;
  } finally {
    rl.close();
    processCleanup.uninstall();
  }
}

async function runsCommand(cli: ParsedCli): Promise<number> {
  const entry = entryFor(cli.pipelineId);
  const storageRoot = cli.configPath
    ? (await load(entry, resolve(cli.configPath), cli.sets)).config.storage.root
    : join(process.cwd(), 'data');
  const runsDir = join(storageRoot, 'pipelines', entry.definition.id, 'runs');

  let ids: string[];
  try {
    ids = (await readdir(runsDir, { withFileTypes: true }))
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => dirent.name)
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      process.stdout.write(`No runs found in ${runsDir}\n`);
      return EXIT_OK;
    }
    throw err;
  }

  let code = EXIT_OK;
  for (const id of ids) {
    try {
      const manifest = JSON.parse(await readFile(join(runsDir, id, 'run.json'), 'utf8')) as {
        status?: string;
        stages?: Array<{ id: string; status: string }>;
      };
      const failed = manifest.stages?.find((stage) => stage.status === 'failed');
      process.stdout.write(`${id}\t${manifest.status ?? 'unknown'}\tfailed=${failed ? failed.id : '-'}\n`);
    } catch (err) {
      process.stderr.write(`${id}\tunreadable run.json: ${err instanceof Error ? err.message : String(err)}\n`);
      code = EXIT_FAILURE;
    }
  }
  return code;
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseCli(argv);
  if (typeof parsed === 'string') {
    process.stderr.write(`${parsed === 'help' ? USAGE : `${parsed}\n`}\n`);
    return parsed === 'help' ? EXIT_OK : EXIT_USAGE;
  }

  try {
    if (parsed.command === 'plan') return await planCommand(parsed);
    if (parsed.command === 'run') return await runCommand(parsed);
    if (parsed.command === 'runs') return await runsCommand(parsed);
    if (parsed.command === 'login') return await loginCommand(parsed);
    process.stderr.write(`Unknown command "${parsed.command}".\n\n${USAGE}\n`);
    return EXIT_USAGE;
  } catch (err) {
    return printError(err);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`Fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = EXIT_FAILURE;
  },
);
