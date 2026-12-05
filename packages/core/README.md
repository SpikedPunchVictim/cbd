# @spikedpunch/cbd

The framework-neutral core of [CBD](https://github.com/SpikedPunchVictim/cbd): it turns recorded test
windows into a per-commit **coverage map**, diffs a change against that map, and answers which tests
a change can affect.

Most projects use the [`cbd` CLI](https://www.npmjs.com/package/@spikedpunch/cbd-cli) or a runner
adapter. This package is the library underneath both:

- the map model and its queries (functions, lines, tests, buckets, statistics);
- `createCbd`, the stable API: `build`, `select`, `explain`, `reaches`, `stats`, `verify`;
- the shard parser and build-time resolution;
- the adapter seam (`@spikedpunch/cbd/adapter`) used by the framework adapters.

## Install

```sh
pnpm add -D @spikedpunch/cbd
```

You also need an adapter for your test runner and, normally, the CLI. See the
[root README](https://github.com/SpikedPunchVictim/cbd#packages).

## Library use

```ts
import { createCbd, loadConfig } from '@spikedpunch/cbd'

const root = process.cwd()
const cbd = createCbd(loadConfig(root)?.config ?? { root })

// A map must exist first: `cbd collect` records one, or build one from shards.
const { selection, selected, map } = cbd.select({ since: 'origin/main' })

if (selection.mode === 'all') {
  console.error('run everything:', selection.reasons)
} else {
  for (const test of selected) console.log(test.title)
  // Also run every test in each of these.
  console.log(selection.files ?? [])
}
```

`select` diffs the map's commit against the working tree by default, and returns:

- `selection.mode` — `subset` or `all`;
- `selection.tests` — indices into the map;
- `selected` — the resolved `{ title, file }` entries, including tests owed from earlier failures, which `selection.tests` leaves out;
- `selection.files` — test files that must run whole, whether or not any test in them is in `selected`;
- `selection.reasons`, `unmapped`, `untested`, `warnings` — why, in data; `notes` says why an answer is wider than it could be (sound, not doubtful);
- `selection.warningDetails` (`{ code, message, path? }`) and `selection.paths` (one disposition per changed path);
- `map` — the commit, age, path and shard list the answer came from.

Options: `since` (default: the map's commit), `worktree` (default `true`), `strict`, `allow` (warning codes `strict` accepts), `commit`, `changes`, `split`, `order`.
Selection rules (`include`, `alwaysAll`, `alwaysSelect`, `unknownPolicy`, `betweenPolicy`, `maxAgeCommits`, …) live in
`select`'s config and come from the config given to `createCbd`; `loadConfig` reads
`cbd.config.json`, and `createCbd` does not do that itself.

### Verbs

| Verb | Answer |
| --- | --- |
| `build(options?)` | Merge the commit's shards into `.cbd/maps/<commit>/map.json`. |
| `select(options?)` | Which tests the change reaches: `subset` or `all` with reasons. |
| `explain(target)` | For a file or line: its functions and the tests that reach them. |
| `reaches(test, target)` | The inverse: does one test reach this file or line? |
| `reachesRows(rows)` | The tests that reach any line of each row, for a batch query. |
| `stats(options?)` | Map size, untested files, tests per file/function, widest files. |
| `verify(selection, changes, outcomes)` | Pure check of a selection against supplied outcomes. |
| `doctor(options?)` | What stands between the map and a narrow answer: coded findings. |

```ts
const build = cbd.build() // HEAD; `commit` takes a full sha
const stats = cbd.stats()
const answer = cbd.explain('src/router.ts:42')
const inverse = cbd.reaches('handles a refund', 'src/payments.ts', { file: 'tests/refund.spec.ts' })
```

## Recording

The core does not run a suite. Two things feed it:

1. **An adapter** for your runner. Adapters translate lifecycle events into `Recorder` windows and
   write shards; they live in `@spikedpunch/cbd-japa`, `-mocha`, `-vitest`, `-jest` and `-node-test`.
2. **The instrument module**, for code in another Node process (a server the tests drive):

   ```sh
   NODE_OPTIONS="--import @spikedpunch/cbd/instrument" \
   CBD_SOCKET_DIR=/tmp/cbd-sockets \
   node server.js
   ```

   The instrument answers `take` requests over the socket named by `CBD_SOCKET_DIR`. The japa adapter
   records it automatically when that variable is present. Deployed copies can be mapped back to the
   checkout with `CBD_RELOCATE_FROM` / `CBD_RELOCATE_TO`; set them where the run records and each
   shard carries its own rule, so several lanes build together. Tests that ran code git ignores are
   selected on every change.

State lives under `.cbd/` by default: `shards/<run>.ndjson` and `maps/<commit>/map.json`.

## Adapter authors

`@spikedpunch/cbd/adapter` is the Tier 2 seam:

```ts
import {
  Recorder,
  FileSink,
  inProcessSource,
  parseShard,
  resolveShard,
  scanFromEnv,
  readSelectionPlan, // titles and whole files; `readSelection` refuses whole files
} from '@spikedpunch/cbd/adapter'
```

It exports the sources (`inProcessSource`, socket and inspector sources), the recorder and sinks, the
shard parser/resolver, the normalizer, projection/relocation helpers, and the environment readers.
**This surface is explicitly unstable**; the stable contract is the package root.

## Safety

The core refuses to guess:

- a changed file the map has not seen escalates to `mode: all`;
- a shard whose recorded bytes no longer match the file is refused (`StaleShardError`);
- a failed test's window does not enter the map; the map lists it, and every subset selection names
  it until a recording shows it passing or its file is gone;
- a test cut off by a failing hook is recorded as failed (`Recorder.testCutOff`), so it is not left
  out of the map;
- `@between` activity is unattributable and runs everything unless `betweenPolicy` is `ignore`;
  load and teardown code selects the tests that loaded the file;
- coverage lost with a dead service process makes the map run everything. A process stopped by
  `SIGKILL`, or by `SIGTERM` without a handler, writes nothing at exit; give an instrumented service
  `process.once('SIGTERM', () => process.exit())` if the suite stops it that way;
- stale or dirty maps warn, and escalate under `strict`.

Maps built before 1.0.0 are not read.

## Documentation

- [CBD.md](https://github.com/SpikedPunchVictim/cbd/blob/main/CBD.md) — the design and the selection
  rules.
- [arch/decisions](https://github.com/SpikedPunchVictim/cbd/tree/main/arch/decisions) — the ADRs.
- [Root README](https://github.com/SpikedPunchVictim/cbd#readme) — setup for every runner.
