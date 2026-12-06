/**
 * `createCbd(config)` — one factory, five verbs (ADR-0003).
 *
 * Config is bound once so the CLI, an MCP server and a library caller cannot drift
 * on which map they mean. Every verb returns plain JSON-serialisable data; rendering
 * is the caller's job, which is what keeps `cbd` from being a second implementation.
 *
 * **Collect is not here.** Running a test suite is process orchestration, so it lives
 * in the CLI (`cbd-pfu`); this module never imports `child_process` for anything but
 * git, which is a read of history rather than a run.
 *
 * **Verify takes outcomes as data.** Handing it a map of test title to recorded
 * touches keeps the miss count unit-testable and keeps spawning out of the core.
 *
 * State lives under `stateDir` (default `.cbd`): shards in `<stateDir>/shards`, maps
 * in `<stateDir>/maps/<commit>/map.json`.
 */
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { realpath } from './paths.js'
import { gitRelative } from './paths.js'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { changesSince, commitsSince, headCommit, mergeChanges, type Change } from './changes.js'
import { envConfig } from './config.js'
import { moduleScopeUnchangedFiles } from './emit-check.js'
import { matchesAnyGlob } from './glob.js'
import { DirtyRecordingError } from './resolve.js'
import {
  buildMap,
  functionsForTest,
  functionsInFile,
  carryMap,
  loadMap,
  type NonGreenTest,
  relocateRange,
  saveMap,
  testsForFunction,
  testsForLine,
  mapPath,
  isOutdatedMap,
  type CoverageMap,
  type LoadedMap,
  type TestEntry,
  type LinkVariance,
} from './map.js'
import {
  fileDefinesTests,
  DEFAULT_TEST_FILES,
  isResolutionFile,
  select as selectCore,
  verify as verifyCore,
  type GroundTruth,
  type Reason,
  type SelectConfig,
  type Selection,
  type Verification,
  type PathDisposition,
  type SelectionWarning,
} from './select.js'
import { scanFromEnv } from './env.js'
import type { ScanOptions } from './normalize.js'
import type { ShardHeader, ShardInput, TouchRef } from './shard.js'
import { parseShard } from './shard.js'

export interface CbdConfig {
  /** Repository root: map keys, git, and the state directory are relative to it. */
  root: string
  /** Where shards and maps live, relative to `root`. Default `.cbd`. */
  stateDir?: string
  /**
   * Where per-commit map directories live, instead of `<stateDir>/maps`.
   *
   * Absolute paths are allowed and are the reason this exists: worktrees and
   * review sandboxes can share one recorded map by pointing at the git common
   * directory, while shards and the selection file stay local to each checkout.
   * A relative path is resolved against `root`.
   */
  mapsDir?: string
  /**
   * The config file the selection was loaded from, absolute. Set by the loaders;
   * a change to it forces `mode: all` because it changes what selection means.
   */
  configFile?: string
  /** Forwarded to `select`: include, alwaysAll, policies, testFiles, maxAgeCommits, strict. */
  select?: SelectConfig
  /**
   * When the recording takes coverage. `"test"` (default) at every test boundary,
   * `"group"` once per runner group.
   *
   * Recording-only: the build and the selector read the same map either way.
   * `cbd collect` forwards it to the recording process in `CBD_GRANULARITY`.
   */
  granularity?: 'test' | 'group'
  /** `cbd collect` fails, and builds nothing, when the run records no service shard. */
  requireService?: boolean
  /**
   * Record these spec files (absolute globs), and tests last recorded at
   * `slowerThanMs` or longer, with yes/no coverage. `cbd` passes it on in `CBD_LIGHT`.
   */
  fastRecording?: { files: string[]; slowerThanMs: number }
  /**
   * `build` refuses, naming the files, when anything the map depends on has
   * uncommitted changes. For a shared `mapsDir`, where every worktree at that
   * commit would read the map.
   */
  requireClean?: boolean
}

export interface BuildOptions {
  /** Defaults to the repository's HEAD. */
  commit?: string
  /**
   * Shard paths. When omitted, every shard under `<stateDir>/shards` whose header
   * names the target commit is merged — the default that keeps a stale shard from
   * an earlier run out of a new map.
   */
  shards?: string[]
  /** Accept an interrupted shard (no `end` record). Default false. */
  partial?: boolean
  /** Report the links that were not in every recording of their test. */
  variance?: boolean
  /** Include tests that did not pass. Default false; see `MapBuildOptions`. */
  includeNonGreen?: boolean
  /**
   * How to read the shards' byte ranges. Defaults to `scanFromEnv()` — the same
   * `CBD_PROJECTION_*`, `CBD_RELOCATE_*` and `CBD_INCLUDE` variables the recording
   * reads, because a v2 shard has no paths and the build is where they are applied
   * (ADR-0002).
   */
  scan?: ScanOptions
  /**
   * Carry untouched tests forward from an earlier map instead of requiring a full
   * re-record. Default false; `base` chooses the map, otherwise the nearest one.
   */
  incremental?: boolean
  /** The map commit to carry from. Only meaningful with `incremental`. */
  base?: string
  /**
   * Build from these shards alone. Without it, a build whose shards leave out a
   * spec the nearest map knows carries from that map, as `incremental` does.
   */
  full?: boolean
}

export interface BuildResult {
  commit: string
  path: string
  bytes: number
  tests: number
  files: number
  shards: string[]
  /**
   * Shards under the state directory that this build did not use because they were
   * recorded at another commit, relative to the root. Absent when there are none.
   */
  skippedShards?: { path: string; commit: string }[]
  /** Present when the map carried tests forward; `partial` is how many files it could not. */
  incremental?: { base: string; carried: number; partial: number }
  /**
   * Files whose code ran and which no diff can report a change to — git ignores
   * them, or they are outside the repository — relative to the root. The tests
   * that ran them are marked `opaque`.
   */
  unseenCode?: string[]
  /**
   * Test files, absolute, that are new or were cut short and that nothing in this
   * build ran. The map records them as unfinished: each is selected whole until it runs.
   */
  unrun?: string[]
  /** Present when asked for: see `BuildOptions.variance`. */
  variance?: LinkVariance
}

export interface SelectOptions {
  /** Default: the map's own commit. `worktree` chooses the other end. */
  since?: string
  /** Diff the map against the working tree (default) or against HEAD. */
  worktree?: boolean
  /** Warning codes `strict` accepts without running everything. */
  allow?: string[]
  /** Make a stale or dirty map force `mode: all` (overrides the config). */
  strict?: boolean
  /** Map commit to load. Defaults to HEAD. */
  commit?: string
  /** Order the subset by impact; see `SelectConfig.order`. */
  order?: 'impact'
  /**
   * Answer for these changes instead of diffing the tree.
   *
   * Paths are absolute, as the map's are; `hunks` are old-side. This is what a
   * read-only what-if needs: no edit, no checkout, no clean tree to restore. The
   * map and its staleness checks still apply — a what-if is not a second way to
   * skip them.
   */
  changes?: Change[]
  /**
   * Keep only part `index` (from 1) of `total` of a subset, for jobs that share it.
   * Test files are kept together and balanced by recorded duration, the same way
   * on every machine. A selection of `all` is not split.
   */
  split?: { index: number; total: number }
}

export interface MapSummary {
  commit: string
  builtAt: string
  dirty: boolean
  path: string
  bytes: number
  /** Commits between the map's commit and HEAD, the number `maxAgeCommits` reads. */
  distance: number
  shards: string[]
  /** Tests the map holds, so a subset can be stated as "N of M" without the map. */
  tests: number
}

/** One thing about a map that costs selection precision or trust. */
export interface DoctorFinding {
  /** A `WarningCode` of `select`, or one of doctor's own. */
  code: string
  message: string
  paths?: string[]
}

export interface DoctorResult {
  map: MapSummary
  findings: DoctorFinding[]
}

export interface SelectResult {
  selection: Selection
  /**
   * The changes the selection considered — the config's `include`/`exclude`
   * applied, since a file outside the project is not this selection's question.
   * Anything dropped by that scope filter is named in `selection.ignored`, so a
   * consumer can tell "nothing changed" from "a change I was told to ignore".
   */
  changes: Change[]
  map: MapSummary
  /**
   * With `split`, a subset only: equal for jobs that divided the same work the same way.
   * Jobs whose keys differ saw different maps or trees, and a test file can be in no share.
   */
  splitKey?: string
  /**
   * The tests the selection names, resolved against the map it was made from.
   *
   * `selection.tests` are indices into `map.tests`, which is the right identity for
   * a caller that already holds the map. A consumer that only has the result — the
   * CLI rendering titles, a selection file an adapter reads, an editor asking what
   * a change would run — would otherwise have to re-read and re-parse the map for
   * data this call had in hand. Empty when the mode is `all`, matching `tests`.
   */
  selected: TestEntry[]
  /**
   * What the answer costs, from the durations the recording kept.
   *
   * `known` is false for a map recorded before durations were stored, and for a
   * test whose duration the runner did not report: zero would otherwise read as
   * "free". `totalMilliseconds` is the whole map, so the saving is the difference
   * and a consumer does not have to re-read the map to compute it.
   */
  estimate: {
    /** Sum of the selected tests' recorded durations. */
    milliseconds: number
    /** Sum over every test the map knows. */
    totalMilliseconds: number
    known: boolean
  }
}

export interface ExplainTarget {
  file: string
  /** 1-based line in the file the map was recorded from. */
  line?: number
}

export interface ExplainResult {
  file: string
  seen: boolean
  line?: number
  /** Files reached only by a bucket escalate under §8.3; say which one it is. */
  buckets: Array<'load' | 'between' | 'teardown'>
  functions: Array<{ key: string; startLine: number; endLine: number; tests: string[] }>
  /** Tests that reach the line, or the file when no line is given. */
  tests: string[]
  /**
   * What `select --change <file>:<line>` would do for this line, from running that
   * very selection. Present only when a line is given. `tests` here can exceed the
   * top-level `tests`: select adds load observers, reads and the like on top of the
   * tests that touched the line.
   */
  selection?: ExplainSelection
}

/** A selection reason with its test count in place of the test indices (none for a reason that names no tests). */
export type ExplainReason = Reason extends infer R
  ? R extends Reason
    ? Omit<R, 'tests'> & { count?: number }
    : never
  : never

export interface ExplainSelection {
  mode: 'subset' | 'all'
  /** Tests select would run; for mode 'all', every test the map holds. */
  tests: number
  reasons: ExplainReason[]
}

