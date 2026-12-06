/**
 * The Jest reporter `withCbd` adds.
 *
 * While recording, it fails the run when a test file wrote no shard: the file ran
 * under another environment (jsdom, a docblock), so the map would not hold its tests,
 * yet a later selection's name pattern would still filter them.
 *
 * While narrowing, it fails a run whose selection ran nothing. Jest reports the tests
 * `testNamePattern` filtered out as pending and exits 0, so a selection that matches no
 * test would pass having run nothing, which reads as "these tests passed".
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { realpath, writeCutOffShard } from '@spikedpunch/cbd/adapter'
import { shardPathFor } from './identity.js'

interface RunResults {
  numPassedTests: number
  numFailedTests: number
  startTime: number
  testResults: Array<{ testFilePath: string }>
}

export interface ReporterOptions {
  /** The selection narrowed the run, so something must have run. */
  guard?: boolean
  /** `CBD_SHARD` as the run was given it. */
  shard?: string
}

/** File times can trail the clock the run's start was read from. */
const CLOCK_SLACK_MS = 2000

class CbdReporter {
  #ran = true
  #unrecorded: string[] = []
  #options: ReporterOptions

  constructor(_globalConfig?: unknown, options: ReporterOptions = {}) {
    this.#options = options
  }

  static readonly MESSAGE =
    'cbd: the selection named tests, but no test ran, so the run proves nothing. ' +
    'Failing the run rather than reporting a pass with nothing run.'

  onRunComplete(_contexts: unknown, results: RunResults): void {
    const { guard, shard } = this.#options
    this.#ran = !guard || results.numPassedTests + results.numFailedTests > 0
    // Jest fails on `getLastError` without printing what it returned.
    if (!this.#ran) process.stderr.write(`${CbdReporter.MESSAGE}\n`)
    this.#unrecorded = shard === undefined ? [] : unrecorded(shard, results)
    if (this.#unrecorded.length > 0) process.stderr.write(`${this.#notRecorded()}\n`)
  }

  #notRecorded(): string {
    return (
      'cbd: these test files were not recorded, because they did not run under ' +
      '"@spikedpunch/cbd-jest/environment". The map would not hold their tests and a narrowed ' +
      'run could skip them, so the recording fails. Run them separately, without cbd:\n' +
      this.#unrecorded.map((file) => `  ${file}`).join('\n')
    )
  }

  getLastError(): Error | undefined {
    if (this.#unrecorded.length > 0) return new Error(this.#notRecorded())
    if (this.#ran) return undefined
    return new Error(CbdReporter.MESSAGE)
  }
}

/**
 * The run's test files that left no shard. Each gets one with no end record, so
 * `cbd build` refuses the run even when asked to build past failures.
 */
function unrecorded(base: string, results: RunResults): string[] {
  const missing: string[] = []
  for (const { testFilePath } of results.testResults) {
    const file = realpath(testFilePath)
    const path = shardPathFor(base, file)
    if (recordedSince(path, results.startTime - CLOCK_SLACK_MS)) continue
    writeCutOffShard(path, process.env.CBD_COMMIT || 'unknown', [], { incomplete: true })
    missing.push(file)
  }
  return missing
}

/** A second recording at one path goes beside it, as `<name>.<pid>.ndjson`. */
function recordedSince(path: string, since: number): boolean {
  const folder = dirname(path)
  if (!existsSync(folder)) return false
  const stem = `${parse(path).name}.`
  return readdirSync(folder).some(
    (name) => name.startsWith(stem) && statSync(join(folder, name)).mtimeMs >= since,
  )
}

export default CbdReporter
