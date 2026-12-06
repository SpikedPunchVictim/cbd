/**
 * The selection rules, in CBD.md §8.3's order.
 *
 * Safe by default throughout: every case the map cannot answer for resolves to
 * `mode: all`, which costs the developer exactly what they pay today. The one
 * failure that is not merely wasteful is under-selection — silently running too
 * few tests — and the rules are ordered so that everything uncertain falls towards
 * running more.
 *
 * Two of them are worth calling out because they are easy to get backwards:
 *
 *   §8.3 rule 6 vs rule 7. A file the map has *seen* but no test reaches is
 *   `untested` — nothing is selected, because there is nothing to run. A file the
 *   map has *never seen* is `unknown-file` — everything runs, because V8 could not
 *   see it and the map has no opinion. Opposite answers, and `map.seen` is what
 *   keeps them apart.
 *
 *   §8.3 rule 2 vs rule 9. A file reached only by `@load`/`@teardown` is startup
 *   code and always forces `all`. A file reached only by `@between` is a separate
 *   policy knob, because out-of-window activity is common and often harmless.
 */
import { basename, dirname, isAbsolute, relative, sep } from 'node:path'
import { intersects, type Change, type LineRange } from './changes.js'
import { testId } from './contract.js'
import { hashEnvValue } from './env.js'
import { matchesAnyGlob } from './glob.js'
import {
  testsListing,
  testsReading,
  type CoverageMap,
  type FunctionEntry,
  type NonGreenTest,
} from './map.js'
import type { TouchRef } from './shard.js'

export type AllWhy =
  | 'always-all'
  | 'load'
  | 'unknown-file'
  | 'between'
  | 'stale-map'
  | 'no-map'
  | 'test-file'
  | 'load-read'
  | 'dirty-recording'
  | 'always-unknown'
  | 'config-changed'
  | 'resolution'
  | 'partial'
  | 'unhealthy'
  | 'chain-expired'
  /** Only whole files with no mapped test were selected: no runner filter says that. */
  | 'nothing-to-name'

export type Reason =
  | { kind: 'function'; file: string; fn: string; tests: number[] }
  /** `shards` is set when the tests are those of every shard that loaded the file. */
  | { kind: 'file'; file: string; tests: number[]; shards?: number }
  | { kind: 'test-file'; file: string; tests: number[] }
  | { kind: 'read'; file: string; tests: number[] }
  /** Tests that depended on a resolution file (`package.json`) under this path. */
  | { kind: 'resolution'; file: string; tests: number[] }
  | { kind: 'opaque'; reason: string; tests: number[] }
  | { kind: 'always'; file?: string; tests: number[] }
  | { kind: 'shared-state'; file: string; tests: number[] }
  | { kind: 'env-changed'; keys: string[]; tests: number[] }
  | { kind: 'module-scope-unchanged'; file: string; typescript: string }
  | { kind: 'binding-read'; file: string; binding: string; typescript: string; tests: number[] }
  /** Tests with the oldest evidence, added to keep the map fresh (`refresh`). */
  | { kind: 'refresh'; tests: number[] }
  /** A test file whose recording was cut short: the map may lack some of it. */
  | { kind: 'unfinished'; file: string; tests: number[] }
  | { kind: 'all'; why: AllWhy; file?: string }

/**
 * One test an `alwaysSelect` entry names: a file, or `file > title`.
 *
 * `file` is absolute by the time `select` sees it — the config loader resolves
 * repository-relative locators against the root, the same way it resolves globs.
 * `title` is the map's bare title, not a qualified describe path.
 */
export interface AlwaysSelectTest {
  file: string
  title?: string
}

/** A configured test (or whole test file) that every matching subset must include. */
export interface AlwaysSelectEntry {
  tests: AlwaysSelectTest[]
  /** Globs of changes that trigger the entry. Absent means any in-scope change. */
  when?: string[]
}

export interface MapInfo {
  commit: string
  /** Commits between the map's commit and HEAD. */
  distance: number
  dirty: boolean
  builtAt: string
  /** Commits since the last build that ran every test; absent when unknown. */
  fullDistance?: number
}

/** Extensions of files that execute code, so coverage should have seen them. */
const CODE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|astro)$/i

/** What a warning is about. Stable, unlike its message. */
export const WARNING_CODES = [
  'changed-test-file',
  'ignored-by-policy',
  'unknown-always-select',
  'dirty-map',
  'old-map',
  'chain-expired',
  'stale-policy',
  'emit-check-skipped',
] as const

export type WarningCode = (typeof WARNING_CODES)[number]

export interface SelectionWarning {
  code: WarningCode
  message: string
  /** The changed file the warning is about, when it is about one. */
  path?: string
}

/** What one changed path did to the selection. */
export interface PathDisposition {
  path: string
  disposition: 'selected' | 'untested' | 'unchanged' | 'unmapped' | 'ignored' | 'all'
  /** How many tests this path selected by itself. */
  tests?: number
  /** For `all`, why; for `ignored`, the rule. */
  why?: AllWhy | 'include' | 'unknownPolicyFor' | 'whole-file'
}

export interface Selection {
  mode: 'subset' | 'all'
  /**
   * Why. When `mode` is 'all' this still contains the per-file reasons gathered
   * before the escalation, so a reader can see both what forced the full run and
   * what the other changed files would have selected. `tests` stays empty in that
   * case, so there is no way to mistake a moot reason for an instruction.
   */
  reasons: Reason[]
  /** Indices into `map.tests`. Empty when `mode` is 'all'. */
  tests: number[]
  /**
   * Tests owed a run whatever changed (`map.nonGreen`): they failed, or were due
   * and did not run. Named by identity, not by index. Absent when there are none
   * or `mode` is 'all'.
   */
  owed?: NonGreenTest[]
  /**
   * Test files every test of which must run, including any the map has never
   * seen. Present only under `testFilePolicy: 'file'`; a runner that filters by
   * title alone must run everything instead.
   */
  files?: string[]
  /** Changed files the map could not answer for. */
  unmapped: string[]
  /** Changed files the map knows no test reaches. */
  untested: string[]
  /**
   * Changed files outside `include` (and not claimed by `alwaysAll` or an
   * `alwaysSelect.when`). They are not selected, but saying so distinguishes
   * "nothing changed" from "a change was deliberately out of scope" (`cbd-0na.6`).
   */
  ignored: string[]
  warnings: string[]
  /** `warnings` again, with codes, in the same order. */
  warningDetails?: SelectionWarning[]
  /** One entry for every changed path. Set by `createCbd`'s `select`. */
  paths?: PathDisposition[]
  /**
   * Why an answer is wider than it could be (a proof not attempted). The answer is sound;
   * a caller that treats `warnings` as distrust should not treat these so. Absent when empty.
   */
  notes?: string[]
  map: MapInfo
}

