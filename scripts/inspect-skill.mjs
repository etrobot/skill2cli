#!/usr/bin/env node
/**
 * Reads a SKILL.md-based skill directory and emits a deterministic intermediate
 * representation (IR) that scaffold-cli.mjs can turn into a CLI project.
 *
 * Usage:
 *   node scripts/inspect-skill.mjs <skill-dir|SKILL.md> [--out <path>]
 *
 * The IR is JSON on stdout unless --out is given. A human summary goes to
 * stderr. Exit 2 means the input is not a usable skill.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';

const RESOURCE_DIRS = ['scripts', 'references', 'assets', 'examples', 'templates'];
const EXECUTABLE_PREFIX = /^\s*(?:\$\s*)?(?:npm|npx|pnpm|yarn|bun|node|tsx|python3?|uv|pip3?|bash|sh|zsh|git|make|cargo|go|deno|ruby|php|java|dotnet)\b/;
const WORKFLOW_TITLE = /(workflow|procedure|process|steps?|pipeline|phase|usage|how (it works|to)|instructions?|工作流|流程|步骤|用法|操作)/i;
const VERB_SECTION = /^(create|install|update|validate|run|build|generate|convert|execute|process|setup|set up|deploy|publish|analy[sz]e|review|report|export|import|sync|fetch|collect|score|write|read|parse|plan|scaffold|verify|test|clean|init|login|search|draft|extract|transform|convert|migrate|audit|summarize|translate)\b/i;
const NON_STAGE_TITLE = /(overview|description|introduction|purpose|summary|notes?|rules?|reference|references|examples?|limitations?|anti-pattern|tips?|faq|testing|troubleshoot|output|overview|background|概述|说明|示例|注意|参考|限制|输出|背景)/i;
const SETUP_STEP = /^(install|installing|setup|set up|configure|configuration|prerequisite|requirements|before you|environment|环境|安装|配置|准备)/i;
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'and', 'for', 'in', 'on', 'with', 'by', 'if', 'then', 'from', 'into', 'your', 'you',
  'it', 'this', 'that', 'is', 'are', 'be', 'as', 'at', 'or', 'all', 'any', 'each', 'so', 'not', 'no', 'up', 'out',
]);
const MAX_STAGES = 10;
const MAX_FLAGS = 12;

function usage() {
  return 'Usage: node scripts/inspect-skill.mjs <skill-dir|SKILL.md> [--out <path>]';
}

function fail(message, code = 2) {
  process.stderr.write(`skill2cli: ${message}\n`);
  process.exit(code);
}

function parseArgv(argv) {
  const options = { target: null, out: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--out') {
      options.out = argv[index + 1] ?? null;
      if (options.out === null) fail('--out requires a path');
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    } else if (arg.startsWith('--')) {
      fail(`unknown flag ${arg}\n${usage()}`);
    } else if (options.target === null) {
      options.target = arg;
    } else {
      fail(`unexpected argument ${arg}\n${usage()}`);
    }
  }
  if (options.target === null) fail(usage());
  return options;
}

function stripQuotes(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseSimpleYaml(raw) {
  const result = {};
  const lines = raw.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const match = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rest] = match;
    let value = rest.trim();
    if (value === '|' || value === '>' || value === '|-' || value === '>-' || value === '') {
      const collected = [];
      while (index + 1 < lines.length && (lines[index + 1].trim() === '' || /^\s+/.test(lines[index + 1]))) {
        index += 1;
        collected.push(lines[index].trim());
      }
      value = collected.join(' ').trim();
    }
    result[key] = stripQuotes(value);
  }
  return result;
}

function splitFrontmatter(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(normalized);
  if (!match) return { frontmatter: {}, body: normalized, bodyStartLine: 1 };
  return {
    frontmatter: parseSimpleYaml(match[1]),
    body: normalized.slice(match[0].length),
    bodyStartLine: match[0].split('\n').length,
  };
}

function cleanInline(value) {
  return value
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugifyTitle(title, index) {
  const words = cleanInline(title)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((word) => word !== '' && !STOP_WORDS.has(word));
  const slug = words.slice(0, 6).join('-').slice(0, 48).replace(/^-+|-+$/g, '');
  return slug === '' ? `step-${index + 1}` : slug;
}

function normalizeName(raw, fallback) {
  const base = (raw ?? '').toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  const candidate = base === '' ? fallback : base;
  return candidate.slice(0, 50).replace(/-+$/g, '');
}

function parseBody(body, bodyStartLine) {
  const lines = body.split('\n');
  const headings = [];
  const steps = [];
  const blocks = [];
  const resources = new Set();
  let currentHeading = 'root';
  let fence = null;

  lines.forEach((line, offset) => {
    const lineNo = bodyStartLine + offset;
    const fenceMatch = /^\s*(```+|~~~+)\s*([\w+-]*)/.exec(line);
    if (fenceMatch) {
      if (fence === null) {
        fence = { lang: fenceMatch[2] ?? '', lines: [], startLine: lineNo };
      } else {
        blocks.push({ lang: fence.lang, lines: fence.lines, startLine: fence.startLine });
        fence = null;
      }
      return;
    }
    if (fence !== null) {
      fence.lines.push(line);
      return;
    }

    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      currentHeading = cleanInline(headingMatch[2]);
      headings.push({ level: headingMatch[1].length, title: currentHeading, line: lineNo });
      return;
    }

    const orderedMatch = /^\s*(\d+)[.)]\s+(.+)$/.exec(line);
    if (orderedMatch) {
      steps.push({
        order: Number(orderedMatch[1]),
        title: cleanInline(orderedMatch[2]),
        section: currentHeading,
        line: lineNo,
        kind: 'ordered',
      });
      return;
    }

    const bulletMatch = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (bulletMatch) {
      steps.push({ order: 0, title: cleanInline(bulletMatch[1]), section: currentHeading, line: lineNo, kind: 'bullet' });
      return;
    }

    for (const match of line.matchAll(/(?:^|[\s(`'"[：:])((?:scripts|references|assets|examples|templates)\/[A-Za-z0-9._/-]+)/g)) {
      resources.add(match[1].replace(/[).,;:]+$/, ''));
    }
  });

  if (fence !== null) blocks.push({ lang: fence.lang, lines: fence.lines, startLine: fence.startLine });

  return { headings, steps, blocks, resources: [...resources].sort() };
}

function collectCommands(blocks) {
  const commands = new Set();
  for (const block of blocks) {
    for (const line of block.lines) {
      if (!EXECUTABLE_PREFIX.test(line)) continue;
      const command = line.trim().replace(/^\$\s*/, '');
      if (command !== '') commands.add(command);
    }
  }
  return [...commands].slice(0, 40);
}

