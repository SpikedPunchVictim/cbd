/**
 * The `cbd` binary: four commands over one config, no second implementation.
 *
 * Every command resolves its config the same way, builds one `createCbd` and calls
 * one verb. Rendering happens on the way out, so the text a person reads and the
 * JSON a script reads are the same answer (`--format json` prints the verb's result
 * itself). Nothing here records or runs a suite — that is `cbd-pfu`'s `collect`.
 *
 * **Exit codes are part of the interface.** `select` exits 3 when the answer is
 * "run everything", which is not an error, so a script can branch on it without
 * parsing output; a real failure exits 1 and a malformed command exits 2. Keeping
 * "all" distinct from "failed" is what lets CI write `cbd select && …` without
 * silently skipping the suite when a map is missing.
 *
 * **Quiet by default.** A human gets one line per selected test plus a summary, or
 * one line per reason when everything runs. Warnings go to stderr so they cannot be
 * mistaken for selected tests by a pipe.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, relative, resolve, sep } from 'node:path'
import {
  createCbd,
  envConfig,
  headCommit,
  loadConfig,
  loadConfigFile,
  matchesAnyGlob,
  parseUnifiedDiff,
  writeSelection,
  type BuildResult,
  type Cbd,
  type CbdConfig,
  type Change,
  type ExplainResult,
  type ReachRow,
  type ReachRowResult,
  type ReachesResult,
  type SelectResult,
  type StatsResult,
  type TestEntry,
} from '@spikedpunch/cbd'
import { UsageError, parseArgs, type ParsedArgs } from './args.js'
import { collect } from './collect.js'
import { EXIT } from './exit.js'
import { findFlaky, type FlakyResult } from './flaky.js'
import { DEFAULT_KEEP, gc, type GcResult } from './gc.js'
import { begin, finish, runInSession, update } from './session.js'
import { compare, verify } from './verify.js'
import { logSelection, selectionHistory } from './selection-log.js'
import { versions } from './version.js'
import {
  batchLines,
  buildLines,
  explainLines,
  gcLines,
  plural,
  reachesLines,
  renderJson,
  selectLines,
  statsLines,
  summaryLines, shown
} from './render.js'

export { EXIT } from './exit.js'

export interface Io {
  out(line: string): void
  err(line: string): void
}

export interface RunOptions extends Io {
  cwd: string
}

const HELP = `cbd — run the tests that reach the code you changed

Usage:
  cbd --version
  cbd build   [--commit <sha>] [--partial] [--incremental [--base <sha>]] [--full] [--root <dir>] [--variance]
  cbd select  [--since <ref>] [--no-worktree] [--strict [--allow <code> ...] | --no-strict] [--commit <sha>]
              [--patch <file.diff> | --change <path>:<start>[-<end>]]
              [--emit-selection <path>]
              [--emit-selection-dir <dir> --suite <name>=<glob,...> ...]
              [--order impact] [--split <index>/<total> [--split-key <key>]] [--format text|json|summary]
  cbd select  --commit <sha> --against <sha> [--since <ref>] [--format json]
  cbd explain <file>[:<line>] [--root <dir>] [--format json]
  cbd reaches <test-title> <file>[:<line>] [--file <test-file>] [--commit <sha>] [--format json]
  cbd reaches --batch <rows.json> [--commit <sha>] [--format json]
  cbd stats   [--selections] [--commit <sha>] [--root <dir>] [--format json]
  cbd flaky   [--root <dir>] [--format json]
  cbd collect [--no-select] [--no-build] [--shard <path.ndjson>] [--incremental [--base <sha>]]
              [--target <host:port|ws://url> [--allow-remote]] [--require-service]
              [--require-selected] [--allow-failures] [--repeat <n>]
              -- <test command>
  cbd begin   [--no-select] [--root <dir>] [--format json]
  cbd run     [--label <name>] -- <test command>
  cbd finish  [--no-build] [--require-selected] [--allow-failures] [--root <dir>]
              [--format json]
  cbd update  --suite <name>=<glob,...> ... [--require-selected] [--allow-failures]
              [--root <dir>] [--format json] -- <command with {suite}>
  cbd verify  [--shadow] [--since <ref>] [--root <dir>] [--format json] -- <full test command>
  cbd doctor  [--commit <sha>] [--root <dir>] [--format json]
  cbd gc      [--keep <n>] [--root <dir>] [--format json]

select exits 0 when it selected a subset and 3 when the answer is "run all",
so a script can branch without parsing output. Failures exit 1; bad arguments 2.
It compares the map with the working tree (--no-worktree: with HEAD; --since: from
that ref). --strict answers "run all" on a warning, such as a dirty or old map;
--allow names a warning code to accept. --emit-selection writes the file the
adapters read; --emit-selection-dir writes one per --suite. --split gives job
<index> of <total> its share, and --split-key fails a job that divided differently.

build merges this commit's shards into its map. A run that looks incomplete carries
the nearest earlier map forward, as --incremental always does (--base picks which);
--full builds from the shards alone. --partial accepts the shard of an interrupted
run. --variance lists the functions a test reached in only some of its recordings.
--patch and --change ask what a prospective edit would select without applying it:
the patch is parsed by the same diff reader --since uses, and the changed lines are
old-side, as a map always is. Patch and --change paths are read relative to --root, the same
coordinate --since prints. --order impact keeps the same selected set but puts a
changed function first, then module scope, reads, changed test files, opaque
declarations and alwaysSelect, so a runner that follows the order fails early.

collect runs the test command with CBD_SHARD and CBD_COMMIT set, selects first
(unless --no-select), and builds the map in the same process afterwards
(unless --no-build). It exits with the test command's status. An empty
selection runs nothing instead of handing the runner an empty filter.
--target names a service started with --inspect, for one that cannot be given
CBD's environment: the adapter attaches over CDP instead of reading a socket
directory. The target is loopback unless --allow-remote says otherwise; the
collector lock is checked before anything runs.
--require-service (config "requireService") fails the run and builds nothing when
no service shard was written: the service never attached. --repeat records the
command that many times and builds one map from all of them. --require-selected
(collect, finish and update) exits 1 when a selected test did not run.

begin, run and finish are collect in three steps, for a suite that is several
commands. begin selects and remembers HEAD; each run records one command under
that selection, in parallel if wanted; finish builds one map from them. It
builds nothing when a command failed or recorded nothing, HEAD moved, or the
tree is dirty, and lists the selected tests that did not run.

update is those three for a map that is kept up to date: it runs the command once
for each --suite that has a selected test, with {suite} replaced by its name, and
every suite when the answer is "run all". It runs an edited test file whole, so
that added tests run too, and stops before running anything on a dirty tree or a
suite table that would leave out tests which have to run.

--allow-failures (collect, finish and update) updates an existing map although tests
failed, when every failed command recorded a failed test. The failed tests stay
owed and the exit status stays non-zero. A command that crashed, was killed or
failed with every recorded test passing still blocks the build.

verify runs the whole suite and lists the failing tests the selection would have
skipped; it exits 1 if there is one. With --shadow it exits with the command's own
status instead, so it can stand in for the test step while you measure.
select --commit <a> --against <b> shows what
each of two maps chooses for the changes since <a> (or --since).

doctor lists what stands between the map and a narrow answer one can trust.

gc keeps the newest --keep runs of each kind (default 10) under the state
directory and removes the rest. It always keeps the map select would use here and
from every local branch and worktree head, and never touches anything else in .cbd. A run's shards (one per test file
for Jest, Vitest and node:test) are kept or removed together.

reaches answers the question explain asks backwards: does this one test reach this
file or line? A bare title that names more than one test is refused; --file picks
one. explain names the tests per function, stats summarises the map, and
stats --selections counts why selections ran everything. flaky lists tests whose
outcome changed between maps although nothing they touched did.

The root is the nearest directory upward with a cbd.config.json, else the git
top level, else the working directory; --root overrides it. The config is
<root>/cbd.config.json unless --config names another; a missing default config
means the safe defaults, a missing explicit one is an error.`

function configFor(parsed: ParsedArgs): CbdConfig {
  // `CBD_MAPS_DIR` applies here as well as inside `createCbd`: `collect`, `gc`
  // and `flaky` read the config's `mapsDir` directly rather than through the
  // factory, so one funnel is not enough.
  if (parsed.config !== undefined) {
    const loaded = loadConfigFile(parsed.config, parsed.root)
    if (loaded === undefined) throw new Error(`config file not found: ${parsed.config}`)
    return envConfig(loaded.config)
  }
  return envConfig(loadConfig(parsed.root)?.config ?? { root: parsed.root })
}

/** One `cbd:` prefix, whether the message came from this package or the core. */
const said = (message: string): string => (message.startsWith('cbd:') ? message : `cbd: ${message}`)

