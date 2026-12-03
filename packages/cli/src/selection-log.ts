/**
 * One line per selection under the state directory, so "why does it keep running
 * everything?" has an answer without the caller having logged anything.
 */
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CbdConfig, SelectResult } from '@spikedpunch/cbd'
import { plural, shown } from './render.js'

/** Past this the older half is dropped. */
const MAX_BYTES = 1024 * 1024

interface Entry {
  at: string
  mode: 'subset' | 'all'
  selected: number
  tests: number
  /** For `all`: each cause, with the changed file it was about. */
  why?: Array<{ why: string; file?: string }>
}

const logPath = (config: CbdConfig, root: string): string =>
  join(root, config.stateDir ?? '.cbd', 'selections.ndjson')

export function logSelection(
  config: CbdConfig,
  root: string,
  result: SelectResult,
  err: (line: string) => void,
): void {
  const { mode, reasons } = result.selection
  const entry: Entry = {
    at: new Date().toISOString(),
    mode,
    selected: result.selected.length,
    tests: result.map.tests,
    ...(mode !== 'all'
      ? {}
      : {
          why: reasons.flatMap((reason) =>
            reason.kind !== 'all'
              ? []
              : [
                  {
                    why: reason.why,
                    ...(reason.file === undefined ? {} : { file: shown(root, reason.file) }),
                  },
                ],
          ),
        }),
  }
  append(logPath(config, root), entry, err)
}

interface Verdict {
  mode: 'subset' | 'all'
  missed: unknown[]
}

const verifiedPath = (config: CbdConfig, root: string): string =>
  join(root, config.stateDir ?? '.cbd', 'verifications.ndjson')

export function logVerification(
  config: CbdConfig,
  root: string,
  result: Verdict & { selected: number; ran: number },
  err: (line: string) => void,
): void {
  const { mode, selected, ran, missed } = result
  append(
    verifiedPath(config, root),
    { at: new Date().toISOString(), mode, selected, ran, missed },
    err,
  )
}

function append(path: string, entry: object, err: (line: string) => void): void {
  try {
    if (existsSync(path) && statSync(path).size > MAX_BYTES) {
      const lines = readFileSync(path, 'utf8').split('\n')
      writeFileSync(path, lines.slice(Math.floor(lines.length / 2)).join('\n'))
    }
    appendFileSync(path, `${JSON.stringify(entry)}\n`)
  } catch (error) {
    // The answer stands without its history.
    err(`cbd: warning: could not log to ${path}: ${(error as Error).message}`)
  }
}

function entriesOf<T>(path: string): T[] {
  return (existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []).flatMap((line): T[] => {
    try {
      return [JSON.parse(line) as T]
    } catch {
      return [] // Blank, or a line two processes wrote across each other.
    }
  })
}

export interface SelectionHistory {
  selections: number
  all: number
  /** What `cbd verify` found. `subsets` are the runs that could have missed. */
  verified: { runs: number; subsets: number; withMiss: number; missed: number }
  /** Widest first. `selections` counts those this cause appeared in. */
  causes: Array<{ why: string; selections: number; files: string[] }>
}

export function selectionHistory(
  config: CbdConfig,
  root: string,
): { result: SelectionHistory; lines: string[] } {
  const entries = entriesOf<Entry>(logPath(config, root))
  const verdicts = entriesOf<Verdict>(verifiedPath(config, root))
  const causes = new Map<string, { selections: number; files: Map<string, number> }>()
  for (const entry of entries) {
    for (const why of new Set(entry.why?.map((cause) => cause.why))) {
      const found = causes.get(why) ?? { selections: 0, files: new Map<string, number>() }
      found.selections += 1
      for (const cause of entry.why!) {
        if (cause.why !== why || cause.file === undefined) continue
        found.files.set(cause.file, (found.files.get(cause.file) ?? 0) + 1)
      }
      causes.set(why, found)
    }
  }
  const result: SelectionHistory = {
    selections: entries.length,
    all: entries.filter((entry) => entry.mode === 'all').length,
    verified: {
      runs: verdicts.length,
      subsets: verdicts.filter((verdict) => verdict.mode === 'subset').length,
      withMiss: verdicts.filter((verdict) => verdict.missed.length > 0).length,
      missed: verdicts.reduce((sum, verdict) => sum + verdict.missed.length, 0),
    },
    causes: [...causes]
      .map(([why, found]) => ({
        why,
        selections: found.selections,
        files: [...found.files].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([file]) => file),
      }))
      .sort((a, b) => b.selections - a.selections || a.why.localeCompare(b.why)),
  }
  const lines = [
    `${plural(result.selections, 'selection')} logged, ${String(result.all)} answered all`,
    ...result.causes.map(
      (cause) =>
        `  ${cause.why}: ${String(cause.selections)}` +
        (cause.files.length === 0 ? '' : ` (${cause.files.join(', ')})`),
    ),
    ...(verdicts.length === 0
      ? []
      : [
          `verified ${plural(result.verified.runs, 'run')} (${String(result.verified.subsets)} ` +
            `with a subset): ${String(result.verified.withMiss)} with a miss, ` +
            `${plural(result.verified.missed, 'missed test')}`,
        ]),
  ]
  return { result, lines }
}
