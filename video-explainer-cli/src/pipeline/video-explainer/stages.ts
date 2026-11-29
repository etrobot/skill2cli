import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PipelineError } from '../../lib/errors.js';
import type { StageDefinition } from '../core/types.js';
import type { PipelineConfig } from './config.js';
import type { PipelineDeps } from './deps.js';

export interface PipelineState {
  /** ISO timestamp written by preflight. */
  startedAt?: string;
  /** Artifact paths recorded by stages. */
  outputs?: string[];
  /** Absolute project folder the skill scripts operate on. */
  projectDir?: string;
  /** Absolute path of the generated script.md. */
  scriptPath?: string;
  sceneCount?: number;
  wordCount?: number;
  /** work/transcript.md contents, used to place graphics cues on spoken words. */
  transcript?: string;
  /** Absolute path of graphics/world.html. */
  graphicsPath?: string;
  previewContact?: string;
  qaPassed?: boolean;
  finalVideo?: string;
  [key: string]: unknown;
}

type Stage = StageDefinition<PipelineConfig, PipelineDeps, PipelineState>;

const PLACEHOLDER_VALUE = 'CHANGE_ME';
const ASPECTS: Record<string, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
};
const MODES = ['motion', 'illustrated', '3d'];
const AUDIENCES = ['general', 'eli5', 'technical'];
const CAPTIONS = ['auto', 'on', 'off'];
const STYLES = ['default', 'paper', 'blueprint'];

function findPlaceholders(inputs: Record<string, unknown>): string[] {
  const found: string[] = [];
  for (const [key, value] of Object.entries(inputs)) {
    const values = Array.isArray(value) ? value : [value];
    if (values.some((item) => typeof item === 'string' && item.includes(PLACEHOLDER_VALUE))) found.push(key);
  }
  return found;
}

function tail(text: string, limit = 3000): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : trimmed.slice(trimmed.length - limit);
}

function fail(code: string, message: string, context: Record<string, unknown> = {}): never {
  throw new PipelineError(code, message, context);
}

function validateInputs(inputs: PipelineConfig['inputs']): void {
  const problems: string[] = [];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(inputs.slug)) {
    problems.push('slug must be lowercase letters, digits and dashes');
  }
  if (!MODES.includes(inputs.mode)) problems.push(`mode must be one of ${MODES.join(', ')}`);
  if (!AUDIENCES.includes(inputs.audience)) problems.push(`audience must be one of ${AUDIENCES.join(', ')}`);
  if (!(inputs.aspect in ASPECTS)) problems.push(`aspect must be one of ${Object.keys(ASPECTS).join(', ')}`);
  if (!CAPTIONS.includes(inputs.captions)) problems.push(`captions must be one of ${CAPTIONS.join(', ')}`);
  if (!STYLES.includes(inputs.style)) problems.push(`style must be one of ${STYLES.join(', ')}`);
  if (inputs.durationSeconds < 15 || inputs.durationSeconds > 120) {
    problems.push('durationSeconds must be between 15 and 120');
  }
  if (inputs.voice.trim() === '') problems.push('voice must be "none", a voice id, or an audio path');
  if (problems.length > 0) fail('INPUT_INVALID', 'Invalid inputs: ' + problems.join('; '), { problems });
}

function requireProjectDir(state: PipelineState): string {
  if (typeof state.projectDir !== 'string' || state.projectDir === '') {
    fail('PROJECT_MISSING', 'The prepare-project stage did not record a project directory.', { stage: 'prepare-project' });
  }
  return state.projectDir;
}

function skillFile(ctx: { deps: PipelineDeps; config: PipelineConfig }, relative: string): string {
  if (ctx.deps.skillRoot === null) {
    fail('SKILL_DIR_UNREADABLE', 'config.source.skillDir is null; the vendored skill files are unavailable.', {});
  }
  return join(ctx.deps.skillRoot, relative);
}

function extractBetween(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  if (from === -1) return '';
  const rest = text.slice(from + start.length);
  const to = rest.indexOf(end);
  return to === -1 ? rest : rest.slice(0, to);
}

function stripFences(text: string): string {
  const fenced = /^\s*```[a-zA-Z0-9]*\n([\s\S]*?)\n```\s*$/.exec(text.trim());
  return (fenced?.[1] ?? text).trim();
}

