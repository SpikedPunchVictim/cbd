# @spikedpunch/cbd-node-test

The [`node:test`](https://nodejs.org/api/test.html) adapter for
[CBD](https://github.com/SpikedPunchVictim/cbd). A preload module records one coverage shard per test
file and narrows the run to the tests a change reaches.

## Install

```sh
pnpm add -D @spikedpunch/cbd-node-test @spikedpunch/cbd @spikedpunch/cbd-cli
```

Requires **Node.js 22+**, the core's minimum (the adapter itself needs `TestContext.fullName` / `filePath`, from 20.16).

## Setup

```sh
node --import @spikedpunch/cbd-node-test/register --test \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=@spikedpunch/cbd-node-test/reporter --test-reporter-destination=stderr
```

Both flags are needed to record. The preload runs in each test file's process; the reporter runs in the
parent and is the only place that sees the tests a failing `before` hook cancels. Without the
reporter the preload records nothing and says so. A custom reporter replaces the default one, so
`spec` keeps the normal output.

With `CBD_SHARD` unset the preload is inert for recording, so the command can be committed and normal
runs are unaffected. Both ESM and CommonJS test files work.

## Recording and selecting

```sh
pnpm exec cbd collect -- pnpm test   # a script holding the command above
pnpm exec cbd select
```

`cbd collect` sets `CBD_SHARD` and `CBD_COMMIT` for the child run (and `CBD_SELECTION` for a subset),
then builds the map.

`node:test` runs each test file in its own child process by default, and the preload runs **before the
file is evaluated** — so each file gets one in-process source and one shard, and its import phase
lands in `@load`. Windows are the global `beforeEach` / `afterEach` hooks; the file's `after` hook
writes the footer.

Identity is `t.fullName` (`outer > inner > adds`), with `t.name` as a fallback on older Node. Status is
`t.passed`, which is true only after a passing body; anything else is failed. A `t.skip()` or
`t.todo()` called inside a body leaves `passed` true, so the adapter tracks those calls and records
the window as skipped.

## Selection

`node:test` has no runtime skip that stops a test body, the parent runner never loads user preloads,
and the child's harness reads its options before the preload runs. The adapter therefore re-executes
each test file once with `--test-name-pattern` and inherits the child's stdout, where the parent runner
expects TAP. The cost is one extra process per test file during a subset run.

- The pattern uses the runner's spelling: parts joined by single spaces, not CBD's ` > `.
- A `--test-name-pattern` the caller already set is left alone, with a warning; running more tests than
  selected is the safe direction.
- `--test-isolation=none` cannot produce a shard per file or re-execute a child, so the adapter warns
  and records nothing (the existing map stands; a changed file escalates).

A selection that matches no test filters out every test, and `node --test` exits 0 for that. With the
reporter in the command, such a run fails instead.

## Notes

- `node:test` does not say which tests a file declares, so a plain `cbd build` cannot tell that a
  selected run was partial. When you build from one yourself, pass `cbd build --incremental`.
  (`cbd collect`, `finish` and `update` do.)
- Statically skipped tests reach no hook and open no window.
- A test registered `{ todo: true }` reaches the hooks without a marker; it is recorded as passed with a
  hooks-only window, which can only over-select.
- A failed test's window does not enter the map.
- `node:test` cannot list the tests a file declares (those inside a skipped suite are never
  reported), so the adapter says neither which tests were renamed nor which are skipped. A renamed
  test that is owed a run stays owed until a full recording, and a partial update over a file with
  skipped tests does not count as a full one for `maxUpdates`.
- For the same reason a newly added test cannot be owed. Set `testFilePolicy: 'file'`, so that a
  changed test file runs whole; otherwise the new test is not in the map until a full recording.

See [CBD.md](https://github.com/SpikedPunchVictim/cbd/blob/main/CBD.md) for the model and the
[root README](https://github.com/SpikedPunchVictim/cbd#readme) for the CLI and config.