export interface SelectConfig {
  /** Warning codes `strict` accepts without running everything. */
  allow?: string[]
  include?: (path: string) => boolean
  alwaysAll?: string[]
  unknownPolicy?: 'all' | 'ignore'
  /**
   * Per-glob overrides for an unknown file. First matching entry wins; a file the
   * map knows still follows the normal rules.
   */
  unknownPolicyFor?: Array<{ paths: string[]; policy: 'all' | 'ignore' }>
  betweenPolicy?: 'all' | 'ignore'
  testFiles?: string[]
  /**
   * What a changed test file means. `known` (the default) selects the tests the map
   * already knows that file defines and warns that an added test cannot be named;
   * `all` forces the whole suite.
   *
   * The default is `known` because a changed spec is the ordinary way this
   * repository's commits land: 53 of the 79 measured commits in one week and 140 of
   * 253 in one month touch a stores spec, so forcing the suite on each would make
   * nearly every run a full one and give up the tool's whole benefit. The gap is
   * real and is not silent: the selection warns, and the replay/`verify` report an
   * unnameable test as `newTests` rather than counting it as a miss. `all` is the
   * opt-in for a team that would rather pay the run than reason about the gap.
   */
  testFilePolicy?: 'known' | 'file' | 'all'
  /** Make a stale or dirty map force `mode: all` rather than merely warn. */
  strict?: boolean
  maxAgeCommits?: number
  /** Answer `all` once this many partial updates separate the map from a full build. */
  maxUpdates?: number
  /**
   * Add this many of the tests whose evidence is oldest to every selection that an
   * in-scope change makes, so partial updates re-record the whole map over time.
   */
  refresh?: number
  /** Answer `all` once the last full build is more than this many commits old. */
  maxFullAgeCommits?: number
  /** Tests every matching subset must also run, for oracles that read sources as text. */
  alwaysSelect?: AlwaysSelectEntry[]
  /**
   * Globs naming files whose module state tests share.
   *
   * A test that patches a module-level value and a test that observes it are a
   * pair: running one without the other is not a smaller run, it is a different
   * one. Coverage cannot see that, so the files are declared. When a change selects
   * any test that touched a listed file, every test that touched it is pulled in.
   * This is deliberately not inferred from the graph — a neighbour closure over
   * every shared module collapses to the whole suite.
   */
  sharedState?: string[]
  /**
   * The environment to compare declared variables against.
   *
   * Defaults to this process's. A library caller that selects for a run spawned
   * elsewhere passes the environment that run will see; the CLI passes nothing
   * because `collect` and `select` inherit it already.
   */
  env?: NodeJS.ProcessEnv
  /**
   * The config file this selection was made under, absolute.
   *
   * A change to it can change `include`, `alwaysAll`, `alwaysSelect` or the
   * policies, so a map built under the old config cannot answer for the new one.
   * The file is outside `include` in some repositories and used to be reported as
   * merely ignored (`cbd-73r.3`).
   */
  configFile?: string
  /**
   * The factory's canonical comparison result for the config file.
   *
   * A symlinked config, a case-insensitive filesystem or a `--config` outside
   * `--root` can spell the same file differently in the diff. The factory has
   * the filesystem access to compare real paths; `select` only sees strings.
   */
  configChanged?: boolean
  /**
   * Whether a changed path statically looks like it defines tests.
   *
   * A helper module can define tests through a function a spec calls; the map
   * attributes those tests to the registering spec, so the registry alone cannot
   * see the helper as a test file (`cbd-0na.3`). The factory supplies a reader; a
   * missing callback keeps the pre-existing registry-only behaviour.
   */
  definesTests?: (path: string) => boolean
  /**
   * Put the tests the change reaches most directly first.
   *
   * `'impact'` orders by reason: a changed function, then the file-level answer
   * (module scope), then a read, then a changed test file, then an opaque
   * declaration, then `alwaysSelect`. A consumer that runs entries in order fails
   * on the closest cause first. The selected set is unchanged; the default is map
   * order, so existing output stays stable.
   */
  order?: 'impact'
  /**
   * Opt-in compile-time check (`emitCheck` in the config): TypeScript files whose
   * module scope is proven unchanged. Absolute globs mapped to a tsconfig and a pinned compiler version; the
   * factory turns these into `moduleScopeUnchanged`. `select` never reads it.
   */
  emitCheck?: EmitCheckEntry[]
  /**
   * Files whose module scope did not change at runtime (computed by the layer that
   * reads git contents, see `emit-check.ts`). For such a file the hunks outside
   * every mapped function select nothing; function hunks, the load rule and the
   * unknown-file ladder are untouched.
   */
  moduleScopeUnchanged?: ReadonlyMap<string, string>
  /**
   * Files whose module-scope hunks only edit the side-effect-free initializer of a
   * binding that no code outside a function reads (proved in `binding-read.ts`).
   * `lines` are the reference sites in the map's coordinates. For such a file the
   * module-scope rule is replaced by the tests that ran a function containing a
   * reference; the verdict `moduleScopeUnchanged` still wins when both exist.
   */
  bindingReads?: ReadonlyMap<string, BindingReadVerdict>
}

/** What the compiler proved about a module-scope edit that only a binding's readers can see. */
export interface BindingReadVerdict {
  /** The edited binding names, sorted. */
  names: readonly string[]
  /** 1-based lines of every reference, in the map's coordinates. */
  lines: readonly number[]
  /** The compiler version that proved it. */
  typescript: string
}

/**
 * One `emitCheck` entry: files matching `glob` are compared using `tsconfig`, and
 * only when the resolved compiler is exactly `typescript` (the version the tests run with).
 */
export interface EmitCheckEntry {
  glob: string
  tsconfig: string
  typescript: string
}

export const DEFAULT_TEST_FILES = [
  '**/*.spec.*',
  '**/*.test.*',
  '**/__tests__/**',
  '**/tests/**',
]

/**
 * Does this text contain a test-registration call?
 *
 * A helper that defines tests through a shared function — `defineLedgerContract(test)`
 * called from a spec, with the `test(...)` calls living in the helper — registers
 * tests the map attributes to the spec. The helper therefore has no directly
 * defined tests and used to be answered as ordinary code, so a test added there was
 * neither selected nor warned about (`cbd-0na.3`).
 *
 * The scan is deliberately narrow and textual: the framework's registration name is
 * not knowable from a coverage map, and the cost of a false positive is a warning
 * plus the tests that touch the file, while a false negative is the silent miss.
 * A file that imports tests through an alias it invents will still fall through;
 * name that file in `alwaysSelect` if it matters.
 */
