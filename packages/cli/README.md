# @spikedpunch/cbd-cli

The `cbd` binary for [CBD](https://github.com/SpikedPunchVictim/cbd): record a coverage map, ask which
tests a change reaches, and explain the answer.

```sh
pnpm add -D @spikedpunch/cbd-cli @spikedpunch/cbd
# plus the adapter for your runner, e.g. @spikedpunch/cbd-japa
```

## Commands

```sh
cbd --version
cbd build   [--commit <sha>] [--partial] [--incremental [--base <sha>]] [--full] [--variance]
cbd select  [--since <ref>] [--no-worktree] [--strict [--allow <code>]] [--commit <sha>]
            [--patch <file.diff> | --change <path>:<start>[-<end>]]
            [--emit-selection <path>] [--emit-selection-dir <dir> --suite <name>=<glob,...> ...]
            [--order impact] [--split <i>/<n> [--split-key <key>]] [--format text|json|summary]
cbd explain <file>[:<line>] [--format json]
cbd reaches <test-title> <file>[:<line>] [--file <test-file>] [--format json]
cbd stats   [--selections] [--commit <sha>] [--format json]
cbd flaky   [--format json]
cbd collect [--no-select] [--no-build] [--shard <path.ndjson>] [--incremental [--base <sha>]]
            [--target <host:port|ws://url> [--allow-remote]] [--require-service]
            [--require-selected] [--allow-failures] [--repeat <n>] -- <test command>
cbd begin   [--no-select] [--format json]
cbd run     [--label <name>] -- <test command>
cbd finish  [--no-build] [--require-selected] [--allow-failures] [--format json]
cbd update  --suite <name>=<glob,...> ... [--require-selected] [--allow-failures]
            -- <command with {suite}>
cbd verify  [--shadow] [--since <ref>] [--format json] -- <full test command>
cbd doctor  [--commit <sha>] [--format json]
cbd gc      [--keep <n>] [--format json]
```

The root is, within the git top level, the nearest directory upward containing a `cbd.config.json`,
else the git top level itself; outside git, the nearest config, else the working directory. A config
above the git top level is not used. `--root` overrides it. The config is `<root>/cbd.config.json` unless
`--config` names another; a missing default config means safe defaults, a missing explicit one is an
error. `cbd --version` prints the CLI and core versions, and `select --format json` carries
`cbdVersion`.

### `cbd collect`

Runs the test command with `CBD_SHARD` and `CBD_COMMIT` set, optionally narrows it with
`CBD_SELECTION`, then builds the map in the same process.

```sh
pnpm exec cbd collect -- pnpm test
pnpm exec cbd collect --no-select -- pnpm test   # full recording, never narrow
```

Select and build are on by default once collection is asked for; `--no-select` and `--no-build` turn
each off. On a repository's first run there is no map, so the honest answer is a full recording, not
an error. An interrupted child leaves a shard with no footer, which is refused rather than built.

A run that selected a subset rebuilds the map incrementally from the map the selection read, so the
tests it skipped stay in the map (the explicit `--incremental` and `--base` still work). A run whose
test command exits non-zero builds no map and says so, leaving any existing map as it was: the
failed tests are not recorded as passing, and a map without them would stop selecting them. `--no-select` runs without narrowing and
builds as a plain `cbd build` does.

A suite with known failures can still keep its map current: `--allow-failures` (on `collect` and
`finish`) builds incrementally on the earlier map when every failed command recorded a failed test.
The failed tests stay owed, and the exit status stays non-zero. It still builds nothing when a
command crashed, was killed, or exited non-zero with every recorded test passing, or when there is no
earlier map to fill in what the failed run left out. A spec file that fails to load leaves a Jest,
Vitest, japa or `node:test` recording incomplete, so the build refuses it with or without the flag.

A plain `cbd build` whose shards leave out a spec the nearest map knows, or a test a spec declared
and did not skip, is incremental too, so an unfinished run forgets nothing. `node:test` declares no
tests, so pass `--incremental` when building from a selected run there. `cbd build --full` builds from the shards alone.

After a run of a subset, `collect` (and `finish`) lists each selected test that did not run and why:
skipped, no longer declared in its file (renamed or deleted; adapters other than `node:test` say),
nothing from its file ran, or simply did not run. A runner that filters out a selected test still
exits `0`, so this is where it shows. By default it is a report only. `--require-selected` (on
`collect` and `finish`) exits `1` when a selected test or file did not run, apart from a test
reported as skipped or no longer declared; the map is still built. Under Jest and Vitest a test your
own name filter leaves out is reported as skipped, so the flag does not catch that. Under
`node:test` a renamed or deleted test reads as simply not run, so the flag fails until a full
recording drops it.

The adapters are inert unless `CBD_SHARD` is set, so the same `test` script works for ordinary runs
and for `cbd collect`.

### `cbd select`

Diffs the map's commit against the working tree (or `--since <ref>` / `--no-worktree` for `HEAD`) and
prints the tests to run, with the reasons.

```sh
pnpm exec cbd select
pnpm exec cbd select --since origin/main --format json
```

Exit codes are part of the interface:

| Exit | Meaning |
| --- | --- |
| `0` | A subset was selected. |
| `3` | The answer is "run all"; the reason is printed. |
| `1` | Failure (no map, stale shard, git error). |
| `2` | Bad arguments. |

A script can therefore branch without parsing output:

```sh
pnpm exec cbd select
status=$?
case $status in
  0) run_selected_only ;;
  3) run_everything ;;
  *) exit "$status" ;;
esac
```

#### Answers a script can act on

`--format json` carries, beside the sentences:

- `selection.warningDetails` — `{ code, message, path? }` for each warning. Codes are stable:
  `changed-test-file`, `ignored-by-policy`, `unknown-always-select`, `dirty-map`, `old-map`,
  `chain-expired`, `stale-policy`, `emit-check-skipped`. `--strict --allow <code>` (repeatable) keeps
  the subset when every warning has an allowed code. `stale-policy` and `emit-check-skipped` are
  advisory: `--strict` does not escalate on them.
- `selection.paths` — one `{ path, disposition }` for every changed path (a rename is both):
  `selected` (with `tests`, the number this path selected), `untested`, `unmapped`, `unchanged` (the
  runtime module scope did not change), `ignored` (`why`: `include` or `unknownPolicyFor`) or `all`
  (`why`: the reason). Read `mode` first: some causes of `all` belong to no path.

#### Sharing a subset between CI jobs

```sh
pnpm exec cbd select --split 2/4 --emit-selection sel.json
```

Job 2 of 4 gets its share: whole test files, balanced by the durations in the map, divided the same
way on every machine that has the same commit and map.
Give every job the same map and the same tree, or a test file can land in no job. To check it, take
the key from one `cbd select --split 1/<n>` before the jobs start (it is on stderr, and `splitKey` in
`--format json`) and pass `--split-key <key>` to every job: a job that divided the tests differently
exits `1` and writes no selection. A share can be empty (exit `0`, no selection
file): skip the run. An `all` answer is not split, so every job runs everything. `selection.reasons`
and `selection.paths` still describe the whole selection. Build one map from all the jobs' shards.

#### One selection file per suite

```sh
pnpm exec cbd select --emit-selection-dir .cbd/suites --suite api=tests/api/** --suite web=tests/web/**
```

Writes `<name>.json` for each suite whose globs match a selected test file, and `_other.json` for
selected tests no suite claims, so together they are the whole answer. A suite with nothing selected
gets no file: skip it. Exit `3` means run everything, and then no file is written.

### `cbd explain` and `cbd reaches`

`explain` answers "what reaches this file or line?": the functions and the tests whose windows touched
them. `reaches` answers the inverse for one test, which is useful when reading a test or asking a
mutation-testing question.

```sh
pnpm exec cbd explain src/router.ts:42
pnpm exec cbd reaches 'handles a refund' src/payments.ts --file tests/refund.spec.ts
pnpm exec cbd reaches 'handles a refund' src/payments.ts --format json
```

With a line, `explain` also runs the selection `cbd select --change <file>:<line>` would run and,
when that selection is more than the tests listed, prints `select would run N tests:` with each
reason and its count: load observers for a line at module scope, reads, opaque dependencies,
`alwaysSelect`, `emitCheck`. `--format json` carries the same answer as `selection`. A function line
that select answers with exactly the listed tests prints as before.

A bare title that names more than one test is refused; `--file` picks one.

### `cbd stats`

Summarises a map: tests, mapped functions, reached and seen files, untested files, bucket sizes, tests
per test file, functions per file, tests per function, and the widest files. `--format json` prints
the same object, with `perTestFile`: for each test file the map holds, `tests` mapped, `nonGreen`
(failed or still owed a run) and `complete`. A file that is not listed was never recorded.

`stats --selections` answers "why does it keep running everything?". `select`, `collect` and `begin`
each append a line to `.cbd/selections.ndjson` (not `select --change`), and this counts them: how
many answered `all`, and for each cause how often, with the files it was most often about. The log
is per checkout and keeps about its last megabyte.

### `cbd build`

Merges shards into a map. By default it takes the shards under `.cbd/shards` whose header names the
target commit, so a stale shard from an earlier run does not leak into a new map. `--partial` accepts a
shard with no footer (an interrupted run) when that is deliberate. The test files in it are marked
unfinished: each runs whole on any in-scope change until a complete recording of it. A file the run
never reached is not known to be missing.

Shards of other commits are left out, named in the output and in `skippedShards` with `--format json`;
the exit code stays 0. If your script empties the folder before recording, treat any as a failure:
HEAD moved while it recorded.

### `cbd begin`, `cbd run`, `cbd finish`

`collect` in three steps, for a suite that is more than one test command:

```
cbd begin                                  # select, and remember HEAD and the base map
cbd run --label unit -- npm run test:unit  # one per command; they may run in parallel
cbd run --label api  -- npm run test:api
cbd finish                                 # one map from all of them
```

Each `run` gets its own shard and the same selection, and exits with the command's status; when
nothing was selected it does not start the command. `finish` builds nothing, and exits non-zero, if a
command failed or recorded no shard, if HEAD moved, or if the tree has uncommitted changes; rerun a
failed command under the same `--label` and finish again. It lists the tests that failed and the
selected tests no command ran (`--format json` for a script). `--no-build` reports only, and
`begin --no-select` runs without narrowing; if a spec the earlier map knows records nothing, its
tests are carried over, not dropped (`cbd build --full` starts clean). There is one session per checkout: `begin` replaces it.

A test file added or moved since the earlier map, that no command loaded, is listed as `never run`.
The map keeps it: every later selection with a change to answer runs it whole until it has run, and
`--require-selected` fails `finish` for it. It is recognised by `testFiles` and by defining
tests, so narrow `testFiles` if other files are listed. Build output that git ignores counts for the
spec of the same name. Where several specs share a name and fewer outputs of it ran, cbd cannot tell
which they came from and lists each one it did not see loaded.

### `cbd update`

Keeps a map up to date without a full run. It is `begin`, one `run` per suite and `finish`, in one
command: describe the suites, and say how to run one.

```sh
pnpm exec cbd update --allow-failures --require-selected \
  --suite unit='tests/unit/**' --suite api='tests/api/**' \
  -- npm run test:{suite}
```

It runs the command once for each suite that has a selected test, with `{suite}` replaced by the
suite's name, and every suite when the answer is "run all" or there is no map yet. Suites run one
after another. An edited test file is run whole, whatever `testFilePolicy` says (`"all"` stays
`"all"`), so a test the edit added runs in this update.

Give every test file a suite. A glob is matched against a test file as the map names it, which for
a suite run from compiled output is the output. `update` stops before running anything if:

- the tree has uncommitted or untracked files, or a file outside the root that the map saw run has
  changed (one that tests only read is caught when the map is built);
- the answer is "run all" and a test file the map knows is in no suite, including one that never ran
  and compiled output that is not built yet;
- none of the selected tests is in a suite.

If only some selected tests are in no suite, they are listed as not run and stay owed.

A suite whose spec files were all deleted is not run, so its runner does not fail for want of a test.

`--allow-failures` and `--require-selected` mean what they do for `finish`. When no map is built
because a command failed, the session stays: rerun that suite with `cbd run --label <name>` (the
suite's name, with punctuation written as `-`), then `cbd finish`. When nothing is selected, nothing
runs and the map stays at its commit.

Run one update at a time in a checkout. A second `begin` or `update` replaces the session, and the
first then stops without building a map.

### Repeating a recording

`cbd collect --repeat <n> -- <command>` runs the command `n` times and builds one map from every
run, for suites whose tests do not reach the same code each time. It stops at the first failing run
and answers its status; nothing is built then, unless `--allow-failures` can build.

`cbd build --variance` says how unstable those recordings were: per test file, how many functions a
test reached in only some of its recordings (`--format json` names each one). It compares only tests
recorded more than once, and says so when there are none.

### `cbd verify`

Measures selection before you trust it. It selects for the changes since the map's commit (or
`--since <ref>`), runs the command you give it, which must be the **whole** suite, and lists each
failing test the selection would have skipped.

```sh
pnpm exec cbd verify --since origin/main -- pnpm test
```

Exit `0` means no failing test was left out; `1` means one was, or that nothing could be verified (no
test recorded, a recording cut short, a failing command with no recorded test failure, or a failing
command where a test file the map knows and the selection skips recorded nothing). A test
that fails whatever the change is reported too. It builds no map. With `--format json` the command's
stdout goes to stderr, and the report is `{ mode, selected, ran, failed, missed }`.

**Shadow mode.** `cbd verify --shadow` can stand in for the test step while you decide whether to
trust selection: it exits with the command's own status whatever the verdict, and still runs the
suite when nothing can be verified (no map yet, say). Every verdict is logged, and
`cbd stats --selections` reports how many runs had a miss.

### Comparing two maps

```sh
pnpm exec cbd select --commit <a> --against <b> --format json
```

What each of the two maps chooses for the changes since `<a>` (or `--since <ref>`): `base`,
`against`, `onlyBase`, `onlyAgainst`. It checks that a chain of partial updates still selects what a
full recording does. The last two are empty when either side answers `all`, so read `mode` first.

### `cbd doctor`

Lists what stands between the map and a narrow answer you can trust, one finding per line (`--format
json`: `{ map, findings: [{ code, message, paths? }] }`). Codes: the selection warning codes that
apply with no change at all (`dirty-map`, `old-map`, `chain-expired`), `unhealthy`, `partial-chain`,
`partial-paths`, `unfinished-files`, `stale-policy`, `owed-tests`, `unseen-code` and `no-service-shard`. It always
exits `0` when it has a map to read.

### `cbd flaky`

Compares the maps the repository keeps and lists each test whose outcome changed between two of them
although nothing it touched, nor its test file, changed in between. It reports only.

### `cbd gc`

Keeps the newest `--keep` runs of each kind (default 10) under the state directory, always keeps the
map `select` would use from this checkout and from every local branch and worktree head, and touches
nothing else in `.cbd`. A run's shards (one per test file for
Jest, Vitest and node:test) are grouped by their run name and kept or removed together; only
directories named like a commit and holding a `map.json` count as maps.

## Typical workflows

**First recording**

```sh
pnpm exec cbd collect -- pnpm test
```

**Inner loop**

```sh
pnpm exec cbd select            # what does my working-tree change reach?
pnpm exec cbd select --since origin/main
```

**CI**

```sh
pnpm exec cbd select --since origin/main --format json   # optional: ask first, branch on exit code
pnpm exec cbd collect -- pnpm test                       # selects, runs the subset, updates the map
```

**Inspect**

```sh
pnpm exec cbd stats
pnpm exec cbd explain src/router.ts:42
```

## Configuration

The CLI reads the same `cbd.config.json` as the library:

```json
{
  "$schema": "./node_modules/@spikedpunch/cbd/cbd.config.schema.json",
  "include": ["src/**", "tests/**"],
  "alwaysAll": ["data/**"],
  "maxAgeCommits": 50,
  "strict": false
}
```

See the [root README](https://github.com/SpikedPunchVictim/cbd#the-config-file) for every key.

## Requirements

Node.js 22+ and `git` on `PATH`. The CLI depends on `@spikedpunch/cbd`; the runner adapter is a
separate package.