/** Maps are stored under full shas; one this clone no longer has is taken as written. */
function fullShas(parsed: ParsedArgs): ParsedArgs {
  const out = { ...parsed }
  for (const key of ['commit', 'against', 'base'] as const) {
    const ref = out[key]
    if (ref === undefined) continue
    try {
      out[key] = headCommit(parsed.root, `${ref}^{commit}`)
    } catch {}
  }
  return out
}

function output(parsed: ParsedArgs, value: unknown, lines: string[], io: Io): void {
  const rendered = parsed.format === 'json' ? renderJson(value) : lines
  for (const line of rendered) io.out(line)
}

function runVersion(parsed: ParsedArgs, io: Io): number {
  const v = versions()
  output(parsed, v, [`cbd ${v.cli} (@spikedpunch/cbd ${v.core})`], io)
  return EXIT.ok
}

function runBuild(cbd: Cbd, parsed: ParsedArgs, io: Io): number {
  const result: BuildResult = cbd.build({
    ...(parsed.commit === undefined ? {} : { commit: parsed.commit }),
    ...(parsed.partial ? { partial: true } : {}),
    ...(parsed.incremental ? { incremental: true } : {}),
    ...(parsed.full ? { full: true } : {}),
    ...(parsed.variance ? { variance: true } : {}),
    ...(parsed.base === undefined ? {} : { base: parsed.base }),
  })
  output(parsed, result, buildLines(result, parsed.root), io)
  return EXIT.ok
}

