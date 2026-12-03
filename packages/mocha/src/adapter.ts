/**
 * The mocha adapter: per-test coverage windows, taken from root hooks.
 *
 * Mocha is a friendlier host than japa here, in one way that changes the *output*
 * rather than just the plumbing.
 *
 * `mocha.rootHooks()` is not a special mechanism: it attaches ordinary
 * `beforeEach`/`afterEach` hooks to the ROOT suite (mocha/lib/mocha.js). Mocha
 * runs root hooks outermost, so the window they bound contains the test *and*
 * that test's own suite-level `beforeEach`/`afterEach`. japa could not give us
 * that — `group.each.setup` runs between one test's end and the next one's start,
 * so whatever it touched was unattributable and had to be filed under `@between`
 * (A3 finding 3, and the `@between` inflation that came with it). Here, setup a
 * test caused is attributed to the test that caused it, which is both tighter and
 * more honest about what the suite is doing.
 *
 * The two other differences are conveniences. `Mocha.prototype.run` is the single
 * funnel every run passes through, so one patch suffices and the consumer's test
 * files are untouched. And mocha does not call hooks it does not await, so there
 * is no analogue of A0 F1 — `takeSync()` is used anyway, because it is exact and
 * being certain costs nothing.
 *
 * The three pieces are deliberately separate: `beginShard` wants to run as early
 * as possible, `installMochaAdapter` can only run once a mocha instance exists,
 * and `statusOf` is pure and can be tested on its own.
 */
import {
  Recorder,
  type ScanOptions,
  type ShardSink,
  type Source,
  type TestStatus,
  realpath,
} from '@spikedpunch/cbd/adapter'
import type Mocha from 'mocha'
import { withSelfRoot } from './self.js'

/** Everything the adapter needs that it cannot work out for itself. */
export interface AdapterWiring {
  source: Source
  sink: ShardSink
  commit: string
  /**
   * The record-time filters: `prefilter` and `selfRoots` decide which scripts
   * enter the shard. Projection and include/exclude are applied by `cbd build` in
   * a v2 shard (ADR-0002), so the build needs the same rules.
   */
  scan?: ScanOptions
  /**
   * `'group'` records one window per mocha suite instead of two per test.
   *
   * Opt-in, because it is the adapter that knows a `suite end` is a boundary it
   * can report. The recorder takes nothing at a test boundary in this mode; a
   * group that never closes is flushed at `runEnd`.
   */
  granularity?: 'test' | 'group'
}

export interface InstalledAdapter {
  readonly recorder: Recorder
  /**
   * Writes the shard footer.
   *
   * Must run before the process exits. Mocha's own exit is
   * `process.exit(failures ? 1 : 0)` *inside* the callback passed to `run`, so
   * that callback is the only point guaranteed to be ahead of it — which is why
   * the footer is written here rather than from an `afterAll` hook.
   */
  finish(): Promise<void>
}

/**
 * Creates the recorder and writes the shard header.
 *
 * Called as early as possible — from `--import`, before the consumer's entry
 * point exists — for the reason the japa adapter does the same: a run that dies
 * while importing its test files should still leave evidence of how far it got,
 * rather than an empty file indistinguishable from never having started.
 *
 * It deliberately takes no window. Importing the test files *is* the `@load`
 * activity, and it has not happened yet; the load window closes at the first
 * test's start, where the Recorder captures it.
 */
export function beginShard(wiring: AdapterWiring): Recorder {
  // The adapter's own files run inside the windows it takes; exclude its package
  // from the scan at the one funnel every mocha recorder passes through (`cbd-qly`).
  const recorder = new Recorder({ ...wiring, scan: withSelfRoot(wiring.scan) })
  recorder.runStart()
  // Test files import after this funnel; module-scope reads belong to their tests.
  recorder.specStart(null)
  return recorder
}

/**
 * Mocha's outcome vocabulary, mapped onto the recorder's.
 *
 * Measured rather than assumed: mocha *does* run root hooks for a pending test, so
 * a skipped test arrives here with `state` undefined — indistinguishable from a
 * test that started and never finished. Both are `skipped`. That is japa's trap in
 * different clothing (A3 finding 2, where a skipped test emitted start and end with
 * `hasError: false`), and it is the reason this mapping reads the pending flag
 * first rather than trusting the state that is present.
 *
 * Amendment 5 is why it matters: a test that did not run must never be filed as one
 * that did. A skipped test reported as passing carries an empty window, which reads
 * as the confident and entirely wrong answer "no test reaches this code".
 */
export function statusOf(test: { pending?: boolean; state?: string }): TestStatus {
  if (test.pending === true) return 'skipped'
  if (test.state === 'failed') return 'failed'
  if (test.state === 'passed') return 'passed'
  return 'skipped'
}

/** Tests an `afterEach` reported, so the end of the run does not report them again. */
const reported = new WeakSet<object>()

/**
 * The hook pair, as a plain object.
 *
 * Split out from `installMochaAdapter` so the window boundaries can be exercised
 * directly, without an inspector session or a child process.
 */
