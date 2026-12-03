/**
 * `cbd begin` / `cbd run` / `cbd finish` — `collect` in three steps, for a
 * suite that is more than one test command.
 *
 * There is one session per checkout, under `<state>/session`: `begin` replaces
 * the previous one. Each `run` gets its own shard names and its own record file,
 * so commands may run in parallel, and `finish` builds only from the shards
 * those records name: a shard from anywhere else cannot join.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCbd, headCommit, type BuildResult, type CbdConfig } from '@spikedpunch/cbd'
import { parseShard } from '@spikedpunch/cbd/adapter'
import { childEnv, planSelection, spawnPlan } from './collect.js'
import { EXIT } from './exit.js'
import { plural, shown } from './render.js'

interface TestName {
  file: string | null
  title: string
}

interface Session {
  id: string
  commit: string
  base?: string
  /** False for `begin --no-select`: the whole suite, and a map from it alone. */
  select: boolean
  /** Present when the selection is a subset. */
  selected?: { tests: TestName[]; files: string[] }
}

interface RunRecord {
  label: string
  command: string[]
  /** Absent while the command runs, and for good if `cbd run` itself was killed. */
  status?: number
  signal?: string
  shards: string[]
}

export interface SessionOptions {
  config: CbdConfig
  root: string
  out(line: string): void
  err(line: string): void
}

const sessionDir = (options: SessionOptions): string =>
  join(options.root, options.config.stateDir ?? '.cbd', 'session')

const nothingSelected = (session: Session): boolean =>
  session.selected !== undefined &&
  session.selected.tests.length === 0 &&
  session.selected.files.length === 0

function load(options: SessionOptions): { session: Session; dir: string } {
  const top = sessionDir(options)
  const path = join(top, 'session.json')
  if (!existsSync(path)) throw new Error('cbd: no session; start one with "cbd begin"')
  const session = JSON.parse(readFileSync(path, 'utf8')) as Session
  return { session, dir: join(top, session.id) }
}

function checkHead(options: SessionOptions, session: Session): void {
  const head = headCommit(options.root)
  if (head === session.commit) return
  throw new Error(
    `cbd: HEAD moved from ${session.commit.slice(0, 7)} to ${head.slice(0, 7)} since ` +
      '"cbd begin"; begin again',
  )
}

function records(dir: string): Array<{ path: string; record: RunRecord }> {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.run.json'))
    .sort()
    .map((name) => {
      const path = join(dir, name)
      return { path, record: JSON.parse(readFileSync(path, 'utf8')) as RunRecord }
    })
}