export function fileDefinesTests(text: string): boolean {
  return /(?:^|[^\w$.'"])(?:test|it|suite|describe)\s*(?:\.\s*(?:each|skip|only|todo|failing|concurrent)\s*)?\(/m.test(
    text,
  )
}

function uniqueSorted(values: Iterable<number>): number[] {
  return [...new Set(values)].sort((a, b) => a - b)
}

/** How directly a reason reaches a test; lower runs first under `order: 'impact'`. */
const IMPACT: Record<Reason['kind'], number> = {
  function: 0,
  file: 1,
  resolution: 1,
  read: 2,
  'test-file': 3,
  opaque: 4,
  always: 5,
  'shared-state': 6,
  'env-changed': 6,
  'module-scope-unchanged': 7,
  unfinished: 3,
  refresh: 8,
  'binding-read': 1,
  all: 7,
}

/**
 * The subset in map order, or by impact.
 *
 * A test can be selected by more than one reason; the most direct one is the one
 * that explains it. The sort is stable within a rank (by index), so an impact
 * order is deterministic and equal to map order when every reason is the same.
 */
function orderTests(selected: Set<number>, reasons: Reason[], order?: 'impact'): number[] {
  const tests = uniqueSorted(selected)
  if (order !== 'impact') return tests
  const rank = new Map<number, number>()
  for (const reason of reasons) {
    if (!('tests' in reason)) continue
    const value = IMPACT[reason.kind]
    for (const index of reason.tests) {
      const current = rank.get(index)
      if (current === undefined || value < current) rank.set(index, value)
    }
  }
  return tests.sort((a, b) => (rank.get(a) ?? 9) - (rank.get(b) ?? 9) || a - b)
}

/** Whether `path` is strictly below `dir`. */
function isUnder(path: string, dir: string): boolean {
  const rel = relative(dir, path)
  return rel !== '' && !(rel === '..' || rel.startsWith(`..${sep}`)) && !isAbsolute(rel)
}

/**
 * A file Node's resolver reads without the tracked fs API.
 *
 * `package.json` decides which file a bare or subpath specifier loads, and both
 * `require` and `import` read it through Node's internals rather than `node:fs`,
 * so the read tracker never records it. An edit to `exports` or `main` can break
 * every importer while no recorded test has the file as evidence, and the file
 * usually sits outside `include`, which would report it ignored and select
 * nothing. Selection therefore claims it before the scope filter and answers with
 * the package's importers.
 */
export function isResolutionFile(path: string): boolean {
  return basename(path) === 'package.json'
}

/** Case-folded path equality on the platforms whose filesystems ignore case. */
function samePath(a: string, b: string): boolean {
  return (
    a === b ||
    ((process.platform === 'darwin' || process.platform === 'win32') &&
      a.toLowerCase() === b.toLowerCase())
  )
}

/**
 * Whether every line in `[start, end]` is inside at least one function range.
 *
 * Ranges are sorted by start and may nest. The sweep advances a cursor over the
 * covered line; a gap means module scope.
 */
function fullyCovered(
  start: number,
  end: number,
  ranges: Array<{ start: number; end: number }>,
): boolean {
  let cursor = start
  for (const range of ranges) {
    if (range.end < cursor) continue
    if (range.start > cursor) return false
    cursor = range.end + 1
    if (cursor > end) return true
  }
  return false
}

/**
 * Rules 4 and 5 for one known file: which mapped functions the change reaches,
 * and whether it reaches code the map cannot place at all.
 *
 * A pure insertion has no old-side lines, so it cannot be a hunk (`cbd-81h.1`).
 * Where it lands decides the answer: inside a mapped function, the inserted code
 * is that function's; anywhere else — between functions, at either end — it
 * could be read by anything in the file. An insertion after a function's closing
 * brace is top-level code, not the function's, hence `< endLine` rather than
 * `<=`.
 *
 * **A hunk is not one thing.** git emits one hunk for contiguous changed lines,
 * and a rename plus the signature that uses it can put module scope and a
 * function's first line in the same hunk. Classifying the hunk only by whether
 * it intersects a function hid the module-scope part and selected just that
 * function's tests (`cbd-73r.1`). Both answers are recorded: the functions it
 * touches, and `outsideEveryFunction` when any changed line lies outside every
 * function.
 */
function functionsHit(
  change: Change,
  functions: Record<string, FunctionEntry>,
): { hit: Set<string>; outsideEveryFunction: boolean } {
  const hit = new Set<string>()
  let outsideEveryFunction = false
  const allRanges = Object.entries(functions)
    .map(([key, entry]) => ({ key, start: entry.startLine, end: entry.endLine }))
    .sort((a, b) => a.start - b.start)
  // The module body is a V8 entry whose range is the whole file. It is not a
  // function in the source: including it in the coverage check would call every
  // hunk "inside a function" and re-open the straddle miss. It stays in `hit`:
  // a test that dynamically imported the module can observe its exports.
  const functionRanges = allRanges.filter((range) => !range.key.startsWith('<module>'))

  // A hunk that contains a function's first line may have changed what that line
  // declares rather than what the function does: a statement inserted above the
  // declaration, or `export` dropped from it with the line count unchanged. The map
  // describes the old side and there is no map at the new commit to place the new
  // text, so the selection widens whatever the hunk's line count did.
  // Edits inside the body, and insertions after the first line, stay precise.

  for (const hunk of change.hunks) {
    for (const range of allRanges) {
      if (intersects(hunk, range)) hit.add(range.key)
    }
    if (!fullyCovered(hunk.start, hunk.end, functionRanges)) outsideEveryFunction = true
    if (functionRanges.some((range) => hunk.start <= range.start && range.start <= hunk.end)) {
      outsideEveryFunction = true
    }
  }

  for (const point of change.insertions ?? []) {
    let matched = false
    for (const range of allRanges) {
      if (point >= range.start && point < range.end) hit.add(range.key)
    }
    for (const range of functionRanges) {
      if (point >= range.start && point < range.end) matched = true
    }
    if (!matched) outsideEveryFunction = true
  }

  return { hit, outsideEveryFunction }
}

/**
 * Rule 3 — what a changed test file means. Returns true when it answered.
 *
 * A file that matches a test glob but defines no tests is not a test file: it is a
 * helper, and the map's function rules answer it (`cbd-e9l`). That is why the
 * registry, not the glob, decides whether this rule applies.
 */
function testFileChange(
  path: string,
  testFiles: string[],
  policy: 'known' | 'file' | 'all',
  testsDefinedIn: (file: string) => number[],
  testsTouchingFile: (file: string) => number[],
  definesTests: (file: string) => boolean,
  seen: (file: string) => boolean,
  forceAll: (why: AllWhy, file: string) => void,
  selected: Set<number>,
  reasons: Reason[],
  warnings: SelectionWarning[],
  onLoadOnly: (path: string) => void,
  wholeFiles: (tests: number[]) => void,
): boolean {
  if (matchesAnyGlob(path, testFiles) === null) return false
  const direct = testsDefinedIn(path)
  // A helper that defines tests is a test file even though the map files those
  // tests under the spec that called it. A file the map has never seen stays on
  // the unknown-file path: its added tests must run, and `known` would drop them.
  const indirect = direct.length === 0 && seen(path) && definesTests(path)
  if (direct.length === 0 && !indirect) return false
  // Which tests to select under `known`: the registry answer when there is one,
  // otherwise every test that executed code in the defining file. That includes
  // tests registered elsewhere, which is over-selection — the safe direction.
  const tests = direct.length > 0 ? direct : testsTouchingFile(path)
  // A helper that defines tests but was only ever loaded has no per-test
  // evidence. Returning an empty `test-file` answer would skip the load rule and
  // select nothing; hand it back so the load observers (or `all`) answer instead.
  if (indirect && tests.length === 0) {
    onLoadOnly(path)
    return true
  }

  if (policy === 'all') {
    // Not `unmapped`: the map can answer for the tests it knows. The policy
    // escalates because it cannot answer for the ones the edit may add.
    forceAll('test-file', path)
  } else {
    for (const index of tests) selected.add(index)
    reasons.push({ kind: 'test-file', file: path, tests })
    // The runner's own spelling of the file, which for compiled tests is the
    // output the map recorded and not the source that changed.
    if (policy === 'file') {
      wholeFiles(tests)
      return true
    }
    // The one gap `known` accepts, said out loud. It cannot know whether this edit
    // added a test; a developer who did is the one person who needs to hear it.
    warnings.push({
      code: 'changed-test-file',
      path,
      message:
        `${path} is a changed test file; a test it adds is not in the map and will not ` +
        "be selected (testFilePolicy: 'all' runs everything)",
    })
  }
  return true
}

export function select(
  map: CoverageMap,
  changedFiles: Change[],
  config: SelectConfig = {},
  mapInfo?: Partial<MapInfo>,
): Selection {
  // A rename is the old path going away and a new one appearing. The new path is
  // processed as itself; the old path's tests touched code that moved, so it is also
  // processed as a deletion. A copy keeps its source, so it adds nothing.
  const changes: Change[] = changedFiles.flatMap((change) =>
    change.status === 'R' &&
    change.from !== undefined &&
    !samePath(change.from, change.path) &&
    !(config.configFile !== undefined && samePath(change.from, config.configFile))
      ? [change, { path: change.from, status: 'D' as const, hunks: [] }]
      : [change],
  )
  const include = config.include ?? ((): boolean => true)
  const alwaysAll = config.alwaysAll ?? []
  const testFiles = config.testFiles ?? DEFAULT_TEST_FILES
  const testFilePolicy = config.testFilePolicy ?? 'known'
  const unknownPolicy = config.unknownPolicy ?? 'all'
  const betweenPolicy = config.betweenPolicy ?? 'all'
  const definesTests = config.definesTests ?? ((): boolean => false)

  const reasons: Reason[] = []
  const whole = new Set<string>()
  const selected = new Set<number>()
  const unmapped: string[] = []
  const untested: string[] = []
  const ignored: string[] = []
  const warnings: SelectionWarning[] = []
  let forced = false

  const loadFiles = new Set(map.load.map((ref) => ref[0]))
  /** `file\0key` of every function that executed during import. */
  const loadFunctions = new Set(map.load.map((ref) => `${ref[0]}\u0000${ref[1]}`))
  const teardownFiles = new Set(map.teardown.map((ref) => ref[0]))
  const betweenFiles = new Set(map.between.map((ref) => ref[0]))
  const seen = new Set(map.seen)

  /**
   * Whether a hunk or insertion of `change` lies in a function that ran outside
   * any test window (load, between, teardown). Such a function is recorded in its
   * bucket, not in `map.files`, so the module-scope-unchanged verdict cannot vouch
   * for it: the compiler hollows function bodies, and this body did run.
   */
  const touchesBucketFunction = (change: Change): boolean => {
    const ranges = [...map.load, ...map.between, ...map.teardown].filter(
      (ref) => ref[0] === change.path && !ref[1].startsWith('<module>'),
    )
    return ranges.some((ref) => {
      const range = { start: ref[2], end: ref[3] }
      return (
        change.hunks.some((hunk) => intersects(hunk, range)) ||
        (change.insertions ?? []).some((point) => point >= range.start && point < range.end)
      )
    })
  }

  const forceAll = (why: AllWhy, file?: string): void => {
    forced = true
    reasons.push(file === undefined ? { kind: 'all', why } : { kind: 'all', why, file })
  }

  /** Tests that touched a file — the union over its functions. */
  const testsTouchingFile = (file: string): number[] => {
    const functions = map.files[file]
    if (functions === undefined) return []
    const out: number[] = []
    for (const entry of Object.values(functions)) out.push(...entry.tests)
    return uniqueSorted(out)
  }

  /**
   * The tests that shared a module instance with `path` at load or teardown time.
   *
   * `undefined` means the map predates per-shard attribution and cannot say; the
   * caller answers `all` rather than guess.
   */
  const loadObservers = (path: string): number[] | undefined => {
    const shards = map.loadShards?.[path]
    if (shards === undefined || map.shardTests === undefined) return undefined
    return uniqueSorted(shards.flatMap((index) => map.shardTests![index] ?? []))
  }

  /**
   * The tests that depended on a resolution file in `dir`.
   *
   * A package's importers are the tests that touched or loaded a file under its
   * directory: that is what executing the package means. `undefined` means the map
   * cannot answer and the caller runs everything — no evidence under the directory
   * at all, a load touch without per-shard attribution, the only evidence in the
   * between bucket (which has no owner), or every evidence file under the
   * directory, which is the repository root's `package.json` and reaches a test
   * that exercised only code outside the map.
   */
  const resolutionImporters = (dir: string): number[] | undefined => {
    const tests = new Set<number>()
    let evidence = 0
    let outside = false
    const note = (file: string): boolean => {
      if (isUnder(file, dir)) return true
      outside = true
      return false
    }
    for (const [file, functions] of Object.entries(map.files)) {
      if (!note(file)) continue
      evidence += 1
      for (const entry of Object.values(functions)) {
        for (const index of entry.tests) tests.add(index)
      }
    }
    for (const ref of [...map.load, ...map.teardown]) {
      if (!note(ref[0])) continue
      evidence += 1
      const observers = loadObservers(ref[0])
      if (observers === undefined) return undefined
      for (const index of observers) tests.add(index)
    }
    for (const ref of map.between) if (note(ref[0])) return undefined
    if (evidence === 0 || !outside || tests.size === 0) return undefined
    return uniqueSorted(tests)
  }

  /**
   * Select the tests that loaded `path`, plus `extra`.
   *
   * A read answer is not a substitute: the module's exports belong to the
   * instance every test in the shard loaded, so removing one can break a test
   * that never read the file as text. A barrel has no function index, which is
   * how a read answer used to suppress the load answer entirely — the change
   * selected the file's readers and missed every other test that imported it.
   */
  const selectLoadObservers = (path: string, extra: number[]): void => {
    const observers = loadObservers(path)
    if (observers === undefined || observers.length === 0) {
      unmapped.push(path)
      forceAll('load', path)
      return
    }
    const tests = uniqueSorted([...observers, ...extra])
    for (const index of tests) selected.add(index)
    // A spec can declare tests from what a module holds at load, such as a table
    // of cases, and a new row is in no map. Only the whole file reaches it.
    for (const index of observers) {
      const file = map.tests[index]!.file
      if (file !== null) whole.add(file)
    }
    reasons.push({ kind: 'file', file: path, tests, shards: map.loadShards![path]!.length })
  }

  /**
   * Tests defined in a file, from the test registry rather than the function
   * index. §8.3 rule 3 wants *every test in that file*, and a spec's own
   * functions only appear in `map.files` if the spec was itself recorded as
   * source — which it usually is, but the registry is the direct answer.
   */
  const testsDefinedIn = (file: string): number[] => {
    const out: number[] = []
    map.tests.forEach((entry, index) => {
      if (entry.file === file) out.push(index)
    })
    return out
  }

  /**
   * Rules 2, 9, 7, 6 — the file has no per-test touches, so the map has nothing
   * to name and the answer is a policy question rather than an evidence one.
   *
   * Reached from two places: a deleted file the map never indexed, and an
   * ordinary file the map has no functions for. They must not drift apart —
   * both are asking the same question — so the ladder exists once, here.
   */
  const noTouches = (path: string): void => {
    if (loadFiles.has(path) || teardownFiles.has(path)) {
      selectLoadObservers(path, [])
    } else if (betweenFiles.has(path)) {
      unmapped.push(path)
      if (betweenPolicy === 'all') forceAll('between', path)
    } else if (seen.has(path)) {
      // Rule 6 — the map has evidence for this file and no test reaches it.
      untested.push(path)
    } else {
      unmapped.push(path)
      const index =
        config.unknownPolicyFor?.findIndex(
          (entry) => matchesAnyGlob(path, entry.paths) !== null,
        ) ?? -1
      const chosen = index === -1 ? unknownPolicy : config.unknownPolicyFor![index]!.policy
      if (chosen === 'all') {
        forceAll('unknown-file', path)
      } else if (index !== -1) {
        // The user asked for this glob to be ignored, but it is still a deliberate
        // decision and must be distinguishable from "outside include".
        ignored.push(path)
        warnings.push({
          code: 'ignored-by-policy',
          path,
          message:
            `${path} is unknown to the map; ignored by unknownPolicyFor[${String(index)}] ` +
            `(${config.unknownPolicyFor![index]!.paths.join(', ')})`,
        })
      }
    }
  }

  /**
   * Whether a changed file the map has no function evidence for still needs the
   * rule ladder in `noTouches`, given that a read may already have answered it.
   *
   * A read answers a file that executes nothing (a fixture, a schema). A code file
   * coverage never saw is different: it means the recording was incomplete — code
   * imported before the adapter installed, say — and a read edge cannot prove such
   * a file unaffected. It goes to the unknown-file rule, so `unknownPolicy` and
   * `unknownPolicyFor` still decide, and the read reason is kept either way.
   */
  const needsLadder = (path: string, answeredByRead: boolean): boolean =>
    !answeredByRead ||
    loadFiles.has(path) ||
    teardownFiles.has(path) ||
    (!seen.has(path) && CODE_EXTENSION.test(path))

  // Rule 0 — the config itself. A config change means the map cannot answer for
  // any file, so it is checked before the loop and forces all once, naming the
  // config. Charging it to every changed file told a consumer that sources and
  // tests had changed the config, and skipped their own reasons.
  if (config.configChanged === true) forceAll('config-changed', config.configFile)

  // A map recorded over uncommitted edits has line numbers and behaviour its
  // commit does not, and a reverted edit shows in no diff.
  for (const file of map.dirtyEvidence ?? []) forceAll('dirty-recording', file)

  // A rename reports its new path and a synthetic deletion of the old one, so a
  // `package.json` moved or renamed away reaches rule 1b twice; answer it once.
  const answeredResolution = new Set<string>()

  for (const change of changes) {
    const path = change.path

    const isConfig =
      config.configFile !== undefined &&
      (samePath(path, config.configFile) ||
        (change.from !== undefined && samePath(change.from, config.configFile)))
    if (isConfig) {
      // The range-wide reason above already named the config. A caller that did
      // not set `configChanged` gets the per-file reason here instead.
      if (config.configChanged !== true) forceAll('config-changed', path)
      continue
    }

    // Rule 1 — a file the map cannot answer for by policy, and the first rule in
    // §8.3's table for a reason: `alwaysAll` is independent of `include`. The
    // documented config lists `**/migrations/**` there although `include` covers
    // only `src/**`; checking `include` first silently dropped every such change,
    // which is under-selection (cbd-0lu found it on the fixture's JSON data file).
    if (matchesAnyGlob(path, alwaysAll) !== null) {
      unmapped.push(path)
      forceAll('always-all', path)
      continue
    }

    // Rule 1b — a resolution file. Node reads it outside the tracked fs API, so the
    // map cannot record the dependency, and it usually sits outside `include`. Left
    // to the scope filter, a changed `exports`/`main` would be reported ignored and
    // select nothing while every importer can fail to load. The package's
    // importers are its evidence; when there is none the answer is the suite.
    const resolution =
      isResolutionFile(path)
        ? path
        : change.from !== undefined && isResolutionFile(change.from)
          ? change.from
          : undefined
    if (resolution !== undefined) {
      if (answeredResolution.has(resolution)) continue
      answeredResolution.add(resolution)
      const importers = resolutionImporters(dirname(resolution))
      if (importers === undefined) {
        unmapped.push(resolution)
        forceAll('resolution', resolution)
      } else {
        const tests = uniqueSorted([...importers, ...testsReading(map, resolution)])
        for (const index of tests) selected.add(index)
        reasons.push({ kind: 'resolution', file: resolution, tests })
      }
      continue
    }

    if (!include(path)) {
      // A path an `alwaysSelect.when` claims is in scope for that entry, not
      // ignored; the factory passes it through include for exactly this reason.
      const claimed = (config.alwaysSelect ?? []).some(
        (entry) => entry.when !== undefined && matchesAnyGlob(path, entry.when) !== null,
      )
      if (!claimed) ignored.push(path)
      continue
    }

    // An incremental map carries only the tests whose evidence is provably
    // unchanged. For a file it could not carry, the old line ranges may have
    // moved, so the answer is the suite rather than a plausible subset.
    const partial = map.partial
    if (
      partial !== undefined &&
      partial.some((entry) => samePath(path, entry) || isUnder(path, entry))
    ) {
      unmapped.push(path)
      forceAll('partial', path)
      continue
    }

    // A shard whose window could not be taken recorded an empty capture for it, and
    // that window could have covered any file. The map cannot narrow an in-scope
    // change, so the whole suite is the only safe answer.
    if (map.unhealthy !== undefined && map.unhealthy.length > 0) {
      forceAll('unhealthy', path)
      continue
    }

    // A file the test read, or a directory listing whose names the change alters.
    //
    // A listing depends on the set of entries. Adding, removing, renaming,
    // copying or retyping one reaches the lister; editing the contents of an entry
    // that is already listed does not. Content dependence is the `reads` edge,
    // which the tracker records for in-process read/stat/open, and a tool that
    // scans a directory out of process belongs to `recordOpaque` — cbd cannot see
    // that read for a named file either. The listing still counts as an answer for
    // a content edit, so a file under a listed directory that no test read falls
    // through to the coverage rules instead of escalating as never-seen.
    const readTests = testsReading(map, path)
    const namesChanged =
      change.status === 'A' ||
      change.status === 'D' ||
      change.status === 'R' ||
      change.status === 'C' ||
      change.status === 'T'
    const listed = testsListing(map, path, isUnder)
    const dirTests = namesChanged ? listed : []
    const answeredByRead = readTests.length > 0 || listed.length > 0
    if (answeredByRead) {
      const tests = uniqueSorted([...readTests, ...dirTests])
      if (tests.length > 0) {
        for (const index of tests) selected.add(index)
        reasons.push({ kind: 'read', file: path, tests })
      }
    }

    // A data file read while a spec was importing can be a table of cases, so an
    // edit can add a test no map knows, in a test file that did not change. Code is
    // left to coverage, since a loader reads every module it imports.
    const atImport = map.importReads
    if (
      atImport !== undefined &&
      !CODE_EXTENSION.test(path) &&
      (atImport.reads.includes(path) ||
        (namesChanged && atImport.dirReads.some((dir) => isUnder(path, dir))))
    ) {
      forceAll('load-read', path)
      continue
    }

    // A test file with no green test is not one rule 3 can name, but an edit can
    // still add a test to it.
    if (testFilePolicy === 'file' && (map.nonGreen ?? []).some((entry) => entry.file === path)) {
      whole.add(path)
    }

    // Rule 3 — a test file whose tests the registry can name. Under the default
    // `testFilePolicy: 'all'` the whole suite runs, because the map cannot name a
    // test the change *added* to this file; `'known'` is the opt-in fast path.
    //
    // A file that *matches* a test glob but defines no tests — a helper, a
    // fixture builder, a macro — is ordinary code. Treating it as a test file
    // asked the registry for its tests, got none, and escalated to `all` even
    // when the map had per-test evidence for it (`cbd-e9l`: measured as a
    // 26-point inflation of the all-rate on the target suite). Such a file falls
    // through to rules 4-6, which answer it from the map. A brand-new test file
    // is not in `seen` and still reaches `unknown-file` below, where `all` is the
    // right answer.
    if (
      testFileChange(
        path,
        testFiles,
        testFilePolicy,
        testsDefinedIn,
        testsTouchingFile,
        definesTests,
        (file) => seen.has(file),
        forceAll,
        selected,
        reasons,
        warnings,
        (helper) => noTouches(helper),
        (tests) => {
          for (const index of tests) {
            const file = map.tests[index]?.file
            if (file !== undefined && file !== null) whole.add(file)
          }
        },
      )
    ) {
      continue
    }

    const inMap = map.files[path] !== undefined

    // Rule 8 — a deleted file: everything that used to touch it.
    // (Checked before the in-map branch, because the hunks of a deletion are
    // entirely old-side and would otherwise be matched against functions that
    // are themselves gone.)
    if (change.status === 'D') {
      if (inMap) {
        const tests = testsTouchingFile(path)
        if (loadFiles.has(path) || teardownFiles.has(path)) {
          // The module is gone: every test that loaded it can observe the
          // removal, not just the ones that executed one of its functions.
          selectLoadObservers(path, tests)
        } else if (betweenFiles.has(path) && betweenPolicy === 'all') {
          // Removing a file is at least as strong as editing its module scope.
          unmapped.push(path)
          forceAll('between', path)
        } else {
          for (const index of tests) selected.add(index)
          reasons.push({ kind: 'file', file: path, tests })
        }
      } else if (needsLadder(path, answeredByRead)) {
        noTouches(path)
      }
      continue
    }

    if (inMap) {
      // Rules 4 and 5.
      const functions = map.files[path]!
      const { hit, outsideEveryFunction } = functionsHit(change, functions)

      for (const key of hit) {
        const entry = functions[key]!
        for (const index of entry.tests) selected.add(index)
        reasons.push({ kind: 'function', file: path, fn: key, tests: [...entry.tests] })
        // A function that also ran while the module was imported may have computed
        // a value any later test in that process consumes (a cached table, a
        // registered handler), so the tests that called it again are not the only
        // ones that can observe the change. `@teardown` runs after the tests and
        // cannot feed them, so only the load bucket counts here.
        if (loadFunctions.has(`${path}\u0000${key}`)) selectLoadObservers(path, entry.tests)
      }

      // A hunk outside every function — imports, top-level constants, a class
      // field initializer — could be read by anything in the file, so the whole
      // file's tests are the honest answer. The second clause is the fallback
      // for a change with no lines at all, such as a pure mode change — not for
      // an insertion, which has its own answer and may have matched a function.
      if (
        outsideEveryFunction ||
        (change.hunks.length === 0 && (change.insertions ?? []).length === 0)
      ) {
        // Module-scope state is not confined to the file's functions. A test can
        // compare a top-level binding without ever calling a function in the
        // module, so "the tests that touched the file" is not "the tests that can
        // observe it" (`cbd-0na.2`). The map attributes a `@load`/`@teardown`
        // touch to the tests in the process that produced it; those tests shared
        // the module instance and are the honest answer. A map built before that
        // attribution existed has no answer, and falls back to rule 2's `all`.
        const compiler = config.moduleScopeUnchanged?.get(path)
        const bindingRead = config.bindingReads?.get(path)
        if (compiler !== undefined && !touchesBucketFunction(change)) {
          // The compiler proved the file's module scope identical at runtime, so
          // these hunks cannot change what any test observed at load. A hunk in a
          // function the map never recorded is here too: no recorded test ran it.
          reasons.push({ kind: 'module-scope-unchanged', file: path, typescript: compiler })
        } else if (bindingRead !== undefined && !touchesBucketFunction(change)) {
          // Only a function that reads the binding can see its new value, so only the
          // tests that ran such a function can. A reference inside a function that ran
          // at load or between tests keeps that bucket's rule.
          const readers: number[] = []
          for (const [key, entry] of Object.entries(functions)) {
            if (key.startsWith('<module>')) continue
            if (!bindingRead.lines.some((line) => line >= entry.startLine && line <= entry.endLine)) continue
            readers.push(...entry.tests)
            if (loadFunctions.has(`${path}\u0000${key}`)) selectLoadObservers(path, entry.tests)
          }
          const inBucket = (refs: ReadonlyArray<TouchRef>): boolean =>
            refs.some(
              (ref) =>
                ref[0] === path &&
                !ref[1].startsWith('<module>') &&
                bindingRead.lines.some((line) => line >= ref[2] && line <= ref[3]),
            )
          if (inBucket(map.load)) selectLoadObservers(path, [])
          if (inBucket(map.between)) {
            unmapped.push(path)
            if (betweenPolicy === 'all') forceAll('between', path)
          }
          const tests = uniqueSorted(readers)
          for (const index of tests) selected.add(index)
          reasons.push({
            kind: 'binding-read',
            file: path,
            binding: bindingRead.names.join(', '),
            typescript: bindingRead.typescript,
            tests,
          })
        } else if (loadFiles.has(path) || teardownFiles.has(path)) {
          selectLoadObservers(path, testsTouchingFile(path))
        } else if (betweenFiles.has(path) && betweenPolicy === 'all') {
          unmapped.push(path)
          forceAll('between', path)
        } else {
          const tests = testsTouchingFile(path)
          if (tests.length > 0) {
            for (const index of tests) selected.add(index)
            reasons.push({ kind: 'file', file: path, tests })
          }
        }
      }
      continue
    }

    // A file that ran only outside the test windows has no function entry, so the
    // branch above never saw it. When the compiler proved its module scope
    // unchanged, a hunk elsewhere is inside a function body that no bucket
    // recorded running, which no recorded test could observe. A hunk in a function
    // that did run at load (or between/teardown) keeps the ladder's answer. A file
    // the map has no evidence for at all is not vouched for: it stays unknown.
    const compilerVerdict = config.moduleScopeUnchanged?.get(path)
    if (
      compilerVerdict !== undefined &&
      (loadFiles.has(path) || teardownFiles.has(path) || betweenFiles.has(path)) &&
      !touchesBucketFunction(change)
    ) {
      reasons.push({ kind: 'module-scope-unchanged', file: path, typescript: compilerVerdict })
      continue
    }

    // Rules 2, 9, 7, 6 — see `noTouches`. A read answer is an answer for a file
    // the map never loaded; for one the suite did load, the load answer must
    // still run, because the read answer names only the tests that read the file
    // as data (see `selectLoadObservers`).
    if (needsLadder(path, answeredByRead)) noTouches(path)
  }

  // Always-select — tests that cannot appear in coverage, such as an oracle that
  // reads source files as text, or a repository-wide dependency-direction scan.
  // They are added after the per-file rules so a `when` glob can claim a change
  // that `include` would otherwise ignore. An entry the map cannot resolve is not
  // dropped: the list exists to prevent under-selection, so a stale entry runs
  // everything and says why (`cbd-0na.4`).
  // A no-`when` entry fires on any in-scope change, not on "no change at all":
  // a clean tree must stay a zero-test selection.
  const inScope = changes.some((change) => include(change.path))

  // A file whose recording was cut short may hold tests the map never saw: run
  // all of it, whatever the change.
  if (inScope) {
    for (const file of map.unfinished ?? []) {
      const tests = map.tests.flatMap((test, index) => (test.file === file ? [index] : []))
      for (const index of tests) selected.add(index)
      whole.add(file)
      reasons.push({ kind: 'unfinished', file, tests })
    }
  }

  // Tests that declared an invisible dependency (`recordOpaque`) are selected by
  // any in-scope change. The marker is the only honest answer when a test spawns
  // a tool or drives a service: there is no path to match, and guessing from
  // coverage is exactly the failure the API exists to avoid.
  if (inScope) {
    for (const [reason, tests] of Object.entries(map.opaque ?? {})) {
      const indices = uniqueSorted(tests ?? [])
      if (indices.length === 0) continue
      for (const index of indices) selected.add(index)
      reasons.push({ kind: 'opaque', reason, tests: indices })
    }
  }

  for (const entry of config.alwaysSelect ?? []) {
    const triggered =
      entry.when === undefined
        ? inScope
        : changes.some((change) => matchesAnyGlob(change.path, entry.when!) !== null)
    if (!triggered) continue

    const indices: number[] = []
    const unknown: string[] = []
    for (const locator of entry.tests) {
      const matches: number[] = []
      map.tests.forEach((test, index) => {
        if (test.file !== locator.file) return
        if (locator.title !== undefined && test.title !== locator.title) return
        matches.push(index)
      })
      if (matches.length === 0) {
        unknown.push(locator.title === undefined ? locator.file : `${locator.file} > ${locator.title}`)
      } else {
        indices.push(...matches)
      }
    }

    if (unknown.length > 0) {
      warnings.push({
        code: 'unknown-always-select',
        message: `alwaysSelect names ${unknown.join(', ')}, which the map does not know; running every test`,
      })
      forceAll('always-unknown')
      continue
    }
    const tests = uniqueSorted(indices)
    for (const index of tests) selected.add(index)
    reasons.push({ kind: 'always', tests })
  }

  // Rule 12 — declared environment: `recordEnv` names the variables a test reads,
  // and the map keeps a hash of the value the recording saw. A value that has moved
  // since selects that test even though no file changed and coverage cannot see the
  // dependency. A variable the map has no hash for is left alone: an older map
  // cannot say what it used to be, and guessing would select on every run.
  if (!forced) {
    const environment = config.env ?? process.env
    for (const [index, test] of map.tests.entries()) {
      const recorded = test.env
      if (recorded === undefined || selected.has(index)) continue
      // Per test: another test's recorded value says nothing about this one. A test
      // seen under several values (one id from several shards) keeps all of them and
      // is selected only when the current value is none of them.
      const changed = Object.entries(recorded)
        .filter(
          ([key, hashes]) =>
            hashes.length > 0 && !hashes.includes(hashEnvValue(environment[key])),
        )
        .map(([key]) => key)
        .sort()
      if (changed.length === 0) continue
      selected.add(index)
      reasons.push({ kind: 'env-changed', keys: changed, tests: [index] })
    }
  }

  // Rule 11 — declared shared state: a test that depends on module state another
  // test mutates must not run without it, or a subset becomes a different run.
  // Coverage cannot see the dependency, so the list is declared; any test that
  // touched a listed file is pulled in when one selected test did.
  if (config.sharedState !== undefined && config.sharedState.length > 0 && !forced) {
    // A test pulled in through one file can touch another, so repeat until a pass
    // adds nothing; the result must not depend on the order of `map.files`.
    // Every rule that adds tests has run above, so they all feed this closure.
    for (let grew = true; grew; ) {
      grew = false
      // A file that ran only at import has no function entry, so it is also read
      // from the load bucket; its observers touched it. A map with no per-shard
      // attribution cannot say which, so that means every test.
      const candidates = new Set([...Object.keys(map.files), ...loadFiles])
      for (const file of candidates) {
        if (matchesAnyGlob(file, config.sharedState!) === null) continue
        const touched = new Set<number>()
        for (const entry of Object.values(map.files[file] ?? {})) {
          for (const index of entry.tests) touched.add(index)
        }
        if (loadFiles.has(file)) {
          for (const index of loadObservers(file) ?? map.tests.keys()) touched.add(index)
        }
        if (![...touched].some((index) => selected.has(index))) continue
        const added = uniqueSorted([...touched].filter((index) => !selected.has(index)))
        if (added.length === 0) continue
        for (const index of touched) selected.add(index)
        reasons.push({ kind: 'shared-state', file, tests: added })
        grew = true
      }
    }
  }

  // Rule 10 — a map that is dirty or far behind cannot be trusted to be complete.
  const info: MapInfo = {
    commit: mapInfo?.commit ?? map.commit,
    distance: mapInfo?.distance ?? 0,
    // The map records whether its own build ran on a dirty tree; a caller that
    // passes only the changes must not be told it was clean.
    dirty: mapInfo?.dirty ?? map.dirty === true,
    builtAt: mapInfo?.builtAt ?? map.builtAt,
    ...(mapInfo?.fullDistance === undefined ? {} : { fullDistance: mapInfo.fullDistance }),
  }
  if (info.dirty) {
    warnings.push({ code: 'dirty-map', message: 'the map was built from a dirty tree' })
  }
  if (config.maxAgeCommits !== undefined && info.distance > config.maxAgeCommits) {
    warnings.push({
      code: 'old-map',
      message: `the map is ${info.distance} commits behind, older than maxAgeCommits (${config.maxAgeCommits})`,
    })
  }
  const allowed = new Set<string>(config.allow ?? [])
  if (config.strict === true && warnings.some((warning) => !allowed.has(warning.code))) {
    forceAll('stale-map')
  }
  // Limits on a chain of partial maps. Unlike staleness they force without
  // `strict`: the full run that answers `all` is what renews the chain. A chain
  // that predates the facts is past any limit.
  const expired: string[] = []
  if (config.maxUpdates !== undefined && map.carried !== undefined) {
    const { depth } = map.carried
    if (depth === undefined || depth >= config.maxUpdates) {
      expired.push(
        `the map is ${depth === undefined ? 'an unknown number of' : String(depth)} partial ` +
          `updates from a full build (maxUpdates ${String(config.maxUpdates)})`,
      )
    }
  }
  if (config.maxFullAgeCommits !== undefined) {
    const age = mapInfo?.fullDistance ?? (map.carried === undefined ? info.distance : undefined)
    if (age === undefined || age > config.maxFullAgeCommits) {
      expired.push(
        `the last full build is ${age === undefined ? 'an unknown number of' : String(age)} ` +
          `commits old (maxFullAgeCommits ${String(config.maxFullAgeCommits)})`,
      )
    }
  }
  if (expired.length > 0) {
    warnings.push(...expired.map((message) => ({ code: 'chain-expired' as const, message })))
    forceAll('chain-expired')
  }

  // Last, so it adds only tests nothing else chose.
  if (inScope && !forced && config.refresh !== undefined) {
    const oldest = map.tests
      .flatMap((test, index) =>
        test.recordedAt === undefined || selected.has(index)
          ? []
          : [{ index, at: test.recordedAt }],
      )
      .sort((a, b) => a.at.localeCompare(b.at) || a.index - b.index)
      .slice(0, config.refresh)
      .map((entry) => entry.index)
      .sort((a, b) => a - b)
    if (oldest.length > 0) {
      for (const index of oldest) selected.add(index)
      reasons.push({ kind: 'refresh', tests: oldest })
    }
  }

  // A runner is narrowed by test names. Whole files alone give it none, and an empty
  // filter reads as "run nothing" to some callers.
  if (!forced && whole.size > 0 && selected.size === 0) forceAll('nothing-to-name')

  return {
    mode: forced ? 'all' : 'subset',
    reasons,
    tests: forced ? [] : orderTests(selected, reasons, config.order),
    ...(forced || map.nonGreen === undefined ? {} : { owed: map.nonGreen }),
    ...(forced || whole.size === 0 ? {} : { files: [...whole].sort() }),
    unmapped: [...new Set(unmapped)].sort(),
    untested: [...new Set(untested)].sort(),
    ignored: [...new Set(ignored)].sort(),
    warnings: warnings.map((warning) => warning.message),
    ...(warnings.length === 0 ? {} : { warningDetails: warnings }),
    map: info,
  }
}

export interface Miss {
  test: string
  file: string
  key: string
  /** The repeated-title discriminator, when the missed test has one. */
  ordinal?: number
}

/**
 * One test in the ground truth, identified the way the map identifies it.
 *
 * `id` is preferred when the caller has one (the map's canonical `<file>::<title>`).
 * Otherwise the tuple the map uses — file, title and ordinal — names exactly one
 * entry, which a bare title cannot do when a suite defines it twice.
 */
export interface GroundTruthTest {
  id?: string
  file: string | null
  title: string
  /** Absent for the first occurrence, as in `TestEntry`. */
  ordinal?: number
  touches: TouchRef[]
}

/**
 * A real recording of the same commit range, as either identity-aware entries or,
 * for callers that only have titles, a title → touches map.
 */
export type GroundTruth = Map<string, TouchRef[]> | readonly GroundTruthTest[]

export interface Verification {
  /** Tests that touched changed code and would not have been selected. */
  misses: Miss[]
  /** How many test/function pairs were checked. */
  checked: number
  /** True when the answer was `all`, so nothing could have been missed. */
  ranEverything: boolean
  /**
   * What the oracle wants the caller to know but does not fail.
   *
   * Today: a title-keyed truth matched more than one test. The check is then an
   * over-report — every matching entry must be selected — which is the safe
   * direction for an oracle, but the caller should migrate to `GroundTruthTest[]`
   * to name the one it means.
   */
  warnings?: string[]
}

const tupleKey = (file: string | null, title: string, ordinal: number): string =>
  `${file ?? ''}\u0000${title}\u0000${String(ordinal)}`

const pushIndex = (map: Map<string, number[]>, key: string, index: number): void => {
  const list = map.get(key)
  if (list === undefined) map.set(key, [index])
  else list.push(index)
}

/**
 * Checks a selection against what actually happened.
 *
 * `groundTruth` is from a real recording of the same commit range. Any test that
 * touched a changed range but is absent from the selection is a miss — the one
 * outcome that silently makes the suite lie. This is the number the project stands
 * or falls on.
 *
 * **Identity-aware truth is exact.** An entry naming an `id`, or a
 * `(file, title, ordinal)`, matches exactly the map entry it describes, so a miss on
 * the second of two same-titled tests is reported as its own miss.
 *
 * **Title-keyed truth answers in the safe direction.** A bare title cannot say which
 * duplicate it means, so *every* map entry with that title must be selected; a
 * missing one is a miss. That over-reports rather than masking, and a warning names
 * the titles so the caller can move to `GroundTruthTest[]`.
 */
export function verify(
  selection: Selection,
  map: CoverageMap,
  changes: Change[],
  groundTruth: GroundTruth,
): Verification {
  const warnings: string[] = []
  const titleKeyed = groundTruth instanceof Map

  // Title-keyed truth matches by title; identity-aware truth by id, falling back to
  // the tuple. Built before the early return so ambiguous titles are reported even
  // when the answer was `all`.
  const indexOfTitle = new Map<string, number[]>()
  const indexOfId = new Map<string, number[]>()
  const indexOfTuple = new Map<string, number[]>()
  map.tests.forEach((test, index) => {
    pushIndex(indexOfTitle, test.title, index)
    pushIndex(indexOfId, test.id ?? testId(test.file, test.title), index)
    pushIndex(indexOfTuple, tupleKey(test.file, test.title, test.ordinal ?? 0), index)
  })
  if (titleKeyed) {
    const ambiguous = [...indexOfTitle]
      .filter(([, indices]) => indices.length > 1)
      .map(([title]) => title)
      .sort()
    if (ambiguous.length > 0) {
      warnings.push(
        `ground truth is keyed by title and the map has duplicate titles (${ambiguous.join(', ')}); ` +
          'every matching test is required, so this check may over-report. Pass identities instead.',
      )
    }
  }

  if (selection.mode === 'all') {
    return {
      misses: [],
      checked: 0,
      ranEverything: true,
      ...(warnings.length === 0 ? {} : { warnings }),
    }
  }

  const changedWithHunks = new Map<string, { ranges: LineRange[]; points: number[] }>()
  for (const change of changes) {
    // The ground truth is from the run at the NEW commit, so the oracle reads the
    // new side (the selector's `hunks` are deliberately the old side).
    const ranges = change.newHunks ?? change.hunks
    const points = change.newInsertions ?? change.insertions ?? []
    if (ranges.length === 0 && points.length === 0) continue
    changedWithHunks.set(change.path, { ranges, points })
  }

  const entries: GroundTruthTest[] = titleKeyed
    ? [...(groundTruth as Map<string, TouchRef[]>)].map(([title, touches]) => ({
        title,
        file: null,
        touches,
      }))
    : [...(groundTruth as readonly GroundTruthTest[])]

  const misses: Miss[] = []
  const seenMiss = new Set<string>()
  let checked = 0

  for (const entry of entries) {
    let matched = titleKeyed
      ? indexOfTitle.get(entry.title)
      : entry.id !== undefined
        ? indexOfId.get(entry.id)
        : indexOfTuple.get(tupleKey(entry.file, entry.title, entry.ordinal ?? 0))
    // `TestEntry.id` is `file::title`, so duplicates share it. An entry that also
    // names its ordinal is saying which of them it means; narrow to that one.
    if (!titleKeyed && entry.id !== undefined && entry.ordinal !== undefined) {
      matched = matched?.filter(
        (index) => (map.tests[index]?.ordinal ?? 0) === entry.ordinal,
      )
    }
    // An unknown test cannot be named by the selection, so it counts as missed
    // rather than being skipped — that is what "unmapped" costs.
    const targets = matched ?? []

    for (const [file, key, startLine, endLine] of entry.touches) {
      const change = changedWithHunks.get(file)
      if (change === undefined) continue
      const range = { start: startLine, end: endLine }
      const hit =
        change.ranges.some((hunk) => intersects(hunk, range)) ||
        // A new-side insertion point names content after that line; the boundary
        // belongs to the range it touches.
        change.points.some((point) => point >= startLine - 1 && point <= endLine)
      if (!hit) continue
      checked += 1

      const missed = targets.length === 0 ? [undefined] : targets
      for (const index of missed) {
        if (index !== undefined && selection.tests.includes(index)) continue
        const ordinal = index === undefined ? entry.ordinal : map.tests[index]?.ordinal
        const id = `${entry.title}\u0000${file}\u0000${key}\u0000${String(index ?? 'unknown')}`
        if (seenMiss.has(id)) continue
        seenMiss.add(id)
        misses.push({
          test: entry.title,
          file,
          key,
          ...(ordinal === undefined ? {} : { ordinal }),
        })
      }
    }
  }

  return {
    misses,
    checked,
    ranEverything: false,
    // A caller whose changes are in another coordinate space (repo-relative, or the
    // old side) matches nothing, and the empty misses would read as a clean pass. Say
    // that nothing was checked rather than let the silence be the verdict.
    ...(checked === 0 && changedWithHunks.size > 0 && entries.length > 0
      ? {
          warnings: [
            ...warnings,
            'no recorded touch matched the changed ranges: the changes must name the ' +
              "map's coordinate space (absolute paths under the map root, new side)",
          ],
        }
      : warnings.length === 0
        ? {}
        : { warnings }),
  }
}
