/**
 * A Vitest reporter for the two things only the main process can see.
 *
 * **A selection that ran nothing fails the run.** The setup file applies a selection
 * by skipping every unselected test, and Vitest exits 0 for a run in which
 * everything was skipped. A selection that matches no test — titles the suite no
 * longer has — would therefore pass having run nothing, which reads as "these tests
 * passed". Selected tests that their own source skips are not such a case. Does
 * nothing unless `CBD_SELECTION` is set.
 *
 * **A wholly skipped file gets its shard ended.** Vitest runs no hook for it, so the
 * setup file cannot end the shard, and a build refuses an unended one. Needed only
 * by a suite that has such a file. Does nothing unless `CBD_SHARD` is set, or under
 * a name or tag filter, where the build still refuses a file the filter emptied.
 *
 * ```ts
 * test: { reporters: ['default', '@spikedpunch/cbd-vitest/reporter'] }
 * ```
 */
import { appendFileSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { namesFile, readSelectionPlan, realpath } from '@spikedpunch/cbd/adapter'
import { shardPathFor } from './identity.js'

interface TestCaseLike {
  fullName?: string
  /** The mode its own source gives it; a skip made while running leaves it `run`. */
  options?: { mode?: string }
  result(): { state: string; note?: string | undefined }
}

interface TestModuleLike {
  moduleId?: string
  task?: { containsOnly?: boolean }
  state?(): string
  errors?(): readonly unknown[]
  children: { allTests(): Iterable<TestCaseLike> }
}

export const SELECTION_RAN_NOTHING =
  'cbd: the selection named tests, but no test ran, so the run proves nothing. ' +
  'Failing the run rather than reporting a pass with nothing run.'

interface VitestLike {
  config?: { testNamePattern?: unknown; tagsFilter?: readonly unknown[] }
}

export default class CbdReporter {
  /** A name or tag filter marks tests skipped just as their own source does. */
  #filtered = false

  onInit(vitest: VitestLike): void {
    const { testNamePattern, tagsFilter } = vitest.config ?? {}
    this.#filtered = Boolean(testNamePattern) || Boolean(tagsFilter?.length)
  }

  onTestRunEnd(
    testModules: readonly TestModuleLike[],
    _unhandledErrors?: readonly unknown[],
    reason?: string,
  ): void {
    // A cancelled run marks the tests it never reached as skipped, like these.
    const whole = reason !== 'interrupted' && !this.#filtered
    if (whole) for (const module of testModules) endSkippedShard(module)
    if (process.env.CBD_SELECTION === undefined) return
    for (const module of testModules) {
      for (const test of module.children.allTests()) {
        const state = test.result().state
        if (state === 'passed' || state === 'failed') return
      }
    }
    const only = testModules.some((module) => module.task?.containsOnly === true)
    if (whole && !only && selectedButSkipped(testModules)) return
    process.stderr.write(`${SELECTION_RAN_NOTHING}\n`)
    process.exitCode = 1
  }
}

/**
 * Whether a selected test is there and skipped by its own source, which is why
 * nothing ran. The failure is for a selection naming tests the suite no longer has.
 */
function selectedButSkipped(modules: readonly TestModuleLike[]): boolean {
  const plan = readSelectionPlan()
  if (plan === undefined) return false
  const titles = new Set(plan.titles)
  return modules.some((module) => {
    const whole = namesFile(plan.files, module.moduleId)
    return [...module.children.allTests()].some(
      (test) =>
        (test.options?.mode === 'skip' || test.options?.mode === 'todo') &&
        (whole || titles.has(test.fullName ?? '')),
    )
  })
}

/**
 * Ends the shard of a module that loaded cleanly and had nothing to run.
 *
 * Only a shard holding its header alone: any other record means a hook ran, and an
 * unended shard is then a run that was cut short, which must stay refused.
 */
function endSkippedShard(module: TestModuleLike): void {
  const base = process.env.CBD_SHARD
  const file = module.moduleId
  if (base === undefined || base === '' || file === undefined) return
  if (module.state?.() !== 'skipped' || module.errors?.().length !== 0) return
  const tests = [...module.children.allTests()]
  const idle = tests.every((test) => {
    const result = test.result()
    return result.state === 'skipped' && !result.note && test.fullName !== undefined
  })
  if (tests.length === 0 || !idle) return

  const path = shardPathFor(base, file)
  const stem = `${basename(path, extname(path))}.`
  const commit = process.env.CBD_COMMIT || 'unknown'
  const titles = tests.map((test) => test.fullName!)
  const records = [
    { type: 'declared', file: realpath(file), titles, idle: titles },
    { type: 'end', tests: 0, finishedAt: new Date().toISOString() },
  ]
  // Two projects, or a repeated run, keep their shards beside the first.
  for (const name of readdirSync(dirname(path))) {
    if (!name.startsWith(stem)) continue
    const shard = join(dirname(path), name)
    const lines = readFileSync(shard, 'utf8').trim().split('\n')
    if (lines.length !== 1) continue
    const header = JSON.parse(lines[0]!) as { type?: string; commit?: string }
    if (header.type !== 'shard' || header.commit !== commit) continue
    appendFileSync(shard, records.map((record) => `${JSON.stringify(record)}\n`).join(''))
  }
}