function readSettings(markdown: string): Map<string, string> {
  const settings = new Map<string, string>();
  for (const raw of markdown.split('\n')) {
    const match = /^([A-Za-z][A-Za-z ]*):\s*(.+)$/.exec(raw.trim());
    const key = match?.[1];
    const value = match?.[2];
    if (key !== undefined && value !== undefined && !raw.trim().startsWith('-')) {
      settings.set(key.trim().toLowerCase(), value.trim());
    }
  }
  return settings;
}

interface SceneRow {
  id: string;
  start: string;
  end: string;
  visual: string;
}

function parseScenes(markdown: string): SceneRow[] {
  const section = extractBetween(markdown, '## Scenes', '\n## ');
  const rows: SceneRow[] = [];
  for (const raw of section.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('|')) continue;
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
    if (cells.length < 4) continue;
    const [id = '', start = '', end = '', visual = ''] = cells;
    if (id.toLowerCase() === 'id' || cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
    rows.push({ id, start, end, visual });
  }
  return rows;
}

interface NarrationLine {
  id: string;
  text: string;
}

function parseNarration(markdown: string): NarrationLine[] {
  const section = extractBetween(markdown, '## Narration', '\n## ');
  const lines: NarrationLine[] = [];
  for (const raw of section.split('\n')) {
    const match = /^-\s*(s\d+)\s*:\s*(.+)$/.exec(raw.trim());
    const id = match?.[1];
    const text = match?.[2];
    if (id !== undefined && text !== undefined) lines.push({ id, text: text.trim() });
  }
  return lines;
}

function countWords(lines: NarrationLine[]): number {
  return lines.reduce((total, line) => total + line.text.split(/\s+/).filter(Boolean).length, 0);
}

function sceneRange(durationSeconds: number): { min: number; max: number } {
  return durationSeconds <= 75 ? { min: 5, max: 8 } : { min: 8, max: 12 };
}

function wordRange(durationSeconds: number, voiced: boolean): { min: number; max: number } {
  return voiced
    ? { min: Math.floor(durationSeconds * 2.0), max: Math.ceil(durationSeconds * 3.0) }
    : { min: Math.floor(durationSeconds * 1.5), max: Math.ceil(durationSeconds * 2.5) };
}

async function runSkill(
  ctx: { deps: PipelineDeps; stageId: string },
  script: string,
  args: readonly string[],
): Promise<string> {
  const result = await ctx.deps.runSkillScript(script, args);
  if (result.exitCode !== 0) {
    fail('SKILL_SCRIPT_FAILED', `${script} exited with code ${result.exitCode}.`, {
      stage: ctx.stageId,
      script,
      exitCode: result.exitCode,
      stdout: tail(result.stdout),
      stderr: tail(result.stderr),
    });
  }
  return result.stdout;
}

interface QaOutcome {
  passed: number;
  total: number;
  failures: string[];
  report: string;
}

async function readQaReport(ctx: { deps: PipelineDeps }, projectDir: string): Promise<QaOutcome> {
  const reportPath = join(projectDir, 'work', 'qa', 'report.md');
  if (!(await ctx.deps.exists(reportPath))) {
    fail('QA_REPORT_MISSING', 'qa.py did not write work/qa/report.md.', { reportPath });
  }
  const report = await ctx.deps.readText(reportPath);
  const summary = /\((\d+)\/(\d+) checks\)/.exec(report);
  if (summary === null) {
    fail('QA_REPORT_MISSING', 'work/qa/report.md has no "(N/10 checks)" summary line.', { reportPath });
  }
  const failures = report
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- [ ]'));
  return { passed: Number(summary[1]), total: Number(summary[2]), failures, report };
}

async function newestVideo(ctx: { deps: PipelineDeps }, projectDir: string): Promise<string> {
  const renders = join(projectDir, 'renders');
  if (!(await ctx.deps.exists(renders))) fail('OUTPUT_MISSING', 'renders/ does not exist after render.py.', { renders });
  const videos = (await ctx.deps.listDir(renders)).filter((name) => name.endsWith('.mp4'));
  if (videos.length === 0) fail('OUTPUT_MISSING', 'render.py wrote no .mp4 into renders/.', { renders });
  const withTimes = await Promise.all(
    videos.map(async (name) => ({ name, path: join(renders, name), mtime: await ctx.deps.fileMtimeMs(join(renders, name)) })),
  );
  withTimes.sort((a, b) => b.mtime - a.mtime);
  const newest = withTimes[0];
  if (newest === undefined) fail('OUTPUT_MISSING', 'render.py wrote no .mp4 into renders/.', { renders });
  return newest.path;
}