function runSelect(cbd: Cbd, config: CbdConfig, parsed: ParsedArgs, io: Io): number {
  const changes = changesFrom(parsed)
  let result: SelectResult
  try {
    result = cbd.select({
      ...(parsed.since === undefined ? {} : { since: parsed.since }),
      ...(parsed.commit === undefined ? {} : { commit: parsed.commit }),
      ...(changes === undefined ? { worktree: parsed.worktree } : { changes }),
      ...(parsed.order === undefined ? {} : { order: parsed.order }),
      ...(parsed.strict === undefined ? {} : { strict: parsed.strict }),
      ...(parsed.allow === undefined ? {} : { allow: parsed.allow }),
      ...(parsed.split === undefined ? {} : { split: parsed.split }),
    })
  } catch (error) {
    // No answer is not "keep the last answer": a runner that ignores our exit
    // code would run the previous selection's subset. Same rule as `mode: all`.
    removeEmittedSelections(parsed)
    throw error
  }
  if (parsed.split !== undefined && result.selection.mode === 'all') {
    io.err('cbd: warning: "all" is not split; every job runs the whole suite')
  }
  // An `all` answer has no key: that job runs everything, so nothing can fall between shares.
  if (result.splitKey !== undefined) {
    if (parsed.splitKey !== undefined && parsed.splitKey !== result.splitKey) {
      removeEmittedSelections(parsed)
      io.err(
        `cbd: this job divided the tests differently (split key ${result.splitKey}, expected ` +
          `${parsed.splitKey}), so it saw another map or tree; run every test`,
      )
      return EXIT.error
    }
    io.err(`cbd: split key ${result.splitKey}`)
  }
  // `--change` asks "what if"; it is not a run's selection, and a share of one is
  // not another selection.
  if (parsed.change === undefined && (parsed.split?.index ?? 1) === 1) logSelection(config, parsed.root, result, io.err)
  for (const warning of result.selection.warnings) io.err(`cbd: warning: ${warning}`)
  for (const note of result.selection.notes ?? []) io.err(`cbd: note: ${note}`)
  // A patch made at the repository top level has top-level paths; under a nested
  // `--root` they resolve one level too deep and match no include glob. The answer
  // is then "no tests", which is easy to misread as "there is nothing to run".
  if (
    parsed.patch !== undefined &&
    result.changes.length === 0 &&
    result.selection.ignored.length > 0
  ) {
    io.err(
      `cbd: warning: none of the paths in ${parsed.patch} is inside this project's ` +
        `include; --patch paths are read relative to ${parsed.root}`,
    )
  }
  if (parsed.emitSelection !== undefined) emitSelection(parsed, result, io)
  if (parsed.emitSelectionDir !== undefined) emitSuiteSelections(parsed, result, io)
  if (parsed.format === 'summary') {
    for (const line of summaryLines(result)) io.out(line)
  } else {
    // The JSON answer carries the version that produced it, so a consumer can
    // refuse an answer from an older CLI without a second process (`cbd-73r.4`).
    const value = parsed.format === 'json' ? { ...result, cbdVersion: versions().cli } : result
    output(parsed, value, selectLines(result, parsed.root), io)
  }
  return result.selection.mode === 'all' ? EXIT.all : EXIT.ok
}

