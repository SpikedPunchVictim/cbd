/**
 * The parent-process half of the adapter.
 *
 * **It records the tests no hook ever sees.** When a
 * `before` hook fails, `node:test` cancels the tests under it without calling
 * `beforeEach` in the child, so only the runner's events name them. They are written
 * to a shard of their own. Without it they would be absent from the map and no
 * later change would select them. Recording therefore requires this reporter:
 * loading it sets a variable the child processes inherit, and the register module
 * records nothing without it.
 *
 * **It fails a run whose selection ran nothing.**
 *
 * The register module applies a selection with the runner's name pattern, and
 * `node --test` exits 0 for a run in which no test matched. A selection naming
 * tests the suite no longer has would therefore pass having run nothing, which
 * reads as "these tests passed". The parent runner never loads the register
 * module, so the check lives in a reporter, which does run there. It does nothing
 * unless `CBD_SELECTION` is set.
 *
 * A custom reporter replaces the default one, so keep the normal output with `spec`:
 *
 * ```sh
 * node --import @spikedpunch/cbd-node-test/register --test \
 *   --test-reporter=spec --test-reporter-destination=stdout \
 *   --test-reporter=@spikedpunch/cbd-node-test/reporter --test-reporter-destination=stderr
 * ```
 */
import { rmSync } from 'node:fs'
import { cutOffTest, realpath, runVariable, writeCutOffShard } from '@spikedpunch/cbd/adapter'
import { shardPathFor } from './identity.js'

/** Inherited by the test-file processes the runner spawns after loading this. */
export const REPORTER_LOADED = 'CBD_NODE_TEST_REPORTER'
process.env[REPORTER_LOADED] = '1'

interface TestEventData {
  name: string
  nesting?: number
  file?: string
  skip?: unknown
  todo?: unknown
  details?: { type?: string; error?: { failureType?: string } }
}

interface TestEvent {
  type: string
  data: TestEventData
}

export const SELECTION_RAN_NOTHING =
  'cbd: the selection named tests, but no test ran, so the run proves nothing. ' +
  'Failing the run rather than reporting a pass with nothing run.'

/**
 * Whether the event is a test that ran to a verdict. Suites, skipped and todo
 * tests do not count, nor does the runner's own entry for a test file (named by
 * the file's path), which passes even when the file ran no test.
 */
function ranATest(event: TestEvent): boolean {
  if (event.type !== 'test:pass' && event.type !== 'test:fail') return false
  const { name, file, skip, todo, details } = event.data
  if (details?.type === 'suite' || skip || todo) return false
  return !isFileEntry(name, file)
}

/** The runner's own entry for a test file, named by the file's path. */
const isFileEntry = (name: string, file: string | undefined): boolean =>
  file !== undefined && (file === name || file.endsWith(`/${name}`) || file.endsWith(`\\${name}`))

/** A finished test, named as the register module names it. */
interface Verdict {
  file: string
  /** Suite and test names, outermost first. */
  path: string[]
  /** Failed some other way than its own body throwing, which the child records. */
  cutOff: boolean
}

/**
 * The cut-off tests, leaving out subtests: those share their top-level test's
 * record, and a subtest recorded on its own would never be reported passing.
 */
function cutOffTests(verdicts: Verdict[], suites: Set<string>): ReturnType<typeof cutOffTest>[] {
  const seen = new Map<string, number>()
  const found: ReturnType<typeof cutOffTest>[] = []
  for (const { file, path, cutOff } of verdicts) {
    const nested = path.slice(0, -1).some((_, i) => !suites.has(key(file, path.slice(0, i + 1))))
    if (nested) continue
    const id = key(file, path)
    const ordinal = seen.get(id) ?? 0
    seen.set(id, ordinal + 1)
    if (cutOff) found.push(cutOffTest(path.join(' > '), absolute(file), ordinal))
  }
  return found
}

const key = (file: string, path: string[]): string => `${file}\u0000${path.join(' > ')}`

function absolute(file: string): string {
  try {
    return realpath(file)
  } catch {
    return file
  }
}

export default async function* reporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  let ran = false
  /** Per file, the names of the tests and suites currently open, by nesting. */
  const open = new Map<string, string[]>()
  const suites = new Set<string>()
  const verdicts: Verdict[] = []
  /** Files that failed outside their tests: what they never declared is unknown. */
  const broken = new Set<string>()
  for await (const event of source) {
    if (ranATest(event)) ran = true
    const { name, nesting = 0, file, skip, todo, details } = event.data ?? {}
    if (file === undefined) continue
    // A failing test reports itself only. An entry for the file means it threw while
    // loading, crashed or exited non-zero.
    if (
      event.type === 'test:fail' &&
      isFileEntry(name, file) &&
      details?.error?.failureType === 'testCodeFailure'
    ) {
      broken.add(file)
    }
    const names = open.get(file) ?? []
    open.set(file, names)
    if (event.type === 'test:start') {
      names[nesting] = name
    } else if (event.type === 'test:pass' || event.type === 'test:fail') {
      const path = [...names.slice(0, nesting), name]
      if (details?.type === 'suite') suites.add(key(file, path))
      else if (ranATest(event) && !skip && !todo) {
        const cutOff =
          event.type === 'test:fail' && details?.error?.failureType !== 'testCodeFailure'
        verdicts.push({ file, path, cutOff })
      }
    }
  }

  // Without isolation this is also the process that ran the tests, and holds both.
  const base = runVariable('CBD_SHARD')
  if (base !== undefined) {
    const shard = shardPathFor(base, 'node-test-runner')
    const cut = cutOffTests(verdicts, suites)
    const incomplete = broken.size > 0
    if (cut.length > 0 || incomplete) {
      writeCutOffShard(shard, process.env.CBD_COMMIT || 'unknown', cut, { incomplete })
    } else rmSync(shard, { force: true })
    for (const file of broken) {
      yield `cbd: ${file} failed outside its tests, so this recording is incomplete.\n`
    }
  }
  if (runVariable('CBD_SELECTION') !== undefined && !ran) {
    yield `${SELECTION_RAN_NOTHING}\n`
    process.exitCode = 1
  }
}
