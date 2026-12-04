/**
 * The Jest test environment: one recorder and one shard per test file.
 *
 * Jest creates a **separate environment instance per test file**, and `setup()` is
 * awaited before the test file is evaluated — which is exactly the point a
 * recorder wants to start at, because the file's import phase is `@load`.
 * `teardown()` is the matching end; the footer is written there.
 *
 * A test environment is loaded with `require`, so this file is built as CommonJS
 * (`dist/cjs`) while the rest of the package is ESM. The core is ESM-only: the
 * dynamic import below is deliberately written so TypeScript's CommonJS transform
 * does not rewrite it to `require` (which would fail on an ESM package on Node
 * versions without `require(esm)`).
 *
 * Events used:
 *   test_start  -> a window opens (unless the test is statically skipped)
 *   test_done   -> a window closes with the status from the test object
 *   (teardown)  -> the footer
 */
import { readFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { TestEnvironment } from 'jest-environment-node'
import { shardPathFor, statusOf, titleOf, type JestTestLike } from './identity.js'

interface JestContextLike {
  testPath?: string
}

interface JestBlockLike extends JestTestLike {
  type?: string
  children?: JestBlockLike[]
}

function testsIn(node: JestBlockLike): Array<{ title: string; skipped: boolean }> {
  if (node.children !== undefined) return node.children.flatMap(testsIn)
  const title = titleOf(node)
  // `mode` is what the file wrote; a name pattern or `.only` does not change it.
  const { mode } = node as { mode?: string }
  return title === null ? [] : [{ title, skipped: mode === 'skip' || mode === 'todo' }]
}

/** `import()` that survives a CommonJS compile. */
const importModule: (specifier: string) => Promise<unknown> = new Function(
  'specifier',
  'return import(specifier)',
) as (specifier: string) => Promise<unknown>

interface CoreAdapter {
  FileSink: new (path: string) => unknown
  Recorder: new (options: unknown) => {
    runStart(): void
    specStart(file: string | null): void
    runEnd(): Promise<void> | void
    testStart(title: string, file: string | null): void
    testEnd(title: string, status: 'passed' | 'failed' | 'skipped'): void
    testAbandon(): void
    declared(file: string, titles: string[], skipped: string[]): void
    noteOpaque(reason: string): void
  }
  inProcessSource(): Promise<unknown>
  installReadTracking(sink: {
    noteRead(path: string): void
    noteReadDir(path: string): void
  }): () => void
  installProcessTracking(sink: { noteOpaque(reason: string): void }): () => void
  packageCodeRoots(moduleUrl: string, packageName: string): string[]
  scanFromEnv(): Record<string, unknown> | undefined
  granularityFromEnv(): 'group' | undefined
  runVariable(name: 'CBD_SHARD' | 'CBD_SELECTION'): string | undefined
  holdRunVariables(env?: NodeJS.ProcessEnv): void
}

let warnedGranularity = false

class CbdEnvironment extends TestEnvironment {
  #file: string | null
  #recorder: CoreAdapter['Recorder'] extends new (...args: never[]) => infer R ? R : never | null = null
  #source: { close?: () => void } | null = null
  #stopReads: (() => void) | null = null
  #stopProcesses: (() => void) | null = null
  #opened = new WeakSet<object>()
  #open = 0
  #refused = false
  #started = false
  #whole = false
  /** `--bail` never starts the suites after a failing one, which then have no shard. */
  #bail: boolean
  #failed = false

  constructor(config: unknown, context: JestContextLike) {
    super(config as never, context as never)
    this.#file = absolute(context?.testPath ?? null)
    this.#bail = ((config as { globalConfig?: { bail?: number } })?.globalConfig?.bail ?? 0) > 0
  }

  override async setup(): Promise<void> {
    await super.setup()
    // Without any of these the environment stays inert and the core is not loaded.
    // The held names are there once an earlier file of this process has run.
    const told = ['CBD_SHARD', 'CBD_SELECTION', 'CBD_SHARD_HELD', 'CBD_SELECTION_HELD']
    if (!told.some((name) => process.env[name])) return

    const core = (await importModule('@spikedpunch/cbd/adapter')) as CoreAdapter
    const base = core.runVariable('CBD_SHARD')
    this.#whole = selectedWhole(this.#file, core.runVariable('CBD_SELECTION'))
    // A runner that a test starts must inherit neither, from the process's
    // environment or from the test's own copy of it.
    core.holdRunVariables()
    core.holdRunVariables((this.global as unknown as { process: NodeJS.Process }).process.env)
    if (base === undefined) return
    // Jest reports no suite boundary to this adapter, so a group request would
    // collapse the whole file into one window. Warn and record per test.
    if (core.granularityFromEnv() === 'group' && !warnedGranularity) {
      warnedGranularity = true
      process.stderr.write(
        'cbd: the Jest adapter has no group boundary, so granularity "group" records per test.\n',
      )
    }
    this.#source = (await core.inProcessSource()) as { close?: () => void }
    const scan = core.scanFromEnv() ?? {}
    const roots = core.packageCodeRoots(pathToFileURL(__filename).href, '@spikedpunch/cbd-jest')
    this.#recorder = new core.Recorder({
      source: this.#source,
      sink: new core.FileSink(
        shardPathFor(base, this.#file ?? `pid-${String(process.pid)}-${String(process.ppid)}`),
      ),
      commit: process.env.CBD_COMMIT || 'unknown',
      scan: {
        ...scan,
        selfRoots: [...((scan.selfRoots as string[] | undefined) ?? []), ...roots],
      },
    })
    this.#recorder.runStart()
    // setup() runs before the test file is evaluated, so this is the import scope.
    this.#recorder.specStart(this.#file)
    this.#stopReads = core.installReadTracking(this.#recorder)
    this.#stopProcesses = core.installProcessTracking(this.#recorder)
  }

  override async teardown(): Promise<void> {
    if (this.#recorder !== null) {
      // A refused run leaves no end record, so a build refuses the shard instead
      // of accepting coverage charged to the wrong test window.
      if (this.#bail && this.#failed) {
        process.stderr.write(
          'cbd: a test failed under --bail, so the run may be cut short; this shard is left ' +
            'incomplete and cbd build will refuse it.\n',
        )
      } else if (!this.#started) {
        // A spec that failed to load declared nothing: its tests would be unknown.
        process.stderr.write(
          `cbd: ${this.#file ?? 'a test file'} failed to load, so its tests are unknown; this ` +
            'shard is left incomplete and cbd build will refuse it.\n',
        )
      } else if (!this.#refused) {
        // Outside every test window: transformed-script coordinates are fetched here.
        await this.#recorder.runEnd()
      }
      this.#recorder = null
    }
    this.#stopReads?.()
    this.#stopReads = null
    this.#stopProcesses?.()
    this.#stopProcesses = null
    this.#source?.close?.()
    this.#source = null
    await super.teardown()
  }

  override async handleTestEvent(
    event: { name: string; test?: JestTestLike },
    state?: { rootDescribeBlock?: JestBlockLike; testNamePattern?: RegExp | null },
  ): Promise<void> {
    // The selection wants this file whole, tests it has never seen included, and
    // `withCbd`'s name pattern would filter them. Recording or not.
    if (event.name === 'run_start' && state && this.#whole) state.testNamePattern = null
    if (event.name === 'run_start') this.#started = true
    const recorder = this.#recorder
    if (recorder === null) return
    // Every test of the file is known by now, skipped and filtered ones included.
    if (event.name === 'run_start' && this.#file !== null && state?.rootDescribeBlock) {
      const tests = testsIn(state.rootDescribeBlock)
      recorder.declared(
        this.#file,
        tests.map((entry) => entry.title),
        tests.flatMap((entry) => (entry.skipped ? [entry.title] : [])),
      )
    }
    const test = event.test
    if (event.name === 'test_start') {
      // A statically skipped or todo test opens no window: there is nothing to
      // record. It may never reach `test_done`.
      if (test === undefined || test.mode === 'skip' || test.mode === 'todo') return
      const title = titleOf(test)
      if (title === null) return
      // `test.concurrent` overlaps windows; one window is the recorder's unit of
      // attribution. Refuse the run rather than charge one test's execution to
      // another.
      if (this.#open > 0) {
        this.#refused = true
        process.stderr.write(
          'cbd: Jest is running tests concurrently; recording refuses the run and leaves ' +
            'the shard incomplete.\n',
        )
        throw new Error(
          'cbd: Jest is running tests concurrently, but recording attributes coverage ' +
            'and reads to one open test window. Record without test.concurrent. The shard ' +
            'is left incomplete so it cannot be selected from.',
        )
      }
      recorder.testStart(title, this.#file)
      this.#opened.add(test)
      this.#open += 1
      return
    }
    if (event.name === 'test_skip') {
      // A test its name pattern filtered out: `test_start` opened a window, but
      // the body never runs and `test_done` never arrives. Abandon it so it is not
      // recorded and does not look like an overlapping window to the guard.
      if (test === undefined || !this.#opened.has(test)) return
      this.#opened.delete(test)
      this.#open -= 1
      recorder.testAbandon()
      return
    }
    if (event.name === 'test_done') {
      if (test === undefined || !this.#opened.has(test)) return
      this.#opened.delete(test)
      this.#open -= 1
      const title = titleOf(test)
      if (title === null) return
      const status = statusOf(test)
      if (status === 'failed') this.#failed = true
      recorder.testEnd(title, status)
    }
  }
}

const realpath = process.platform === 'win32' ? realpathSync.native : realpathSync

/**
 * The map keys are realpaths; Jest reports the path it was given. The native
 * realpath on Windows, because only it expands an 8.3 short name to the long one
 * the keys use; core is loaded too late to share its helper here.
 */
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

/** Whether `CBD_SELECTION` names this test file to be run whole. */
function selectedWhole(file: string | null, path: string | undefined): boolean {
  if (file === null || path === undefined) return false
  const { files } = JSON.parse(readFileSync(path, 'utf8')) as { files?: string[] }
  return files?.some((named) => absolute(named) === file) ?? false
}

export = CbdEnvironment