/**
 * Writes the file an adapter reads, or removes a stale one.
 *
 * `mode: all` deliberately leaves no file: a runner handed a previous run's
 * selection would run a narrow subset of a suite that has been declared
 * unanswerable, which is the one mistake the whole tool is arranged to avoid. The
 * flag owns the path, so removing what it wrote before is not reaching into
 * someone else's data.
 */
function emitSelection(parsed: ParsedArgs, result: SelectResult, io: Io): void {
  const path = parsed.emitSelection!
  // An empty selection file is not "run nothing": every adapter reads an empty
  // filter as "run everything" and refuses the file for that reason. No file is
  // the honest handoff, and the exit code (0 for a subset, 3 for all) says which
  // of the two no-file cases this is.
  if (result.selection.mode === 'all' || result.selected.length === 0) {
    const why = result.selection.mode === 'all' ? 'selection is all' : 'no tests are selected'
    if (existsSync(path)) {
      unlinkSync(path)
      io.err(`cbd: ${why}; removed the stale ${path}`)
    } else {
      io.err(`cbd: ${why}; no selection file written`)
    }
    return
  }
  writeSelection(path, result.selected, result.selection.files)
  io.err(`cbd: wrote ${plural(result.selected.length, 'test')} to ${path}`)
}

/**
 * One v2 selection per suite, plus `_other.json` for selected tests no suite
 * claimed, so the union of the files is the unsplit answer.
 *
 * A suite with no selected test gets no file (and a stale one is removed): an
 * adapter reads an empty selection as an error, and its caller should skip the
 * suite rather than run it with nothing. A mode-all or empty answer removes every
 * file this command manages.
 */
/** A file name this command wrote: a suite name plus .json, or _other.json. */
function isManagedSuiteFile(name: unknown): name is string {
  return typeof name === 'string' && /^(?:[A-Za-z0-9][A-Za-z0-9._-]*|_other)\.json$/.test(name)
}

/** The file names an earlier `--emit-selection-dir` run recorded in its manifest. */
function readSuiteManifest(dir: string): Set<string> {
  const names = new Set<string>()
  try {
    const manifest = JSON.parse(readFileSync(resolve(dir, '.cbd-suites.json'), 'utf8')) as {
      files?: unknown
    }
    if (Array.isArray(manifest.files)) {
      for (const name of manifest.files) if (isManagedSuiteFile(name)) names.add(name)
    }
  } catch {
    // No manifest, or an unreadable one: the caller only knows the names it was given.
  }
  return names
}

/** Removes the selection files the flags own, after a select that gave no answer. */
function removeEmittedSelections(parsed: ParsedArgs): void {
  if (parsed.emitSelection !== undefined) rmSync(parsed.emitSelection, { force: true })
  if (parsed.emitSelectionDir === undefined) return
  const dir = parsed.emitSelectionDir
  const names = [
    ...readSuiteManifest(dir),
    ...(parsed.suites ?? []).map((suite) => `${suite.name}.json`),
    '_other.json',
  ]
  for (const name of names) {
    if (isManagedSuiteFile(name)) rmSync(resolve(dir, name), { force: true })
  }
  if (existsSync(dir)) writeFileSync(resolve(dir, '.cbd-suites.json'), JSON.stringify({ files: [] }))
}

