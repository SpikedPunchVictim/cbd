/**
 * The Vitest adapter's work, with the runner's hooks

functions injected.
 *
 * **Why injection.** `import { beforeEach } from 'vitest'` must resolve to the
 * *consumer's* Vitest, or the hooks register in a different runner's state and never
 * run. A published package installed in the consumer's tree resolves its peer that
 * way naturally; this seam also makes the adapter testable against a project whose
 * Vitest is outside this package's dependency tree (a real app in a temp directory,
 * a second major version), by passing that project's own hooks in.
 *
 * The two entry points are:
 *   - `src/setup.ts`, the published `@spikedpunch/cbd-vitest/setup` specifier, which
 *     imports the hooks from its peer and calls this;
 *   - `installVitest(hooks)` for a wrapper setup inside a consumer that resolves
 *     them itself.
 */
import { threadId } from 'node:worker_threads'
import {
  FileSink,
  Recorder,
  inProcessSource,
  installProcessTracking,
  installReadTracking,
  namesFile,
  holdRunVariables,
  readSelectionPlan,
  runVariable,
  granularityFromEnv,
  scanFromEnv,
  socketDirFromEnv,
  realpath,
} from '@spikedpunch/cbd/adapter'
import { fileOf, shardPathFor, statusOf, titleOf, type VitestTaskLike } from './identity.js'
import { withSelfRoot } from './self.js'

/** Warn once per process, not once per test file. */
let warnedGranularity = false

/** The part of a hook's context this adapter reads. Structural, not Vitest's type. */
export interface VitestHookContext {
  task?: VitestTaskLike
  /** Skip the current test without running its body. */
  skip?: () => void
}

/** The runner's registration functions, as the consumer's Vitest provides them. */
export interface VitestHooks {
  beforeAll(fn: (...args: never[]) => void): unknown
  beforeEach(fn: (context: VitestHookContext) => void): unknown
  afterEach(fn: (context: VitestHookContext) => void): unknown
  afterAll(fn: (...args: never[]) => void): unknown
}

interface VitestWorkerScope {
  __vitest_worker__?: { filepath?: string }
  __cbdVitestNoService?: true
}

/**
 * Install the adapter for the current test file, if `CBD_SHARD` asks for it.
 *
 * Awaited by the setup entry: the source must be created (and the injected
 * instrument stood down) before the test file imports, which is what puts the
 * file's import phase in `@load`.
 */
