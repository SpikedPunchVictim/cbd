/**
 * What was selected set against what the shards say ran. A runner that filtered
 * out a selected test still exits 0, so only the shards can tell.
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { changesSince } from '@spikedpunch/cbd'
import { parseShard, realpath } from '@spikedpunch/cbd/adapter'
import { shown } from './render.js'

export interface TestName {
  file: string | null
  title: string
}

export interface NotRun {
  file: string | null
  /** Absent for a file selected whole. */
  title?: string
  why: 'skipped' | 'not-declared' | 'file-not-run' | 'not-run'
}

const WHY: Record<NotRun['why'], string> = {
  skipped: 'skipped',
  'not-declared': 'its file no longer declares it: renamed or deleted',
  'file-not-run': 'nothing from its file ran',
  'not-run': 'did not run',
}

/** Files the diff since `base` deleted or moved away, absolute. */
export function deletedSince(root: string, base: string | undefined): Set<string> {
  if (base === undefined) return new Set()
  const top = realpath(root)
  return new Set(
    changesSince({ root: top, since: base })
      .flatMap((change) => (change.status === 'D' ? [change.path] : (change.from ?? [])))
      .map((path) => resolve(top, path))
      .filter((path) => !existsSync(path)),
  )
}

export function reconcile(
  selected: readonly TestName[],
  wholeFiles: readonly string[],
  shards: readonly string[],
  deleted: ReadonlySet<string> = new Set(),
): { failed: TestName[]; notRun: NotRun[] } {
  const ran: TestName[] = []
  const skipped: TestName[] = []
  const failed: TestName[] = []
  const declared = new Map<string, Set<string>>()
  for (const path of shards) {
    let records: ReturnType<typeof parseShard>
    try {
      records = parseShard(readFileSync(path, 'utf8'), path, { allowIncomplete: true })
    } catch {
      continue // The build refuses it by name.
    }
    // A service records a window per test beside the test process, which already counted it.
    const service = records.some((record) => record.type === 'shard' && record.role === 'service')
    for (const record of records) {
      if (record.type === 'declared') {
        const titles = declared.get(record.file) ?? new Set<string>()
        for (const title of record.titles) titles.add(title)
        declared.set(record.file, titles)
      }
      if (record.type !== 'test' || service) continue
      const test = { file: record.file, title: record.title }
      if (record.status === 'skipped') skipped.push(test)
      else ran.push(test)
      if (record.status === 'failed') failed.push(test)
    }
  }

  const key = (test: TestName): string => `${test.file ?? ''}\u0000${test.title}`
  const keys = (tests: TestName[]): Set<string> => new Set(tests.map(key))
  const ranKeys = keys(ran)
  const skippedKeys = keys(skipped)
  const titles = new Set(ran.map((test) => test.title))
  const files = new Set(ran.map((test) => test.file))
  const why = (test: TestName): NotRun['why'] => {
    if (skippedKeys.has(key(test))) return 'skipped'
    if (test.file === null) return 'not-run'
    if (deleted.has(test.file)) return 'not-declared'
    if (declared.get(test.file)?.has(test.title) === false) return 'not-declared'
    return files.has(test.file) ? 'not-run' : 'file-not-run'
  }
  return {
    failed,
    notRun: [
      ...selected
        .filter((test) =>
          test.file === null ? !titles.has(test.title) : !ranKeys.has(key(test)),
        )
        .map(({ file, title }) => ({ file, title, why: why({ file, title }) })),
      ...wholeFiles
        .filter((file) => !files.has(file) && !deleted.has(file))
        .map((file) => ({ file, why: 'file-not-run' as const })),
    ],
  }
}

/** Whether these shards say a test ran and failed: what explains a non-zero exit. */
export const recordedFailure = (shards: readonly string[]): boolean =>
  reconcile([], [], shards).failed.length > 0

/** Not run for a reason the test file itself does not give: a skip or a rename is its own. */
export const unexplained = (notRun: readonly NotRun[]): NotRun[] =>
  notRun.filter((test) => test.why === 'file-not-run' || test.why === 'not-run')

export const testName = (root: string, test: { file: string | null; title?: string }): string =>
  [test.file === null ? undefined : shown(root, test.file), test.title]
    .filter((part) => part !== undefined)
    .join(' > ')

export const notRunLine = (root: string, test: NotRun): string =>
  `selected and not run: ${testName(root, test)} (${WHY[test.why]})`