function guessFlagType(name, hint) {
  const lowerName = name.toLowerCase();
  const lowerHint = (hint ?? '').toLowerCase();
  if (/^(no|non)[-_]/.test(lowerName) || /^(force|dry|verbose|quiet|debug|json|all|yes|headed|interactive)$/.test(lowerName)) {
    return 'boolean';
  }
  if (/^(true|false)$/.test(lowerHint)) return 'boolean';
  if (/(count|size|limit|max|min|number|port|seconds|timeout|retries|chars|tokens|pages|depth|n)$/.test(lowerHint)) {
    return 'number';
  }
  if (/(...|,…|\.\.\.)$/.test(lowerHint) || /s$/.test(lowerName)) return 'array';
  return 'string';
}

function collectFlags(body, blocks) {
  const flags = new Map();
  const pattern = /--([a-z][a-z0-9-]*)(?:\s+<?([a-z][a-z0-9_-]{0,20})>?)?/g;
  const texts = [body, ...blocks.map((block) => block.lines.join('\n'))];
  for (const text of texts) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1];
      if (['help', 'version', 'config', 'set'].includes(name)) continue;
      const hint = match[2] && !/^(and|or|the|to|in|on|for|with|from|if|is|are)$/.test(match[2]) ? match[2] : null;
      const existing = flags.get(name);
      const type = guessFlagType(name, hint);
      if (existing === undefined) flags.set(name, { name, hint, type });
      else if (existing.type === 'string' && type !== 'string') existing.type = type;
    }
  }
  return [...flags.values()].slice(0, MAX_FLAGS);
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function listResourceFiles(skillDir) {
  const found = [];
  for (const dir of RESOURCE_DIRS) {
    const full = join(skillDir, dir);
    if (!(await pathExists(full))) continue;
    const walk = async (current) => {
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        const abs = join(current, entry.name);
        if (entry.isDirectory()) await walk(abs);
        else if (entry.isFile()) found.push({ kind: dir, path: abs.slice(skillDir.length + 1), name: entry.name });
      }
    };
    await walk(full);
  }
  return found.sort((left, right) => left.path.localeCompare(right.path));
}