export async function installVitest(hooks: VitestHooks): Promise<void> {
  const base = runVariable('CBD_SHARD')
  const selection = readSelectionPlan(process.env)
  // Before the test file imports: a runner a test starts must not inherit either.
  holdRunVariables()
  const scope = globalThis as VitestWorkerScope
  const file = scope.__vitest_worker__?.filepath
  // Every test of a file the selection names whole runs, including ones no map knows.
  const wanted =
    selection === undefined || namesFile(selection.files, file) ? null : new Set(selection.titles)
  // Selecting and recording are independent, and the contract says so: a run
  // narrowed by `cbd select --emit-selection` carries only CBD_SELECTION.
  if ((base === undefined || base === '') && wanted === null) return

  const socketDir = socketDirFromEnv()
  if (socketDir !== undefined && socketDir !== '' && scope.__cbdVitestNoService !== true) {
    scope.__cbdVitestNoService = true
    process.stderr.write(
      'cbd: the Vitest adapter records the test process only; a separately started service is ' +
        'not collected, so a change to its code will run the whole suite.\n',
    )
  }

  // The recording granularity is opt-in per adapter: this one has no suite
  // boundary to report, so asking for groups would flush the whole file into one
  // window. Say so and record per test instead.
  if (granularityFromEnv() === 'group' && !warnedGranularity) {
    warnedGranularity = true
    process.stderr.write(
      'cbd: the Vitest adapter has no group boundary, so granularity "group" records per test.\n',
    )
  }

  const recording = base !== undefined && base !== ''
  const source = recording ? await inProcessSource() : null
  const recorder = recording
    ? new Recorder({
        source: source as NonNullable<typeof source>,
        sink: new FileSink(shardPathFor(base, file ?? `${String(process.pid)}-${String(threadId)}`)),
        commit: process.env.CBD_COMMIT || 'unknown',
        scan: withSelfRoot(scanFromEnv()),
      })
    : null
  if (recorder !== null) {
    recorder.runStart()
    // The test file imports after this setup file; a module-scope read belongs to
    // the tests in this file, and the worker filepath is the scope. Through `absolute`
    // so it is spelled as the tests' own file is: Vitest reports `C:/…` on Windows.
    recorder.specStart(file === undefined ? null : absolute(file))
  }
  // The setup file runs once per test file; installs form a stack so the active
  // file's recorder receives the reads.
  const stopReads = recorder === null ? null : installReadTracking(recorder)
  const stopProcesses = recorder === null ? null : installProcessTracking(recorder)

  const opened = new WeakSet<object>()
  const filtered = new WeakSet<object>()
  let open = 0
  let refused = false
  // `--bail` cancels the files still to run, which then have no shard to say so.
  // Vitest has no public way to read it inside a worker.
  const worker = (globalThis as { __vitest_worker__?: { config?: { bail?: number } } })
    .__vitest_worker__
  const bail = (worker?.config?.bail ?? 0) > 0
  let failed = false

  /** The tests Vitest means to run, read before any hook of the file can fail. */
  let declared: VitestTaskLike[] = []
  /** Every test of the file, skipped ones included. */
  let written: VitestTaskLike[] = []
  /**
   * Those Vitest had ruled out before any hook ran: `.skip`, `.todo`, filtered out.
   * It marks them alike. CBD's own filter acts later, so its tests are not here.
   */
  let idle: string[] = []
  // The empty pattern is for Vitest 4+, which requires one before it passes the
  // suite second; Vitest 3 passes the suite first.
  hooks.beforeAll(function ({}: object) {
    declared = runnable(suiteIn(arguments))
    written = leaves(suiteIn(arguments))
    idle = written.flatMap((task) =>
      task.mode === 'skip' || task.mode === 'todo' ? (titleOf(task) ?? []) : [],
    )
  } as (...args: never[]) => void)

  hooks.beforeEach((context) => {
    const task = context.task
    // A statically skipped test opens no window: there is nothing to record.
    if (task === undefined || task.mode === 'skip') return
    const title = titleOf(task)
    if (title === null) return
    if (wanted !== null && !wanted.has(title)) {
      filtered.add(task)
      context.skip?.()
      return
    }
    if (recorder === null) return
    // The Recorder attributes coverage and reads to one open window. A runner that
    // overlaps tests (`test.concurrent`, or `sequence.concurrent` in the config)
    // cannot be recorded honestly; neither can a run where a consumer hook threw and
    // stopped the chain before this adapter's `afterEach`. The two look the same from
    // here, so the run stops rather than charge one window's work to another test.
    if (open > 0) {
      refused = true
      throw new Error(
        'cbd: a test window was still open when the next test started — the runner ' +
          'overlapped tests, or a hook stopped the boundary from closing (a throwing ' +
          'afterEach does this). Recording cannot attribute coverage to one window then, ' +
          'so the run stops and the shard is left incomplete. Record without test.concurrent.',
      )
    }
    recorder.testStart(title, absolute(fileOf(task) ?? file ?? null))
    opened.add(task)
    open += 1
  })

  hooks.afterEach((context) => {
    const task = context.task
    if (recorder === null) return
    if (task === undefined || !opened.has(task) || filtered.has(task)) return
    const title = titleOf(task)
    if (title === null) return
    const status = statusOf(task.result?.state)
    if (status === 'failed') failed = true
    recorder.testEnd(title, status)
    open -= 1
  })

  hooks.afterAll(async () => {
    if (recorder === null || source === null) return
    // No end record after a refused run: the build refuses an incomplete shard,
    // so overlapping windows can never silently become a map. The source is still
    // closed (outside every window) so a recording run leaves no handle behind.
    if (!refused) {
      // A test that never started was cut off by a failing hook. Without a record
      // it would be absent from the map and no later change would select it.
      for (const task of declared) {
        const title = titleOf(task)
        if (title === null || opened.has(task)) continue
        if (wanted !== null && !wanted.has(title)) continue
        recorder.testCutOff(title, absolute(fileOf(task) ?? file ?? null))
        failed = true
      }
      if (file !== undefined && written.length > 0) {
        const titles = written.flatMap((task) => titleOf(task) ?? [])
        recorder.declared(absolute(file), titles, [], idle)
      }
      // Outside every test window: the source fetches generated script text for
      // transformed modules before the table is finalized (`cbd-x2j`).
      if (bail && failed) {
        process.stderr.write(
          'cbd: a test failed under --bail, so the run may be cut short; this shard is left ' +
            'incomplete and cbd build will refuse it.\n',
        )
      } else {
        await recorder.runEnd()
      }
    }
    source.close()
    stopReads?.()
    stopProcesses?.()
  })
}

interface VitestNodeLike extends VitestTaskLike {
  type?: string
  tasks?: VitestNodeLike[]
}

function suiteIn(args: IArguments): VitestNodeLike | undefined {
  return Array.from(args as ArrayLike<VitestNodeLike | undefined>).find((arg) =>
    Array.isArray(arg?.tasks),
  )
}

function leaves(node: VitestNodeLike | undefined): VitestTaskLike[] {
  if (node === undefined) return []
  return node.tasks === undefined ? [node] : node.tasks.flatMap(leaves)
}

function runnable(node: VitestNodeLike | undefined): VitestNodeLike[] {
  if (node === undefined || node.mode === 'skip' || node.mode === 'todo') return []
  return node.tasks === undefined ? [node] : node.tasks.flatMap(runnable)
}

/** The map keys are realpaths, and Vitest reports the path it was given. */
function absolute(file: string): string
function absolute(file: null): null
function absolute(file: string | null): string | null
function absolute(file: string | null): string | null {
  if (file === null) return null
  try {
    return realpath(file)
  } catch {
    return file
  }
}