export function begin(options: SessionOptions & { select: boolean }): number {
  const top = sessionDir(options)
  rmSync(top, { recursive: true, force: true })
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${String(process.pid)}`
  const dir = join(top, id)
  mkdirSync(dir, { recursive: true })
  const commit = headCommit(options.root)

  const plan = options.select
    ? planSelection(
        { ...options, cbd: createCbd(options.config) },
        join(dir, 'selection.json'),
      )
    : { changed: 0 }
  const session: Session = {
    id,
    commit,
    select: options.select,
    ...(plan.base === undefined ? {} : { base: plan.base }),
    ...(plan.titles === undefined
      ? {}
      : {
          selected: {
            tests: (plan.selected ?? []).map(({ file, title }) => ({ file, title })),
            files: plan.files ?? [],
          },
        }),
  }
  writeFileSync(join(top, 'session.json'), JSON.stringify(session))
  if (nothingSelected(session)) options.out('nothing to run: 0 tests selected')
  options.out(`session ${id}`)
  return EXIT.ok
}

export function runInSession(
  options: SessionOptions & { cwd: string; exec: string[]; label?: string },
): number {
  const { session, dir } = load(options)
  checkHead(options, session)
  if (nothingSelected(session)) {
    // Never hand a runner an empty filter: it would run everything.
    options.out('nothing to run: 0 tests selected')
    return EXIT.ok
  }
  const label = options.label ?? 'run'
  // A rerun under the same label replaces it, so a fixed failure can be finished.
  // Unlabelled runs may be the same command twice over different tests.
  if (options.label !== undefined) {
    for (const { path, record } of records(dir)) {
      if (record.label !== label) continue
      for (const shard of record.shards) rmSync(join(dir, shard), { force: true })
      rmSync(path, { force: true })
    }
  }

  const stem = `${label}-${String(Date.now())}-${String(process.pid)}`
  const record: RunRecord = { label, command: options.exec, shards: [] }
  const recordPath = join(dir, `${stem}.run.json`)
  writeFileSync(recordPath, JSON.stringify(record))

  const command = spawnPlan(options.exec)
  const result = spawnSync(command.file, command.args, {
    shell: command.shell,
    cwd: options.cwd,
    env: childEnv(
      { config: options.config, commit: session.commit, allowRemote: false },
      join(dir, `${stem}.ndjson`),
      join(dir, 'selection.json'),
      session.selected === undefined ? undefined : session.selected.tests.map((t) => t.title),
    ),
    stdio: 'inherit',
  })

  // Adapters derive per-file and service names beside the base, sharing its stem.
  record.shards = readdirSync(dir)
    .filter((name) => name.startsWith(`${stem}.`) && name.endsWith('.ndjson'))
    .sort()
  record.status = result.status ?? EXIT.error
  if (result.signal !== null) record.signal = result.signal
  writeFileSync(recordPath, JSON.stringify(record))

  if (result.error !== undefined) {
    options.err(`cbd: could not run ${options.exec[0]}: ${result.error.message}`)
    return EXIT.error
  }
  options.out(`${label}: recorded ${plural(record.shards.length, 'shard')}`)
  return record.status
}

export interface FinishResult {
  session: string
  commit: string
  /** Commands that failed, were killed, or recorded nothing. Nothing is built then. */
  failedCommands: Array<{ label: string; why: string }>
  /** Tests that ran and failed. */
  failed: TestName[]
  /** Tests (or whole files, with no title) the selection named and no command ran. */
  notRun: Array<{ file: string | null; title?: string }>
  built?: BuildResult
}

export function finish(
  options: SessionOptions & { build: boolean },
): { code: number; result: FinishResult; lines: string[] } {
  const { session, dir } = load(options)
  checkHead(options, session)
  const runs = records(dir).map((entry) => entry.record)
  if (runs.length === 0 && !nothingSelected(session)) {
    throw new Error('cbd: no command was run in this session; use "cbd run -- <command>"')
  }

  const result: FinishResult = {
    session: session.id,
    commit: session.commit,
    failedCommands: [],
    failed: [],
    notRun: [],
  }
  const shards: string[] = []
  const ran: TestName[] = []
  for (const run of runs) {
    const why =
      run.status === undefined
        ? 'did not finish'
        : run.signal !== undefined
          ? `was killed by ${run.signal}`
          : run.status !== 0
            ? `exited ${String(run.status)}`
            : run.shards.length === 0
              ? 'recorded no shard'
              : undefined
    if (why !== undefined) result.failedCommands.push({ label: run.label, why })
    for (const name of run.shards) {
      const path = join(dir, name)
      shards.push(path)
      let parsed
      try {
        parsed = parseShard(readFileSync(path, 'utf8'), path, { allowIncomplete: true })
      } catch {
        continue // The build refuses it by name.
      }
      for (const record of parsed) {
        if (record.type !== 'test' || record.status === 'skipped') continue
        const test = { file: record.file, title: record.title }
        ran.push(test)
        if (record.status === 'failed') result.failed.push(test)
      }
    }
  }

  const key = (test: TestName): string => `${test.file ?? ''}\u0000${test.title}`
  const keys = new Set(ran.map(key))
  const titles = new Set(ran.map((test) => test.title))
  const files = new Set(ran.map((test) => test.file))
  result.notRun = [
    ...(session.selected?.tests ?? []).filter((test) =>
      test.file === null ? !titles.has(test.title) : !keys.has(key(test)),
    ),
    ...(session.selected?.files ?? [])
      .filter((file) => !files.has(file))
      .map((file) => ({ file })),
  ]

  const name = (test: { file: string | null; title?: string }): string =>
    [test.file === null ? undefined : shown(options.root, test.file), test.title]
      .filter((part) => part !== undefined)
      .join(' > ')
  const lines = [
    ...result.failedCommands.map((entry) => `failed command: ${entry.label} ${entry.why}`),
    ...result.failed.map((test) => `failed: ${name(test)}`),
    ...result.notRun.map((test) => `selected and not run: ${name(test)}`),
  ]

  if (result.failedCommands.length > 0) {
    lines.push('no map was built; rerun the failed commands, then finish again')
    return { code: EXIT.error, result, lines }
  }
  if (options.build && shards.length > 0) {
    // A session's map is published, so never from uncommitted changes.
    const built = createCbd({ ...options.config, requireClean: true }).build({
      commit: session.commit,
      shards,
      ...(session.selected === undefined ? {} : { incremental: true }),
      ...(session.select ? {} : { full: true }),
      ...(session.base === undefined ? {} : { base: session.base }),
    })
    result.built = built
    lines.push(
      `map ${shown(options.root, built.path)}: ${plural(built.tests, 'test')}, ` +
        `${plural(built.files, 'file')} from ${plural(built.shards.length, 'shard')}`,
    )
  }
  if (runs.length === 0) lines.push('nothing to build: 0 tests were selected')
  if (options.build) rmSync(sessionDir(options), { recursive: true, force: true })
  return { code: EXIT.ok, result, lines }
}