export interface ReachesResult {
  /** The test the query resolved to. */
  test: { title: string; file: string | null }
  target: ExplainTarget
  /** The file is one the map has any evidence for (unknown means select runs all). */
  seen: boolean
  /** Select would run the whole suite for this file (`seen` false is not enough: reads answer it). */
  runsAll: boolean
  /**
   * True when the test executed a mapped function of the file. With a line, true
   * when it covers that line — or, for a line outside every function, when it
   * touched the file at all, which is §8.3 rule 5's file-level answer.
   */
  reaches: boolean
  /** The functions of the target file this test executed. */
  functions: Array<{ key: string; startLine: number; endLine: number }>
  /** Every file the test reached, sorted — the whole answer to "what does this test cover?". */
  files: string[]
}

/** A file's size in the map: how many functions it has, and how many tests reach it. */
export interface FileStat {
  file: string
  tests: number
  functions: number
}

export interface StatsResult {
  map: MapSummary
  tests: number
  /** Mapped functions — functions at least one test executed. */
  functions: number
  /** Files with at least one function some test reached. */
  files: number
  /** Files the map has any evidence for, including ones no test reaches. */
  seen: number
  /**
   * Every test file the map holds anything for. `complete` is false when its
   * recording was cut short; a file absent from this list was never recorded.
   */
  perTestFile: Array<{ file: string; tests: number; nonGreen: number; complete: boolean }>
  /** Seen files no test reaches: §8.3 rule 6's answer. */
  untested: number
  /**
   * Which files those are, sorted. The count without the names is a statistic;
   * the names are the inverse map's other half — the code no test covers.
   *
   * The map can only name a file it has *seen*. A source file no process ever
   * loaded is absent here and indistinguishable from one the map has never heard
   * of, which `select` answers with a full run rather than an empty one.
   */
  untestedFiles: string[]
  buckets: { load: number; between: number; teardown: number }
  /** Tests per test file: the widest file is how close a change gets to `all`. */
  testFiles: { files: number; median: number; p90: number; max: number }
  /** Mapped functions per reached file. */
  functionsPerFile: Quantiles
  /** Tests per mapped function: how wide one function's blast radius is. */
  testsPerFunction: Quantiles
  /** The files reached by the most tests, widest first (at most ten). */
  topFiles: FileStat[]
  /**
   * `(file, title)` groups that carry an ordinal, newest first.
   *
   * A duplicate title is not an error, but a renamed one shifts the ordinals, so
   * the list is part of reading a map (`cbd-gkj`).
   */
  duplicateTests: Array<{ title: string; file: string | null; count: number }>
  /**
   * The directories the map's test files live in, with how many tests each holds.
   *
   * A runner calls these suites; cbd has no registry of them, so the directory is
   * the honest name. Widest first.
   */
  suites: Array<{ dir: string; tests: number }>
  /**
   * In-scope changes since the map's commit, and the ones the map has never seen.
   *
   * A change to an unseen file is §8.3's unknown-file rule: the selection runs
   * everything. Naming those files is what lets a caller say "the recording
   * cannot answer for these" instead of wondering why every answer is `all`.
   */
  changed: { files: number; unknown: string[] }
  /**
   * Shards whose recording was incomplete. Absent when every shard was whole.
   *
   * Reported because a map built from an incomplete recording still looks
   * well-formed; the only visible consequence is that `select` runs everything.
   */
  unhealthy?: string[]
}

export interface Quantiles {
  median: number
  p90: number
  max: number
}

/** One row of a batch reaches query: a file and the mutated line range. */
export interface ReachRow {
  /** Repository-relative or absolute. */
  file: string
  /** 1-based, inclusive, in the map's coordinates. */
  start: number
  /** Inclusive; defaults to `start`. */
  end?: number
}

export interface ReachRowResult {
  file: string
  start: number
  end: number
  /** Whether code ran in the file. A file read by a test is not seen, yet select does not run all. */
  seen: boolean
  /** Select would run the whole suite for an edit to this file. */
  runsAll: boolean
  /** The tests that executed a line in the range, in map order. */
  tests: TestEntry[]
}

export interface Cbd {
  build(options?: BuildOptions): BuildResult
  select(options?: SelectOptions): SelectResult
  explain(target: ExplainTarget | string): ExplainResult
  /**
   * Does one test reach a file, or a line in it? The inverse of `explain`.
   *
   * A bare title that names more than one test is refused rather than guessed at;
   * `file` disambiguates. This is the question a developer asks about a test they
   * are looking at, and it is also what a mutation tool asks about a mutant.
   */
  reaches(
    test: string,
    target: ExplainTarget | string,
    options?: { commit?: string; file?: string },
  ): ReachesResult
  /** The tests that reach any line of each row, for a mutation tool's batch query. */
  reachesRows(rows: readonly ReachRow[], options?: { commit?: string }): ReachRowResult[]

  stats(options?: { commit?: string }): StatsResult
  /** What stands between this map and a narrow answer one can trust. */
  doctor(options?: { commit?: string }): DoctorResult
  /** Pure: no suite is run, the outcomes are supplied. */
  verify(selection: Selection, changes: Change[], outcomes: GroundTruth): Verification
}

/** Narrows a subset, in place, to one job's share of it. */
function splitSelection(
  root: string,
  tests: readonly TestEntry[],
  selection: Selection,
  selected: TestEntry[],
  { index, total }: { index: number; total: number },
): { selected: TestEntry[]; key: string } {
  if (!Number.isInteger(total) || !Number.isInteger(index) || index < 1 || index > total) {
    throw new Error(`cbd: split wants 1 <= index <= total, not ${String(index)}/${String(total)}`)
  }
  // Relative, so that two checkouts of one commit divide it alike.
  const unit = ({ file, title }: { file: string | null; title: string }): string =>
    file === null ? `title:${title}` : relative(root, file).split(sep).join('/')
  const known = tests.flatMap((test) => (test.durationMs === undefined ? [] : [test.durationMs]))
  const typical = known.length === 0 ? 1 : known.reduce((sum, ms) => sum + ms, 0) / known.length
  const weights = new Map<string, number>()
  for (const test of selected) {
    weights.set(unit(test), (weights.get(unit(test)) ?? 0) + (test.durationMs ?? typical))
  }
  const tested = new Set(weights.keys())
  for (const file of selection.files ?? []) {
    const key = unit({ file, title: '' })
    if (!weights.has(key)) weights.set(key, typical)
  }
  const loads = new Array<number>(total).fill(0)
  const mine = new Set<string>()
  const ordered = [...weights].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  // Adapters refuse a selection that names no test, so a whole file with none goes
  // with a share that has one.
  const named = new Set<number>()
  const place = (key: string, weight: number): void => {
    let lightest = -1
    for (let at = 0; at < total; at += 1) {
      if (!tested.has(key) && named.size > 0 && !named.has(at)) continue
      if (lightest === -1 || loads[at]! < loads[lightest]!) lightest = at
    }
    loads[lightest]! += weight
    if (tested.has(key)) named.add(lightest)
    if (lightest === index - 1) mine.add(key)
  }
  for (const [key, weight] of ordered) if (tested.has(key)) place(key, weight)
  for (const [key, weight] of ordered) if (!tested.has(key)) place(key, weight)

  selection.tests = selection.tests.filter((at) => mine.has(unit(tests[at]!)))
  const owed = (selection.owed ?? []).filter((test) => mine.has(unit(test)))
  if (owed.length > 0) selection.owed = owed
  else delete selection.owed
  const files = (selection.files ?? []).filter((file) => mine.has(unit({ file, title: '' })))
  if (files.length > 0) selection.files = files
  else delete selection.files
  return {
    selected: selected.filter((test) => mine.has(unit(test))),
    key: createHash('sha256').update(JSON.stringify([total, ordered])).digest('hex').slice(0, 12),
  }
}

/** One answer per changed path, so a caller never has to infer one from silence. */
function dispositions(
  paths: readonly string[],
  selection: Selection,
  ignoredByPolicy: ReadonlySet<string>,
): PathDisposition[] {
  const ignored = new Set(selection.ignored)
  const unmapped = new Set(selection.unmapped)
  return [...new Set(paths)].sort().map((path): PathDisposition => {
    const own = selection.reasons.filter((reason) => 'file' in reason && reason.file === path)
    const forced = own.find((reason) => reason.kind === 'all')
    if (forced?.kind === 'all') return { path, disposition: 'all', why: forced.why }
    const tests = new Set(own.flatMap((reason) => ('tests' in reason ? reason.tests : [])))
    if (tests.size > 0) return { path, disposition: 'selected', tests: tests.size }
    if (selection.files?.includes(path)) {
      return { path, disposition: 'selected', tests: 0, why: 'whole-file' }
    }
    if (ignored.has(path)) {
      const why = ignoredByPolicy.has(path) ? 'unknownPolicyFor' : 'include'
      return { path, disposition: 'ignored', why }
    }
    if (own.some((reason) => reason.kind === 'module-scope-unchanged')) {
      return { path, disposition: 'unchanged' }
    }
    return { path, disposition: unmapped.has(path) ? 'unmapped' : 'untested' }
  })
}

function gitIgnores(root: string, path: string): boolean {
  try {
    git(root, ['check-ignore', '-q', '--', path])
    return true
  } catch {
    // Not ignored, outside the repository, or no repository.
    return false
  }
}

const stem = (path: string): string => basename(path).replace(/\.[^.]+$/, '')

/** Files of `name` that are on disk and not ignored, absolute. Throws if git fails. */
function filesNamed(root: string, name: string): string[] {
  // Only files of this name: a large repository's whole list overflows the buffer.
  const glob = `:(top,glob)**/${name.replace(/[*?[\\]/g, '\\$&')}`
  return git(root, ['ls-files', '-z', '-co', '--exclude-standard', '--', glob, `${glob}.*`])
    .split('\0')
    .filter((file) => file !== '' && stem(file) === name)
    .map((file) => join(root, file))
    .filter((file) => existsSync(file))
}

/**
 * Whether a test file is deleted. Compiled tests are missing until something builds
 * them, so a missing file git ignores counts only when `changes` deleted a file of
 * its name and no other of that name is left.
 */
