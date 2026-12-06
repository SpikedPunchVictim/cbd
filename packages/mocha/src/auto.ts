/**
 * `NODE_OPTIONS="--import @spikedpunch/cbd-mocha/auto"` and mocha records itself.
 *
 * The same bargain the japa adapter makes: no `cbd` command to remember, and
 * nothing to add to the consumer's test files or npm scripts. japa handed its
 * adapter the emitter, so it needed no patch at all (A0 F7); mocha has no such
 * hand-off, so this patches the one method every mocha run goes through.
 *
 * `run()` is called *after* the test files have been imported — VS Code's
 * `test/unit/node/index.js` does its own loading and only then calls
 * `runner.run()` — but that is not too late. Mocha reads root hooks off the root
 * suite when the runner reaches each test, not when the suite was built, so hooks
 * added at `run()` time still bound every window.
 *
 * The top-level await is load-bearing rather than decorative. `run()` is
 * synchronous and cannot await an inspector connection, so the session is opened
 * here, while Node is still resolving the `--import` list — before the consumer's
 * entry point exists. Racing an async install against the first test instead
 * would risk opening that window late, and a window that opens late is missing
 * coverage, which under-selects.
 *
 * **Selecting and recording are independent**, as they are in the japa plugin. A
 * run can be narrowed without being recorded (`CBD_SELECTION` alone) or recorded
 * without being narrowed (`CBD_SHARD` alone). `cbd collect` sets both; a consumer
 * that never runs it sets neither, and the module is inert.
 *
 * **An inert process must not load the core.** Every child a test spawns inherits
 * `NODE_OPTIONS`, so this module runs in each of them; without a shard or a
 * selection there is nothing to do. Importing the core graph statically to
 * discover that cost 60 ms per child against 6 ms for a bare node, and a large
 * suite spawns hundreds (measured: 140 on VS Code's `vs/platform` scope, ~8 s of
 * the run's overhead). The core and the adapter are therefore dynamic imports
 * behind the branch that needs them, and only their types are static.
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Recorder } from '@spikedpunch/cbd/adapter'
import type { InstalledAdapter } from './adapter.js'
import { selectionPattern } from './selection.js'
import type Mocha from 'mocha'

/**
 * Find the consumer's mocha.
 *
 * It has to be *their* mocha, not ours: the adapter patches `Mocha.prototype`, and
 * `import Mocha from 'mocha'` in the consumer's runner only sees that patch if
 * both resolve to the same module instance.
 *
 * Under pnpm's strict layout the consumer's mocha is not reachable from a
 * repository root, so the search starts at the working directory and falls back
 * to this package's own copy — which is the one that answers when the adapter is
 * being exercised by its own tests.
 */
function resolveMocha(): typeof import('mocha') {
  const candidates = [
    process.env.CBD_MOCHA_ROOT === undefined
      ? null
      : join(process.env.CBD_MOCHA_ROOT, 'package.json'),
    join(process.cwd(), 'package.json'),
    fileURLToPath(new URL('../../package.json', import.meta.url)),
  ].filter((path): path is string => path !== null)

  const failures: string[] = []
  for (const base of candidates) {
    try {
      return createRequire(base)('mocha') as typeof import('mocha')
    } catch (error) {
      failures.push(`  from ${base}: ${(error as Error).message}`)
    }
  }
  throw new Error(`@spikedpunch/cbd-mocha/auto could not resolve "mocha":\n${failures.join('\n')}`)
}

/** Set by the first process that checks a selection ran something, so no descendant does. */
const GUARD_ENV = 'CBD_MOCHA_SELECTION_GUARD'

const shardPath = process.env.CBD_SHARD || undefined
// The shard is claimed when mocha runs, not here. `NODE_OPTIONS` also loads this in a
// launcher (`npx mocha`, `cbd collect -- npm test`), which never runs mocha; claiming
// the shard on load would leave it a header-only file with `CBD_SHARD` gone from the
// process that does. Until `run`, nothing is written and the variable stays in place.
/** Whether this process has anything to do at all; an empty selection is nothing. */
const selecting = (process.env.CBD_SELECTION ?? '') !== ''

