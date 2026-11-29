import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { describe, it } from 'node:test';

const projectRoot = process.cwd();
const srcRoot = join(projectRoot, 'src');

async function listTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listTsFiles(full)));
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(full);
  }
  return files.sort();
}

const RANK: Record<string, number> = { lib: 0, module: 1, pipeline: 2, cli: 3 };

function layerOf(file: string): string {
  const rel = relative(srcRoot, file);
  const first = rel.split(sep)[0] ?? '';
  return first.endsWith('.ts') ? 'cli' : first;
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
    if (match[1]) specifiers.push(match[1]);
  }
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    if (match[1]) specifiers.push(match[1]);
  }
  return specifiers;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

describe('architecture', () => {
  it('only imports downward: lib <- module <- pipeline <- cli', async () => {
    const files = await listTsFiles(srcRoot);
    assert.ok(files.length > 0, 'src must contain TypeScript files');
    const violations: string[] = [];

    for (const file of files) {
      const source = await readFile(file, 'utf8');
      const fromRank = RANK[layerOf(file)] ?? 4;
      for (const specifier of importSpecifiers(source)) {
        if (!specifier.startsWith('.')) continue;
        const target = resolve(dirname(file), specifier);
        if (!isInside(projectRoot, target)) {
          violations.push(`${relative(projectRoot, file)} imports outside the project: ${specifier}`);
          continue;
        }
        if (!isInside(srcRoot, target)) continue;
        const toRank = RANK[layerOf(target.replace(/\.js$/, '.ts'))] ?? 4;
        if (toRank > fromRank) {
          violations.push(`${relative(projectRoot, file)} (${layerOf(file)}) imports ${specifier} (${layerOf(target)})`);
        }
      }
    }

    assert.deepEqual(violations, []);
  });

  it('keeps child processes behind the dependency layer', async () => {
    const pipelineFiles = (await listTsFiles(join(srcRoot, 'pipeline'))).filter(
      (file) => !file.includes(`${sep}core${sep}`) && !file.endsWith(`${sep}deps.ts`),
    );
    const violations: string[] = [];
    for (const file of pipelineFiles) {
      const source = await readFile(file, 'utf8');
      if (source.includes('node:child_process')) {
        violations.push(relative(projectRoot, file));
      }
    }
    assert.deepEqual(violations, [], 'stage files must call ctx.deps.exec instead of spawning processes');
  });

  it('keeps the AI provider SDK inside lib/llm', async () => {
    const files = await listTsFiles(srcRoot);
    const violations: string[] = [];
    for (const file of files) {
      if (file.includes(`${sep}lib${sep}llm${sep}`)) continue;
      const source = await readFile(file, 'utf8');
      const importsPiAi = importSpecifiers(source).some(
        (specifier) => specifier === '@earendil-works/pi-ai' || specifier.startsWith('@earendil-works/pi-ai/'),
      );
      if (importsPiAi) violations.push(relative(projectRoot, file));
    }
    assert.deepEqual(violations, [], 'import pi-ai only from src/lib/llm so the AI backend stays replaceable');
  });

  it('leaves no scaffold placeholders in src', async () => {
    const files = await listTsFiles(srcRoot);
    const violations: string[] = [];
    for (const file of files) {
      const source = await readFile(file, 'utf8');
      for (const match of source.matchAll(/__[A-Z][A-Z0-9_]*__/g)) {
        violations.push(`${relative(projectRoot, file)}: ${match[0]}`);
      }
    }
    assert.deepEqual(violations, []);
  });
});
