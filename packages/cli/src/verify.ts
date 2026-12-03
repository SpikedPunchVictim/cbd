/**
 * Two ways to measure selection before trusting it.
 *
 * `cbd verify` runs the whole suite and names every failing test the selection
 * would have skipped. `cbd select --against` sets what two maps choose for one
 * change side by side.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCbd, headCommit, type CbdConfig, type SelectResult } from '@spikedpunch/cbd'
import { parseShard } from '@spikedpunch/cbd/adapter'
import { childEnv, collectShardName, spawnPlan } from './collect.js'
import { EXIT } from './exit.js'
import { plural, shown } from './render.js'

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
}

export function verify(options: VerifyOptions): {
  code: number
  result: VerifyResult
  lines: string[]
} {
  // Before the run: the suite may write files, and the question is about the change.
  const { selection, selected } = createCbd(options.config).select(
    options.since === undefined ? {} : { since: options.since },
  )
  const dir = join(options.root, options.config.stateDir ?? '.cbd', 'verify')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })

  let status: number
  const ran: Array<{ file: string | null; title: string; status: string }> = []
  let cutShort = false
  let shards: string[]
  try {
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
    if (child.error !== undefined) {
      throw new Error(`cbd: could not run ${options.exec[0]}: ${child.error.message}`)
    }
    status = child.status ?? EXIT.error
    shards = readdirSync(dir).filter((name) => name.endsWith('.ndjson'))
    for (const name of shards) {
      const path = join(dir, name)
      const records = parseShard(readFileSync(path, 'utf8'), path, { allowIncomplete: true })
      if (!records.some((record) => record.type === 'end')) cutShort = true
      for (const record of records) {
        if (record.type === 'test' && record.status !== 'skipped') ran.push(record)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // No verdict from a run whose outcomes cannot be known.
  if (ran.length === 0) throw new Error('cbd: the command recorded no tests; nothing was verified')
  if (cutShort) throw new Error('cbd: a recording was cut short; nothing was verified')
  const failed = ran
    .filter((test) => test.status === 'failed')
    .map(({ file, title }) => ({ file, title }))
  if (status !== EXIT.ok && failed.length === 0) {
    throw new Error(
      `cbd: the command exited ${String(status)} with no recorded test failure; nothing was verified`,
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
  return { code: missed.length === 0 ? EXIT.ok : EXIT.error, result, lines }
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