function deletedTest(root: string, changes: readonly Change[] = []): (path: string) => boolean {
  const lost = new Set(
    changes.flatMap((change) => {
      const from = change.status === 'D' ? change.path : change.from
      return from === undefined ? [] : [stem(from)]
    }),
  )
  const left = (name: string): boolean => {
    try {
      return filesNamed(root, name).length > 0
    } catch {
      return true // Not known to be gone.
    }
  }
  const answers = new Map<string, boolean>()
  return (path) => {
    if (existsSync(path)) return false
    let answer = answers.get(path)
    if (answer === undefined) {
      answer = !gitIgnores(root, path) || (lost.has(stem(path)) && !left(stem(path)))
      answers.set(path, answer)
    }
    return answer
  }
}

function hasCommit(root: string, commit: string): boolean {
  try {
    git(root, ['cat-file', '-e', `${commit}^{commit}`])
    return true
  } catch {
    return false
  }
}

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}

/**
 * The nearest ancestor of HEAD with a map — CBD.md §9.4's rule — or `undefined`.
 *
 * Exported because `cbd collect` has to ask the same question for a different
 * reason: it records before it selects, and on a repository's first run there is no
 * map and the honest answer is "record everything" rather than an error. Sharing
 * the search keeps the two callers from disagreeing about which map they mean.
 *
 * Bounded to the recent history a map could still answer for; an older one is stale
 * past any sensible `maxAgeCommits`.
 */
export function nearestMapCommit(
  root: string,
  stateDir = '.cbd',
  mapsDir?: string,
  exclude?: string,
  /** The commit to search back from. Default HEAD. */
  from?: string,
): string | undefined {
  const canonical = realpath(resolve(root))
  const head = from ?? headCommit(canonical)
  let candidates: string[]
  try {
    candidates = git(canonical, ['rev-list', '--max-count=200', head]).trim().split('\n')
  } catch {
    candidates = [head]
  }
  for (const candidate of candidates) {
    const path = mapPath(canonical, candidate, stateDir, mapsDir)
    // An outdated map is passed over, so the next recording replaces it.
    if (candidate !== '' && candidate !== exclude && existsSync(path) && !isOutdatedMap(path)) {
      return candidate
    }
  }
  return undefined
}

/**
 * The files that differ from HEAD anywhere in the repository, absolute, untracked
 * ones included and the state and maps directories excluded.
 *
 * A rename lists both paths: the old one is gone and the new one is not in the
 * commit, and either may have evidence recorded against it.
 */
export function dirtyFiles(root: string, stateDir: string, mapsDir: string | undefined): string[] {
  let top: string
  try {
    top = git(root, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '')
  } catch {
    // Not a repository: there is no commit for anything to differ from.
    return []
  }
  // A failure here is not a clean tree: every dirty check downstream would pass.
  let out: string
  try {
    out = execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // The listing grows with the untracked files; a cap would end the run on a large tree.
      maxBuffer: Infinity,
    })
  } catch (error) {
    throw new Error(`cbd: git status failed, so the uncommitted files are unknown: ${(error as Error).message.split('\n')[0]}`)
  }
  const stateRoot = resolve(root, stateDir)
  const mapsRoot = mapsDir === undefined ? stateRoot : resolve(root, mapsDir)
  const entries = out.split('\0')
  const files = new Set<string>()
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    if (entry.length < 4) continue
    const paths = [entry.slice(3)]
    // A rename or copy is followed by its source path in the next field.
    if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') {
      i += 1
      if (entries[i] !== undefined && entries[i] !== '') paths.push(entries[i]!)
    }
    for (const path of paths) {
      const absolute = resolve(top, path)
      if (inside(absolute, stateRoot) || inside(absolute, mapsRoot)) continue
      files.add(absolute)
    }
  }
  return [...files].sort()
}

/**
 * The files each changed symlink points to, before and after the change.
 *
 * A test that requires a link is recorded under the file it resolved to, so the
 * link's own path matches no evidence. Taken from one diff of the map's commit
 * against the working tree, which lists a changed link whatever its mode did.
 */
function symlinkTargets(top: string, commit: string): Map<string, string[]> {
  // A target that is itself a link stands for what it points to now, and a run is
  // recorded under that.
  const chainOf = (target: string): string[] => {
    try {
      const real = realpathSync(target)
      return real === target ? [target] : [target, real]
    } catch {
      return [target]
    }
  }
  const found = new Map<string, string[]>()
  const raw = git(top, ['diff', '--raw', '--no-renames', '-z', commit, '--'])
  const fields = raw.split('\0')
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldSha] = fields[i]!.slice(1).split(' ')
    const path = resolve(top, fields[i + 1]!)
    const targets: string[] = []
    if (oldMode === '120000' && oldSha !== undefined) {
      try {
        targets.push(...chainOf(resolve(dirname(path), git(top, ['cat-file', 'blob', oldSha]))))
      } catch {
        // A link whose old target cannot be read counts as unchanged.
      }
    }
    if (newMode === '120000') {
      try {
        targets.push(...chainOf(resolve(dirname(path), readlinkSync(path))))
      } catch {
        // Gone since the diff; the old target above still counts.
      }
    }
    if (targets.length > 0) found.set(path, targets)
  }
  return found
}

const START_SUFFIX = '.start.json'

/**
 * Note the files that differ from HEAD as a run starts, beside its shards: a
 * file edited when the run began and reverted before the build still shaped
 * what the run saw, and the build can no longer tell.
 *
 * `shard` is the path the run was given; every shard the run writes shares its
 * stem, so the build pairs them by it.
 */
export function writeStartSnapshot(
  root: string,
  stateDir: string,
  mapsDir: string | undefined,
  shard: string,
): void {
  const stem = basename(shard, extname(shard))
  mkdirSync(dirname(shard), { recursive: true })
  const note = join(dirname(shard), `${stem}${START_SUFFIX}`)
  // A run that reuses a name may leave the earlier run's shards beside its own, and
  // they began dirty even if this one did not: keep what the note already says.
  let earlier: string[] = []
  try {
    earlier = (JSON.parse(readFileSync(note, 'utf8')) as { dirty: string[] }).dirty
  } catch {
    // No earlier note, or one the build will name when it reads it.
  }
  const dirty = [...new Set([...earlier, ...dirtyFiles(root, stateDir, mapsDir)])].sort()
  writeFileSync(note, JSON.stringify({ dirty }))
}

/** The files that were dirty when the runs that wrote `shards` started, and the note that says so. */
function dirtyAtStart(shards: string[]): Map<string, string> {
  const found = new Map<string, string>()
  for (const dir of new Set(shards.map((path) => dirname(path)))) {
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(START_SUFFIX)) continue
      const stem = name.slice(0, -START_SUFFIX.length)
      if (!shards.some((path) => dirname(path) === dir && basename(path).startsWith(`${stem}.`))) continue
      const path = join(dir, name)
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as { dirty: string[] }
        for (const file of parsed.dirty) if (!found.has(file)) found.set(file, path)
      } catch (error) {
        throw new Error(
          `cbd: cannot read ${path} (${(error as Error).message}); delete it, or record again`,
        )
      }
    }
  }
  return found
}

/**
 * The tracked files a run read that no longer hold what the run saw.
 *
 * A file edited while the tests ran and put back leaves a clean tree and no
 * trace but the fingerprint taken at its first read. Only tracked files are
 * compared: tests rewrite untracked and ignored ones as a matter of course.
 */
function changedReads(top: string, shards: ShardInput[]): string[] {
  const seen = new Map<string, Set<string>>()
  for (const input of shards) {
    for (const record of input.records) {
      if (record.type !== 'readStamps') continue
      for (const [path, found] of Object.entries(record.stamps)) {
        if (!inside(path, top)) continue
        const hashes = seen.get(path) ?? new Set<string>()
        for (const hash of found) hashes.add(hash)
        seen.set(path, hashes)
      }
    }
  }
  if (seen.size === 0) return []
  // One answer per path, in order: `<sha> blob <size>` when the index holds it as a file.
  // A name with a line break cannot be asked this way and is compared, which only errs
  // toward refusing.
  const paths = [...seen.keys()]
  const asked = paths.filter((path) => !relative(top, path).includes('\n'))
  let answers: string[]
  try {
    answers = execFileSync('git', ['cat-file', '--batch-check'], {
      cwd: top,
      input: `${asked.map((path) => `:${relative(top, path).split(sep).join('/')}`).join('\n')}\n`,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }).split('\n')
  } catch (error) {
    throw new Error(`cbd: git cat-file failed, so the files read cannot be checked: ${String(error).split('\n')[0]}`)
  }
  const tracked = [
    ...asked.filter((_, index) => /^[0-9a-f]+ blob \d+$/.test(answers[index] ?? '')),
    ...paths.filter((path) => relative(top, path).includes('\n')),
  ]
  return tracked
    .filter((path) => {
      if (!existsSync(path)) return false
      const now = createHash('sha1').update(readFileSync(path)).digest('hex')
      return [...(seen.get(path) ?? [])].some((hash) => hash !== now)
    })
    .sort()
}

/** The files that differ between `commit` and HEAD, absolute. */
function committedSince(top: string, commit: string): string[] {
  let out: string
  try {
    out = git(top, ['diff', '--name-only', '--no-renames', '-z', commit, 'HEAD', '--'])
  } catch {
    throw new Error(
      `cbd: commit ${commit.slice(0, 7)} is not in this repository, so the map cannot be built for it`,
    )
  }
  return out.split('\0').flatMap((path) => (path === '' ? [] : [resolve(top, path)]))
}

/** The repository's top directory, or `root` outside a repository. */
function repoTop(root: string): string {
  try {
    return resolve(git(root, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, ''))
  } catch {
    return root
  }
}

/**
 * The directories of the repository at `top` that hold another repository,
 * absolute: its submodules, and any nested repository added without a
 * `.gitmodules` entry. Both are a gitlink (mode 160000) in the index, which
 * also answers for a path with a space or a line break.
 */
function submodulePaths(top: string): string[] {
  // The listing grows with every tracked file; a cap would end every build in a large repository.
  return execFileSync('git', ['ls-files', '--stage', '-z'], {
    cwd: top,
    encoding: 'utf8',
    maxBuffer: Infinity,
  })
    .split('\0')
    .flatMap((entry) => {
      const tab = entry.indexOf('\t')
      return tab > 0 && entry.startsWith('160000 ') ? [resolve(top, entry.slice(tab + 1))] : []
    })
}