function emitSuiteSelections(parsed: ParsedArgs, result: SelectResult, io: Io): void {
  const dir = parsed.emitSelectionDir!
  const suites = parsed.suites!
  mkdirSync(dir, { recursive: true })
  const files = suites.map((suite) => ({ ...suite, path: resolve(dir, `${suite.name}.json`) }))
  const other = resolve(dir, '_other.json')
  const managed = [...files.map((file) => file.path), other]

  // A suite removed from the invocation leaves a file this run would never
  // overwrite. A manifest lets the next run sweep it without guessing which
  // files in the directory belong to CBD.
  const manifest = resolve(dir, '.cbd-suites.json')
  const previous = readSuiteManifest(dir)
  const writtenNames = new Set<string>()
  const remove = (name: string): number => {
    const path = resolve(dir, name)
    if (!isManagedSuiteFile(name) || !existsSync(path)) return 0
    unlinkSync(path)
    return 1
  }

  if (result.selection.mode === 'all' || result.selected.length === 0) {
    const why = result.selection.mode === 'all' ? 'selection is all' : 'no tests are selected'
    let removed = 0
    for (const name of [...previous, ...files.map((file) => basename(file.path)), '_other.json']) {
      removed += remove(name)
    }
    writeFileSync(manifest, JSON.stringify({ files: [] }))
    io.err(
      `cbd: ${why}; ` +
        (removed === 0
          ? 'no suite selection files written'
          : `removed ${plural(removed, 'stale suite selection file')}`),
    )
    return
  }

  const matched = new Map<string, TestEntry[]>()
  const unmatched: TestEntry[] = []
  const ownersOf = (file: string): Array<{ name: string }> => {
    const relativePath = relative(parsed.root, file).split(sep).join('/')
    return suites.filter((suite) => matchesAnyGlob(relativePath, suite.globs) !== null)
  }
  for (const test of result.selected) {
    const owners = test.file === null ? [] : ownersOf(test.file)
    if (owners.length === 0) unmatched.push(test)
    for (const owner of owners) {
      const list = matched.get(owner.name) ?? []
      list.push(test)
      matched.set(owner.name, list)
    }
  }

  // A whole file goes by its own path: it may have no test to follow.
  const matchedFiles = new Map<string, string[]>()
  const unmatchedFiles: string[] = []
  for (const path of result.selection.files ?? []) {
    const owners = ownersOf(path)
    if (owners.length === 0) unmatchedFiles.push(path)
    for (const owner of owners) matchedFiles.set(owner.name, [...(matchedFiles.get(owner.name) ?? []), path])
  }
  // Adapters refuse a selection that names no test. A suite with only whole files
  // gets every selected name; those of other suites match nothing in it, or add to it.
  const write = (path: string, tests: TestEntry[], whole: string[]): void => {
    writeSelection(path, tests.length === 0 ? result.selected : tests, whole)
  }

  let wrote = 0
  let removed = 0
  for (const file of files) {
    const tests = matched.get(file.name) ?? []
    const whole = matchedFiles.get(file.name) ?? []
    if (tests.length === 0 && whole.length === 0) {
      if (existsSync(file.path)) {
        unlinkSync(file.path)
        removed += 1
      }
      continue
    }
    write(file.path, tests, whole)
    writtenNames.add(basename(file.path))
    wrote += 1
  }
  if (unmatched.length > 0 || unmatchedFiles.length > 0) {
    write(other, unmatched, unmatchedFiles)
    writtenNames.add('_other.json')
    wrote += 1
    const what = unmatched.length > 0 ? plural(unmatched.length, 'selected test') : plural(unmatchedFiles.length, 'file')
    io.err(`cbd: ${what} matched no suite; wrote ${other}`)
  } else if (existsSync(other)) {
    unlinkSync(other)
    removed += 1
  }
  for (const name of previous) {
    if (!writtenNames.has(name)) removed += remove(name)
  }
  writeFileSync(manifest, JSON.stringify({ files: [...writtenNames].sort() }))
  io.err(
    `cbd: wrote ${plural(wrote, 'suite selection file')} to ${dir}` +
      (removed === 0 ? '' : `; removed ${plural(removed, 'stale file')}`),
  )
}

/**
 * The changes a read-only what-if asks about, or `undefined` for the real tree.
 *
 * A patch is read with the same parser `cbd select --since` uses against git, so
 * the what-if exercises the selector's real input rather than a second, laxer
 * interpretation of a diff. A `--change` is one line range on the old side; its
 * status is a modification, and both sides carry the same range so a widening rule
 * behaves as it does for an edit in place.
 */
function changesFrom(parsed: ParsedArgs): Change[] | undefined {
  if (parsed.patch === undefined && parsed.change === undefined) return undefined
  if (parsed.since !== undefined) {
    throw new UsageError('select takes --since or --patch/--change, not both')
  }

  const changes: Change[] = []
  if (parsed.patch !== undefined) {
    let text: string
    try {
      text = readFileSync(parsed.patch, 'utf8')
    } catch (error) {
      throw new UsageError(`cannot read the patch at ${parsed.patch}: ${String(error)}`)
    }
    for (const change of parseUnifiedDiff(text)) {
      changes.push({
        ...change,
        path: resolve(parsed.root, change.path),
        ...(change.from === undefined ? {} : { from: resolve(parsed.root, change.from) }),
      })
    }
    if (changes.length === 0) {
      throw new UsageError(`the patch at ${parsed.patch} changes no files`)
    }
  }
  if (parsed.change !== undefined) changes.push(changeFrom(parsed.change, parsed.root))
  return changes
}