function buildStageList(steps, headings, resourceFiles, warnings) {
  const workflowSections = new Set(headings.filter((heading) => WORKFLOW_TITLE.test(heading.title)).map((heading) => heading.title));
  const verbSections = new Set(headings.filter((heading) => VERB_SECTION.test(heading.title)).map((heading) => heading.title));
  const setupNotes = [];

  const ordered = steps.filter((step) => step.kind === 'ordered');
  const candidatesIn = (predicate) => ordered.filter((step) => predicate(step.section));

  let candidates = candidatesIn((section) => workflowSections.has(section));
  if (candidates.length === 0) candidates = candidatesIn((section) => verbSections.has(section));
  if (candidates.length === 0) candidates = candidatesIn((section) => !NON_STAGE_TITLE.test(section));
  if (candidates.length === 0) candidates = ordered;
  if (candidates.length === 0) {
    candidates = steps.filter((step) => step.kind === 'bullet' && (workflowSections.has(step.section) || verbSections.has(step.section)));
  }

  const kept = [];
  for (const step of candidates) {
    if (SETUP_STEP.test(step.title)) {
      setupNotes.push(step);
      continue;
    }
    kept.push(step);
  }

  if (kept.length === 0) {
    const scripts = resourceFiles.filter((file) => file.kind === 'scripts');
    if (scripts.length === 0) {
      warnings.push('No ordered workflow steps and no scripts/ entries found; stages were derived from section headings.');
      const headingCandidates = headings.filter((heading) => heading.level === 2 && !NON_STAGE_TITLE.test(heading.title));
      headingCandidates.forEach((heading) => {
        kept.push({ order: 0, title: heading.title, section: heading.title, line: heading.line, kind: 'heading' });
      });
    } else {
      warnings.push('No ordered workflow steps found; one stage per scripts/ entry was suggested.');
      scripts.forEach((script) => {
        kept.push({ order: 0, title: `Run ${script.name}`, section: 'scripts', line: null, kind: 'script', path: script.path });
      });
    }
  }

  if (kept.length > MAX_STAGES) {
    warnings.push(`Found ${kept.length} candidate steps; keeping the first ${MAX_STAGES}. Merge the rest manually.`);
    kept.length = MAX_STAGES;
  }

  const used = new Set(['preflight']);
  const stages = [
    {
      id: 'preflight',
      title: 'Preflight',
      description: 'Validates config placeholders and records resolved inputs. No side effects.',
      sourceSection: null,
      sourceLine: null,
    },
  ];
  kept.forEach((step, index) => {
    let id = slugifyTitle(step.title, index);
    let suffix = 2;
    while (used.has(id)) {
      id = `${slugifyTitle(step.title, index)}-${suffix}`;
      suffix += 1;
    }
    used.add(id);
    stages.push({
      id,
      title: step.title,
      description: step.title.slice(0, 120),
      sourceSection: step.section,
      sourceLine: step.line,
      ...(step.path ? { resource: step.path } : {}),
    });
  });

  return { stages, setupNotes };
}

