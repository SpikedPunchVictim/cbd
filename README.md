# CBD — coverage-based test selection

**Run only the tests that reach the code you changed.**

CBD records which source functions each test *actually executes* while a suite runs, stores that as a
map for a commit, and answers the question a change raises: **which tests can be affected?** It then
runs those tests instead of the whole suite.

Selection comes from observed execution, not from an import graph. Dynamic imports, dependency
injection and route tables are all visible, and with japa so is code running in a server the tests
drive. When the map cannot answer — an unknown file, a missing map, a stale shard — CBD says **run
everything**, with the reason. What it cannot see is listed under
[How selection stays safe](#how-selection-stays-safe).

## Why

- **Observed coverage, not guesses.** V8 coverage is snapshotted at every test boundary, so the map
  reflects what ran, including code reached at runtime through imports no static tool can see.
- **Per-test attribution at function granularity**, mapped back to original TypeScript via source
  maps.
- **Safe by default.** A change the map cannot place escalates to a full run. A failed test's
  coverage is not trusted, so it is named in every selection until a recording shows it passing. A stale shard is refused rather than misattributed.
- **Framework-neutral.** The core has no test-framework dependency; thin adapters translate lifecycle
  events into recorder calls.
- **In-process and out-of-process code.** With japa, the same mechanism instruments a server the
  suite talks to. The other adapters record the test process only.
- **Consumable by anything.** A CLI with JSON output, a library API, and per-runner adapters.
- **Stable ids and declared facts.** Every test is named `file::title` in the map and the selection
  file, and a helper can declare a read or an opaque dependency that coverage cannot see.

## Packages

| Package | What it is |
| --- | --- |
| [`@spikedpunch/cbd`](packages/core/README.md) | Core: coverage map, diff, selection, and the library API (`createCbd`). |
| [`@spikedpunch/cbd-cli`](packages/cli/README.md) | The `cbd` binary: collect, build, update, select, verify, explain and more. |
| [`@spikedpunch/cbd-vitest`](packages/vitest/README.md) | Vitest setup file. |
| [`@spikedpunch/cbd-jest`](packages/jest/README.md) | Jest test environment and config helper. |
| [`@spikedpunch/cbd-mocha`](packages/mocha/README.md) | mocha preload (`/auto`). |
| [`@spikedpunch/cbd-node-test`](packages/node-test/README.md) | `node:test` preload (`/register`). |
| [`@spikedpunch/cbd-japa`](packages/japa/README.md) | japa plugin and preload (`/register`). |

## Requirements

- Node.js **22 or newer** (the core uses the global `WebSocket`).
- `git` on `PATH`.
- One supported test runner: Vitest, Jest, mocha, `node:test`, or japa.

## How it works

1. **Record.** Run the suite with an adapter. Every test window takes a V8 coverage snapshot, which
   is written as an append-only shard under `.cbd/shards/`.
2. **Build.** Merge a commit's shards into `.cbd/maps/<commit>/map.json`: tests, functions, source
   files, and the `@load` / `@between` / `@teardown` buckets.
3. **Select.** Diff the map's commit against the working tree (or another ref), find the changed
   functions, and return the tests whose recorded windows intersect them. The answer is either
   `subset` (a test list) or `all` (with the reason).

## Quick start

Install the core, the CLI, and the adapter for your runner. The Vitest example:

```sh
pnpm add -D @spikedpunch/cbd @spikedpunch/cbd-cli @spikedpunch/cbd-vitest
```

If pnpm refuses the version because of its `minimumReleaseAge` policy (a release published minutes ago can
fall inside the default window), add `@spikedpunch/*` to `minimumReleaseAgeExclude` or wait out the
window. That is pnpm policy, not a CBD failure.

Add the setup file and the reporter once. **This is the complete config change** — there are no CBD
variables to put in it:

```ts
// vitest.config.ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['@spikedpunch/cbd-vitest/setup'],
    reporters: ['default', '@spikedpunch/cbd-vitest/reporter'],
  },
})
```

Record a map for the current commit. `cbd collect` runs the suite with recording enabled and builds
the map afterwards; it sets `CBD_SHARD` and `CBD_COMMIT` for the child, so **you do not set either
variable yourself**:

```sh
pnpm exec cbd collect -- pnpm vitest run
```

A plain `pnpm exec vitest run`, without `cbd collect`, leaves the setup inert and is a normal Vitest
run. That is why the line above can be committed. The variables are read by the setup file at run
time, not configured in `vitest.config.ts`; manual recording is documented in the
[Vitest adapter README](packages/vitest/README.md).

After editing a source file, ask what to run:

```sh
pnpm exec cbd select
```

`select` exits **0** for a subset, **3** for "run everything", **1** for a failure and **2** for bad
arguments, so scripts can branch without parsing output. Use `cbd explain <file>:<line>` to see which
tests reach a line, and `cbd reaches <test> <file>` for the inverse.

`--patch` and `--change` answer what a prospective edit would select without applying it — no
checkout to restore, no `dist` to rebuild. Patch and `--change` paths are read relative to `--root` (the coordinate
`--since` prints), so a diff made at a nested `--root` is the one that resolves. `--emit-selection`
writes the file adapters read (version 2, or 3 when it names whole test files), and removes a stale one when the answer is "all" or empty, or
when `select` fails;
write it outside the repository or under the state directory, or the next `select` will see it as an
untracked change. `--format summary` prints the answer in a
few lines for an agent. `reaches --batch` takes a JSON array of `{file, lines}` or `{file, find}` rows
with optional `killers`, and answers what reaches each row — the query a mutation tool asks before a
slow run. It reports coverage, not selection: `select` also runs tests for files they read, for code
loaded at import and for tests whose code no diff can show. `build --incremental` carries the tests a select-mode recording did not run forward from
the previous map, and marks any file it could not carry so a later change there runs everything.

**Upgrading to 1.0.0:** maps built by an earlier release are not read. Upgrade every
`@spikedpunch/cbd*` package together and record a full run.

### Library use

```ts
import { createCbd, loadConfig } from '@spikedpunch/cbd'

const root = process.cwd()
// createCbd does not read cbd.config.json by itself.
const cbd = createCbd(loadConfig(root)?.config ?? { root })
const { selection, selected } = cbd.select({ since: 'origin/main' })

if (selection.mode === 'all') {
  console.log('run everything:', selection.reasons)
} else {
  console.log(selected.map((test) => test.title))
  console.log('and every test in:', selection.files ?? [])
}
```

Run `selected` (it includes tests owed from earlier failures, which `selection.tests` does not) and
every test in each of `selection.files`.

## Framework setup

Every adapter follows the same pattern:

1. Add one setup line to your runner's config or `test` script, and commit it. It does nothing until
   `CBD_SHARD` is set, so ordinary runs are unaffected.
2. Run the suite through `cbd collect`. The first run has no map, so it records every test and builds
   one. Later runs narrow to the tests the working-tree change reaches, record them, and update the
   map incrementally, so the tests that were skipped stay in it. A run whose test command fails
   builds no map and leaves the existing one as it was, unless `--allow-failures` is passed, and so
   does one that ran a file you have edited but not committed. Commit before you record, as CI does,
   and the map follows your commits. Use `--no-select` to record the full suite
   on purpose, for example on `main` in CI. A spec the earlier map knows that records nothing keeps
   its tests; `cbd build --full` starts clean.
   Several runner processes may share one `CBD_SHARD`: each writes its own file beside it.
3. Ask `cbd select` what a change would run, without running anything.

The runners are listed most widely used first. Each adapter's README covers manual recording,
options and limits.

### Vitest

```sh
pnpm add -D @spikedpunch/cbd @spikedpunch/cbd-cli @spikedpunch/cbd-vitest
```

```ts
// vitest.config.ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['@spikedpunch/cbd-vitest/setup'],
    reporters: ['default', '@spikedpunch/cbd-vitest/reporter'],
  },
})
```

```sh
pnpm exec cbd collect -- pnpm vitest run   # record (and, once a map exists, run the subset)
pnpm exec cbd select                       # what would a change run?
```

Vitest 3.2–5. One shard per test file, so parallel workers do not share a file. An unselected test
is skipped before its window opens. The reporter fails a selection that ran nothing, which Vitest
alone passes, and lets a spec file with every test skipped be built. [Adapter README](packages/vitest/README.md).

### Jest

```sh
pnpm add -D @spikedpunch/cbd @spikedpunch/cbd-cli @spikedpunch/cbd-jest jest-environment-node
```

```js
// jest.config.cjs
const { withCbd } = require('@spikedpunch/cbd-jest/config')

module.exports = withCbd({
  testEnvironment: '@spikedpunch/cbd-jest/environment',
})
```

```sh
pnpm exec cbd collect -- pnpm jest
pnpm exec cbd select
```

Jest 29–30. The environment records, and `withCbd` narrows the run and checks the recording. Always
wrap the config.

**Only test files that run under cbd's environment are recorded.** A recording fails when a file ran
under another one (jsdom, a custom one, or an `@jest-environment` comment). Run such files
separately, without cbd.
[Adapter README](packages/jest/README.md).

### mocha

```sh
pnpm add -D @spikedpunch/cbd @spikedpunch/cbd-cli @spikedpunch/cbd-mocha
```

```jsonc
// package.json
{
  "scripts": {
    "test": "NODE_OPTIONS=\"--import @spikedpunch/cbd-mocha/auto\" mocha"
  }
}
```

```sh
pnpm exec cbd collect -- pnpm test
pnpm exec cbd select
```

mocha 10. The preload changes no test files. It turns a selection into mocha's own anchored `grep`,
which replaces any `--grep` you pass. It supports `granularity: "group"`.
[Adapter README](packages/mocha/README.md).

### node:test

```sh
pnpm add -D @spikedpunch/cbd @spikedpunch/cbd-cli @spikedpunch/cbd-node-test
```

```jsonc
// package.json
{
  "scripts": {
    "test": "node --import @spikedpunch/cbd-node-test/register --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=@spikedpunch/cbd-node-test/reporter --test-reporter-destination=stderr"
  }
}
```

```sh
pnpm exec cbd collect -- pnpm test
pnpm exec cbd select
```

Node.js 22 or newer. Works with ESM and CommonJS test files. Each test file runs in its own child
process and writes its own shard. [Adapter README](packages/node-test/README.md).

### japa

```sh
pnpm add -D @spikedpunch/cbd @spikedpunch/cbd-cli @spikedpunch/cbd-japa
```

```js
// bin/test.js
import { configure, processCLIArgs, run } from '@japa/runner'
import { cbd } from '@spikedpunch/cbd-japa'

processCLIArgs(process.argv.slice(2))
configure({
  files: ['tests/**/*.spec.js'],
  plugins: [cbd()],
})
await run()
```

```sh
pnpm exec cbd collect -- pnpm test
pnpm exec cbd select
```

`@japa/runner` 5. A subset run imports only the selected spec files. If `bin/test.js` imports shared
code before `configure`, add the `register` preload so that code is recorded too:
`node --import @spikedpunch/cbd-japa/register bin/test.js`, or the same `--import` in `NODE_OPTIONS`,
which works through launchers such as `pnpm test`. It supports `granularity: "group"` and
services the suite drives (`CBD_SOCKET_DIR`). [Adapter README](packages/japa/README.md).

## The config file

`cbd.config.json` at the repository root is optional; every key has a safe default. An explicit
`--config` path must exist, a missing default file means defaults.

```json
{
  "$schema": "./node_modules/@spikedpunch/cbd/cbd.config.schema.json",
  "include": ["src/**", "tests/**"],
  "alwaysAll": ["data/**"],
  "alwaysSelect": [
    { "tests": ["tests/schema.spec.ts > the source names no unknown column"],
      "when": ["src/schema/**"] }
  ],
  "unknownPolicyFor": [{ "paths": ["tools/**"], "policy": "ignore" }],
  "maxAgeCommits": 50
}
```

| Key | Meaning |
| --- | --- |
| `include` / `exclude` | Repository-relative globs limiting which changed files the selection considers. |
| `alwaysAll` | Globs whose changes always force a full run (schema-only or generated files, for example). |
| `alwaysSelect` | Tests every matching subset must also run, for oracles that read sources as text. Each entry is `{ "tests": ["file" or "file > title"], "when": ["glob"] }`; `when` is optional. An entry the map cannot resolve forces a full run and warns. For a flaky test: a failure marks no file partial (the test is selected by name until it passes), so listing it here with no `when` is all a quarantine needs. |
| `unknownPolicy` | `"all"` (default) or `"ignore"`: what a changed file the map has never seen means. |
| `unknownPolicyFor` | Per-glob overrides for an unknown file: `[{ "paths": ["tools/**"], "policy": "ignore" }]`. First match wins; a known file is unaffected; an ignored path is named in `selection.ignored`. |
| `betweenPolicy` | `"all"` (default) or `"ignore"`: what code executed outside any test window means. |
| `testFiles` | Globs that identify test files. Default `**/*.spec.*`, `**/*.test.*`, `**/__tests__/**`, `**/tests/**`. |
| `requireClean` | `true` makes `cbd build` refuse, naming the files, when the map would describe uncommitted changes. Every modified or untracked file under the root counts, whatever `include` says, and so do files outside it that the recording used. `finish` and `update` require a clean tree anyway. For a `mapsDir` shared between worktrees. |
| `requireService` | `true` makes `cbd collect` fail, and build nothing, when no service shard was recorded (also `--require-service`). `update` and `finish` do not check it. For suites whose server runs in another process. |
| `testFilePolicy` | `"known"` (default) selects the tests the map knows a changed test file defines and warns; `"file"` runs every test in that file, including ones the edit added; `"all"` forces the suite. Under `"known"` an added test is owed after an incremental build and runs in the next selection. `node:test` cannot report it, so use `"file"` there. |
| `maxAgeCommits` | How many commits old a map may be before it is stale: `select` warns, or answers `all` with `strict`. Not set by default. |
| `refresh` | Add this many tests with the oldest evidence to each selection that an in-scope change makes (reason `refresh`). A map of *T* tests kept by partial runs then has every test re-recorded within about *T* / `refresh` updates. It does not reset `maxUpdates`. Off by default. |
| `maxUpdates` / `maxFullAgeCommits` | Limits on a map kept current by partial runs: past this many partial updates, or this many commits since every test last ran in one build, the answer is `all` (reason `chain-expired`). Off by default. |
| `strict` | `true` makes a warning, such as a stale or dirty map, force a full run. `--allow <code>` accepts named codes. |
| `stateDir` | Where shards and maps live. Default `.cbd`. |
| `mapsDir` | Where per-commit maps live, instead of `<stateDir>/maps`. An absolute path (for example the git common directory) lets worktrees and review sandboxes share one set. It must not be the repository root or a parent of it. `CBD_MAPS_DIR` overrides it for one process; the environment wins over the file. |
| `sharedState` | Globs of files whose state tests share; a selected test that touched one pulls in every test that touched it (reason `shared-state`). Opt-in. |
| `emitCheck` | `{ "<glob>": { "tsconfig": "...", "typescript": "5.9.3" } }`: transpile a modified TypeScript file with the project's own pinned compiler, and skip module-scope escalation when the runtime output is unchanged. A version mismatch skips the check with a warning. Only for tests that run TypeScript's own output: not Node's type stripping, tsx, esbuild or swc. |
| `granularity` | `"test"` (default; one window per test) or `"group"` (one window per runner group, far fewer takes, over-selects within a group). japa and mocha's `auto` end groups; Jest, Vitest and `node:test` warn and record per test. `cbd collect` passes it as `CBD_GRANULARITY`. |
| `fastRecording` | Off unless present. `{ "files": ["glob"], "slowerThanMs": 1000 }`, both optional. See [Faster recording of loop-heavy tests](#faster-recording-of-loop-heavy-tests). |

### Faster recording of loop-heavy tests

Recording asks V8 for call counts, which stops it optimizing the code under test. A test that loops
over the same functions can run many times slower recorded than plain. `fastRecording` records such
tests with yes/no coverage instead: which functions ran, not how often. The map is the same.

```json
"fastRecording": { "files": ["tests/rules*.spec.ts"] }
```

Switching a window to yes/no coverage restarts V8's coverage, which costs time before and after the
test: a few milliseconds in a small process, 100–200 ms in a large one. So it is chosen per test:

- every test in a spec file matching `files` (useful for a first build, which has no durations).
  Quick tests in a listed file pay the switching cost too, so drop the list once a map exists unless
  most of the file's tests loop;
- any other test whose duration in the nearest map is at least `slowerThanMs` (default 1000). It
  stays chosen until it takes under a tenth of that, since it runs faster once chosen.

Limits:

- Only the test process is affected. Instrumented services, child processes and remote inspector
  targets are counted as before.
- Only with `granularity: "test"`.
- `cbd collect`, `run`, `update` and `verify` apply it, by writing `<stateDir>/light.json` and
  naming it in `CBD_LIGHT`. A run started without them records every test with counts.

### Files coverage cannot see

A migration, schema file, YAML document or Dockerfile changes behavior without any test executing
code in it. Declare it as a feed: an `alwaysSelect` entry with a `when` glob and a bare test-file
locator selects every test the map knows in that file.

```json
"alwaysSelect": [
  { "tests": ["typescript/tests/stores/tests/key-store.spec.ts"],
    "when": ["typescript/db/migrations/**"] }
]
```

A bare locator is the whole file; `file > title` narrows to one test. A file a test reads while
loading is already recorded (`loadReads`), and a directory it lists is `dirReads`; this declaration
is for inputs no recorded process opened — a migration directory a service reads at boot, for
example. An entry naming a test the map does not know forces a full run and warns.

## Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `CBD_SHARD` | adapters | Base path for coverage shards; the adapter may write one beside it per test file (Vitest). Unset means the adapter is inert. |
| `CBD_COMMIT` | adapters | The commit the recording belongs to. Defaults to `unknown`. |
| `CBD_SELECTION` | adapters | The selection file `cbd` writes (version 2, or 3 with whole test files); the run is narrowed to it. A titles-only `{ "titles": string[] }` is also read. |
| `CBD_LIGHT` | adapters | A JSON file `{ "files": [], "tests": [] }` naming the tests to record with yes/no coverage. Written by `cbd` from `fastRecording`. |
| `CBD_SOCKET_DIR` | instrument, japa | Directory of the instrumented service's socket; declares that a service should be recorded. |
| `CBD_RELOCATE_FROM` / `CBD_RELOCATE_TO` | adapters, build | Map a deployed copy's paths back to the checkout. Each shard keeps the rule it was recorded under. |
| `CBD_INCLUDE_SELF` | adapters | `1` keeps CBD's own code in the map when CBD records its own suites (dogfooding). Off by default. |
| `CBD_SNAPSHOT_MS` | instrument | Periodic snapshot interval in milliseconds; `0` disables it. |
| `CBD_MAPS_DIR` | CLI, library | Overrides `mapsDir`. |
| `CBD_GRANULARITY` | adapters | `group` for one window per runner group. `cbd collect` sets it from `granularity`. |
| `CBD_INCLUDE` | adapters | Records only files whose path starts with this. |
| `CBD_PROJECTION_FROM` / `CBD_PROJECTION_TO` | adapters | Join build output back to source when there is no source map. |
| `CBD_INSPECT` / `CBD_INSPECT_ALLOW_REMOTE` | japa | The service to attach to, set by `collect --target`. |

`cbd collect` sets `CBD_SHARD`, `CBD_COMMIT` and (for a subset) `CBD_SELECTION` for the command it
spawns, then builds the map.

In the process that runs the tests, the adapter takes `CBD_SHARD` and `CBD_SELECTION` out of
`process.env`. A runner that a test starts therefore runs in full and records nothing. Without that it
would narrow itself to the outer run's titles, run nothing and exit 0. A test or hook that reads
either variable no longer finds it.

## CLI

```sh
cbd --version
cbd build   [--commit <sha>] [--partial] [--incremental [--base <sha>]] [--full] [--variance]
cbd select  [--since <ref>] [--no-worktree] [--strict [--allow <code>]] [--commit <sha>]
            [--patch <file.diff> | --change <path>:<start>[-<end>]]
            [--emit-selection <path>] [--emit-selection-dir <dir> --suite <name>=<glob,...> ...]
            [--order impact] [--split <i>/<n> [--split-key <key>]] [--format text|json|summary]
cbd explain <file>[:<line>] [--format json]
cbd reaches <test-title> <file>[:<line>] [--file <test-file>] [--format json]
cbd reaches --batch <rows.json> [--format json]
cbd stats --selections                     why recent selections answered all
cbd stats   [--commit <sha>] [--format json]
cbd flaky                                  tests whose outcome changed with nothing they touched
cbd collect [options] -- <test command>    see cbd --help
cbd begin / run / finish                   one session over several test commands
cbd update  --suite <name>=<glob,...> ... -- <command with {suite}>
cbd verify  [--shadow] [--since <ref>] -- <full test command>
cbd select  --commit <a> --against <b>     what two maps choose for one change
cbd doctor                                 why a map should not be trusted
cbd gc      [--keep <n>]
```

The root is chosen once per command: within the git top level, the nearest directory upward with a
`cbd.config.json`, else the git top level itself; outside git, the nearest config, else the working
directory. A config above the git top level belongs to another project and is not used. `--root`
overrides it; `--config` selects the config file.
`cbd --version` prints the CLI and core versions, and the `select --format json` answer carries
`cbdVersion`. See [`@spikedpunch/cbd-cli`](packages/cli/README.md) for details.

## How selection stays safe

- A changed file with no map evidence runs **all** tests, not none.
- Code executed between tests (`@between`) is unattributable, so it runs all tests unless
  `betweenPolicy` is `ignore`. Code run while modules load or at teardown selects the tests of the
  processes that loaded the file.
- A window whose test failed is not trusted as a passing window and does not enter the map.
- Only what the adapter records is seen. A separately started service is recorded by japa alone: with
  another adapter, a file only the service runs is unknown and runs everything, but a file the test
  process also runs selects only the tests that ran it there. Cover service code with `alwaysAll` or
  `alwaysSelect`.
- A change to `cbd.config.json` runs all tests: the map was built under the old include, policies and
  `alwaysSelect` list.
- A file a test **read or listed** is selected when it changes, even if the test executed no code in
  it — the case of a source grep, a dependency scan or a `tsc` run. Read tracking sees the test
  process's public `node:fs` APIs; it cannot see a captured reference, a native addon, a child
  process or a separately started service, so `alwaysSelect` remains the escape hatch for those.
- A shard whose source bytes changed since recording is refused (`StaleShardError`) rather than
  mapped to the wrong offsets.
- A recording that ran, loaded, read or listed a file that differs from its commit builds **no map**,
  names the file, and leaves the map already there. Its line numbers and behaviour are those of
  bytes the commit does not hold, and an edit reverted later shows in no diff. `collect` still
  returns the test result, or an error when `requireClean` is set. Commit or revert the file, or ignore it in git if a test writes it. A
  file counts if it differs from the map's commit at build time, which includes a commit made since
  the recording, or from HEAD when the run started: `collect` and `run` note those files in a
  `<stem>.start.json` beside the shards, which `gc` prunes with them. It also counts when the
  recording reached it another way: a read joined to its source by a source map or a projection, a
  `package.json` beside or above code that ran, a symlink standing for a file (or a directory) that
  ran, a git submodule or nested repository with edits, and a tracked file the tests read, in a test
  or outside one, that held other bytes at any read than it does at build time (an edit made and
  undone during the run; a test's own writes to a file through `fs` are not such an edit, a child
  process's are). A refused `collect` removes the shards and note it wrote, so they do not
  block the next build, with or without `requireClean`. `cbd build` stops with an error when
  `git status` itself fails, rather than treating the tree as clean.
- A map that is dirty only in other files, or older than `maxAgeCommits`, warns, and with `strict`
  escalates to all.
- An **incremental** map carries a test that was not re-run only when its spec file is unchanged and
  every function it ran in a changed file can be found there again, none of them module-level code. A
  file whose evidence could not be carried is marked partial, and any change to it runs everything.
- Every answer carries its reasons; `cbd explain` turns them into named tests and functions.

### What selection assumes

**A test runs the same code each time.** A map holds what the recorded run executed. A test that can
take another path (unseeded random input, the clock, timing and retries, a warm or cold cache, test
order) may run a function later that the recording did not, and a change to that function does not
select it. cbd cannot tell this from one run. For tests that vary:

- fix the input: seed the generator, set the clock;
- or select them on every change, with an `alwaysSelect` entry that has no `when`.

To find them, `cbd collect --no-select --repeat 3 -- <command>` records the command three times into one map, and
`cbd build --variance` then lists the links that were not in every recording. The union lasts only
until a later build records the test again, and a clean report does not prove a test never varies.

## Dogfooding

This repository records and selects against its own suites. `cbd.config.json` at the root scopes
the map to `packages/*/src`, the packages' tests and the fixture.

```sh
pnpm dogfood:record     # record every workspace suite, then build the map for HEAD
pnpm dogfood:select     # what a change reaches — same flags as `cbd select`
```

Each package's japa runner installs the adapter only when `CBD_SHARD` or `CBD_SELECTION` is set, so
an ordinary `pnpm -r test` — and CI — does not depend on the adapter being built. Recording sets
`CBD_INCLUDE_SELF=1`, because the suite is CBD's own code: the default self-root floor would
otherwise keep every `packages/*/src` script out of the map.

The adapter packages are in `alwaysAll`: their suites drive mocha, Vitest, Jest and `node:test` in
child processes, which the recorder cannot see, so a function-body change there has no truthful
subset answer.

## Documentation

- [`CBD.md`](CBD.md) — the design: the model, the safety rules, adapters, the map and shard formats.
- [`arch/decisions/`](arch/decisions/) — the decision records (ADRs) behind the design.
- [`arch/log.md`](arch/log.md) — the implementation and measurement log.
- [`RELEASING.md`](RELEASING.md) — how packages are published.

## Status

CBD is under active development. The core map and selection rules are stable enough to use; the
adapter seam (`@spikedpunch/cbd/adapter`) is explicitly unstable and may change as new runners are
added.
