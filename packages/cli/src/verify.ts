/**
 * Two ways to measure selection before trusting it.
 *
 * `cbd verify` runs the whole suite and names every failing test the selection
 * would have skipped. `cbd select --against` sets what two maps choose for one
 * change side by side.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCbd, headCommit, loadMap, type CbdConfig, type SelectResult } from '@spikedpunch/cbd'
import { parseShard } from '@spikedpunch/cbd/adapter'
import { childEnv, collectShardName, spawnPlan } from './collect.js'
import { EXIT } from './exit.js'
import { plural, shown } from './render.js'
import { logVerification } from './selection-log.js'

export interface TestName {
  file: string | null
  /** Absent for a file selected whole. */
  title?: string
}

const key = (test: TestName): string => `${test.file ?? ''}\u0000${test.title ?? ''}`

const named = (root: string, test: TestName): string =>
  [test.file === null ? undefined : shown(root, test.file), test.title]
    .filter((part) => part !== undefined)
    .join(' > ')

export interface VerifyResult {
  mode: 'subset' | 'all'
  selected: number
  ran: number
  failed: TestName[]
  /** Failed, and the selection would not have run them. */
  missed: TestName[]
}

export interface VerifyOptions {
  config: CbdConfig
  root: string
  cwd: string
  exec: string[]
  since?: string
  /** Send the command's stdout to stderr, so the report has stdout to itself. */
  quiet: boolean
  /**
   * Shadow mode: this is the real test run. Exit with the command's status
   * whatever the verdict, and run the suite even when nothing can be verified.
   */
  shadow: boolean
}

interface Suite {
  status: number
  /** Parses what the run recorded; throws when its outcomes cannot be known. */
  outcomes(): {
    ran: Array<{ file: string | null; title: string; status: string }>
    /** Every test file the recording says anything about. */
    reported: Set<string>
  }
  remove(): void
}

function runSuite(options: VerifyOptions): Suite {
  const dir = join(options.root, options.config.stateDir ?? '.cbd', 'verify')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const command = spawnPlan(options.exec)
  const child = spawnSync(command.file, command.args, {
    shell: command.shell,
    cwd: options.cwd,
    env: childEnv(
      { config: options.config, commit: headCommit(options.root), allowRemote: false },
      join(dir, collectShardName(new Date(), process.pid)),
      join(dir, 'selection.json'),
      undefined,
    ),
    stdio: options.quiet ? ['inherit', process.stderr, 'inherit'] : 'inherit',
  })
  const remove = (): void => rmSync(dir, { recursive: true, force: true })
  if (child.error !== undefined) {
    remove()
    throw new Error(`cbd: could not run ${options.exec[0]}: ${child.error.message}`)
  }
  return {
    status: child.status ?? EXIT.error,
    remove,
    outcomes() {
      const ran: Array<{ file: string | null; title: string; status: string }> = []
      const reported = new Set<string>()
      for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.ndjson'))) {
        const path = join(dir, name)
        const records = parseShard(readFileSync(path, 'utf8'), path, { allowIncomplete: true })
        // No verdict from a run whose outcomes cannot be known.
        if (!records.some((record) => record.type === 'end')) {
          throw new Error('cbd: a recording was cut short; nothing was verified')
        }
        // A service's windows repeat the test process's records.
        const service = records.some((record) => record.type === 'shard' && record.role === 'service')
        for (const record of records) {
          if (record.type === 'declared') reported.add(record.file)
          if (record.type !== 'test' || service) continue
          if (record.file !== null) reported.add(record.file)
          if (record.status !== 'skipped') ran.push(record)
        }
      }
      if (ran.length === 0) {
        throw new Error('cbd: the command recorded no tests; nothing was verified')
      }
      return { ran, reported }
    },
  }
}