async function main() {
  const options = parseArgv(process.argv.slice(2));
  const target = resolve(options.target);
  const targetStat = await stat(target).catch(() => null);
  if (targetStat === null) fail(`path not found: ${target}`);

  const skillDir = targetStat.isDirectory() ? target : dirname(target);
  const skillFile = targetStat.isDirectory() ? join(skillDir, 'SKILL.md') : target;
  if (basename(skillFile) !== 'SKILL.md') fail(`expected a SKILL.md file, got ${skillFile}`);
  if (!(await pathExists(skillFile))) fail(`SKILL.md not found in ${skillDir}`);

  const raw = await readFile(skillFile, 'utf8');
  const { frontmatter, body, bodyStartLine } = splitFrontmatter(raw);
  const { headings, steps, blocks, resources } = parseBody(body, bodyStartLine);
  const commands = collectCommands(blocks);
  const flags = collectFlags(body, blocks);
  const resourceFiles = await listResourceFiles(skillDir);

  const warnings = [];
  if (typeof frontmatter.name !== 'string' || frontmatter.name.trim() === '') {
    warnings.push('SKILL.md frontmatter has no name; the directory name is used as pipeline id.');
  }
  if (typeof frontmatter.description !== 'string' || frontmatter.description.trim() === '') {
    warnings.push('SKILL.md frontmatter has no description; generated CLI descriptions will be generic.');
  }
  for (const resource of resources) {
    if (!(await pathExists(join(skillDir, resource)))) warnings.push(`Referenced resource does not exist: ${resource}`);
  }

  const { stages, setupNotes } = buildStageList(steps, headings, resourceFiles, warnings);
  const skillName = (frontmatter.name ?? basename(skillDir)).toString().trim();
  const pipelineId = normalizeName(skillName, normalizeName(basename(skillDir), 'generated-cli'));

  const inputs = flags.length > 0 ? flags : [{ name: 'input', hint: null, type: 'string' }];
  if (flags.length === 0) {
    warnings.push('No --flag references found; generated config has a single "input" string. Rename it to the skill\'s real input.');
  }

  const referenced = new Set(resources);
  const ir = {
    schemaVersion: 1,
    generator: { name: 'skill2cli', script: 'inspect-skill.mjs', generatedAt: new Date().toISOString() },
    source: {
      dir: skillDir,
      skillFile,
      sha256: createHash('sha256').update(raw).digest('hex'),
      bytes: Buffer.byteLength(raw, 'utf8'),
    },
    skill: {
      name: skillName,
      description: (frontmatter.description ?? '').toString().replace(/\s+/g, ' ').trim(),
      frontmatter,
    },
    pipelineId,
    sections: headings
      .filter((heading) => heading.level <= 3)
      .map((heading) => ({ id: normalizeName(heading.title, `section-${heading.line}`), title: heading.title, level: heading.level, line: heading.line })),
    steps,
    setupNotes,
    resources: resourceFiles.map((file) => ({
      path: file.path,
      kind: file.kind,
      name: file.name,
      extension: extname(file.name),
      referencedInSkill: referenced.has(file.path),
    })),
    commands,
    flags,
    suggestedInputs: inputs,
    suggestedStages: stages,
    warnings,
  };

  const json = `${JSON.stringify(ir, null, 2)}\n`;
  if (options.out === null) {
    process.stdout.write(json);
  } else {
    const outPath = resolve(options.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, json, 'utf8');
    process.stderr.write(`skill2cli: wrote ${outPath}\n`);
  }

  process.stderr.write(
    [
      `skill2cli: ${ir.pipelineId} (${skillName})`,
      `  sections: ${ir.sections.length}`,
      `  steps: ${steps.length}`,
      `  stages: ${stages.map((stage) => stage.id).join(' -> ')}`,
      `  inputs: ${inputs.map((input) => input.name).join(', ')}`,
      `  resources: ${ir.resources.length}`,
      ir.warnings.length > 0 ? `  warnings: ${ir.warnings.length} (see ir.warnings)` : '',
    ]
      .filter((line) => line !== '')
      .join('\n') + '\n',
  );
}

main().catch((err) => {
  fail(err instanceof Error ? (err.stack ?? err.message) : String(err), 1);
});
