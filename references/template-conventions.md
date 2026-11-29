# Template conventions

The generated project mirrors the pipeline template the user asked to follow.
These are the invariants worth preserving; each one has a concrete home in the
scaffolded code.

## Layers

```
src/lib/          primitives: errors, config loading, storage, logging, cleanup
src/module/       pure domain rules shared by pipelines: no I/O, no pipeline import
src/pipeline/core/  types, registry, runner, override handling
src/pipeline/index.ts  side-effect imports, one per pipeline
src/pipeline/<id>/  config schema, deps, stages, registration
src/cli.ts        entry point, pipeline-agnostic, may import any layer
```

Rules enforced by `tests/architecture.test.ts` and `validate-cli.mjs`:

- Imports only go downward: `lib <- module <- pipeline <- cli`.
- `lib` imports `lib` only (plus `node:*` and npm dependencies).
- `module` is pure: it may import `lib`, never `pipeline` or `cli`.
- `pipeline` imports `module`, `lib` and `pipeline`; it never imports `cli`.
- Only `deps.ts` may import `node:child_process`; stages call `ctx.deps.exec`.
- No `__PLACEHOLDER__` tokens survive into `src/`.
- `cli.ts` never imports a pipeline module directly; it imports
  `src/pipeline/index.ts`, so adding a pipeline needs no CLI edit.

## Multiple pipelines

A CLI hosts one or more pipelines. Each module registers itself:

```ts
registerPipeline(pipeline, createRealDeps);
```

`registerPipeline(definition, createDeps)` stores both, so `cli.ts` can build
deps for the pipeline the user selected without knowing its types. `cli.ts`
uses `getPipelineEntry(id)`, `listPipelineIds()` and `defaultPipelineId()`; the
default is the first id in sort order when the command omits one.

Provenance lives in `.skill2cli.json` (schemaVersion 2):

```json
{ "schemaVersion": 2, "pipelines": [ { "pipelineId": "x", "stageIds": ["..."], "mapping": "MAPPING.md" } ] }
```

`PIPELINES.md` is the human-readable index of the same data. `--into <dir>`
appends a pipeline module, one import in `src/pipeline/index.ts`, one marker
entry and one `MAPPING-<id>.md`; it refuses to run unless the directory has a
marker and `src/pipeline/index.ts` (older single-pipeline CLIs must be
re-scaffolded). `--into --force` replaces only the named pipeline.

`scripts/find-cli.mjs` scans a workspace for these markers, so a new skill can
join an existing CLI instead of creating another project.

## Runner semantics

`runPipeline` in `src/pipeline/core/runner.ts`:

1. Hashes the config file (`configSha256`) and creates the run directory
   exclusively, so a duplicate run id fails instead of merging.
2. Writes `run.json` with `status: running`, the config snapshot and overrides.
3. Runs stages in array order. Each stage gets `config`, `deps`, `run`, `store`,
   `log`, `stageId`, `signal` and `recordOutput`.
4. On success, merges the returned partial state and writes
   `artifacts/state-<stage>.json`, then marks the stage `succeeded`.
5. On failure, marks the failing stage `failed`, every later stage `not-run`,
   records the serialized error and stops.
6. Always runs `finalize` (when defined), even after a failure, and never lets a
   finalize error hide the stage error.
7. Writes `run:end`, closes the log, and rethrows with `runDir` in the context.

Stage statuses are exactly `pending | running | succeeded | failed | not-run`.

## Storage

- `storage.root` is resolved against the config file's directory and must not be
  `/`, the home directory or the OS temp dir. Those are rejected on purpose.
- Layout mirrors the pipeline template:
  `data/pipelines/<id>/runs/<runId>/{run.json,events.jsonl,artifacts/,evidence/}`
  and `data/pipelines/<id>/store/<namespace>/<key>.json`.
- `artifacts/` and `evidence/` are created when the run is created, so every run
  has the same shape even before a stage writes.
- The resolved config is snapshotted into `run.json`
  (`configPath`, `configSha256`, `configSnapshot`, `overrides`); the persistent
  pipeline-level state is a separate `PipelineStore`, not a copy of the config.
- `RunStore` writes everything atomically (temp file, fsync, rename).
- Artifact names are path segments validated by `assertSafeKey`; traversal
  attempts raise `STORAGE_UNSAFE_KEY`.
- `PipelineStore` is the pipeline-level memory (`store/<namespace>/<key>.json`).
  Write to it only after the stage's effect is verified, so a failed run never
  records work it did not finish.

## Logging

`events.jsonl` is append-only, one JSON object per line:

```json
{"seq":1,"ts":"2026-11-29T02:48:19.523Z","runId":"...","pipelineId":"...","level":"info","event":"stage:start","stage":"preflight","data":{}}
```

Events used by the runner: `run:start`, `stage:start`, `stage:end`,
`stage:error`, `run:finalize-error`, `run:end`. Add your own events through
`ctx.log.info('event:name', { stage: ctx.stageId, data })`. Keys matching
`api[-_]?key|authorization|cookie|token|password|secret` are redacted
automatically; do not bypass `redact`.

A failed log write is an error, not a warning. Do not catch it.

## Config

- Strict JSON with a strict zod schema. Unknown keys fail with `CONFIG_INVALID`
  and the issue path.
- `readJsonConfig` reports `CONFIG_NOT_FOUND`, `CONFIG_READ_FAILED`,
  `CONFIG_PARSE` (with line and column) and `CONFIG_INVALID` separately.
- `--set key=value` overrides only `inputs`, coerces to the type already in the
  file, re-runs the same schema, and is recorded in `run.json.overrides`.
- Relative paths resolve against the config file's directory, never the process
  working directory.