/**
 * Mark the tests that ran code no diff can report a change to, and return those
 * files: ones git ignores (a copy of the source with no relocation rule,
 * generated code) and ones outside the repository (a linked sibling package).
 * Without the marker the tests that ran them would silently stop being selected.
 * Dependencies and the state directory are not part of this, nor are files under
 * the temp directory outside the repository, which are mostly modules a test
 * writes for itself.
 */
function markUnseenCode(root: string, stateDir: string, map: CoverageMap): string[] {
  let top: string
  try {
    top = git(root, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '')
  } catch {
    // Outside a repository there is no diff for a path to be missing from.
    return []
  }
  const stateRoot = resolve(root, stateDir)
  const temps = [tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp'])].flatMap((dir) =>
    existsSync(dir) ? [realpath(dir)] : [],
  )
  const ran = [...new Set([...Object.keys(map.files), ...map.load.map((ref) => ref[0])])].filter(
    (file) => !inside(file, stateRoot) && !file.split(sep).includes('node_modules'),
  )
  const modules = submodulePaths(top)
  const inModule = (file: string): boolean => modules.some((dir) => inside(file, dir))
  const outside = ran.filter(
    (file) => !inside(file, top) && !temps.some((dir) => inside(file, dir)),
  )
  // The superproject's diff names a submodule, never a file inside it, and
  // `check-ignore` refuses a path beyond it.
  const nested = ran.filter((file) => inside(file, top) && inModule(file))
  const candidates = ran.filter((file) => inside(file, top) && !inModule(file))
  let ignored: string[] = []
  if (candidates.length > 0) {
    try {
      ignored = execFileSync('git', ['check-ignore', '-z', '--stdin'], {
        cwd: top,
        input: candidates.join('\0'),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
        .split('\0')
        .filter((file) => file !== '')
    } catch (error) {
      // Exit status 1 is git's answer "none of these".
      if ((error as { status?: number }).status !== 1) {
        throw new Error(`cbd: git check-ignore failed in ${top}: ${String(error)}`)
      }
    }
  }
  const unseen = [
    ...ignored.map((file) => [file, 'which git ignores'] as const),
    ...outside.map((file) => [file, 'which is outside the repository'] as const),
    ...nested.map((file) => [file, 'which is in a git submodule'] as const),
  ]
  for (const [file, why] of unseen) {
    const tests = new Set<number>()
    for (const entry of Object.values(map.files[file] ?? {})) {
      for (const index of entry.tests) tests.add(index)
    }
    for (const shard of map.loadShards?.[file] ?? []) {
      for (const index of map.shardTests?.[shard] ?? []) tests.add(index)
    }
    if (tests.size === 0) continue
    map.opaque = {
      ...map.opaque,
      [`runs ${relative(root, file)}, ${why}`]: [...tests].sort((a, b) => a - b),
    }
  }
  return unseen.map(([file]) => relative(root, file)).sort()
}

const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
])

/**
 * Everything the map depends on: the files and directories it holds evidence
 * for, keyed as the map keys them (after a source map or projection has joined a
 * read to its source), and the directories whose listing it depends on.
 *
 * One answer for select, which asks it of a change, and the build, which asks it
 * of an uncommitted file, so the two cannot drift apart.
 */
function mapDependencies(map: CoverageMap): { evidence: Set<string>; dirs: string[] } {
  const dirs = [
    ...Object.keys(map.dirReads ?? {}),
    // What a hook or an import listed belongs to a group of tests, not to one.
    ...(map.readGroups ?? []).flatMap((group) => group.dirReads),
    ...(map.importReads?.dirReads ?? []),
  ]
  const evidence = new Set<string>([
    ...Object.keys(map.files),
    ...map.seen,
    ...Object.keys(map.reads ?? {}),
    ...dirs,
    ...[...map.load, ...map.between, ...map.teardown].map((ref) => ref[0]),
    ...(map.readGroups ?? []).flatMap((group) => group.reads),
    ...(map.importReads?.reads ?? []),
  ])
  return { evidence, dirs }
}

/** Whether the map depends on `file`: evidence for it, or a listing of a directory above it. */
export function mapDependsOn(map: CoverageMap): (file: string) => boolean {
  const { evidence, dirs } = mapDependencies(map)
  return (file) => evidence.has(file) || dirs.some((dir) => inside(file, dir))
}

/**
 * Which changes a diff of the whole repository holds for this project.
 *
 * Everything under the root, and outside it only what the map connects to: a file
 * it has evidence for; anything in a sibling directory it has evidence under (a
 * new file there, or its `package.json`); and a dependency manifest or lockfile in
 * a directory above the root. The rest is another project's change.
 */
function reachedFromRoot(root: string, map: CoverageMap): (change: Change) => boolean {
  const { evidence, dirs: listed } = mapDependencies(map)
  const outsideEvidence = [...evidence].filter((path) => !inside(path, root))
  const reaches = (path: string): boolean => {
    if (inside(path, root) || evidence.has(path) || evidence.has(dirname(path))) return true
    if (listed.some((dir) => inside(path, dir))) return true
    const parts = relative(root, path).split(sep)
    const ups = parts.findIndex((part) => part !== '..')
    // Directly in a directory above the root.
    if (parts.length - ups === 1) return isResolutionFile(path) || LOCKFILES.has(basename(path))
    const sibling = resolve(root, ...parts.slice(0, ups + 1))
    return outsideEvidence.some((file) => inside(file, sibling))
  }
  return (change) =>
    reaches(change.path) || (change.from !== undefined && reaches(change.from))
}

/** Whether `path` is `dir` or under it, both absolute. */
function inside(path: string, dir: string): boolean {
  const rel = relative(dir, path)
  return rel === '' || (!(rel === '..' || rel.startsWith(`..${sep}`)) && !isAbsolute(rel))
}

/**
 * Warn when an `unknownPolicyFor` entry's globs match no file in the repository.
 *
 * The list has the same drift problem `alwaysSelect` does: a renamed directory
 * leaves a rule that never fires. This checks the tree, not the map, because the
 * entry exists precisely for files no recording has seen.
 */
function stalePolicyWarnings(
  root: string,
  entries: SelectConfig['unknownPolicyFor'],
): string[] {
  if (entries === undefined || entries.length === 0) return []
  let files: string[]
  try {
    const tracked = git(root, ['ls-files', '-z']).split('\u0000')
    const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split(
      '\u0000',
    )
    files = [...tracked, ...untracked]
      .filter((path) => path !== '')
      .map((path) => resolve(root, path))
  } catch {
    return []
  }
  return entries.flatMap((entry, index) =>
    files.some((file) => matchesAnyGlob(file, entry.paths) !== null)
      ? []
      : [`unknownPolicyFor[${String(index)}] matches no file in the repository; the globs may be stale`],
  )
}

/**
 * Whether a config outside `root` changed.
 *
 * `changesSince --relative` cannot see a path outside the project root, so a
 * `--config` in a monorepo parent (or above `--root`) was invisible to rule 0.
 * Ask git directly for that one path, from the top level. Compare against the
 * map's commit rather than a caller's base: the map was built under the config of
 * its own commit, so that is the config it can answer for. A config outside the
 * git repository cannot be compared and is left to the caller.
 */
function configChangedOutside(root: string, configFile: string, base: string): boolean {
  try {
    const top = git(root, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '')
    const rel = relative(top, configFile)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
    const changed = git(top, ['diff', '--name-only', base, '--', rel]).replace(/\r?\n$/, '')
    if (changed !== '') return true
    const untracked = git(top, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '--',
      rel,
    ]).replace(/\r?\n$/, '')
    return untracked !== ''
  } catch {
    return false
  }
}

/**
 * A shard's header, read from its first line without parsing the whole file.
 *
 * `build` uses it to decide whether a shard belongs to the commit before anyone
 * pays for — or is refused by — a full parse. A first line that is not a readable
 * shard header answers `null`, which leaves the caller's full parse to raise the
 * error it would have raised anyway.
 */
function shardHeaderOf(text: string): ShardHeader | null {
  const end = text.indexOf('\n')
  const line = (end === -1 ? text : text.slice(0, end)).trim()
  if (line === '') return null
  try {
    const parsed = JSON.parse(line) as Partial<ShardHeader>
    return parsed.type === 'shard' && typeof parsed.commit === 'string'
      ? (parsed as ShardHeader)
      : null
  } catch {
    return null
  }
}

/** Every `.ndjson` under a directory, at any depth. */
function shardFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.ndjson')) out.push(path)
    }
  }
  walk(dir)
  return out.sort()
}

const quantile = (values: number[], q: number): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!
}

const maxOf = (values: number[]): number => {
  // Not Math.max(...values): a large map has one entry per function, and the
  // argument limit throws on maps worth summarizing.
  let max = 0
  for (const value of values) if (value > max) max = value
  return max
}

const quantilesOf = (values: number[]): Quantiles => ({
  median: quantile(values, 0.5),
  p90: quantile(values, 0.9),
  max: maxOf(values),
})

const titles = (entries: TestEntry[]): string[] => entries.map((entry) => entry.title)

