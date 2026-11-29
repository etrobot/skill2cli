#!/usr/bin/env node
/**
 * Validates a CLI project produced by scaffold-cli.mjs.
 *
 *   node scripts/validate-cli.mjs <cli-dir> [--typecheck]
 *
 * Static checks only, unless --typecheck is passed and node_modules/typescript
 * exists. Exit 0 = clean, 1 = errors, 2 = bad usage.
 */
import { spawnSync } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const REQUIRED_FILES = [
  'package.json',
  'tsconfig.json',
  '.gitignore',
  'README.md',
  'MAPPING.md',
  '.skill2cli.json',
  'src/cli.ts',
  'src/lib/errors.ts',
  'src/lib/ids.ts',
  'src/lib/config/load.ts',
  'src/lib/fs/atomic.ts',
  'src/lib/log/jsonl-logger.ts',
  'src/lib/llm/config.ts',
  'src/lib/llm/types.ts',
  'src/lib/llm/resolve.ts',
  'src/lib/llm/custom.ts',
  'src/lib/llm/pi.ts',
  'src/lib/llm/credential-store.ts',
  'src/lib/llm/index.ts',
  'src/lib/process/cleanup.ts',
  'src/lib/storage/root.ts',
  'src/lib/storage/run-store.ts',
  'src/lib/storage/pipeline-store.ts',
  'src/pipeline/core/types.ts',
  'src/pipeline/core/registry.ts',
  'src/pipeline/core/runner.ts',
  'src/pipeline/core/overrides.ts',
  'src/pipeline/index.ts',
  'src/module/inputs/index.ts',
  'PIPELINES.md',
  'tests/architecture.test.ts',
  'tests/llm-resolve.test.ts',
];

const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'dist', '.tmp']);
const TEXT_EXTENSIONS = new Set(['.ts', '.mjs', '.js', '.json', '.md', '.txt', '.yml', '.yaml', '.sh']);
const PLACEHOLDER_TOKEN = /__[A-Z][A-Z0-9_]*__/;
const RANK = { lib: 0, module: 1, pipeline: 2, cli: 3 };

const results = [];
let errorCount = 0;

function record(ok, label, detail) {
  results.push(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) errorCount += 1;
}

function warn(label) {
  results.push(`warn ${label}`);
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      files.push(...(await listFiles(join(dir, entry.name))));
    } else if (entry.isFile()) {
      files.push(join(dir, entry.name));
    }
  }
  return files.sort();
}

function importSpecifiers(source) {
  const specifiers = [];
  for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) specifiers.push(match[1]);
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) specifiers.push(match[1]);
  return specifiers;
}

function isPiAiSpecifier(specifier) {
  return specifier === '@earendil-works/pi-ai' || specifier.startsWith('@earendil-works/pi-ai/');
}

function layerOf(file, srcRoot) {
  const rel = relative(srcRoot, file);
  if (rel.startsWith('..')) return null;
  const first = rel.split(sep)[0] ?? '';
  return first.endsWith('.ts') ? 'cli' : first;
}

