# Mapping rules

How each construct in a skill becomes a construct in the generated CLI.

## Construct table

| Skill construct | CLI construct | Notes |
|---|---|---|
| Ordered workflow steps under a procedure heading | `stages` in `stages.ts`, in the same order | One stage per verifiable step |
| Setup or install steps ("install deps", "configure env") | `preflight` plus `README.md` | Not a stage; preflight already validates config |
| A script under `scripts/` that takes arguments | `deps.ts` method calling `ctx.deps.exec`, used by one stage | Pass args as an array, never a shell string |
| A script whose output the next step needs | Previous stage writes `ctx.run.writeArtifact(...)`; next stage reads the state entry | Keep paths in state |
| `references/*.md` consulted mid-workflow | Read through `config.source.skillDir` at run time, or copy the file into the project | Do not paste long references into a stage |
| `assets/` used as a template | Copy into the generated `assets/` and read by path | Keep the source file unchanged |
| A pure rule the skill spells out (matching, scoring, formatting, parsing) | A function in `src/module/<topic>/` that the stage calls | No I/O; module may not import a pipeline |
| A flag the skill documents (`--limit <n>`) | `inputs.limit: z.number().int().positive()` with `--set limit=3` | Type follows the documented value |
| A model instruction or judgement step ("summarize", "classify", "rewrite") | A stage calling `ctx.deps.llm.complete({ prompt, systemPrompt })`, reply saved as an artifact | Prompt text verbatim; no SDK import in the stage |
| A choice between modes (`latest` / `top`) | `inputs.mode` as a string with an enum check, or two stages | Enum is better than a free string |
| Model/provider/endpoint the skill assumes | `llm.provider`, `llm.model`, `llm.mode` | Ask the user; never ship a key, and never leave `mode` at `unset` |
| Output file path the skill writes | `inputs.output` or a fixed artifact name | Prefer artifacts unless the user needs a path |
| Tones, judgement calls, "ask the user", "consider" | Nothing | Stays in the skill |
| Interactive confirmation | `inputs.confirm: z.boolean()` documented in `README.md` | A CLI cannot ask mid-run |
| Credentials, cookies, tokens | `requireEnv('NAME')` called in a stage or deps factory | Never write them into config |
| Long reference prose | Stays in the source skill; linked from `MAPPING.md` | The CLI is not a knowledge base |

## IR fields

`inspect-skill.mjs` writes these fields. Only the first two are read by the
scaffolder; the rest is input for your curation.

| Field | Meaning |
|---|---|
| `pipelineId` | kebab-case id, unique inside the target CLI; also the npm package name of a new CLI |
| `suggestedStages` | `{ id, title, description, sourceSection, sourceLine }`; first entry is `preflight` |
| `suggestedInputs` | `{ name, type, hint }` with `type` in `string`, `number`, `boolean`, `array` |
| `llm` | optional `{ mode, provider, model }` recording the user's AI access choice; omit it and the scaffolded config keeps `mode: "unset"` |
| `source` | absolute dir, `SKILL.md` path, sha256, byte size |
| `skill` | parsed frontmatter (`name`, `description`) |
| `sections` | headings with level and line number |
| `steps` | every ordered and bullet step with its section and line |
| `setupNotes` | steps that looked like setup and were excluded from stages |
| `resources` | files under `scripts/`, `references/`, `assets/`, `examples/`, `templates/` |
| `commands` | executable lines found in fenced blocks |
| `flags` | `--flag` mentions with a guessed type |
| `warnings` | what the heuristics could not decide; read them all |

Edit the JSON in place. Keep the JSON valid and keep `preflight` first.

## Target selection

Mapping happens *into* a target. Before curating, run
`node "$SKILL2CLI/scripts/find-cli.mjs" <workspace-root>`:

- nothing found → a new CLI (`--out`);
- one or more CLIs found → ask the user whether to add this skill as a pipeline
  to one of them (`--into`) or to create a new CLI. Do not choose silently, and
  do not open a second CLI just because it is simpler for you.

A pipeline id collides only inside its own CLI, but ids should stay stable once
published: they appear in config files, run directories and the mapping file.

## Stage boundaries

Split when the intermediate result is worth inspecting. A stage should:

- do exactly one thing, with an output a reviewer can open;
- fail with a specific code when its own precondition is missing;
- be re-runnable without duplicating effects.

Merge when two steps share the same external call or only differ by a loop
iteration. A stage named `loop-over-items-1` is a warning sign.

Do not create stages for:

- reading the skill's own instructions (that is `MAPPING.md`'s job);
- printing a summary (the run manifest already records results);
- retrying (retries belong inside the call that needs them).

## Inputs

Add an input only when a value changes between runs. Naming:

| Kind | Name | Type |
|---|---|---|
| Search terms | `queries` | `array` |
| A single document or URL | `source` | `string` |
| Output language | `language` | `string` |
| Row or item cap | `limit` | `number` |
| A yes/no switch the skill documents | `confirm`, `force` | `boolean` |