function changeFrom(spec: string, root: string): Change {
  // The path may itself contain a colon (a Windows drive, a URL-looking name), so
  // the range is what follows the LAST one.
  const colon = spec.lastIndexOf(':')
  if (colon <= 0) throw new UsageError('--change needs <path>:<start>[-<end>]')
  const file = spec.slice(0, colon)
  const range = spec.slice(colon + 1)
  const match = /^(\d+)(?:-(\d+))?$/.exec(range)
  if (match === null) {
    throw new UsageError(`--change has a malformed line range "${range}"`)
  }
  const start = Number(match[1])
  const end = Number(match[2] ?? match[1])
  if (start < 1 || end < start) {
    throw new UsageError(`--change range must be a positive start <= end, not "${range}"`)
  }
  const line = { start, end }
  return {
    path: resolve(root, file),
    status: 'M',
    hunks: [line],
    newHunks: [line],
    insertions: [],
  }
}

function runExplain(cbd: Cbd, parsed: ParsedArgs, io: Io): number {
  const target = parsed.positional[0]
  if (target === undefined) throw new UsageError('explain needs one <file>[:<line>] argument')
  const result: ExplainResult = cbd.explain(target)
  output(parsed, result, explainLines(result, parsed.root), io)
  return EXIT.ok
}

function runReaches(cbd: Cbd, parsed: ParsedArgs, io: Io): number {
  if (parsed.batch !== undefined) return runReachesBatch(cbd, parsed, io)
  const test = parsed.positional[0]
  const target = parsed.positional[1]
  if (test === undefined || target === undefined) {
    throw new UsageError('reaches needs a <test-title> and a <file>[:<line>] argument')
  }
  const result: ReachesResult = cbd.reaches(test, target, {
    ...(parsed.commit === undefined ? {} : { commit: parsed.commit }),
    ...(parsed.file === undefined ? {} : { file: parsed.file }),
  })
  output(parsed, result, reachesLines(result, parsed.root), io)
  return EXIT.ok
}

/** One row of a `reaches --batch` file, as a consumer writes it. */
interface BatchInputRow {
  file: string
  lines?: [number, number]
  find?: string
  killers?: string[]
}

function runReachesBatch(cbd: Cbd, parsed: ParsedArgs, io: Io): number {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(parsed.batch!, 'utf8'))
  } catch (error) {
    throw new UsageError(`cannot read the batch at ${parsed.batch}: ${String(error)}`)
  }
  if (!Array.isArray(raw)) throw new UsageError('the batch must be a JSON array of rows')

  const rows: ReachRow[] = []
  const killers: string[][] = []
  for (const [index, value] of raw.entries()) {
    const row = value as Partial<BatchInputRow> | null
    if (row === null || typeof row !== 'object' || typeof row.file !== 'string') {
      throw new UsageError(`batch row ${String(index)} needs a "file"`)
    }
    if (row.lines !== undefined) {
      const lines = row.lines
      if (
        !Array.isArray(lines) ||
        lines.length !== 2 ||
        !Number.isInteger(lines[0]) ||
        !Number.isInteger(lines[1]) ||
        lines[0] < 1 ||
        lines[1] < lines[0]
      ) {
        throw new UsageError(`batch row ${String(index)} "lines" must be [start, end]`)
      }
      rows.push({ file: row.file, start: lines[0], end: lines[1] })
    } else if (row.find !== undefined) {
      if (typeof row.find !== 'string' || row.find === '') {
        throw new UsageError(`batch row ${String(index)} "find" must be a non-empty string`)
      }
      const file = resolve(parsed.root, row.file)
      let text: string
      try {
        text = readFileSync(file, 'utf8')
      } catch (error) {
        throw new UsageError(`batch row ${String(index)} cannot read ${row.file}: ${String(error)}`)
      }
      const at = text.indexOf(row.find)
      if (at < 0) throw new UsageError(`batch row ${String(index)}: find text is not in ${row.file}`)
      // 1-based line of the first character, and the line its last character is on.
      const start = text.slice(0, at).split('\n').length
      const end = start + (row.find.match(/\n/g)?.length ?? 0)
      rows.push({ file: row.file, start, end })
    } else {
      throw new UsageError(`batch row ${String(index)} needs "lines" or "find"`)
    }
    if (row.killers !== undefined) {
      if (!Array.isArray(row.killers) || row.killers.some((k) => typeof k !== 'string')) {
        throw new UsageError(`batch row ${String(index)} "killers" must be string[]`)
      }
      killers.push(row.killers)
    } else {
      killers.push([])
    }
  }

  const results = cbd
    .reachesRows(rows, parsed.commit === undefined ? {} : { commit: parsed.commit })
    .map((row, index) => ({
      ...row,
      killers: killers[index]!.map((title) => ({
        title,
        reaches: row.tests.some((test) => test.title === title),
      })),
    }))
  const value = { results }
  output(parsed, value, batchLines(results, parsed.root), io)
  return EXIT.ok
}