if (shardPath !== undefined || selecting) {
  // Loaded here rather than at the top of the module: an inert process (a child a
  // test spawned) must not pay for the core graph. See the docblock.
  const core = await import('@spikedpunch/cbd/adapter')
  const { attachCutOff, attachGroupEnd, beginShard, installMochaAdapter } = await import('./adapter.js')
  // Read before the suite is imported: a malformed or empty selection must fail
  // here, while the message can still say which file is wrong, rather than after
  // mocha has already loaded every test file.
  const selection = core.readSelectionPlan(process.env)
  const only = selection?.titles
  const whole = selection?.files ?? []

  let recorder: Recorder | null = null
  let stopReads: (() => void) | null = null
  let stopProcesses: (() => void) | null = null
  const sink = new core.DeferredSink()
  if (shardPath !== undefined) {
    const source = await core.inProcessSource()
    const scan = core.scanFromEnv()
    recorder = beginShard({
      source,
      sink,
      commit: process.env.CBD_COMMIT || 'unknown',
      ...(scan === undefined ? {} : { scan }),
      ...(core.granularityFromEnv() === undefined ? {} : { granularity: 'group' }),
    })
    stopReads = core.installReadTracking(recorder)
    stopProcesses = core.installProcessTracking(recorder)
  }

  const MochaClass = resolveMocha()
  const originalRun = MochaClass.prototype.run
  const pattern = only === undefined ? undefined : selectionPattern(only)
  let adapter: InstalledAdapter | null = null
  // The selection names the suite this process runs. A mocha a test of it starts
  // is that test's fixture, and filtering it would skip what the test asserts.
  let selected = false
  // Whether the recorded run is inside a test or a hook: a mocha started then is
  // that test's own fixture, and its work is recorded as the test's.
  let inTest = false
  let inHook = false

  MochaClass.prototype.run = function (
    this: Mocha,
    callback?: (failures: number) => void,
  ): Mocha.Runner {
    const narrowed = !selected
    selected = true
    // This process runs the tests, so a runner one of them starts must not inherit
    // the selection or the shard. Parallel workers are told the selection by
    // inheriting it, and each holds its own here.
    if (this.options.parallel !== true) core.holdRunVariables()

    // The selection wins over a grep the consumer's own command line named.
    // `collect` computed the subset from the map; a second filter can only make
    // the run narrower than the set that was selected, which is the direction this
    // project refuses. Replacing it can only run more, which is safe.
    if (pattern !== undefined && narrowed) {
      // `--invert` is the exception: it would run the complement of the selection,
      // skipping every test collect chose, with no sign that it happened. Mocha has
      // no way to unset it, so the run stops instead of measuring the wrong set.
      if (this.options.invert === true) {
        throw new Error(
          'cbd: a selection was supplied, but mocha was started with --invert; ' +
            'running the complement would skip every selected test',
        )
      }
      // Parallel workers filter in their own processes and cannot be told a whole
      // file's titles, so a selection naming one runs everything there.
      if (whole.length === 0 || this.options.parallel !== true) this.grep(pattern)
    }

    // Only the process that runs the suite checks that something ran. A test that
    // spawns its own mocha, and every parallel worker (a file with none of the
    // selected tests is normal there), inherits the selection and must not fail on it;
    // the marker is set before any of them exist.
    const guard = pattern !== undefined && narrowed && process.env[GUARD_ENV] === undefined
    if (guard) process.env[GUARD_ENV] = '1'
    let ran = 0
    const settle = (failures: number): number => {
      if (!guard || ran > 0) return failures
      process.stderr.write(
        'cbd: the selection named tests, but no test ran, so the run proves nothing. ' +
          'Failing the run rather than reporting a pass with nothing run.\n',
      )
      process.exitCode = 1
      return failures === 0 ? 1 : failures
    }
    const counted = (runner: Mocha.Runner): Mocha.Runner => {
      // A whole file's titles are only known once it is loaded. mocha reads the
      // grep suite by suite, after this event.
      if (narrowed && whole.length > 0 && this.options.parallel !== true) {
        runner.once('start', () => {
          const added: string[] = []
          runner.suite.eachTest((test) => {
            if (core.namesFile(whole, test.file)) added.push(test.fullTitle())
            return false
          })
          runner.grep(selectionPattern([...only!, ...added]), false)
        })
      }
      // A skipped test is reported as pending and is not "nothing ran".
      runner.on('test end', () => void (ran += 1))
      runner.on('pending', () => void (ran += 1))
      return runner
    }

    if (recorder !== null && this.options.parallel === true) {
      // Workers run the tests in other processes, where nothing records: this
      // process sees no windows, and an empty shard is a valid one.
      process.stderr.write(
        'cbd: mocha is running with --parallel, whose tests run in worker processes the ' +
          'recorder does not reach, so this run records no tests. Run without --parallel to collect.\n',
      )
    }

    if (recorder === null || adapter !== null) {
      // A second Mocha instance in the same process is not recorded: two in one
      // shard would lose the window boundaries. Its tests would be missing from the
      // map and still filtered by a later selection, so unless a test started it,
      // the recording fails, and a shard with no end record stops the build.
      if (recorder !== null && !inTest && !inHook) {
        process.stderr.write(
          'cbd: a second Mocha instance ran in this process. Only the first is recorded, and a ' +
            'later narrowed run would skip the rest, so this recording fails. Run each Mocha ' +
            'instance in its own process.\n',
        )
        core.writeCutOffShard(shardPath!, process.env.CBD_COMMIT || 'unknown', [], { incomplete: true })
        process.exitCode = 1
        return counted(originalRun.call(this, (failures: number) => callback?.(settle(failures) || 1)))
      }
      return counted(originalRun.call(this, (failures: number) => callback?.(settle(failures))))
    }

    // This process runs mocha, so it owns the shard. A child a test spawns inherits
    // both the preload (`NODE_OPTIONS`) and the variable, and its own preload would
    // reset the shard this process is writing — measured: one `node -e` child replaced
    // a complete parent shard with its own header line.
    delete process.env.CBD_SHARD
    sink.open(shardPath!)
    const first = installMochaAdapter(this, recorder)
    adapter = first

    const runner = originalRun.call(this, async (failures: number) => {
      // Mocha's CLI exits from this callback, so the footer and the generated
      // coordinates must be written before it is called.
      await first.finish()
      stopReads?.()
      stopProcesses?.()
      stopProcesses = null
      return callback?.(settle(failures))
    })
    counted(runner)
    // Counted apart: a `beforeEach` ends inside its test.
    runner.on('test', () => void (inTest = true))
    runner.on('test end', () => void (inTest = false))
    runner.on('hook', () => void (inHook = true))
    runner.on('hook end', () => void (inHook = false))
    // A failing hook may never end.
    runner.on('end', () => void (inTest = inHook = false))
    // One window per suite, when the recording asked for group granularity. The
    // listener is inert in per-test mode (`groupEnd` is a no-op). A suite end is
    // asynchronous, so attaching after `run` returns still sees every one; a
    // root-level test with no suite boundary of its own is flushed at `runEnd`.
    attachGroupEnd(runner, recorder)
    attachCutOff(runner, recorder)
    return runner
  }
}