Defaults in the generated `config/<id>.json` are `CHANGE_ME` (or `1`, `false`,
`["CHANGE_ME"]`). Keep them. `preflight` refuses to run until they are replaced,
which is the point: a CLI should not silently use a placeholder.

## Worked example A — script-heavy skill

Skill: "recalc" runs `python scripts/recalc.py <file> [timeout]` and then
validates the workbook.

```json
"suggestedInputs": [
  { "name": "workbook", "type": "string", "hint": "xlsx" },
  { "name": "timeoutSeconds", "type": "number", "hint": "seconds" }
],
"suggestedStages": [
  { "id": "preflight", "title": "Preflight", "description": "Validates placeholders and inputs.", "sourceSection": null, "sourceLine": null },
  { "id": "recalc-workbook", "title": "Recalculate", "description": "Runs scripts/recalc.py on the workbook.", "sourceSection": "Recalculate", "sourceLine": 42 },
  { "id": "validate-workbook", "title": "Validate", "description": "Runs the skill's validator and fails on drift.", "sourceSection": "Validate", "sourceLine": 61 }
]
```

Stage body:

```ts
async run(ctx) {
  const result = await ctx.deps.exec(
    'python3',
    [joinRequired(ctx.deps.skillRoot, 'scripts/recalc.py'), ctx.config.inputs.workbook, String(ctx.config.inputs.timeoutSeconds)],
    { cwd: dirname(ctx.config.inputs.workbook) },
  );
  if (result.exitCode !== 0) {
    throw new PipelineError('RECALC_FAILED', 'recalc.py failed; see stderr.', {
      exitCode: result.exitCode,
      stderr: result.stderr.slice(0, 2000),
    });
  }
  const path = await ctx.run.writeArtifact('recalc.json', { stdout: result.stdout });
  ctx.recordOutput(path);
  return { recalcStdout: result.stdout };
}
```

## Worked example B — prose workflow with a model in the loop

Skill: "summarize-thread" instructs an agent to fetch a thread, summarize it in
a given language, and write a file.

`fetch-thread` and `write-output` are deterministic stages. The summary step is
a model judgement step, so it becomes a stage that calls the generated AI client.

Before scaffolding, ask the user how the CLI should reach a model: their own
endpoint and key (`mode: "custom"`), pi-ai login with the provider sign-in
(`mode: "pi"`, the sign-in may open a browser or print a device code), or not at
all (`mode: "off"`). Put the answer in the IR as
`"llm": { "mode": "pi", "provider": "anthropic", "model": "claude-sonnet-4-5" }`.
Nothing falls back silently; a scaffolded `unset` makes every model call fail
with instructions instead of picking a provider on the user's behalf.

```ts
{
  id: 'render-summary',
  description: 'Summarizes the fetched thread in the configured language.',
  async run(ctx, state) {
    const thread = state.threadText;
    if (typeof thread !== 'string' || thread.trim() === '') {
      throw new PipelineError('THREAD_EMPTY', 'The fetch stage produced no thread text.', { stage: ctx.stageId });
    }
    const reply = await ctx.deps.llm.complete(
      {
        systemPrompt: 'You summarize forum threads faithfully. Never invent quotes.',
        prompt: [
          'Language: ' + ctx.config.inputs.language,
          'Thread:',
          thread,
        ].join('\n'),
      },
      { signal: ctx.signal },
    );
    const path = await ctx.run.writeArtifact('summary.md', reply.text);
    ctx.recordOutput(path);
    ctx.log.info('llm:reply', {
      stage: ctx.stageId,
      data: { provider: reply.provider, model: reply.model, usage: reply.usage },
    });
    return { summary: reply.text };
  },
}
```

A model call is acceptable in a stage when the step has a checkable output (a
file, a parsed JSON object, a score). It is not acceptable as a substitute for a
step the skill defines precisely — port the prompt verbatim instead of inventing
one.

Refuse the conversion only when the skill has no verifiable output at all, for
example a skill that is pure conversational advice with no artifact.

## Failure modes to avoid

| Symptom | Cause | Fix |
|---|---|---|
| 12+ stages, several unverifiable | Steps were copied 1:1 | Merge, drop advisory steps |
| Stage ids like `otherwise-use-workspace-folder` | IR was scaffolded without curation | Rename to verb-first ids |
| Stage writes nothing | No artifact | Write the result or merge the stage |
| `ctx.config.inputs['CHANGE_ME']` in code | Placeholder treated as a value | Use the real input name |
| Secrets in `config/<id>.json` | Copied from the skill | `requireEnv` instead |
| Stage shells out with a built string | `exec` misuse | Pass an argument array |
| Stage passes locally, fails on re-run | Unverified history write | Write history after verification |
| Stage imports `@earendil-works/pi-ai` or `fetch`es a provider | AI code outside `lib/llm` | Call `ctx.deps.llm.complete` |
| Stage hardcodes a model name | Config drift | Put it in `config.llm.model` |
| Domain rules inlined in a stage | Untestable, duplicated across pipelines | Move pure logic to `src/module/<topic>/` |
