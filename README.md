# skill2cli

Turn a `SKILL.md` skill into a standalone TypeScript CLI.

Most skills are instructions an agent rereads on every run. That is fine for
code-development skills, where every task needs judgement and the steps change.
It is wasteful for **content-delivery skills** — research digests, report
writing, publishing, data pulls — whose flow is largely fixed. Those reread the
same prose, re-derive the same paths, and re-format the same output each time.

If the flow is fixed, compile it. A CLI runs the same steps deterministically,
costs no prompt tokens for the instructions, and leaves a run manifest you can
inspect afterwards.

## What it does

- **inspect** — parses the skill into a draft IR: frontmatter, headings, steps,
  resources, flags, suggested stages and inputs.
- **curate** — you (the agent) turn that draft into real stages and inputs,
  and ask the user how AI access should work.
- **scaffold** — writes a runnable CLI, or adds one more pipeline to an existing
  CLI instead of creating another project.
- **validate** — checks layout, layers, stage order and config before you ship.

## Quick start

```bash
node scripts/inspect-skill.mjs <skill-dir> --out work/skill-ir.json
# edit work/skill-ir.json: suggestedStages, suggestedInputs, llm
node scripts/scaffold-cli.mjs work/skill-ir.json --out my-cli
cd my-cli && npm install
npm run plan
npm run run
```

Adding another skill to an existing CLI:

```bash
node scripts/find-cli.mjs <workspace>                 # detect existing CLIs
node scripts/scaffold-cli.mjs work/skill-ir.json --into my-cli
```

## What the generated CLI looks like

```
src/lib/          primitives: errors, config, storage, logging, LLM access
src/module/       pure domain rules, no I/O, reusable across pipelines
src/pipeline/     core runner, registry, and one folder per pipeline
src/cli.ts        plan / run / runs / login
```

- Strict JSON config: unknown keys are errors, `--set key=value` overrides are
  validated and recorded.
- Ordered stages; each run writes
  `data/pipelines/<id>/runs/<runId>/{run.json,events.jsonl,artifacts/,evidence/}`.
- The resolved config is snapshotted into `run.json` (`configPath`,
  `configSha256`, `configSnapshot`, `overrides`).
- AI stages call `ctx.deps.llm.complete(...)`, backed by
  [`@earendil-works/pi-ai`](https://github.com/earendil-works/pi). Because
  `llm.mode` must be chosen explicitly (`custom`, `pi`, `off`), nothing is
  billed silently; `pi` mode can reuse a provider login instead of an API key.

Requires Node.js 22.19 or newer.

## Repository layout

```
SKILL.md                  the skill itself (workflow, rules, references)
scripts/                  inspect-skill.mjs, scaffold-cli.mjs, find-cli.mjs, validate-cli.mjs
assets/skeleton/          the TypeScript skeleton copied into generated CLIs
references/               conversion rules and template conventions
```

## When not to use it

Keep it a skill when every run needs judgement, when steps depend on the task
at hand, or when the "output" is a conversation rather than an artifact.