async function probeDuration(ctx: { deps: PipelineDeps }, video: string): Promise<number | null> {
  const result = await ctx.deps.exec('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    video,
  ]);
  if (result.exitCode !== 0) return null;
  const value = Number.parseFloat(result.stdout.trim());
  return Number.isFinite(value) ? value : null;
}

async function checkTool(ctx: { deps: PipelineDeps }, command: string, args: readonly string[]): Promise<string> {
  try {
    const result = await ctx.deps.exec(command, args);
    if (result.exitCode !== 0) {
      fail('TOOL_MISSING', `${command} is present but "${command} ${args.join(' ')}" exited ${result.exitCode}.`, {
        command,
        stderr: tail(result.stderr),
      });
    }
    return (result.stdout || result.stderr).trim().split('\n')[0] ?? '';
  } catch (err) {
    if (err instanceof PipelineError) throw err;
    fail('TOOL_MISSING', `${command} is not installed or not on PATH.`, {
      command,
      hint:
        command === 'ffmpeg'
          ? 'brew install ffmpeg'
          : command === 'python3'
            ? 'install Python 3.11+ and create the venv through the vendored setup.sh'
            : 'install Node 22 or newer from https://nodejs.org',
    });
  }
}

/**
 * Stages run in array order. Each stage must be safe to re-run and must write
 * its result as an artifact before returning.
 */