async function main() {
  const argv = process.argv.slice(2);
  const typecheck = argv.includes('--typecheck');
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  if (positional.length !== 1) {
    process.stderr.write('Usage: node scripts/validate-cli.mjs <cli-dir> [--typecheck]\n');
    process.exit(2);
  }

  const cliDir = resolve(positional[0]);
  const srcRoot = join(cliDir, 'src');

  let marker;
  try {
    marker = JSON.parse(await readFile(join(cliDir, '.skill2cli.json'), 'utf8'));
    record(true, 'marker .skill2cli.json parses');
  } catch (err) {
    record(false, 'marker .skill2cli.json parses', err instanceof Error ? err.message : String(err));
    finish();
    return;
  }

  const pipelines = Array.isArray(marker.pipelines)
    ? marker.pipelines
    : typeof marker.pipelineId === 'string'
      ? [{ pipelineId: marker.pipelineId, stageIds: marker.stageIds ?? [], mapping: 'MAPPING.md' }]
      : [];
  record(
    pipelines.length > 0 && pipelines.every((entry) => typeof entry.pipelineId === 'string' && entry.pipelineId.length > 0),
    'marker lists at least one pipeline',
    pipelines.map((entry) => entry.pipelineId).join(', '),
  );
  const pipelineId = pipelines[0]?.pipelineId ?? '';
  record(marker.schemaVersion === 2, 'marker schemaVersion is 2 (multi-pipeline)', String(marker.schemaVersion));

  const missing = [];
  for (const file of REQUIRED_FILES) {
    if (!(await exists(join(cliDir, file)))) missing.push(file);
  }
  for (const entry of pipelines) {
    const id = entry.pipelineId;
    if (!(await exists(join(cliDir, 'config', `${id}.json`)))) missing.push(`config/${id}.json`);
    for (const file of ['config.ts', 'deps.ts', 'stages.ts', 'index.ts']) {
      if (!(await exists(join(srcRoot, 'pipeline', id, file)))) missing.push(`src/pipeline/${id}/${file}`);
    }
    if (typeof entry.mapping === 'string' && !(await exists(join(cliDir, entry.mapping)))) missing.push(entry.mapping);
  }
  record(missing.length === 0, 'required files exist', missing.length === 0 ? undefined : missing.join(', '));

  const files = await listFiles(cliDir);
  const textFiles = files.filter((file) => TEXT_EXTENSIONS.has(extname(file)));

  const leftover = [];
  for (const file of textFiles) {
    const source = await readFile(file, 'utf8');
    for (const match of source.matchAll(new RegExp(PLACEHOLDER_TOKEN, 'g'))) {
      leftover.push(`${relative(cliDir, file)}: ${match[0]}`);
    }
  }
  record(leftover.length === 0, 'no scaffold placeholders left', leftover.slice(0, 5).join(', '));

  for (const entry of pipelines) {
    const file = `config/${entry.pipelineId}.json`;
    try {
      JSON.parse(await readFile(join(cliDir, file), 'utf8'));
      record(true, `${file} is valid JSON`);
    } catch (err) {
      record(false, `${file} is valid JSON`, err instanceof Error ? err.message : String(err));
    }
  }

  for (const file of ['package.json', 'tsconfig.json']) {
    try {
      JSON.parse(await readFile(join(cliDir, file), 'utf8'));
      record(true, `${file} is valid JSON`);
    } catch (err) {
      record(false, `${file} is valid JSON`, err instanceof Error ? err.message : String(err));
    }
  }

  try {
    const pkg = JSON.parse(await readFile(join(cliDir, 'package.json'), 'utf8'));
    record(pkg.name === pipelineId, 'package name matches the first pipeline id', `name=${String(pkg.name)}`);
    record(typeof pkg.scripts?.run === 'string', 'package.json has a run script');
    record(typeof pkg.scripts?.login === 'string', 'package.json has a login script');
    record(
      typeof pkg.dependencies?.['@earendil-works/pi-ai'] === 'string',
      'package.json depends on @earendil-works/pi-ai',
      String(pkg.dependencies?.['@earendil-works/pi-ai'] ?? 'missing'),
    );
  } catch {
    record(false, 'package name matches the first pipeline id', 'package.json unreadable');
  }

  for (const entry of pipelines) {
    const file = `config/${entry.pipelineId}.json`;
    try {
      const config = JSON.parse(await readFile(join(cliDir, file), 'utf8'));
      const llm = config.llm;
      const llmKeys = ['mode', 'provider', 'model', 'maxTokens', 'timeoutMs', 'baseUrlEnv', 'apiKeyEnv', 'authFile'];
      const missingLlm = llm === null || typeof llm !== 'object' ? llmKeys : llmKeys.filter((key) => !(key in llm));
      record(missingLlm.length === 0, `${file}: llm has the generated keys`, missingLlm.join(', '));
      const mode = llm?.mode;
      record(['unset', 'custom', 'pi', 'off'].includes(mode), `${file}: llm.mode is a known value`, String(mode));
      if (mode === 'unset') {
        warn(`${file}: llm.mode is unset — ask the user (own endpoint, pi login with browser sign-in, or off) before shipping`);
      }
    } catch (err) {
      record(false, `${file}: llm has the generated keys`, err instanceof Error ? err.message : String(err));
    }
  }

  const tsFiles = (await listFiles(srcRoot)).filter((file) => file.endsWith('.ts'));
  record(tsFiles.length > 0, 'src contains TypeScript files', `${tsFiles.length} files`);

  const unresolved = [];
  const layerViolations = [];
  const spawnViolations = [];
  const aiViolations = [];
  for (const file of tsFiles) {
    const source = await readFile(file, 'utf8');
    const fromLayer = layerOf(file, srcRoot);
    if (fromLayer === 'pipeline' && !file.endsWith(`${sep}deps.ts`) && source.includes('node:child_process')) {
      spawnViolations.push(relative(cliDir, file));
    }
    if (!file.includes(`${sep}lib${sep}llm${sep}`) && importSpecifiers(source).some(isPiAiSpecifier)) {
      aiViolations.push(relative(cliDir, file));
    }
    for (const specifier of importSpecifiers(source)) {
      if (!specifier.startsWith('.')) continue;
      const target = resolve(dirname(file), specifier);
      const candidate = specifier.endsWith('.js') ? target.replace(/\.js$/, '.ts') : `${target}.ts`;
      if (!(await exists(candidate))) {
        unresolved.push(`${relative(cliDir, file)} -> ${specifier}`);
        continue;
      }
      const toLayer = layerOf(candidate, srcRoot);
      if (fromLayer !== null && toLayer !== null && (RANK[toLayer] ?? 4) > (RANK[fromLayer] ?? 4)) {
        layerViolations.push(`${relative(cliDir, file)} (${fromLayer}) -> ${specifier} (${toLayer})`);
      }
    }
  }
  record(unresolved.length === 0, 'relative imports resolve', unresolved.slice(0, 5).join(', '));
  record(layerViolations.length === 0, 'imports only go downward (lib <- pipeline <- cli)', layerViolations.slice(0, 5).join(', '));
  record(spawnViolations.length === 0, 'no child_process in stage files', spawnViolations.join(', '));
  record(aiViolations.length === 0, 'pi-ai imported only from src/lib/llm', aiViolations.join(', '));

  const registrySource = (await exists(join(srcRoot, 'pipeline', 'index.ts')))
    ? await readFile(join(srcRoot, 'pipeline', 'index.ts'), 'utf8')
    : '';
  let notImplementedTotal = 0;
  for (const entry of pipelines) {
    const id = entry.pipelineId;
    const stagesPath = join(srcRoot, 'pipeline', id, 'stages.ts');
    let stageIds = [];
    if (await exists(stagesPath)) {
      const source = await readFile(stagesPath, 'utf8');
      const start = source.indexOf('pipelineStages');
      const slice = start === -1 ? source : source.slice(start);
      stageIds = [...slice.matchAll(/id:\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
      notImplementedTotal += (source.match(/STAGE_NOT_IMPLEMENTED/g) ?? []).length;
      record(stageIds.length > 0, `${id}: stages.ts declares stages`, stageIds.join(', '));
    } else {
      record(false, `${id}: stages.ts exists`);
    }

    record(
      Array.isArray(entry.stageIds) && entry.stageIds.join(',') === stageIds.join(','),
      `${id}: marker stageIds match stages.ts in order`,
      `marker=${(entry.stageIds ?? []).join(',')} file=${stageIds.join(',')}`,
    );
    const badStageIds = stageIds.filter((stageId) => !/^[a-z0-9][a-z0-9-]*$/.test(stageId));
    record(badStageIds.length === 0, `${id}: stage ids are kebab-case`, badStageIds.join(', '));
    record(registrySource.includes(`./${id}/index.js`), `${id}: imported by src/pipeline/index.ts`);
  }

  if (notImplementedTotal > 0) {
    warn(`${notImplementedTotal} stage(s) still throw STAGE_NOT_IMPLEMENTED`);
  } else {
    record(true, 'all stages have implementations');
  }

  if (typecheck) {
    if (!(await exists(join(cliDir, 'node_modules', 'typescript')))) {
      warn('--typecheck skipped: node_modules/typescript is missing (run npm install)');
    } else {
      const run = spawnSync('npx', ['tsc', '--noEmit'], { cwd: cliDir, encoding: 'utf8' });
      record(run.status === 0, 'tsc --noEmit', run.status === 0 ? undefined : (run.stdout || run.stderr || '').trim().slice(0, 1200));
    }
  }

  finish();
}

function finish() {
  process.stdout.write(`${results.join('\n')}\n`);
  if (errorCount === 0) {
    process.stdout.write(`\nPASS ${results.filter((line) => !line.startsWith('warn')).length} checks\n`);
    process.exit(0);
  }
  process.stdout.write(`\nFAIL ${errorCount} of ${results.length} checks\n`);
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`skill2cli: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