function judge(
  options: VerifyOptions,
  chosen: SelectResult,
  suite: Suite,
): { result: VerifyResult; lines: string[] } {
  const { selection, selected } = chosen
  const { ran, reported } = suite.outcomes()
  const failed = ran
    .filter((test) => test.status === 'failed')
    .map(({ file, title }) => ({ file, title }))
  if (suite.status !== EXIT.ok && failed.length === 0) {
    throw new Error(
      `cbd: the command exited ${String(suite.status)} with no recorded test failure; ` +
        'nothing was verified',
    )
  }

  const keys = new Set(selected.map(key))
  const titles = new Set(selected.map((test) => test.title))
  const whole = new Set(selection.files ?? [])
  const missed =
    selection.mode === 'all'
      ? []
      : failed.filter((test) =>
          test.file === null
            ? !titles.has(test.title)
            : !keys.has(key(test)) && !whole.has(test.file),
        )
  // A file that fails to load leaves no record at all. In a failed run, one the map
  // knows and the selection would skip may hold the miss.
  if (suite.status !== EXIT.ok && selection.mode !== 'all' && missed.length === 0) {
    const { stateDir, mapsDir } = options.config
    const { map } = loadMap(options.root, chosen.map.commit, stateDir, mapsDir)
    const run = new Set([...whole, ...selected.map((test) => test.file)])
    const silent = [...new Set(map.tests.map((test) => test.file))].filter(
      (file): file is string =>
        file !== null && !reported.has(file) && !run.has(file) && existsSync(file),
    )
    if (silent.length > 0) {
      throw new Error(
        `cbd: the command failed and ${plural(silent.length, 'test file')} the map knows ` +
          `recorded nothing, so nothing was verified: ${silent.map((f) => shown(options.root, f)).join(', ')}`,
      )
    }
  }
  const result: VerifyResult = {
    mode: selection.mode,
    selected: selection.mode === 'all' ? ran.length : selected.length,
    ran: ran.length,
    failed,
    missed,
  }
  const lines = [
    ...missed.map((test) => `missed: ${named(options.root, test)}`),
    selection.mode === 'all'
      ? `the selection was "all": nothing could be missed (${plural(failed.length, 'failed test')})`
      : `${String(selected.length)} selected, ${String(ran.length)} ran, ` +
        `${String(failed.length)} failed, ${String(missed.length)} missed`,
  ]
  return { result, lines }
}

export function verify(
  options: VerifyOptions,
  err: (line: string) => void,
): { code: number; result: VerifyResult | { error: string }; lines: string[] } {
  const unverified = (error: unknown, code: number) => {
    const { message } = error as Error
    err(message)
    return { code, result: { error: message }, lines: [] }
  }
  // Before the run: the suite may write files, and the question is about the change.
  let chosen: SelectResult | undefined
  let refused: unknown
  try {
    chosen = createCbd(options.config).select(
      options.since === undefined ? {} : { since: options.since },
    )
  } catch (error) {
    if (!options.shadow) throw error
    refused = error
  }
  const suite = runSuite(options)
  try {
    if (chosen === undefined) return unverified(refused, suite.status)
    const { result, lines } = judge(options, chosen, suite)
    logVerification(options.config, options.root, result, err)
    const verdict = result.missed.length === 0 ? EXIT.ok : EXIT.error
    return { code: options.shadow ? suite.status : verdict, result, lines }
  } catch (error) {
    if (!options.shadow) throw error
    return unverified(error, suite.status)
  } finally {
    suite.remove()
  }
}

interface Side {
  commit: string
  mode: 'subset' | 'all'
  selected: number
}

export interface Comparison {
  since: string
  base: Side
  against: Side
  /** Chosen by one map and not the other. Empty when either answered `all`. */
  onlyBase: TestName[]
  onlyAgainst: TestName[]
}

export function compare(options: {
  config: CbdConfig
  root: string
  commit: string
  against: string
  since?: string
  worktree?: boolean
}): { result: Comparison; lines: string[] } {
  const cbd = createCbd(options.config)
  // One base for both, or the two maps would be answering about different changes.
  const since = options.since ?? options.commit
  const choose = (commit: string): SelectResult =>
    cbd.select({
      commit,
      since,
      ...(options.worktree === undefined ? {} : { worktree: options.worktree }),
    })
  const chosen = (answer: SelectResult): TestName[] => [
    ...answer.selected.map(({ file, title }) => ({ file, title })),
    ...(answer.selection.files ?? []).map((file) => ({ file })),
  ]
  const base = choose(options.commit)
  const other = choose(options.against)
  const side = (answer: SelectResult): Side => ({
    commit: answer.map.commit,
    mode: answer.selection.mode,
    selected: answer.selected.length,
  })
  const comparable = base.selection.mode === 'subset' && other.selection.mode === 'subset'
  const without = (from: SelectResult, those: SelectResult): TestName[] => {
    if (!comparable) return []
    const keys = new Set(chosen(those).map(key))
    return chosen(from).filter((test) => !keys.has(key(test)))
  }
  const result: Comparison = {
    since,
    base: side(base),
    against: side(other),
    onlyBase: without(base, other),
    onlyAgainst: without(other, base),
  }
  const describe = (one: Side): string =>
    `${one.commit.slice(0, 7)}: ` +
    (one.mode === 'all' ? 'all' : plural(one.selected, 'test'))
  const lines = [
    `${describe(result.base)}; against ${describe(result.against)}`,
    ...result.onlyBase.map(
      (test) => `only ${result.base.commit.slice(0, 7)}: ${named(options.root, test)}`,
    ),
    ...result.onlyAgainst.map(
      (test) => `only ${result.against.commit.slice(0, 7)}: ${named(options.root, test)}`,
    ),
  ]
  return { result, lines }
}