export const pipelineStages: readonly Stage[] = [
  {
    id: 'preflight',
    description: 'Validates config placeholders and records resolved inputs. No side effects.',
    async run(ctx) {
      const placeholders = findPlaceholders(ctx.config.inputs);
      if (placeholders.length > 0) {
        throw new PipelineError(
          'CONFIG_PLACEHOLDER',
          'Replace the CHANGE_ME placeholder for: ' + placeholders.join(', ') + '.',
          { placeholders },
        );
      }
      if (ctx.deps.skillRoot !== null) {
        try {
          await readdir(ctx.deps.skillRoot);
        } catch (err) {
          throw new PipelineError(
            'SKILL_DIR_UNREADABLE',
            'config.source.skillDir is not readable: ' + ctx.deps.skillRoot + '.',
            { skillDir: ctx.deps.skillRoot },
            { cause: err },
          );
        }
      }
      const resolved = await ctx.run.writeArtifact('config.resolved.json', { config: ctx.config });
      ctx.recordOutput(resolved);
      return { startedAt: new Date().toISOString() };
    },
  },
  {
    id: 'prepare-project',
    description: 'Checks ffmpeg, python3 and Node, then creates the project folder with graphics/, media/ and captures/.',
    async run(ctx) {
      validateInputs(ctx.config.inputs);
      const toolVersions = {
        ffmpeg: await checkTool(ctx, 'ffmpeg', ['-version']),
        python: await checkTool(ctx, 'python3', ['--version']),
        node: await checkTool(ctx, 'node', ['--version']),
        npx: await checkTool(ctx, 'npx', ['--version']),
      };
      const nodeMajor = Number.parseInt(/v?(\d+)/.exec(toolVersions.node)?.[1] ?? '0', 10);
      if (nodeMajor < 22) {
        fail('TOOL_MISSING', `Node 22 or newer is required, found ${toolVersions.node}.`, { found: toolVersions.node });
      }
      if (ctx.deps.skillRoot === null || !(await ctx.deps.exists(join(ctx.deps.skillRoot, 'scripts', 'render.py')))) {
        fail('SKILL_DIR_UNREADABLE', 'The vendored video-explainer scripts are missing. Re-install the CLI or run npm run setup.', {
          skillRoot: ctx.deps.skillRoot,
        });
      }

      const projectDir = join(ctx.config.storage.root, 'projects', ctx.config.inputs.slug);
      for (const name of ['graphics', 'media', 'captures']) {
        await ctx.deps.ensureDir(join(projectDir, name));
      }
      const artifact = await ctx.run.writeArtifact('prepare-project.json', { projectDir, toolVersions });
      ctx.recordOutput(artifact);
      ctx.log.info('project:prepared', { stage: ctx.stageId, data: { projectDir, toolVersions } });
      return { projectDir };
    },
  },
  {
    id: 'write-script',
    description: "Writes script.md from the topic using the skill's runtime, audience and hook rules; validates headers, scene rows and spoken-word budget.",
    async run(ctx, state) {
      const projectDir = requireProjectDir(state);
      const inputs = ctx.config.inputs;
      const voiced = inputs.voice.toLowerCase() !== 'none';
      const sceneBudget = sceneRange(inputs.durationSeconds);
      const words = wordRange(inputs.durationSeconds, voiced);
      const skill = await ctx.deps.readText(skillFile(ctx, 'SKILL.md'));
      const reference = await ctx.deps.readText(skillFile(ctx, 'reference.md'));
      const writingRules = extractBetween(skill, '## 2. Research, source media, and write `script.md`', '## 3. Narrate and align');
      const scriptFormat = extractBetween(reference, '## `script.md` format', '## Mode 1:');

      const output = await ctx.deps.llm.complete(
        {
          systemPrompt:
            'You write a single script.md for the video-explainer skill. Return only the file contents, no commentary, no markdown fences.',
          prompt: [
            `Topic: ${inputs.topic}`,
            `Project slug: ${inputs.slug}`,
            `Mode: ${inputs.mode}`,
            `Audience: ${inputs.audience}`,
            `Aspect: ${inputs.aspect}`,
            `Voice: ${inputs.voice}`,
            `Captions: ${inputs.captions}`,
            `Music: synth:cosmic`,
            `Sound effects: on`,
            `Style: ${inputs.style}`,
            `Max duration: ${inputs.durationSeconds}`,
            '',
            'Rules from the skill, verbatim:',
            writingRules.trim(),
            '',
            'script.md format and settings, verbatim from reference.md:',
            scriptFormat.trim(),
            '',
            'Hard requirements for this CLI run:',
            `- Write ${sceneBudget.min} to ${sceneBudget.max} scenes.`,
            `- Spoken narration target: ${words.min} to ${words.max} words total.`,
            '- Every scene row must use `graphic: graphics/world.html`; one continuous composition is generated later.',
            voiced
              ? '- Scene start/end may stay `auto`; narrate.py fills them from the voice track.'
              : '- Voice is none, so scene start/end must be explicit seconds and the total must be within Max duration.',
            '- Keep every narration line starting with `- sNN:`.',
            '- Use `## Caption fixes` and `## Emphasis` only when they are needed.',
            '',
            'Return the complete script.md now.',
          ].join('\n'),
          maxTokens: ctx.config.llm.maxTokens,
        },
        { signal: ctx.signal },
      );

      let markdown = stripFences(output.text);
      const heading = markdown.indexOf('# script.md');
      if (heading > 0) markdown = markdown.slice(heading);

      const settings = readSettings(markdown);
      const expected: Array<[string, string]> = [
        ['mode', inputs.mode],
        ['aspect', inputs.aspect],
        ['audience', inputs.audience],
        ['voice', inputs.voice],
        ['captions', inputs.captions],
        ['style', inputs.style],
      ];
      const problems: string[] = [];
      for (const [key, value] of expected) {
        const actual = settings.get(key);
        if (actual === undefined) problems.push(`missing "${key}:" header`);
        else if (actual.toLowerCase() !== value.toLowerCase()) problems.push(`${key} is "${actual}", expected "${value}"`);
      }
      const narration = parseNarration(markdown);
      const scenes = parseScenes(markdown);
      if (scenes.length < sceneBudget.min || scenes.length > sceneBudget.max) {
        problems.push(`scene count ${scenes.length} outside ${sceneBudget.min}-${sceneBudget.max}`);
      }
      if (narration.length !== scenes.length) {
        problems.push(`${narration.length} narration lines for ${scenes.length} scenes`);
      }
      for (const scene of scenes) {
        if (!scene.visual.toLowerCase().startsWith('graphic: graphics/world.html')) {
          problems.push(`scene ${scene.id} visual is "${scene.visual}", expected "graphic: graphics/world.html"`);
        }
        if (!voiced && (!/^\d+(\.\d+)?$/.test(scene.start) || !/^\d+(\.\d+)?$/.test(scene.end))) {
          problems.push(`scene ${scene.id} needs numeric start/end seconds when voice is none`);
        }
      }
      const wordCount = countWords(narration);
      if (wordCount < words.min || wordCount > words.max) {
        problems.push(`${wordCount} spoken words outside ${words.min}-${words.max}`);
      }
      if (problems.length > 0) {
        const scriptArtifact = await ctx.run.writeArtifact('script.rejected.md', markdown);
        ctx.recordOutput(scriptArtifact);
        fail('SCRIPT_INVALID', 'The model produced script.md that breaks the skill rules: ' + problems.join('; '), {
          problems,
          rejectedScript: scriptArtifact,
        });
      }

      const scriptPath = join(projectDir, 'script.md');
      await ctx.deps.writeText(scriptPath, markdown + '\n');
      const artifact = await ctx.run.writeArtifact('script.md', markdown + '\n');
      const stats = await ctx.run.writeArtifact('script-stats.json', { scriptPath, scenes: scenes.length, words: wordCount });
      ctx.recordOutput(artifact);
      ctx.recordOutput(stats);
      ctx.log.info('script:written', {
        stage: ctx.stageId,
        data: { scriptPath, scenes: scenes.length, words: wordCount, model: output.model },
      });
      return { scriptPath, sceneCount: scenes.length, wordCount };
    },
  },
  {
    id: 'narrate',
    description: 'Runs narrate.py to synthesize voice, align words and sync scene start/end times into script.md.',
    async run(ctx, state) {
      const projectDir = requireProjectDir(state);
      if (!(await ctx.deps.exists(join(projectDir, 'script.md')))) {
        fail('SCRIPT_INVALID', 'script.md is missing; run write-script first.', { projectDir });
      }
      await runSkill(ctx, 'narrate.py', [projectDir]);

      const narration = join(projectDir, 'work', 'narration.wav');
      const transcriptPath = join(projectDir, 'work', 'transcript.md');
      if (!(await ctx.deps.exists(narration))) {
        fail('NARRATE_FAILED', 'narrate.py finished without work/narration.wav.', { narration });
      }
      if (!(await ctx.deps.exists(transcriptPath))) {
        fail('NARRATE_FAILED', 'narrate.py finished without work/transcript.md.', { transcriptPath });
      }
      const transcript = await ctx.deps.readText(transcriptPath);
      const script = await ctx.deps.readText(join(projectDir, 'script.md'));
      const artifact = await ctx.run.writeArtifact('transcript.md', transcript);
      const synced = await ctx.run.writeArtifact('script.synced.md', script);
      ctx.recordOutput(artifact);
      ctx.recordOutput(synced);
      return { transcript };
    },
  },
  {
    id: 'build-graphics',
    description: "Writes graphics/world.html with the selected mode's engine, scene choreography and stage cues.",
    async run(ctx, state) {
      const projectDir = requireProjectDir(state);
      const inputs = ctx.config.inputs;
      const scriptPath = join(projectDir, 'script.md');
      if (!(await ctx.deps.exists(scriptPath))) {
        fail('SCRIPT_INVALID', 'script.md is missing; run write-script first.', { projectDir });
      }
      const script = await ctx.deps.readText(scriptPath);
      const transcript =
        typeof state.transcript === 'string'
          ? state.transcript
          : (await ctx.deps.exists(join(projectDir, 'work', 'transcript.md')))
            ? await ctx.deps.readText(join(projectDir, 'work', 'transcript.md'))
            : '';
      const skill = await ctx.deps.readText(skillFile(ctx, 'SKILL.md'));
      const reference = await ctx.deps.readText(skillFile(ctx, 'reference.md'));
      const graphicsRules = extractBetween(skill, '## 4. Build graphics efficiently', '## 5. Preview, draft, QA, review, and final');
      const dimensions = ASPECTS[inputs.aspect];
      if (dimensions === undefined) {
        fail('INPUT_INVALID', `aspect must be one of ${Object.keys(ASPECTS).join(', ')}.`, { aspect: inputs.aspect });
      }

      const output = await ctx.deps.llm.complete(
        {
          systemPrompt:
            'You write one deterministic HyperFrames composition for the video-explainer skill. Return only graphics/world.html, no commentary, no markdown fences.',
          prompt: [
            `Visual mode: ${inputs.mode}`,
            `Aspect: ${inputs.aspect} (${dimensions.width}x${dimensions.height})`,
            `Duration: the end time of the last scene in script.md`,
            '',
            'Rules from the skill, verbatim:',
            graphicsRules.trim(),
            '',
            'Engine reference, verbatim from reference.md:',
            reference.trim(),
            '',
            'Finalized script.md:',
            script,
            '',
            'Aligned transcript with spoken words:',
            transcript.trim() === '' ? '(unvoiced; use the scene table timings)' : transcript,
            '',
            'Hard requirements for this CLI run:',
            `- Return one complete graphics/world.html fragment that starts with <template and ends with </template>.`,
            `- The composition must use data-width="${dimensions.width}" and data-height="${dimensions.height}".`,
            '- Cover every scene in the script in order with one continuous composition.',
            inputs.mode === 'motion'
              ? '- Use ExplainerStage.create(...) and end the script with stage.finalize().'
              : inputs.mode === 'illustrated'
                ? '- Use IllustratedStage.mount(...) plus StoryBrush and end with .finalize().'
                : '- Use Studio3D.create(...) and end with studio.finalize().',
            '- Bind animation to stage.scene(), stage.cue() and stage.onTick/onDraw so seeking is deterministic.',
            '- Never use Math.random(); seed every procedural value.',
            '- Keep labels above the caption band and use the stage.css classes.',
            '- Do not reference image, video or audio files; the CLI had no media-sourcing step. Use inline SVG, CSS and canvas.',
            transcriptsCueHint(transcript),
            '',
            'Return the complete file now.',
          ].join('\n'),
          maxTokens: ctx.config.llm.maxTokens,
        },
        { signal: ctx.signal },
      );

      let html = stripFences(output.text);
      const template = html.indexOf('<template');
      if (template > 0) html = html.slice(template);

      const problems: string[] = [];
      if (!html.includes('<template')) problems.push('missing <template>');
      if (!html.includes('</template>')) problems.push('missing </template>');
      const composition = /data-composition-id\s*=\s*["'][^"']+["']/.test(html);
      if (!composition) problems.push('missing data-composition-id');
      const duration = /data-duration\s*=\s*["'][\d.]+["']/.test(html);
      if (!duration) problems.push('missing numeric data-duration');
      if (!new RegExp(`data-width\\s*=\\s*["']${dimensions.width}["']`).test(html)) {
        problems.push(`data-width is not ${dimensions.width}`);
      }
      if (!new RegExp(`data-height\\s*=\\s*["']${dimensions.height}["']`).test(html)) {
        problems.push(`data-height is not ${dimensions.height}`);
      }
      if (!html.includes('.finalize()')) problems.push('missing .finalize()');
      if (inputs.mode === 'motion' && !html.includes('ExplainerStage')) problems.push('workspace does not use ExplainerStage');
      if (inputs.mode === 'illustrated' && !/IllustratedStage|StoryBrush/.test(html)) {
        problems.push('workspace does not use IllustratedStage/StoryBrush');
      }
      if (inputs.mode === '3d' && !html.includes('Studio3D')) problems.push('workspace does not use Studio3D');
      if (problems.length > 0) {
        const rejected = await ctx.run.writeArtifact('world.rejected.html', html);
        ctx.recordOutput(rejected);
        fail('GRAPHICS_INVALID', 'The model produced graphics/world.html that breaks the engine contract: ' + problems.join('; '), {
          problems,
          rejectedGraphics: rejected,
        });
      }

      const graphicsPath = join(projectDir, 'graphics', 'world.html');
      await ctx.deps.writeText(graphicsPath, html + '\n');
      const artifact = await ctx.run.writeArtifact('world.html', html + '\n');
      ctx.recordOutput(artifact);
      ctx.log.info('graphics:written', {
        stage: ctx.stageId,
        data: { graphicsPath, bytes: html.length, model: output.model },
      });
      return { graphicsPath };
    },
  },
  {
    id: 'render-preview',
    description: 'Runs render.py --preview and verifies the contact sheet work/preview/contact.jpg.',
    async run(ctx, state) {
      const projectDir = requireProjectDir(state);
      if (!(await ctx.deps.exists(join(projectDir, 'graphics', 'world.html')))) {
        fail('GRAPHICS_INVALID', 'graphics/world.html is missing; run build-graphics first.', { projectDir });
      }
      await runSkill(ctx, 'render.py', [projectDir, '--preview']);
      const contact = join(projectDir, 'work', 'preview', 'contact.jpg');
      if (!(await ctx.deps.exists(contact))) {
        fail('RENDER_PREVIEW_FAILED', 'render.py --preview wrote no work/preview/contact.jpg.', { contact });
      }
      const artifact = await ctx.run.writeArtifact('preview.json', {
        contact,
        bytes: await ctx.deps.fileSize(contact),
      });
      ctx.recordOutput(artifact);
      return { previewContact: contact };
    },
  },
  {
    id: 'render-draft-qa',
    description: 'Runs render.py --draft, then qa.py and requires all 10 QA checks to pass.',
    async run(ctx, state) {
      const projectDir = requireProjectDir(state);
      await runSkill(ctx, 'render.py', [projectDir, '--draft']);
      const draftVideo = await newestVideo(ctx, projectDir);
      await runSkill(ctx, 'qa.py', [projectDir, draftVideo]);
      const qa = await readQaReport(ctx, projectDir);
      if (qa.passed !== qa.total || qa.total === 0) {
        const artifact = await ctx.run.writeArtifact('qa-draft.json', qa);
        ctx.recordOutput(artifact);
        fail('QA_FAILED', `Draft QA passed ${qa.passed}/${qa.total}: ` + qa.failures.join(' | '), {
          report: join(projectDir, 'work', 'qa', 'report.md'),
          failures: qa.failures,
        });
      }
      const artifact = await ctx.run.writeArtifact('qa-draft.json', qa);
      ctx.recordOutput(artifact);
      ctx.log.info('qa:passed', { stage: ctx.stageId, data: { passed: qa.passed, total: qa.total, draftVideo } });
      return { qaPassed: true };
    },
  },
  {
    id: 'render-final',
    description: 'Runs render.py (plus --share when requested) and qa.py, then records the delivered MP4.',
    async run(ctx, state) {
      const projectDir = requireProjectDir(state);
      if (state.qaPassed !== true) {
        fail('QA_FAILED', 'render-final requires a passing render-draft-qa stage first.', { stage: 'render-draft-qa' });
      }
      const args = ctx.config.inputs.share ? [projectDir, '--share'] : [projectDir];
      await runSkill(ctx, 'render.py', args);
      const video = await newestVideo(ctx, projectDir);
      await runSkill(ctx, 'qa.py', [projectDir, video]);
      const qa = await readQaReport(ctx, projectDir);
      if (qa.passed !== qa.total || qa.total === 0) {
        const artifact = await ctx.run.writeArtifact('qa-final.json', qa);
        ctx.recordOutput(artifact);
        fail('QA_FAILED', `Final QA passed ${qa.passed}/${qa.total}: ` + qa.failures.join(' | '), {
          report: join(projectDir, 'work', 'qa', 'report.md'),
          failures: qa.failures,
        });
      }
      const duration = await probeDuration(ctx, video);
      const artifact = await ctx.run.writeArtifact('final.json', {
        video,
        durationSeconds: duration,
        bytes: await ctx.deps.fileSize(video),
        qa: { passed: qa.passed, total: qa.total },
        report: join(projectDir, 'work', 'qa', 'report.md'),
      });
      ctx.recordOutput(artifact);
      ctx.recordOutput(video);
      ctx.log.info('video:delivered', {
        stage: ctx.stageId,
        data: { video: basename(video), durationSeconds: duration, bytes: await ctx.deps.fileSize(video) },
      });
      return { finalVideo: video };
    },
  },
];

function transcriptsCueHint(transcript: string): string {
  return transcript.trim() === ''
    ? '- No transcript: drive every beat from the scene table timings.'
    : '- Anchor at least one stage.cue("sNN", "word", offset) per scene to a word that actually appears in the transcript.';
}