## AI access

`src/lib/llm/` is the only layer allowed to import `@earendil-works/pi-ai`
(enforced by the architecture test and the validator). Files:

| File | Responsibility |
|---|---|
| `config.ts` | strict `llm` schema and `authFile` path resolution |
| `resolve.ts` | pure `resolveLlmBackend(config, env)`: `custom`, `pi` or `off` |
| `custom.ts` | OpenAI-compatible chat client for the user's own endpoint |
| `pi.ts` | pi-ai models, model lookup, auth status, provider OAuth login |
| `credential-store.ts` | `auth.json`-shaped `CredentialStore` shared with pi's CLI |
| `index.ts` | factory, lazy pi import, `describeLlm`, `loginLlm` |

Resolution rules:

1. `llm.mode: unset` (the scaffolded value) raises `LLM_MODE_UNSET` with the
   three choices. Nothing is chosen implicitly; there is no `auto` mode.
2. `off` disables AI calls completely (`LLM_DISABLED`).
3. `custom`: `llm.baseUrlEnv` and `llm.apiKeyEnv` must both be non-empty, else
   `ENV_MISSING`; a placeholder host fails with `LLM_PLACEHOLDER_CONFIG`.
4. `pi`: always pi-ai, regardless of env vars.

pi-ai resolves auth itself (stored credential in `auth.json`, provider env vars,
ambient sources, OAuth refresh). The CLI never implements a provider login; the
`login` command calls `models.login(providerId, 'oauth', interaction)` and the
credential is persisted through `CredentialStore.modify`, so refresh tokens are
never double-refreshed. Provider sign-in usually needs a browser or a device
code, so `login` requires a TTY (`LOGIN_TTY_REQUIRED`) and prints whatever URL
or code pi emits. `pi.ts` is imported lazily so a CLI with no model stage does
not load the provider catalogs.

A stage that needs a model calls `ctx.deps.llm.complete(...)` and must persist
the reply. `plan` calls `describeLlmSafe`, which reports backend, provider,
model, auth and source without sending a prompt, and prints an extra warning
while `llm.mode` is still `unset`.

Tests: `tests/llm-resolve.test.ts` covers backend selection with an injected
environment and must never touch the network. Model calls are not unit-tested;
they are verified through `plan` plus one real run.

## Errors

`PipelineError` carries `code`, `message` and `context`; `ConfigError`,
`StorageError` and `StageError` are the subclasses used for routing to exit
code 2. Add codes as `SCREAMING_SNAKE_CASE`, put the actionable detail in the
message, and put machine-readable details in `context` (the CLI prints every
context entry).

Codes already in use: `CONFIG_NOT_FOUND`, `CONFIG_READ_FAILED`, `CONFIG_PARSE`,
`CONFIG_INVALID`, `CONFIG_PLACEHOLDER`, `ENV_MISSING`, `STORAGE_UNSAFE_KEY`,
`STORAGE_ROOT_INVALID`, `STORAGE_WRITE_FAILED`, `STORAGE_MKDIR_FAILED`,
`RUN_DIR_EXISTS`, `MANIFEST_READ_FAILED`, `MANIFEST_CORRUPT`,
`STORE_READ_FAILED`, `STORE_CORRUPT`, `LOG_WRITE_FAILED`, `PIPELINE_UNKNOWN`,
`RUN_INTERRUPTED`, `STAGE_NOT_IMPLEMENTED`, `SKILL_DIR_UNREADABLE`,
`EXEC_FAILED`, `UNEXPECTED_ERROR`, `LLM_DISABLED`, `LLM_PLACEHOLDER_CONFIG`,
`LLM_MODEL_UNKNOWN`, `LLM_PROVIDER_UNKNOWN`, `LLM_PROVIDER_NO_OAUTH`,
`LLM_NOT_AUTHENTICATED`, `LLM_AUTH_FAILED`, `LLM_LOGIN_FAILED`,
`LLM_REQUEST_FAILED`, `LLM_HTTP_ERROR`, `LLM_TIMEOUT`, `LLM_ABORTED`,
`LLM_TRUNCATED`, `LLM_EMPTY`, `LLM_MALFORMED_RESPONSE`, `LLM_MODE_UNSET`,
`LOGIN_TTY_REQUIRED`, `CREDENTIAL_READ_FAILED`, `CREDENTIAL_CORRUPT`,
`CREDENTIAL_ABORTED`.

## Exit codes and CLI surface

| Code | Meaning |
|---|---|
| 0 | success, or `plan` printed |
| 1 | a stage failed, or a run was interrupted |
| 2 | usage error, unknown pipeline, or any `ConfigError` |

`cli plan` validates the config, prints stages, the resolved `LLM:` line and the
resolved config without creating a run directory. `cli runs` reads manifests and
prints `<runId> <status> failed=<stage>`, tolerating an unreadable manifest by
reporting it and exiting 1. `cli login` runs the provider OAuth flow.

`SIGINT`/`SIGTERM` install a handler that marks the active run `failed` with
`RUN_INTERRUPTED` before exiting 130/143; during `login` the same handler aborts
the OAuth flow and removes the prompt.

## Adding a stage later

1. Append to `pipelineStages` in `stages.ts` with a unique kebab-case id.
2. Update the pipeline's mapping file and its `stageIds` in `.skill2cli.json`
   (the validator compares them in order).
3. Return a partial state object; write artifacts through `ctx.run`.
4. Re-run `npm test` and `validate-cli.mjs` — the stage order is part of the
   contract, so a silent reorder is a bug.

Stages are sequential by design. Parallelism inside a stage is fine; the runner
does not schedule stages concurrently.