function runStats(cbd: Cbd, config: CbdConfig, parsed: ParsedArgs, io: Io): number {
  if (parsed.selections) {
    const history = selectionHistory(config, parsed.root)
    output(parsed, history.result, history.lines, io)
    return EXIT.ok
  }
  const result: StatsResult = cbd.stats(
    parsed.commit === undefined ? {} : { commit: parsed.commit },
  )
  output(parsed, result, statsLines(result, parsed.root), io)
  return EXIT.ok
}

function runDoctor(cbd: Cbd, parsed: ParsedArgs, io: Io): number {
  const result = cbd.doctor(parsed.commit === undefined ? {} : { commit: parsed.commit })
  const { map, findings } = result
  const lines = [
    `map ${map.commit.slice(0, 7)}: ${plural(map.tests, 'test')}, ` +
      `${plural(map.distance, 'commit')} behind HEAD`,
    ...findings.flatMap((finding) => [
      `${finding.code}: ${finding.message}`,
      ...(finding.paths ?? []).slice(0, 10).map((path) => `  ${shown(parsed.root, path)}`),
      ...((finding.paths?.length ?? 0) > 10
        ? [`  and ${String(finding.paths!.length - 10)} more`]
        : []),
    ]),
    ...(findings.length === 0 ? ['nothing to report'] : []),
  ]
  output(parsed, result, lines, io)
  return EXIT.ok
}

function runFlaky(config: CbdConfig, parsed: ParsedArgs, io: Io): number {
  const result: FlakyResult = findFlaky({
    root: config.root,
    ...(config.stateDir === undefined ? {} : { stateDir: config.stateDir }),
    ...(config.mapsDir === undefined ? {} : { mapsDir: config.mapsDir }),
  })
  const lines = [
    `flaky: ${plural(result.flaky.length, 'test')} changed outcome with no relevant change ` +
      `across ${plural(result.maps, 'map')}`,
    ...result.flaky.flatMap((test) =>
      test.flips.map(
        (flip) =>
          `${test.file === null ? '(no file)' : relative(parsed.root, test.file)} > ${test.title}: ` +
          `${flip.from.status} at ${flip.from.commit.slice(0, 7)} -> ` +
          `${flip.to.status} at ${flip.to.commit.slice(0, 7)}`,
      ),
    ),
  ]
  output(parsed, result, lines, io)
  return EXIT.ok
}

function runGc(config: CbdConfig, parsed: ParsedArgs, io: Io): number {
  const result: GcResult = gc({
    root: config.root,
    ...(config.stateDir === undefined ? {} : { stateDir: config.stateDir }),
    ...(config.mapsDir === undefined ? {} : { mapsDir: config.mapsDir }),
    keep: parsed.keep ?? DEFAULT_KEEP,
  })
  output(parsed, result, gcLines(result), io)
  return EXIT.ok
}

function runVerify(config: CbdConfig, parsed: ParsedArgs, options: RunOptions): number {
  const { code, result, lines } = verify(
    {
      config,
      root: parsed.root,
      cwd: options.cwd,
      exec: parsed.exec,
      ...(parsed.since === undefined ? {} : { since: parsed.since }),
      // With --format json the report is the only thing on stdout.
      quiet: parsed.format === 'json',
      shadow: parsed.shadow,
    },
    options.err,
  )
  output(parsed, result, lines, options)
  return code
}

