#!/usr/bin/env node
/**
 * Finds skill2cli-generated CLIs so a new skill can be added to an existing
 * project instead of scaffolding another one.
 *
 * Usage:
 *   node scripts/find-cli.mjs [root] [--json]
 *
 * Prints one entry per CLI found (a directory containing .skill2cli.json).
 * Exit 0 even when nothing is found.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'data', '.tmp', 'coverage', '.venv', 'vendor']);
const MAX_DEPTH = 6;

function usage() {
  return 'Usage: node scripts/find-cli.mjs [root] [--json]';
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readPipelines(markerPath) {
  const marker = JSON.parse(await readFile(markerPath, 'utf8'));
  const pipelines = Array.isArray(marker.pipelines)
    ? marker.pipelines
    : marker.pipelineId === undefined
      ? []
      : [{ pipelineId: marker.pipelineId, stageIds: marker.stageIds ?? [], mapping: 'MAPPING.md' }];
  return pipelines.map((entry) => ({
    pipelineId: entry.pipelineId,
    stages: Array.isArray(entry.stageIds) ? entry.stageIds.length : 0,
    mapping: entry.mapping ?? 'MAPPING.md',
  }));
}

async function scan(dir, root, depth, found) {
  if (depth > MAX_DEPTH) return;
  const markerPath = join(dir, '.skill2cli.json');
  if (await pathExists(markerPath)) {
    try {
      found.push({
        dir: relative(root, dir) === '' ? '.' : relative(root, dir),
        path: dir,
        pipelines: await readPipelines(markerPath),
        installed: await pathExists(join(dir, 'node_modules')),
      });
    } catch {
      found.push({ dir: relative(root, dir) || '.', path: dir, pipelines: [], error: 'unreadable .skill2cli.json' });
    }
    // A CLI is a leaf: do not look for nested CLIs inside it.
    return;
  }

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    await scan(join(dir, entry.name), root, depth + 1, found);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const json = argv.includes('--json');
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  if (positional.length > 1) {
    process.stderr.write(`${usage()}\n`);
    process.exit(2);
  }
  const root = resolve(positional[0] ?? process.cwd());
  if (!(await pathExists(root))) {
    process.stderr.write(`skill2cli: path not found: ${root}\n`);
    process.exit(2);
  }

  const found = [];
  await scan(root, root, 0, found);
  found.sort((left, right) => left.dir.localeCompare(right.dir));

  if (json) {
    process.stdout.write(`${JSON.stringify({ root, clis: found }, null, 2)}\n`);
    return;
  }

  if (found.length === 0) {
    process.stdout.write(`No skill2cli CLI found under ${root}.\nNext: scaffold one with scaffold-cli.mjs --out <dir>.\n`);
    return;
  }

  process.stdout.write(`Found ${found.length} skill2cli CLI(s) under ${root}:\n`);
  for (const cli of found) {
    const ids = cli.pipelines.map((entry) => entry.pipelineId).join(', ') || '<unknown>';
    process.stdout.write(`  ${cli.dir}  [${ids}]  node_modules=${cli.installed ? 'yes' : 'no'}\n`);
    for (const entry of cli.pipelines) {
      process.stdout.write(`    - ${entry.pipelineId}: ${entry.stages} stages, mapping ${entry.mapping}\n`);
    }
  }
  process.stdout.write(
    `\nAsk the user whether to add the new skill as another pipeline to one of these, or to create a new CLI.\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`skill2cli: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