export function mochaWindowHooks(recorder: Recorder): {
  beforeEach(this: Mocha.Context): void
  afterEach(this: Mocha.Context): void
} {
  return {
    beforeEach(this: Mocha.Context): void {
      const test = this.currentTest
      if (test === undefined) return
      recorder.testStart(test.fullTitle(), absolute(test.file ?? null))
    },
    afterEach(this: Mocha.Context): void {
      const test = this.currentTest
      if (test === undefined) return
      reported.add(test)
      // No state and not pending: a `beforeEach` threw before the body ran.
      const status = test.pending !== true && test.state === undefined ? 'failed' : statusOf(test)
      recorder.testEnd(test.fullTitle(), status, test.duration)
    },
  }
}

/**
 * Installs the window hooks on a mocha instance.
 *
 * Synchronous on purpose: `Mocha.prototype.run` is synchronous, so anything
 * patching it must be finished before it returns.
 */
export function installMochaAdapter(mocha: Mocha, recorder: Recorder): InstalledAdapter {
  mocha.rootHooks(mochaWindowHooks(recorder))
  // A recorder built for group granularity takes nothing at a test boundary, so an
  // adapter that never reports the suite end would hand back a shard with no windows.
  // `run` is wrapped on the instance because the runner only exists once it returns.
  const run = mocha.run.bind(mocha) as (...args: unknown[]) => Mocha.Runner
  mocha.run = ((...args: unknown[]): Mocha.Runner => {
    const runner = run(...args)
    attachGroupEnd(runner, recorder)
    attachCutOff(runner, recorder)
    return runner
  }) as Mocha['run']
  return {
    recorder,
    async finish() {
      // Outside every test window: transformed-script coordinates are fetched here.
      await recorder.runEnd()
    },
  }
}

/**
 * One window per suite, when the recording asked for group granularity.
 *
 * The listener is inert in per-test mode (`groupEnd` is a no-op there). Mocha emits
 * `suite end` from its own event loop and does not await or catch a listener, so a
 * throw from the recorder (a sink that cannot write) would be an uncaught exception
 * that kills the run with no footer. One line on stderr is the non-fatal answer, as
 * in the japa adapter.
 */
export function attachGroupEnd(
  runner: { on(event: 'suite end', listener: () => void): unknown },
  recorder: Pick<Recorder, 'groupEnd'>,
): void {
  let reported = false
  runner.on('suite end', () => {
    try {
      recorder.groupEnd()
    } catch (error) {
      if (reported) return
      reported = true
      process.stderr.write(
        `cbd: a recorder step failed (${error instanceof Error ? error.message : String(error)}); ` +
          'this shard is incomplete and the build may refuse it.\n',
      )
    }
  })
}

/** The parts of a mocha runner that say which declared tests never ran. */
interface EndedRunner {
  on(event: 'end', listener: () => void): unknown
  suite?: Mocha.Suite
  _grep?: RegExp
  _invert?: boolean
}

/**
 * Reports the tests a run declared and never started: a failing `before` or
 * `beforeEach` hook, or `--bail`, drops them without an event. Unreported, they
 * would be absent from the map and no later change would select them.
 */
export function attachCutOff(
  runner: object,
  recorder: Pick<Recorder, 'testCutOff' | 'declared'>,
): void {
  const ended = runner as EndedRunner
  const byFile = new Map<string, { titles: Set<string>; skipped: Set<string> }>()
  const declare = (test: Mocha.Test): void => {
    const file = absolute(test.file ?? null)
    if (file === null) return
    const found = byFile.get(file) ?? { titles: new Set(), skipped: new Set() }
    found.titles.add(test.fullTitle())
    // A filtered-out test is not pending: this is `.skip` or `this.skip()`.
    if (test.isPending()) found.skipped.add(test.fullTitle())
    byFile.set(file, found)
  }
  // `.only` prunes the tree in place just before the run, after `run` has returned.
  // A test missing from `declared` reads as deleted, so list them all before that.
  const root = ended.suite as (Mocha.Suite & { filterOnly?: () => boolean }) | undefined
  const prune = root?.filterOnly
  if (root !== undefined && prune !== undefined) {
    root.filterOnly = () => {
      const all = (suite: Mocha.Suite): void => {
        suite.tests.forEach(declare)
        suite.suites.forEach(all)
      }
      all(root)
      return prune.call(root)
    }
  }
  ended.on('end', () => {
    const visit = (suite: Mocha.Suite): void => {
      for (const test of suite.tests) {
        declare(test)
        if (test.state !== undefined || test.isPending() || reported.has(test)) continue
        const grep = ended._grep
        if (grep !== undefined) {
          grep.lastIndex = 0
          if (grep.test(test.fullTitle()) === (ended._invert === true)) continue
        }
        recorder.testCutOff(test.fullTitle(), absolute(test.file ?? null))
      }
      for (const child of suite.suites) visit(child)
    }
    if (ended.suite !== undefined) visit(ended.suite)
    for (const [file, { titles, skipped }] of byFile) {
      recorder.declared(file, [...titles], [...skipped])
    }
  })
}

/** The map keys are realpaths, and the runner reports the path it was given. */
function absolute(file: string | null): string | null {
  if (file === null) return null
  try {
    return realpath(file)
  } catch {
    return file
  }
}