function runCompare(config: CbdConfig, parsed: ParsedArgs, options: RunOptions): number {
  const { result, lines } = compare({
    config,
    root: parsed.root,
    commit: parsed.commit!,
    against: parsed.against!,
    ...(parsed.since === undefined ? {} : { since: parsed.since }),
    worktree: parsed.worktree,
  })
  output(parsed, result, lines, options)
  return EXIT.ok
}

function runSession(config: CbdConfig, parsed: ParsedArgs, options: RunOptions): number {
  // With --format json the report is the only thing on stdout.
  const quiet = parsed.format === 'json'
  const session = {
    config,
    root: parsed.root,
    out: quiet ? options.err : options.out,
    err: options.err,
  }
  if (parsed.command === 'run') {
    return runInSession({
      ...session,
      cwd: options.cwd,
      exec: parsed.exec,
      ...(parsed.label === undefined ? {} : { label: parsed.label }),
    })
  }
  if (parsed.command === 'begin') return begin({ ...session, select: parsed.select })
  const judged = {
    requireSelected: parsed.requireSelected,
    allowFailures: parsed.allowFailures,
  }
  const { code, result, lines } =
    parsed.command === 'update'
      ? update({
          ...session,
          ...judged,
          cwd: options.cwd,
          exec: parsed.exec,
          suites: parsed.suites!,
          quiet,
        })
      : finish({ ...session, ...judged, build: parsed.build })
  output(parsed, result, lines, options)
  return code
}

function runCollect(
  cbd: Cbd,
  config: CbdConfig,
  parsed: ParsedArgs,
  options: RunOptions,
): number {
  return collect({
    cbd,
    config,
    root: parsed.root,
    cwd: options.cwd,
    commit: headCommit(parsed.root),
    exec: parsed.exec,
    select: parsed.select,
    build: parsed.build,
    incremental: parsed.incremental,
    allowRemote: parsed.allowRemote,
    requireService: parsed.requireService,
    requireSelected: parsed.requireSelected,
    allowFailures: parsed.allowFailures,
    ...(parsed.repeat === undefined ? {} : { repeat: parsed.repeat }),
    ...(parsed.target === undefined ? {} : { target: parsed.target }),
    ...(parsed.base === undefined ? {} : { base: parsed.base }),
    ...(parsed.shard === undefined ? {} : { shard: parsed.shard }),
    out: options.out,
    err: options.err,
  })
}

/**
 * Runs one command and answers its exit code.
 *
 * Errors are caught here rather than allowed to escape: a stack trace is useful
 * while developing CBD and useless to someone whose map is missing, and the one
 * thing a CLI must never do is leave a script guessing whether `mode: all` meant
 * "run everything" or "the tool broke".
 */
export function run(argv: string[], options: RunOptions): number {
  let parsed: ParsedArgs
  try {
    parsed = fullShas(parseArgs(argv, options.cwd))
  } catch (error) {
    options.err(said((error as Error).message))
    return EXIT.usage
  }

  if (parsed.command === 'help') {
    for (const line of HELP.split('\n')) options.out(line)
    return EXIT.ok
  }
  if (parsed.command === 'version') return runVersion(parsed, options)

  try {
    const config = configFor(parsed)
    const cbd = createCbd(config)
    switch (parsed.command) {
      case 'build':
        return runBuild(cbd, parsed, options)
      case 'select':
        return parsed.against === undefined
          ? runSelect(cbd, config, parsed, options)
          : runCompare(config, parsed, options)
      case 'explain':
        return runExplain(cbd, parsed, options)
      case 'reaches':
        return runReaches(cbd, parsed, options)
      case 'stats':
        return runStats(cbd, config, parsed, options)
      case 'flaky':
        return runFlaky(config, parsed, options)
      case 'collect':
        return runCollect(cbd, config, parsed, options)
      case 'begin':
      case 'run':
      case 'finish':
      case 'update':
        return runSession(config, parsed, options)
      case 'verify':
        return runVerify(config, parsed, options)
      case 'doctor':
        return runDoctor(cbd, parsed, options)
      case 'gc':
        return runGc(config, parsed, options)
    }
  } catch (error) {
    options.err(said((error as Error).message))
    // A `UsageError` is a malformed command wherever it is raised. Validation
    // that needs a map (mutually exclusive flags, a bad --change spec) happens
    // after `parseArgs`, and must still be exit 2 rather than "the tool broke".
    return error instanceof UsageError ? EXIT.usage : EXIT.error
  }
}
