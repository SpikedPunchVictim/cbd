# @spikedpunch/cbd-vitest

The [Vitest](https://vitest.dev) adapter for [CBD](https://github.com/SpikedPunchVictim/cbd). One setup
file turns a normal Vitest run into per-test coverage windows and narrows the run to selected tests.

## Install

```sh
pnpm add -D @spikedpunch/cbd-vitest @spikedpunch/cbd @spikedpunch/cbd-cli
```

Peer dependency: `vitest >=3.2 <6`. Validated on Vitest 3.2, 4.1 and 5.0.

## Setup

```ts
// vitest.config.ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['@spikedpunch/cbd-vitest/setup'],
  },
})
```

This is the complete config change; there are no CBD variables in it. With `CBD_SHARD` unset — a
plain `vitest run` — the setup is inert, so the line can be committed. You normally do not set the
variable: `cbd collect` does.

## Recording and selecting

```sh
pnpm exec cbd collect -- pnpm vitest run
pnpm exec cbd select
```

`cbd collect` sets `CBD_SHARD` and `CBD_COMMIT` for the run (and `CBD_SELECTION` for a subset), then
builds the map.

To record without `collect`, set both variables yourself. `CBD_SHARD` is a **base path**, not a file
the adapter appends to: it writes one shard per spec file beside it, e.g.
`run.math.spec.ts.1a2b3c4d.ndjson`.

```sh
mkdir -p .cbd/shards
CBD_SHARD=.cbd/shards/run.ndjson \
CBD_COMMIT="$(git rev-parse HEAD)" \
pnpm vitest run
pnpm exec cbd build
```

The setup file runs **once per test file**, creating one in-process source and **one shard per file**.
That lets several Vitest workers run in parallel without appending to one another's file, and a worker
killed mid-file leaves a shard with no footer (refused) rather than a corrupted run artifact. The
file's import phase is recorded in `@load`.

Selection is applied by skipping an unselected test in `beforeEach`, before its window opens. Vitest's
`-t` is a regex and arbitrary titles cannot be pasted into one safely. A statically skipped test opens
no window.

Add the reporter if the run is ever narrowed, or if a spec file has all its tests skipped:

```ts
export default defineConfig({
  test: {
    setupFiles: ['@spikedpunch/cbd-vitest/setup'],
    reporters: ['default', '@spikedpunch/cbd-vitest/reporter'],
  },
})
```

It does two things:

- **A selection that ran nothing fails the run.** Vitest exits 0 for an all-skipped run, so a
  selection naming tests the suite no longer has would pass. Selected tests that their own source
  skips (`.skip`, `.todo`) do not fail it, except under `-t`, a tag filter or `.only`.
- **A wholly skipped spec file can be built.** Vitest runs no hook for such a file, so the setup
  file cannot end its shard and `cbd build` refuses the run. The reporter ends it. It leaves it
  alone after `--bail` or an abort cut the run short, and under `-t` or a tag filter: a file that a
  filter emptied is still refused.

## Notes

- Identity is the full suite path plus the test name (`outer > inner > adds`), with the file carried
  separately, so same-named tests in one file stay distinct. Vitest 4+ reports `fullTestName`; Vitest
  3 uses the suite chain.
- A failed test's window does not enter the map.
- Vitest marks `.skip`, a filtered-out test and a neighbour of `.only` alike, so the adapter does not
  say which tests the file itself skips. A build therefore carries any of them the earlier map holds,
  as a `-t` run needs, and one over a file with skipped tests does not count as a full recording for
  `maxUpdates`. `cbd build --full` drops them.
- Disable Vitest's own `@vitest/coverage-v8` during a collection: two coverage sessions on one isolate
  interfere.
- `--reporter` on the command line replaces the config's reporters, cbd's with them, and nothing can
  warn you: a narrowed run that ran nothing then passes. Add
  `--reporter=@spikedpunch/cbd-vitest/reporter` beside yours.
- A failing run under `--bail` leaves the shard incomplete and `cbd build` refuses it. Concurrent
  tests are refused while recording.
- A separately started service is **not collected** by this adapter; with `CBD_SOCKET_DIR` set it
  warns. A file only the service runs is unknown to the map and runs everything, but a file the tests
  also run selects only the tests that ran it in the test process. Cover service code with
  `alwaysAll` or `alwaysSelect`.

See [CBD.md](https://github.com/SpikedPunchVictim/cbd/blob/main/CBD.md) for the model and the
[root README](https://github.com/SpikedPunchVictim/cbd#readme) for the CLI and config.