export function createCbd(configured: CbdConfig): Cbd {
  // `CBD_MAPS_DIR` is a per-process override, so it applies however the config
  // was built: a file, the CLI's `--config`, or an inline object from a library
  // caller. The environment wins over the file, as documented on `envConfig`.
  const config = envConfig(configured)
  // Map keys are the paths a recorded process reported, and Node resolves module
  // URLs through symlinks; canonicalize the root the same way (`/tmp` -> `/private/tmp`).
  const root = realpath(resolve(config.root))
  const stateDir = config.stateDir ?? '.cbd'
  const mapsDir = config.mapsDir
  const shardsDir = join(root, stateDir, 'shards')

  /** git speaks repository-relative paths; the map is keyed absolutely. */
  const toAbsolute = (changes: readonly Change[]): Change[] =>
    changes.map((change) => ({
      ...change,
      path: resolve(root, change.path),
      ...(change.from === undefined ? {} : { from: resolve(root, change.from) }),
    }))

  /**
   * Re-read a diff in the line numbers of the commit it ends at.
   *
   * `select --since <base>` may be handed a base older than the map's commit.
   * Everything between the two is already recorded in the map, but the diff's
   * old side belongs to the base, and those lines have moved since. Matching
   * them against the map's function ranges names the wrong function and drops
   * the tests that reach the one that changed — the case where the map is a few
   * commits behind the base the caller named. The new side is the map's own
   * commit, so `newHunks` are the ranges the map can answer for. The old-side
   * insertion points are dropped with them, but a pure deletion's new-side point
   * is kept: `newHunks` cannot carry it, and without it a deletion sharing a file
   * with an ordinary hunk disappears, dropping the tests that reach the deleted
   * function. New-side insertions already appear as new hunks.
   *
   * A deletion between the two commits removes a file the map's tree no longer
   * has, so there is nothing in the map to select for it.
   */
  const inMapCoordinates = (changes: readonly Change[]): Change[] =>
    changes
      .filter((change) => change.status !== 'D')
      .map((change) => ({
        ...change,
        hunks: change.newHunks ?? [],
        insertions: change.newInsertions ?? [],
      }))

  const readMap = (commit: string): LoadedMap => {
    try {
      return loadMap(root, commit, stateDir, mapsDir)
    } catch (error) {
      const expected = mapPath(root, commit, stateDir, mapsDir)
      throw new Error(
        `cbd: no map for ${commit} (looked for ${expected}). Record a run and build the map first.` +
          `\n  ${String(error)}`,
      )
    }
  }

  /**
   * The nearest ancestor of HEAD with a map, or an error naming where it looked.
   *
   * A developer selects between recordings, so HEAD is routinely a few commits past
   * the map; demanding a map at HEAD would make `select` fail exactly when it is
   * useful. The search itself is shared with `nearestMapCommit`, which `collect`
   * uses to decide whether this is a first recording.
   */
  const mapCommitForHead = (): string => {
    const found = nearestMapCommit(root, stateDir, mapsDir)
    if (found !== undefined) return found
    const head = headCommit(root)
    throw new Error(
      `cbd: no map in the last 200 commits of ${head} (looked under ${mapsDir === undefined ? join(root, stateDir, 'maps') : resolve(root, mapsDir)}).` +
        ' Record a run and build the map first. A map built before 1.0.0 is not read.',
    )
  }

  const summarize = (loaded: LoadedMap): MapSummary => ({
    commit: loaded.map.commit,
    builtAt: loaded.map.builtAt,
    dirty: loaded.map.dirty === true,
    path: loaded.path,
    bytes: loaded.bytes,
    distance: commitsSince(root, loaded.map.commit),
    shards: loaded.map.shards,
    tests: loaded.map.tests.length,
  })

  /**
   * Would select run the whole suite for an edit to this file? A file no process ran code
   * in is not unknown by that alone: a test may have read it, or listed its directory.
   */
  const selectRunsAll = (file: string, commit: string, seen: boolean): boolean => {
    if (seen) return false
    const line = { start: 1, end: wholeFileEnd(file, []) }
    return (
      cbd.select({
        commit,
        changes: [{ path: file, status: 'M', hunks: [line], newHunks: [line], insertions: [] }],
      }).selection.mode === 'all'
    )
  }

  const cbd: Cbd = {
    build(options: BuildOptions = {}): BuildResult {
      const commit = options.commit ?? headCommit(root)
      const paths = options.shards ?? shardFiles(shardsDir)

      const inputs: ShardInput[] = []
      const skipped: { path: string; commit: string }[] = []
      for (const path of paths) {
        const text = readFileSync(path, 'utf8')
        // The commit filter runs before the full parse: a shard from another commit
        // cannot contribute, and a killed run's footerless shard would otherwise
        // fail the build that was meant to skip it. A first line that is not a
        // readable header falls through to `parseShard`, so its error is unchanged.
        if (options.shards === undefined) {
          const header = shardHeaderOf(text)
          if (header !== null && header.commit !== commit) {
            skipped.push({ path: relative(root, path), commit: header.commit })
            continue
          }
        }
        const records = parseShard(text, path, {
          allowIncomplete: options.partial === true,
        })
        inputs.push({ name: relative(root, path), records })
      }

      if (inputs.length === 0) {
        const where = options.shards === undefined ? ` under ${shardsDir} for ${commit}` : ''
        throw new Error(
          `cbd: no shards${where}. Record a run first` +
            (skipped.length === 0
              ? '.'
              : `; skipped ${skipped.map((s) => `${basename(s.path)} (commit ${s.commit})`).join(', ')}.`),
        )
      }

      const top = repoTop(root)
      // Uncommitted as of the map's commit: what a commit made since the recording
      // holds is not in it either.
      const now = [...dirtyFiles(root, stateDir, mapsDir), ...committedSince(top, commit)]
      const notedAtStart = dirtyAtStart(
        paths.filter((path) => inputs.some((input) => input.name === relative(root, path))),
      )
      const uncommitted = [...new Set([...now, ...notedAtStart.keys()])].sort()
      let variance: LinkVariance | undefined
      const map = buildMap(inputs, {
        commit,
        ...(options.variance === true
          ? { onVariance: (found: LinkVariance) => (variance = found) }
          : {}),
        includeNonGreen: options.includeNonGreen === true,
        mayBeGone: (path) => gitIgnores(root, path),
        scan: options.scan ?? scanFromEnv(),
        // Reads are dependencies only when a change to them is in this project's
        // question. The selection diff covers the repository, so a file or listing
        // above a nested root counts; `include` still narrows files. `node_modules`
        // is dropped inside the build.
        keepRead: (path) => inside(path, top) && (config.select?.include?.(path) ?? true),
        // A directory never matches a file glob, so only the repository bounds it.
        keepDir: (path) => inside(path, top),
      })
      const unseenCode = markUnseenCode(root, stateDir, map)
      // Only a partial build accepts a shard with no end record.
      const unfinished = inputs
        .filter((input) => !input.records.some((record) => record.type === 'end'))
        .flatMap((input) => input.records)
        .flatMap((record) => (record.type === 'test' && record.file !== null ? [record.file] : []))
      if (unfinished.length > 0) map.unfinished = [...new Set(unfinished)].sort()
      // Dirty is anything changed under the root, or outside it and run here: a
      // sibling package's edit is part of what was recorded.
      const executed = new Set([
        ...map.seen,
        ...Object.keys(map.files),
        ...map.load.map((entry) => entry[0]),
        ...map.tests.flatMap((entry) => entry.file ?? []),
      ])
      // Read counts as much as run. Taken from the shards, which also hold what
      // `include` leaves out of the map, and from the map, which keys a read under
      // the source its source map or a projection names.
      const listed = new Set<string>()
      for (const record of inputs.flatMap((input) => input.records)) {
        // A read outside every test window (a hook after the first test) is in no
        // `reads`, only in the fingerprints, and it can choose what a test runs.
        if (record.type === 'readStamps') for (const path of Object.keys(record.stamps)) executed.add(path)
        if ('reads' in record) for (const path of record.reads ?? []) executed.add(path)
        if ('dirReads' in record) for (const path of record.dirReads ?? []) listed.add(path)
      }
      const known = mapDependencies(map)
      for (const path of known.evidence) executed.add(path)
      for (const dir of known.dirs) listed.add(dir)
      const links = symlinkTargets(top, commit)
      // Every directory above something that ran, so "did anything run under this
      // directory" is one lookup however many files ran.
      const ranUnder = new Set<string>()
      for (const path of executed) {
        for (let dir = dirname(path); !ranUnder.has(dir); dir = dirname(dir)) {
          ranUnder.add(dir)
          if (dirname(dir) === dir) break
        }
      }
      const reached = (path: string): boolean => {
        if (executed.has(path)) return true
        for (let dir = path; ; dir = dirname(dir)) {
          if (listed.has(dir)) return true
          if (dirname(dir) === dir) return false
        }
      }
      const dependedOn = (file: string): boolean =>
        reached(file) ||
        // Node reads a package.json itself, so no read names it; it steers every
        // file beside or below it.
        (isResolutionFile(file) && ranUnder.has(dirname(file))) ||
        // A link stands for the file or the directory it points to, then and now.
        (links.get(file) ?? []).some((target) => reached(target) || ranUnder.has(target)) ||
        // A submodule with edits shows as the directory, not the file inside it.
        ranUnder.has(file)
      const dirtied = uncommitted.filter((file) => inside(file, root) || dependedOn(file))
      map.dirty = dirtied.length > 0
      if (map.dirty) map.dirtyFiles = dirtied
      const reread = changedReads(top, inputs)
      const depended = [...new Set([...uncommitted.filter(dependedOn), ...reread])].sort()
      let out = map
      let incremental: BuildResult['incremental']
      // A plain build of an incomplete run would forget every test that did not
      // run, so it carries too: when a spec the earlier map knows, still on disk,
      // reported nothing.
      const key = (file: string | null, title: string): string => `${file ?? ''}\u0000${title}`
      // What the run's files declare, which of that nothing was ever going to run,
      // and what reported. A `skipped` result leaves no trace in the map.
      const declared = new Map<string, Set<string>>()
      const fileSkips = new Set<string>()
      const off = new Set<string>()
      const reported = new Set<string>()
      for (const record of inputs.flatMap((input) => input.records)) {
        if (record.type === 'test') reported.add(key(record.file, record.title))
        if (record.type !== 'declared') continue
        const titles = declared.get(record.file) ?? new Set()
        for (const title of record.titles) titles.add(title)
        declared.set(record.file, titles)
        for (const title of record.skipped ?? []) fileSkips.add(key(record.file, title))
        for (const title of [...(record.skipped ?? []), ...(record.idle ?? [])]) {
          off.add(key(record.file, title))
        }
      }
      /** Declared by this run, meant to run, and not run. */
      const leftOut = (file: string, title: string): boolean =>
        declared.get(file)?.has(title) === true &&
        !off.has(key(file, title)) &&
        !reported.has(key(file, title))
      /**
       * Declared, not skipped by its file, and not run. Wider than `leftOut`: an `idle`
       * test may have been filtered out, as `vitest -t` and `.only` report one.
       */
      const notRun = (file: string, title: string): boolean =>
        declared.get(file)?.has(title) === true &&
        !fileSkips.has(key(file, title)) &&
        !reported.has(key(file, title))
      let carry = options.incremental === true
      if (!carry && options.full !== true) {
        // The commit's own map counts: a second, narrower run must not replace it.
        const previous = nearestMapCommit(root, stateDir, mapsDir)
        if (previous !== undefined) {
          const ran = new Set([...map.tests, ...(map.nonGreen ?? [])].map((test) => test.file))
          const known = readMap(previous).map
          const gone = deletedTest(root)
          carry = [...known.tests, ...(known.nonGreen ?? [])].some(
            (test) =>
              test.file !== null &&
              (!ran.has(test.file) || notRun(test.file, test.title)) &&
              !gone(test.file),
          )
        }
      }
      if (carry) {
        const base = options.base ?? nearestMapCommit(root, stateDir, mapsDir)
        // `base === commit` is a narrowed re-record of a commit that already has a
        // map: the earlier map is read before the save replaces it, and the diff
        // against the worktree says which of its tests the edits invalidated.
        if (base !== undefined) {
          const earlier = readMap(base)
          // The shards describe the worktree, so the worktree is the right side of
          // the comparison even when `commit` names a commit: an uncommitted edit is
          // exactly what the recording just covered.
          const stateRoot = resolve(root, stateDir)
          const changed = new Set<string>()
          const edits = new Map<string, NonNullable<Change['hunkEdits']>>()
          const since = toAbsolute(changesSince({ root, since: base, outsideRoot: true }))
          const gone = deletedTest(root, since)
          for (const change of since) {
            if (inside(change.path, stateRoot)) continue
            changed.add(change.path)
            edits.set(change.path, change.hunkEdits ?? [])
            // A rename reports only its new path, which never existed at the base
            // commit. The old path is gone, so a test carried with evidence for it
            // would describe a file that no longer exists; treating it as changed
            // drops that evidence instead of resurrecting it.
            if (change.from !== undefined) changed.add(change.from)
          }
          // What the run was due to execute, by the same rules `select` applies.
          const { selection } = cbd.select({ commit: base })
          const ran = new Set([...map.tests, ...(map.nonGreen ?? [])].map((test) => test.file))
          const removed = (test: { file: string | null; title: string }): boolean =>
            test.file !== null &&
            (gone(test.file) || declared.get(test.file)?.has(test.title) === false)
          // A `refresh` test's evidence is old, not doubtful: not running it owes nothing.
          const optional = new Set(
            selection.reasons.flatMap((reason) => (reason.kind === 'refresh' ? reason.tests : [])),
          )
          const due = new Set(
            selection.mode === 'all'
              ? earlier.map.tests.keys()
              : selection.tests.filter((index) => !optional.has(index)),
          )
          out = carryMap(
            earlier.map,
            map,
            changed,
            (file, range) => {
              const fileEdits = edits.get(file)
              return fileEdits === undefined ? null : relocateRange(fileEdits, range)
            },
            due,
            // As `removed`, or a title missing from an edited spec that ran, or one the
            // spec skips: a run that left only those out still ran everything.
            (test) =>
              removed(test) ||
              fileSkips.has(key(test.file, test.title)) ||
              (test.file !== null && changed.has(test.file) && ran.has(test.file)),
            removed,
          )
          // A test this run's file declares and no map has a result for was added,
          // and the selection that ran the file left it out. Owed, or no later
          // change would ever select it.
          const known = new Set(
            [...out.tests, ...(out.nonGreen ?? [])].map((test) => key(test.file, test.title)),
          )
          const unrun: NonGreenTest[] = []
          for (const [file, titles] of declared) {
            for (const title of titles) {
              if (leftOut(file, title) && !known.has(key(file, title))) {
                unrun.push({ file, title, carried: true })
              }
            }
          }
          if (unrun.length > 0) out = { ...out, nonGreen: [...(out.nonGreen ?? []), ...unrun] }
          incremental = {
            base,
            carried: out.carried?.tests ?? 0,
            partial: out.partial?.length ?? 0,
          }
        }
      }
      const since = options.base ?? nearestMapCommit(root, stateDir, mapsDir)
      let unrun: string[] = []
      if (options.full !== true && since !== undefined) {
        const loaded = new Set<string>([
          ...declared.keys(),
          ...inputs.flatMap((input) =>
            input.records.flatMap((record) =>
              record.type === 'test' && record.file !== null ? [record.file] : [],
            ),
          ),
          ...map.seen,
          ...Object.keys(map.files),
          ...map.load.map((entry) => entry[0]),
        ])
        const outputs = [...loaded].filter((file) => gitIgnores(root, file)).map(stem)
        const patterns = config.select?.testFiles ?? DEFAULT_TEST_FILES
        const isSpec = (path: string): boolean => {
          if (matchesAnyGlob(path, patterns) === null) return false
          if (config.select?.include?.(path) === false) return false
          try {
            return fileDefinesTests(readFileSync(path, 'utf8'))
          } catch {
            return false
          }
        }
        // A compiled spec runs from build output git ignores, under the source's name.
        // Fewer outputs than specs of that name leaves which one ran unknown.
        const built = (file: string): boolean => {
          const name = stem(file)
          const count = outputs.filter((output) => output === name).length
          return count > 0 && count >= filesNamed(root, name).filter(isSpec).length
        }
        const diff = toAbsolute(changesSince({ root, since }))
        const gone = deletedTest(root, diff)
        const added = diff
          .filter((change) => (change.status === 'A' || change.status === 'R') && isSpec(change.path))
          .map((change) => change.path)
        const owed = [...(readMap(since).map.unfinished ?? []), ...added].filter(
          (file) => !gone(file) && !loaded.has(file) && !built(file),
        )
        unrun = [...new Set(owed)].sort()
        const unfinished = [
          ...new Set([...(out.unfinished ?? []).filter((file) => !gone(file)), ...unrun]),
        ].sort()
        delete out.unfinished
        if (unfinished.length > 0) out.unfinished = unfinished
      }
      // Before requireClean: an edit the run depended on leaves shards that can never
      // build, and the caller removes them for this error and not for the other.
      if (depended.length > 0) {
        // A file that is clean now counts only because a run noted it at its start; say
        // which note, or "commit or revert" cannot help.
        const stillDirty = new Set(now)
        const notes = [
          ...new Set(
            depended.flatMap((file) =>
              stillDirty.has(file) || !notedAtStart.has(file) ? [] : [notedAtStart.get(file)!],
            ),
          ),
        ]
        const staleNotes =
          (reread.length === 0
            ? ''
            : ` ${reread.map((file) => relative(root, file)).join(', ')} changed while the tests ran: ` +
              'the recording read other bytes than the commit holds.') +
          (notes.length === 0
            ? ''
            : ` Some were edited when a run started and are clean now: delete ` +
              `${notes.map((note) => relative(root, note)).join(', ')} and the shards beside it.`)
        throw new DirtyRecordingError(
          `cbd: no map built: the recording ran or read files that differ from commit ${commit.slice(0, 7)}: ` +
            `${depended.slice(0, 5).map((file) => relative(root, file)).join(', ')}` +
            `${depended.length > 5 ? ` and ${depended.length - 5} more` : ''}. ` +
            'Commit or revert them, or ignore them in git if a test writes them, then record again.' +
            staleNotes,
          depended,
        )
      }
      if (config.requireClean === true && out.dirty === true) {
        const named = (out.dirtyFiles ?? []).map((file) => relative(root, file))
        throw new Error(
          'cbd: requireClean is set and this map would describe uncommitted changes' +
            (named.length === 0 ? '' : `: ${named.slice(0, 10).join(', ')}`) +
            (named.length > 10 ? ` and ${String(named.length - 10)} more` : '') +
            '. Commit or stash, record again, and build.',
        )
      }
      const saved = saveMap(root, out, stateDir, mapsDir)
      return {
        commit,
        path: saved.path,
        bytes: saved.bytes,
        ...(unrun.length === 0 ? {} : { unrun }),
        ...(skipped.length === 0 ? {} : { skippedShards: skipped }),
        tests: out.tests.length,
        files: Object.keys(out.files).length,
        shards: out.shards,
        ...(incremental === undefined ? {} : { incremental }),
        ...(unseenCode.length === 0 ? {} : { unseenCode }),
        ...(variance === undefined ? {} : { variance }),
      }
    },

    select(options: SelectOptions = {}): SelectResult {
      const commit = options.commit ?? mapCommitForHead()
      const loaded = readMap(commit)
      const since = options.since ?? loaded.map.commit
      const include = config.select?.include ?? ((): boolean => true)
      const alwaysAll = config.select?.alwaysAll ?? []
      // A change outside `include` is not this selection's question — unless a
      // rule claims it explicitly. `alwaysAll` has always survived the scope
      // filter (§8.3 rule 1); an `alwaysSelect.when` must too, or the entry could
      // never fire for a file outside include.
      const claimedByWhen = (config.select?.alwaysSelect ?? []).flatMap(
        (entry) => entry.when ?? [],
      )
      const stateRoot = resolve(root, stateDir)
      // A symlinked config, or one spelled with different case, is the same file
      // but not the same string. Compare real paths.
      // macOS and Windows are case-insensitive but case-preserving: the loaded
      // spelling and git's spelling can differ in case while naming one file.
      // Folding is only used for this comparison; a false positive forces all.
      const samePath = (a: string, b: string): boolean =>
        a === b ||
        ((process.platform === 'darwin' || process.platform === 'win32') &&
          a.toLowerCase() === b.toLowerCase())
      const isConfigPath = (path: string | undefined): boolean => {
        if (path === undefined || configFile === undefined) return false
        if (samePath(path, configFile)) return true
        try {
          return samePath(realpath(path), configFile)
        } catch {
          return false
        }
      }
      // The diff covers the repository. What lies outside the root and has no
      // connection to this map is another project's change; a config out there is
      // asked about separately, against the map's commit only.
      const configFile = config.configFile
      const outsideConfig = configFile !== undefined && !inside(configFile, root)
      const reached = reachedFromRoot(root, loaded.map)
      const allChanges =
        options.changes !== undefined
          ? [...options.changes]
          : mergeChanges(
              // A caller's base may predate the map's commit. Everything between
              // the two is already recorded in the map, but the diff's old side
              // is in the base's line numbers, which may have moved; project it
              // onto the side the map measured (its own commit) before matching
              // function ranges, or a moved function is named by its old lines
              // and its tests are dropped.
              toAbsolute(
                inMapCoordinates(
                  changesSince({ root, since, to: loaded.map.commit, outsideRoot: true }),
                ),
              ),
              // The map's commit is the recording's own baseline. This leg is
              // always needed: it is the one that compares the map with the
              // worktree (or HEAD), whatever base the caller asked about.
              toAbsolute(
                changesSince({
                  root,
                  since: loaded.map.commit,
                  worktree: options.worktree !== false,
                  outsideRoot: true,
                }),
              ),
            )
              // Shards and maps are build artifacts. If the state directory is not
              // gitignored, its files would otherwise read as untracked source changes
              // and force a full run on every selection.
              .filter(
                (change) =>
                  !inside(change.path, stateRoot) &&
                  reached(change) &&
                  !(outsideConfig && isConfigPath(change.path)),
              )

      // A config outside `--root` may be untracked, ignored or in another
      // repository; ask about it directly, and add it as a change so rule 0 can
      // fire.
      if (
        options.changes === undefined &&
        outsideConfig &&
        configChangedOutside(root, configFile, loaded.map.commit)
      ) {
        allChanges.push({ path: configFile, status: 'M', hunks: [], insertions: [] })
      }

      const configChanged =
        configFile !== undefined &&
        allChanges.some((change) => isConfigPath(change.path) || isConfigPath(change.from))

      // A rename is judged by both of its paths: `select` also processes the old
      // path as a deletion, so a file moved out of `include` must still reach it.
      // A resolution file is claimed regardless of `include`: it names the file a
      // bare specifier loads, and its directory's evidence is what `select`
      // answers with, so the scope filter must not drop it first.
      const inScope = (path: string): boolean =>
        include(path) ||
        isResolutionFile(path) ||
        matchesAnyGlob(path, alwaysAll) !== null ||
        matchesAnyGlob(path, claimedByWhen) !== null
      const changes = allChanges.filter(
        (change) =>
          isConfigPath(change.path) ||
          isConfigPath(change.from) ||
          inScope(change.path) ||
          (change.status === 'R' && change.from !== undefined && inScope(change.from)),
      )
      const considered = new Set(changes)
      const ignored = allChanges
        .filter((change) => !considered.has(change))
        .map((change) => change.path)

      const definitions = new Map<string, boolean>()
      const definesTests = (path: string): boolean => {
        const cached = definitions.get(path)
        if (cached !== undefined) return cached
        let result = false
        try {
          result = fileDefinesTests(readFileSync(path, 'utf8'))
        } catch {
          // A deleted or unreadable file cannot be scanned; the rules below have
          // their own answer for it, and a miss here is an ordinary helper.
          result = false
        }
        definitions.set(path, result)
        return result
      }

      // Opt-in: the project's own TypeScript says which modified files kept their
      // module scope. Both the range's base and the map's commit must agree, since
      // the map recorded the module as it was at its own commit.
      //
      // Caller-supplied `changes` are a what-if: no file was edited, so the file's
      // text at base and head is identical and "unchanged" would be true of any
      // line asked about. There is no new text to compare, so no verdict is given
      // and selection escalates exactly as it does without the opt-in. A note says when the
      // line is a binding that functions alone read, where an edit could be narrowed.
      const emitChecked = moduleScopeUnchangedFiles({
        root,
        changes,
        entries: config.select?.emitCheck ?? [],
        ...(options.changes !== undefined ? { whatIf: true } : {}),
        refs: [...new Set([since, loaded.map.commit])],
        mapCommit: loaded.map.commit,
        worktree: options.worktree !== false,
      })
      const moduleScopeUnchanged = emitChecked.files

      const info = summarize(loaded)
      // Only asked when a limit needs it. A full build commit this repository does
      // not have cannot be counted from, which leaves the distance unknown.
      const fullBase = loaded.map.carried?.fullBase
      const fullDistance =
        config.select?.maxFullAgeCommits === undefined
          ? undefined
          : loaded.map.carried === undefined
            ? info.distance
            : fullBase !== undefined && hasCommit(root, fullBase)
              ? commitsSince(root, fullBase)
              : undefined
      const base = selectCore(loaded.map, changes, {
        ...config.select,
        definesTests,
        ...(moduleScopeUnchanged.size === 0 ? {} : { moduleScopeUnchanged }),
        ...(emitChecked.bindingReads.size === 0 ? {} : { bindingReads: emitChecked.bindingReads }),
        ...(config.configFile === undefined ? {} : { configFile: config.configFile }),
        ...(configChanged ? { configChanged: true } : {}),
        ...(options.strict === undefined ? {} : { strict: options.strict }),
        ...(options.allow === undefined ? {} : { allow: options.allow }),
        ...(options.order === undefined ? {} : { order: options.order }),
      }, {
        commit: info.commit,
        distance: info.distance,
        ...(fullDistance === undefined ? {} : { fullDistance }),
        dirty: info.dirty,
        builtAt: info.builtAt,
      })
      const stale = stalePolicyWarnings(root, config.select?.unknownPolicyFor)
      const added: SelectionWarning[] = [
        ...stale.map((message) => ({ code: 'stale-policy' as const, message })),
        ...emitChecked.warnings.map((message) => ({ code: 'emit-check-skipped' as const, message })),
      ]
      const selection: Selection = {
        ...base,
        // The factory's list is what the scope filter dropped; `select` adds the
        // paths an `unknownPolicyFor` entry deliberately ignored. Merge both.
        ignored: [...new Set([...ignored, ...base.ignored])].sort(),
        ...(added.length === 0
          ? {}
          : {
              warnings: [...base.warnings, ...added.map((warning) => warning.message)],
              warningDetails: [...(base.warningDetails ?? []), ...added],
            }),
        ...(emitChecked.notes.length === 0 ? {} : { notes: emitChecked.notes }),
      }
      // A test whose file is gone cannot run again; naming it would only make a
      // runner report that nothing matched.
      const gone = deletedTest(root, allChanges)
      const owed = (selection.owed ?? []).filter(
        (entry) => entry.file === null || !gone(entry.file),
      )
      if (owed.length > 0) selection.owed = owed
      else delete selection.owed
      const whole = (selection.files ?? []).filter((file) => !gone(file))
      if (whole.length > 0) selection.files = whole
      else delete selection.files
      const indexed = selection.tests
        .map((index) => loaded.map.tests[index])
        .filter((entry): entry is TestEntry => entry !== undefined)
      const identity = (test: { file: string | null; title: string; ordinal?: number }): string =>
        `${test.file ?? ''}\u0000${test.title}\u0000${String(test.ordinal ?? 0)}`
      const named = new Set(indexed.map(identity))
      const everything = [
        ...indexed,
        ...owed
          .filter((entry) => !named.has(identity(entry)))
          .map(({ file, title, ordinal }): TestEntry => ({
            file,
            title,
            ...(ordinal === undefined ? {} : { ordinal }),
          })),
      ]
      selection.paths = dispositions(
        // A rename is two paths, and `select` answers for each.
        allChanges
          .flatMap((change) =>
            change.status === 'R' && change.from !== undefined
              ? [change.path, change.from]
              : [change.path],
          )
          .filter((path) => !inside(path, stateRoot)),
        selection,
        new Set(base.ignored),
      )
      const share =
        options.split === undefined || selection.mode === 'all'
          ? undefined
          : splitSelection(root, loaded.map.tests, selection, everything, options.split)
      const selected = share?.selected ?? everything
      const duration = (entry: TestEntry): number => entry.durationMs ?? 0
      const chosen = selection.mode === 'all' ? loaded.map.tests : selected
      return {
        selection,
        changes,
        map: info,
        selected,
        ...(share === undefined ? {} : { splitKey: share.key }),
        estimate: {
          milliseconds: chosen.reduce((sum, entry) => sum + duration(entry), 0),
          totalMilliseconds: loaded.map.tests.reduce((sum, entry) => sum + duration(entry), 0),
          known: chosen.length > 0 && chosen.every((entry) => entry.durationMs !== undefined),
        },
      }
    },

    explain(target: ExplainTarget | string): ExplainResult {
      const loaded = readMap(mapCommitForHead())
      const parsed = parseExplainTarget(target, root)
      const map = loaded.map
      const functions = functionsInFile(map, parsed.file).map((key) => {
        const entry = map.files[parsed.file]![key]!
        return {
          key,
          startLine: entry.startLine,
          endLine: entry.endLine,
          tests: titles(testsForFunction(map, parsed.file, key)),
        }
      })
      const union = new Set<string>()
      for (const fn of functions) for (const title of fn.tests) union.add(title)
      const tests =
        parsed.line === undefined
          ? [...union].sort()
          : titles(testsForLine(map, parsed.file, parsed.line))
      const buckets: ExplainResult['buckets'] = []
      if (map.load.some((ref) => ref[0] === parsed.file)) buckets.push('load')
      if (map.between.some((ref) => ref[0] === parsed.file)) buckets.push('between')
      if (map.teardown.some((ref) => ref[0] === parsed.file)) buckets.push('teardown')
      // The reasons come from running select itself on the same one-line change
      // `select --change` builds, so explain cannot drift from what select does.
      // With no line the change is the whole file, so a file that runs no code (a README,
      // JSON) is answered by the read and directory-listing evidence select would use.
      const line = { start: parsed.line ?? 1, end: parsed.line ?? wholeFileEnd(parsed.file, functions) }
      const result = cbd.select({
        commit: loaded.map.commit,
        changes: [
          { path: parsed.file, status: 'M', hunks: [line], newHunks: [line], insertions: [] },
        ],
      })
      const selection: ExplainSelection = {
        mode: result.selection.mode,
        tests: result.selection.mode === 'all' ? loaded.map.tests.length : result.selected.length,
        reasons: result.selection.reasons.map(explainReason),
      }
      return {
        file: parsed.file,
        seen: map.seen.includes(parsed.file),
        ...(parsed.line === undefined ? {} : { line: parsed.line }),
        buckets,
        functions,
        tests,
        selection,
      }
    },

    reaches(
      test: string,
      target: ExplainTarget | string,
      options: { commit?: string; file?: string } = {},
    ): ReachesResult {
      const loaded = readMap(options.commit ?? mapCommitForHead())
      const map = loaded.map
      const parsed = parseExplainTarget(target, root)
      const wanted =
        options.file === undefined
          ? undefined
          : isAbsolute(options.file)
            ? options.file
            : resolve(root, options.file)

      const candidates = map.tests
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => entry.title === test)
        .filter(({ entry }) => wanted === undefined || entry.file === wanted)
      if (candidates.length === 0) {
        throw new Error(
          `cbd: no test titled "${test}"${wanted === undefined ? '' : ` in ${wanted}`} ` +
            'in this map; a test the recording did not run is not in the map',
        )
      }
      if (candidates.length > 1) {
        const where = candidates.map(({ entry }) => entry.file ?? '(no file)').join(', ')
        throw new Error(
          `cbd: "${test}" names ${String(candidates.length)} tests; pass --file to choose one ` +
            `of: ${where}`,
        )
      }

      const chosen = candidates[0]!
      const reached = functionsForTest(map, chosen.index)
      const inFile = reached.filter((fn) => fn.file === parsed.file)
      const functions = inFile.map(({ key, startLine, endLine }) => ({ key, startLine, endLine }))

      let reaches = functions.length > 0
      if (parsed.line !== undefined) {
        const line = parsed.line
        const inside = functions.some((fn) => line >= fn.startLine && line <= fn.endLine)
        if (!inside) {
          // Outside every function, the file-level rule answers: did this test
          // touch the file at all? (The map cannot say which test ran a bucket, so
          // "touched a function" is the available evidence.)
          const outsideEveryFunction = !Object.values(map.files[parsed.file] ?? {}).some(
            (entry) => line >= entry.startLine && line <= entry.endLine,
          )
          reaches = outsideEveryFunction && inFile.length > 0
        }
      }

      return {
        test: { title: chosen.entry.title, file: chosen.entry.file },
        target: parsed,
        seen: map.seen.includes(parsed.file),
        runsAll: selectRunsAll(parsed.file, loaded.map.commit, map.seen.includes(parsed.file)),
        reaches,
        functions,
        files: [...new Set(reached.map((fn) => fn.file))].sort(),
      }
    },

    reachesRows(rows: readonly ReachRow[], options: { commit?: string } = {}): ReachRowResult[] {
      const loaded = readMap(options.commit ?? mapCommitForHead())
      const map = loaded.map
      return rows.map((row) => {
        const file = isAbsolute(row.file) ? row.file : resolve(root, row.file)
        const end = row.end ?? row.start
        // A test that executes the function containing any line of the range can
        // observe the mutation. A line outside every function is module scope, and
        // `testsForLine` answers it with the whole file's tests (§8.3 rule 5) —
        // every test that touched the file can observe the module's state. That is
        // wider than "reaches" for a module-scope row, but a mutation oracle is
        // asking what could kill the mutant, and missing a killer is the costly
        // direction.
        const reached = new Set<TestEntry>()
        for (let line = row.start; line <= end; line += 1) {
          for (const entry of testsForLine(map, file, line)) reached.add(entry)
        }
        return {
          file,
          start: row.start,
          end,
          seen: map.seen.includes(file),
          runsAll: selectRunsAll(file, loaded.map.commit, map.seen.includes(file)),
          tests: map.tests.filter((entry) => reached.has(entry)),
        }
      })
    },

    doctor(options: { commit?: string } = {}): DoctorResult {
      const loaded = readMap(options.commit ?? mapCommitForHead())
      const map = loaded.map
      const findings: DoctorFinding[] = []
      const add = (code: string, message: string, paths?: readonly string[]): void => {
        findings.push({
          code,
          message,
          ...(paths === undefined || paths.length === 0 ? {} : { paths: [...paths] }),
        })
      }
      // A selection of no change at all still applies the age and chain limits.
      const { selection } = cbd.select({ commit: map.commit, changes: [] })
      for (const warning of selection.warningDetails ?? []) {
        add(warning.code, warning.message, warning.code === 'dirty-map' ? map.dirtyFiles : undefined)
      }
      if (map.unhealthy !== undefined) {
        add('unhealthy', `every in-scope change runs everything: ${map.unhealthy.join('; ')}`)
      }
      if (map.carried !== undefined && map.carried.depth !== 0) {
        const { depth, fullBase } = map.carried
        add(
          'partial-chain',
          depth === undefined || fullBase === undefined
            ? 'this map was carried from earlier ones, and its last full build is not recorded'
            : `${String(depth)} partial update(s) since a build that ran every test, at ${fullBase.slice(0, 7)}`,
        )
      }
      if (map.partial !== undefined) {
        add('partial-paths', 'a change to any of these runs everything', map.partial)
      }
      if (map.unfinished !== undefined) {
        add('unfinished-files', 'recorded only partway, or never run; each runs whole', map.unfinished)
      }
      if (map.nonGreen !== undefined) {
        add(
          'owed-tests',
          `${String(map.nonGreen.length)} test(s) failed or did not run and are selected until they pass`,
          [...new Set(map.nonGreen.flatMap((test) => (test.file === null ? [] : [test.file])))],
        )
      }
      for (const [reason, tests] of Object.entries(map.opaque ?? {})) {
        // Written by the build for code a diff cannot show; see `markUnseenCode`.
        if (/^runs .*, which (git ignores|is outside the repository)$/.test(reason)) {
          add('unseen-code', `${String(tests?.length ?? 0)} test(s) run on any change: it ${reason}`)
        }
      }
      if (config.requireService === true && !map.shards.some((name) => name.endsWith('.service.ndjson'))) {
        add('no-service-shard', 'requireService is set and the map holds no service shard')
      }
      return { map: summarize(loaded), findings }
    },

    stats(options: { commit?: string } = {}): StatsResult {
      const loaded = readMap(options.commit ?? mapCommitForHead())
      const map = loaded.map
      const perFile = new Map<string, number>()
      for (const test of map.tests) {
        if (test.file === null) continue
        perFile.set(test.file, (perFile.get(test.file) ?? 0) + 1)
      }
      const counts = [...perFile.values()]
      const owedPerFile = new Map<string, number>()
      for (const { file } of map.nonGreen ?? []) {
        if (file !== null) owedPerFile.set(file, (owedPerFile.get(file) ?? 0) + 1)
      }
      const unfinished = new Set(map.unfinished ?? [])
      const perTestFile = [...new Set([...perFile.keys(), ...owedPerFile.keys(), ...unfinished])]
        .sort()
        .map((file) => ({
          file,
          tests: perFile.get(file) ?? 0,
          nonGreen: owedPerFile.get(file) ?? 0,
          complete: !unfinished.has(file),
        }))

      // The function index, read once for both the distributions and the inverse.
      let functions = 0
      const perFileFunctions: number[] = []
      const perFunctionTests: number[] = []
      const fileStats: FileStat[] = []
      for (const [file, byKey] of Object.entries(map.files)) {
        const keys = Object.keys(byKey)
        functions += keys.length
        perFileFunctions.push(keys.length)
        const touched = new Set<number>()
        for (const key of keys) {
          const entry = byKey[key]!
          perFunctionTests.push(entry.tests.length)
          for (const index of entry.tests) touched.add(index)
        }
        fileStats.push({ file, tests: touched.size, functions: keys.length })
      }
      fileStats.sort((a, b) => b.tests - a.tests || a.file.localeCompare(b.file))

      const untestedFiles = map.seen.filter((file) => map.files[file] === undefined)
      const byTitle = new Map<string, { title: string; file: string | null; count: number }>()
      for (const entry of map.tests) {
        const key = `${entry.title}\u0000${entry.file ?? ''}`
        const group = byTitle.get(key)
        if (group === undefined) byTitle.set(key, { title: entry.title, file: entry.file, count: 1 })
        else group.count += 1
      }
      const duplicateTests = [...byTitle.values()]
        .filter((group) => group.count > 1)
        .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title))

      const suiteCounts = new Map<string, number>()
      for (const [file, count] of perFile) {
        const dir = relative(root, dirname(file))
        suiteCounts.set(dir, (suiteCounts.get(dir) ?? 0) + count)
      }
      const suites = [...suiteCounts]
        .map(([dir, tests]) => ({ dir, tests }))
        .sort((a, b) => b.tests - a.tests || a.dir.localeCompare(b.dir))

      const seenFiles = new Set(map.seen)
      const stateRoot = resolve(root, config.stateDir ?? '.cbd')
      const include = config.select?.include ?? ((): boolean => true)
      let changed = { files: 0, unknown: [] as string[] }
      try {
        const reached = reachedFromRoot(root, map)
        const relevant = toAbsolute(
          changesSince({ root, since: map.commit, outsideRoot: true }),
        ).filter(
          (change) =>
            !inside(change.path, stateRoot) &&
            reached(change) &&
            (include(change.path) || (change.from !== undefined && include(change.from))),
        )
        const unknown = relevant.filter(
          (change) =>
            !seenFiles.has(change.path) &&
            !(change.from !== undefined && seenFiles.has(change.from)),
        )
        changed = {
          files: relevant.length,
          unknown: unknown.map((change) => relative(root, change.path)).sort(),
        }
      } catch {
        // A map can be read without git. The counts are then unknown; the map
        // itself is still summarized.
      }

      return {
        map: summarize(loaded),
        tests: map.tests.length,
        functions,
        files: Object.keys(map.files).length,
        seen: map.seen.length,
        untested: untestedFiles.length,
        perTestFile,
        untestedFiles,
        buckets: {
          load: map.load.length,
          between: map.between.length,
          teardown: map.teardown.length,
        },
        testFiles: {
          files: perFile.size,
          median: quantile(counts, 0.5),
          p90: quantile(counts, 0.9),
          max: counts.length === 0 ? 0 : Math.max(...counts),
        },
        functionsPerFile: quantilesOf(perFileFunctions),
        testsPerFunction: quantilesOf(perFunctionTests),
        topFiles: fileStats.slice(0, 10),
        duplicateTests,
        suites,
        changed,
        ...(map.unhealthy === undefined ? {} : { unhealthy: map.unhealthy }),
      }
    },

    verify(
      selection: Selection,
      changes: Change[],
      outcomes: Map<string, TouchRef[]>,
    ): Verification {
      return verifyCore(selection, readMap(selection.map.commit).map, changes, outcomes)
    },
  }
  return cbd
}

/** The last line of a file: its text on disk, else the end of its last mapped function. */
function wholeFileEnd(path: string, functions: Array<{ endLine: number }>): number {
  try {
    return Math.max(1, readFileSync(path, 'utf8').split('\n').length)
  } catch {
    return Math.max(1, ...functions.map((fn) => fn.endLine))
  }
}

function explainReason(reason: Reason): ExplainReason {
  if ('tests' in reason) {
    const { tests, ...rest } = reason
    return { ...rest, count: tests.length } as ExplainReason
  }
  return reason as ExplainReason
}

function parseExplainTarget(target: ExplainTarget | string, root: string): ExplainTarget {
  if (typeof target !== 'string') {
    return {
      file: isAbsolute(target.file) ? target.file : resolve(root, target.file),
      ...(target.line === undefined ? {} : { line: target.line }),
    }
  }
  const match = /^(.*?)(?::(\d+))?$/.exec(target)
  const file = match?.[1] ?? target
  const line = match?.[2] === undefined ? undefined : Number(match[2])
  return {
    file: isAbsolute(file) ? file : resolve(root, file),
    ...(line === undefined ? {} : { line }),
  }
}
