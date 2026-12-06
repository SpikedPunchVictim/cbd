/**
 * Merging shards into the on-disk coverage map, and reading it back.
 *
 * The map is the thing that outlives a test run. It is keyed by commit because
 * `cbd select` diffs from the map's commit, not from the branch base — so a
 * stale map is not merely old data, it is a wider diff, and the measured effect
 * of that is severe: the share of changes that can be answered at all falls from
 * ~66% at a one-commit window to ~2.4% at ten.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { realpath } from './paths.js'
import nodePath, { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { testId } from './contract.js'
import type { HunkEdit } from './changes.js'
import { projectPath } from './projection.js'
import { FileCache } from './line-index.js'
import { resolveShard, type ResolvedShard, type ResolvedTest } from './resolve.js'
import type { ScanOptions } from './normalize.js'
import type { ShardInput, TouchRef } from './shard.js'

/**
 * 2 added `readGroups`. A reader that predates it would treat a group's files as
 * unread and under-select, so the version is bumped and an older CBD refuses the
 * map instead.
 *
 * 3 is 1.0.0. Earlier recordings lack evidence selection relies on, data read
 * while test files load among it, so reading one would silently skip those rules.
 */
export const MAP_VERSION = 3
const OLDEST_READABLE_VERSION = 3

/** A map file from before the oldest readable version, told from its first bytes. */
export function isOutdatedMap(path: string): boolean {
  const head = Buffer.alloc(32)
  let handle: number
  try {
    handle = openSync(path, 'r')
  } catch {
    return false
  }
  try {
    readSync(handle, head)
  } finally {
    closeSync(handle)
  }
  const version = /^\{"version":(\d+)/.exec(head.toString('utf8'))
  return version !== null && Number(version[1]) < OLDEST_READABLE_VERSION
}

export interface FunctionEntry {
  startLine: number
  endLine: number
  /** Indices into `CoverageMap.tests`. */
  tests: number[]
}

export interface NonGreenTest {
  file: string | null
  title: string
  ordinal?: number
  carried?: true
}

export interface TestEntry {
  /**
   * Canonical, runner-neutral id: `<file>::<title>`.
   *
   * Optional only for maps written before the id existed; `buildMap` always
   * writes it, and readers derive it from `(file, title)` when it is absent.
   */
  id?: string
  title: string
  file: string | null
  /**
   * When the recording this test's evidence comes from was built. Absent when that
   * is this map's own build; set on a test carried from an earlier one.
   */
  recordedAt?: string
  /**
   * Disambiguates a repeated `(file, title)` within one map.
   *
   * Absent for the first occurrence, then 1, 2, … for later ones in recording
   * order. Selection still filters by title — duplicates run together, safely
   * over-selecting — but their coverage and failures no longer merge.
   */
  ordinal?: number
  /**
   * The title path, when the adapter supplied one. The id is `file::title`, so a
   * path does not change identity; it makes `explain` readable.
   */
  titlePath?: string[]
  /** Definition site, when the runner exposed it. Not part of the id. */
  line?: number
  column?: number
  /** The last recorded outcome and duration, for the subset's cost estimate. */
  status?: 'passed' | 'failed' | 'skipped'
  durationMs?: number
  /**
   * Environment variables the test declared with `recordEnv`, by name, each with
   * the hashes the recording saw.
   *
   * Per test, never pooled across tests: another test's value says nothing about
   * this one. More than one hash means the same test id was recorded under
   * different values (shards of a CI matrix); selection keeps all of them. Only a
   * hash is stored, never the value. It is unsalted and truncated, so a
   * low-entropy value (`1`, `true`, a region name) can be recovered by guessing.
   */
  env?: Record<string, string[]>
}

export interface ReadGroup {
  /** Indices into `CoverageMap.tests`, ascending. */
  tests: number[]
  reads: string[]
  dirReads: string[]
}

export interface ImportReads {
  reads: string[]
  dirReads: string[]
}

export interface Carried {
  base: string
  tests: number
  /**
   * Partial updates since every test last ran in one build; 0 when this one ran
   * them all. Absent, with the two below, on a chain that began before they were
   * recorded.
   */
  depth?: number
  /** Commit and build time of the last build that ran every test. */
  fullBase?: string
  fullBuiltAt?: string
}

export interface CoverageMap {
  version: number
  commit: string
  builtAt: string
  tests: TestEntry[]
  /** file -> key -> entry. */
  files: Record<string, Record<string, FunctionEntry>>
  /**
   * Files read by tests, and the tests that read them.
   *
   * A text oracle executes no code in the file it reads, so the function index
   * cannot connect them. Optional: maps written before read tracking have no
   * field, and selection behaves exactly as it did.
   */
  reads?: Record<string, number[]>
  /**
   * Directories listed by tests; an added, deleted, renamed, copied or retyped
   * entry under one selects the lister. A content edit of an entry that is
   * already listed does not — that is a `reads` edge.
   */
  dirReads?: Record<string, number[]>
  /**
   * Reads shared by a set of tests, stored once.
   *
   * An import-phase read that the adapter could not pin to a spec (a one-process
   * suite) belongs to every test in the shard. Writing it into `reads` listed every
   * test under every such file, which grew with files x tests. A group is the same
   * statement in one place: each test in `tests` read each file in `reads` and listed
   * each directory in `dirReads`. It adds to `reads`/`dirReads` and never replaces
   * them; use `testsReading` / `testsListing` instead of indexing those directly.
   */
  readGroups?: ReadGroup[]
  /** Files read, and directories listed, while a spec file was importing. */
  importReads?: ImportReads
  /**
   * Tests owed a run, by identity alone. Every subset selection names them until a
   * recording shows them passing.
   *
   * Without `carried`: the test failed in this build's run. Its window is not
   * trustworthy, so it is never in `tests` and has no touches. With `carried`: an
   * incremental build brought it forward without an outcome — an earlier failure, or
   * a test the change selected that did not run (its entry in `tests`, if any, is
   * stale). Nothing was observed at this commit, so `cbd flaky` ignores it.
   */
  nonGreen?: NonGreenTest[]
  /**
   * Tests that declared an invisible dependency, by the reason they gave.
   *
   * `recordOpaque` is the honest fallback for a test that spawns a tool or drives
   * a service: there is no path to name, so any in-scope change selects it.
   */
  opaque?: Record<string, number[]>
  /**
   * Files whose evidence an incremental build could not carry.
   *
   * A map written by carrying untouched tests forward from an earlier commit is
   * complete only for the files nothing changed. For every other file, the tests
   * that used to reach it were not re-recorded and their old line ranges may have
   * moved, so a change to it must run everything. An entry may be a directory (a
   * dropped directory listing), and then anything under it is partial.
   */
  partial?: string[]
  /**
   * Shards whose recording was incomplete, one reason each.
   *
   * A window that could not be taken substituted an empty capture, and an empty
   * window could have covered any file. Nothing path-level can express that, so the
   * map says it at this level and `select` runs everything for an in-scope change.
   * Optional: a map written before this field existed behaves exactly as it did.
   */
  unhealthy?: string[]
  /** Present on a map assembled by `carryMap`: what it was carried from. */
  carried?: Carried
  /** Executed before the first test. Reaching it means the module was imported. */
  load: TouchRef[]
  /** Executed outside any window. Unattributable, so it reaches every test. */
  between: TouchRef[]
  /** Post-run activity — global teardown, late timers. */
  teardown: TouchRef[]
  /**
   * Every file the map has any evidence for, including ones no test reaches.
   *
   * `files` only holds functions a test touched, so a changed file that was
   * loaded but never exercised would otherwise be indistinguishable from a file
   * the map has never seen — and §8.3 gives those two cases opposite answers
   * (`untested`, nothing selected, versus `unknown-file`, everything selected).
   */
  seen: string[]
  /**
   * Names of the shards merged in, for provenance. `shardTests` starts in this
   * order; an incremental build appends the lists it carries.
   */
  shards: string[]
  /**
   * Per shard, the tests that can observe its module-scope state.
   *
   * A module-scope binding can be read by a test that never calls a function in
   * the file, so the function index alone under-selects a top-level change
   * (`cbd-0na.2`). The shard is the process: every test recorded in the same
   * shard as the `@load`/`@teardown` touch shared that instance of the module.
   * For a service shard only the tests that actually touched it are observers,
   * because the adapters open a window for every test on every recorder.
   *
   * Stored per shard rather than per file: a file→tests record would repeat the
   * whole test list once per loaded module, which is most of the map for a large
   * suite. `loadShards` is the other half of the relation.
   *
   * Optional: maps written before this field have no attribution, and `select`
   * falls back to `mode: all` for those files, which is the pre-existing safe
   * answer.
   */
  shardTests?: number[][]
  /**
   * Per file, the indices into `shards`/`shardTests` whose `@load`/`@teardown`
   * touched it. A changed file's observers are the union of those shards' tests.
   */
  loadShards?: Record<string, number[]>
  /**
   * Whether the tree the shards were recorded from had uncommitted changes.
   *
   * Optional because maps written before this field existed do not carry it; a
   * missing value means "not known to be dirty", which is the pre-existing
   * behaviour. `select` warns when it is true.
   */
  dirty?: boolean
  /**
   * With `dirty`, the absolute paths that differed from the commit when the shards
   * were recorded. An incremental build uses it to tell which carried evidence
   * describes bytes the current tree may no longer have. Optional: older maps do not
   * carry it, and readers that do not know it ignore it.
   */
  dirtyFiles?: string[]
  /**
   * The dirty files the tests ran, loaded, read or listed. The map describes bytes
   * its commit does not hold, so it cannot narrow: a selection answers all.
   */
  dirtyEvidence?: string[]
  /**
   * Test files whose recording was cut short (`build --partial`): the map may lack
   * some of their tests, so they run whole until a complete recording.
   */
  unfinished?: string[]
}


export interface LinkVariance {
  /** Tests recorded more than once. With none, nothing was compared. */
  compared: number
  /** A function a test reached in `seen` of its `of` recordings. */
  links: Array<{
    test: { file: string | null; title: string }
    file: string
    function: string
    seen: number
    of: number
  }>
}
export interface MapBuildOptions {
  commit: string
  builtAt?: string
  /** See `CoverageMap.dirty`. */
  dirty?: boolean
  /** See `CoverageMap.dirtyFiles`. */
  dirtyFiles?: string[]
  /**
   * How to read the shards' byte ranges: projection and relocation rules, and the
   * include/exclude filters. A v2 shard carries no paths, so the build is where
   * these rules apply (ADR-0002). Defaults to none, which resolves a script by its
   * own file and keeps every file it resolves to.
   */
  scan?: ScanOptions
  /**
   * Whether a path a test read or listed belongs in the map.
   *
   * The default keeps every path except those under a `node_modules` directory,
   * which no project change can reach. `createCbd` narrows further to paths under
   * the project root and inside `include`, the same scope selection uses: a change
   * outside it would not select the test anyway, and a shard can record a lot of
   * incidental reads. Applied at build time, like the other path rules, so a
   * direct `buildMap` caller can supply its own project scope. Paths under
   * `node_modules` are always dropped, whatever the callback says.
   */
  keepRead?: (path: string) => boolean
  /**
   * Whether a directory a test listed belongs in the map.
   *
   * Kept apart from `keepRead` because a directory never matches a file glob
   * such as `src/**`; selection's `isUnder` check is what makes a change under a
   * listed directory reach the lister. The default keeps every directory outside
   * `node_modules`, matching `resolve.ts`.
   */
  keepDir?: (path: string) => boolean
  /** Told which links were not in every recording of their test. Costs memory, so only on request. */
  onVariance?: (report: LinkVariance) => void
  /**
   * Whether to include tests that did not pass. Default false: a test that
   * aborted early executed *less* than it should have, so its touches
   * under-select — silently. Such a window must not reach the map.
   */
  includeNonGreen?: boolean
  /** See `ResolveOptions.mayBeGone`. */
  mayBeGone?: (path: string) => boolean
}

/**
 * Whether a path is under a `node_modules` directory.
 *
 * A segment match, not a substring: a project may legitimately contain a file or
 * directory whose name merely contains `node_modules`.
 */
function underNodeModules(file: string): boolean {
  return file.split(sep).includes('node_modules')
}

/**
 * The source file a build output's sibling source map names, if there is one.
 *
 * A `tsc` test reads `dist/x.d.ts`; the dependency a selection can see is
 * `src/x.ts`. Declaration maps and source maps carry that link, and the read
 * tracker sees the build path because that is what the test opened.
 */
function sourceMapSource(file: string): string | undefined {
  const mapPath = `${file}.map`
  if (!existsSync(mapPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(mapPath, 'utf8')) as {
      sources?: unknown
      sourceRoot?: unknown
    }
    const sources = parsed.sources
    if (!Array.isArray(sources) || sources.length === 0) return undefined
    const first = sources[0]
    if (typeof first !== 'string' || first === '') return undefined
    const root = typeof parsed.sourceRoot === 'string' ? parsed.sourceRoot : ''
    return resolve(dirname(mapPath), root, first)
  } catch {
    return undefined
  }
}

const refId = (ref: TouchRef): string => `${ref[0]}\u0000${ref[1]}`

function mergeRefs(target: Map<string, TouchRef>, refs: TouchRef[]): void {
  for (const ref of refs) {
    const id = refId(ref)
    const existing = target.get(id)
    if (existing === undefined) {
      // Copy, so a caller's array is never mutated through the map.
      target.set(id, [ref[0], ref[1], ref[2], ref[3]])
      continue
    }
    existing[2] = Math.min(existing[2], ref[2])
    existing[3] = Math.max(existing[3], ref[3])
  }
}

/**
 * Renumber every function key across the whole build.
 *
 * A key's ordinal is assigned per script from the functions that one process
 * executed, so it is not an identity beyond that process: shard A's `<anonymous>@0`
 * (an arrow on line 96) and shard B's `<anonymous>@0` (a different arrow on line
 * 178) are the same key for different functions, and merging by key would union
 * them into one 96-178 function. A function is `(file, name, startLine, endLine)`.
 * Collect the distinct ones per file across every ref of every shard, order them by
 * position (an enclosing function before a nested one), and number them per name,
 * so the same function gets the same key whichever shard saw it. Two functions with
 * an identical identity share a key, which loses nothing a selection can observe.
 */
function renumberShards(shards: ResolvedShard[]): ResolvedShard[] {
  type Fn = { name: string; start: number; end: number }
  const nameOf = (key: string): string => key.slice(0, key.lastIndexOf('@'))
  const identity = (ref: TouchRef): string =>
    `${ref[0]}\u0000${nameOf(ref[1])}\u0000${String(ref[2])}\u0000${String(ref[3])}`

  const byFile = new Map<string, Map<string, Fn>>()
  // A group-granularity shard hands every test of the group the same touch array,
  // so each distinct array is visited and rewritten once, not once per test.
  const visited = new WeakSet<TouchRef[]>()
  const visit = (refs: TouchRef[]): void => {
    if (visited.has(refs)) return
    visited.add(refs)
    for (const ref of refs) {
      let fns = byFile.get(ref[0])
      if (fns === undefined) {
        fns = new Map()
        byFile.set(ref[0], fns)
      }
      fns.set(identity(ref), { name: nameOf(ref[1]), start: ref[2], end: ref[3] })
    }
  }
  const eachRefList = (shard: ResolvedShard): TouchRef[][] => [
    ...shard.tests.map((test) => test.touches),
    shard.load,
    shard.between,
    shard.teardown,
  ]
  for (const shard of shards) for (const refs of eachRefList(shard)) visit(refs)

  const keys = new Map<string, string>()
  for (const fns of byFile.values()) {
    const ordered = [...fns.entries()].sort(
      ([, a], [, b]) =>
        a.start - b.start ||
        b.end - a.end ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    )
    const next = new Map<string, number>()
    for (const [id, fn] of ordered) {
      const ordinal = next.get(fn.name) ?? 0
      next.set(fn.name, ordinal + 1)
      keys.set(id, `${fn.name}@${String(ordinal)}`)
    }
  }

  const rewritten = new WeakMap<TouchRef[], TouchRef[]>()
  const rewrite = (refs: TouchRef[]): TouchRef[] => {
    let out = rewritten.get(refs)
    if (out === undefined) {
      out = refs.map((ref) => [ref[0], keys.get(identity(ref))!, ref[2], ref[3]])
      rewritten.set(refs, out)
    }
    return out
  }
  return shards.map((shard) => ({
    ...shard,
    tests: shard.tests.map((test) => ({ ...test, touches: rewrite(test.touches) })),
    load: rewrite(shard.load),
    between: rewrite(shard.between),
    teardown: rewrite(shard.teardown),
  }))
}

/**
 * The merge half of a build: resolved shards -> the on-disk map.
 *
 * Separate from resolution so the merge can be tested without a tree of generated
 * files, and so all file I/O stays in one place. `buildMap` is the two together.
 */
export function mergeShards(rawShards: ResolvedShard[], options: MapBuildOptions): CoverageMap {
  const shards = renumberShards(rawShards)
  const tests: TestEntry[] = []
  const testIndex = new Map<string, number>()
  const files = new Map<string, Map<string, FunctionEntry>>()
  const load = new Map<string, TouchRef>()
  const between = new Map<string, TouchRef>()
  const teardown = new Map<string, TouchRef>()
  const loadShards = new Map<string, Set<number>>()
  const shardObserverKeys: Array<Set<string> | null> = []
  const shardObserverIndices: Array<Set<number> | null> = []
  const reads = new Map<string, Set<number>>()
  const dirReads = new Map<string, Set<number>>()
  const readGroups: ReadGroup[] = []
  const importReads = new Set<string>()
  const importDirs = new Set<string>()
  const opaque = new Map<string, Set<number>>()
  const failedTests = new Map<string, { file: string | null; title: string; ordinal?: number }>()
  const included: string[] = []
  const partial = new Set<string>()
  const unhealthy: string[] = []

  const keepRead = (path: string): boolean =>
    !underNodeModules(path) && (options.keepRead?.(path) ?? true)
  const keepDir = (path: string): boolean =>
    !underNodeModules(path) && (options.keepDir?.(path) ?? true)

  const readCandidates = new Map<string, string[]>()
  /**
   * The paths a read or listing should be recorded under.
   *
   * The path the test opened, plus the source its sibling map names and the path a
   * projection rule maps it to. `keepRead` then decides which belong in this map's
   * scope: a `dist` read is usually outside `include` while its `src` is inside it.
   */
  const readPaths = (path: string): string[] => {
    if (underNodeModules(path)) return []
    const cached = readCandidates.get(path)
    if (cached !== undefined) return cached
    const candidates = new Set<string>([path])
    const projection = options.scan?.projection
    if (projection !== undefined) {
      const projected = projectPath(path, projection)
      if (projected !== null) candidates.add(projected)
    }
    const source = sourceMapSource(path)
    if (source !== undefined) candidates.add(source)
    const kept = [...candidates].filter(keepRead)
    readCandidates.set(path, kept)
    return kept
  }

  /**
   * Where a listed directory belongs.
   *
   * A directory never matches a file glob, so `keepDir` (not `keepRead`'s
   * include) decides scope. A projection rule still names the source directory a
   * deployed listing corresponds to; the projected path is the one to keep.
   */
  const dirPaths = (dir: string): string[] => {
    if (underNodeModules(dir)) return []
    const projection = options.scan?.projection
    const projected = projection === undefined ? null : projectPath(dir, projection)
    const candidate = projected ?? dir
    return keepDir(candidate) ? [candidate] : []
  }

  const indexOfTest = (test: ResolvedTest): number => {
    const key = `${test.title}\u0000${test.file ?? ''}\u0000${String(test.ordinal ?? 0)}`
    const existing = testIndex.get(key)
    if (existing !== undefined) {
      // The same test can be recorded twice — the runner's window and a service's
      // — and the service's duration is a duplicate of the same span. Keep the
      // longer observation rather than summing two views of one test.
      const entry = tests[existing]!
      if ((test.durationMs ?? 0) > (entry.durationMs ?? 0)) entry.durationMs = test.durationMs
      return existing
    }
    const index = tests.length
    tests.push({
      id: testId(test.file, test.title),
      title: test.title,
      file: test.file,
      ...(test.ordinal === undefined ? {} : { ordinal: test.ordinal }),
      ...(test.titlePath === undefined ? {} : { titlePath: test.titlePath }),
      ...(test.line === undefined ? {} : { line: test.line }),
      ...(test.column === undefined ? {} : { column: test.column }),
      status: test.status,
      durationMs: test.durationMs,
    })
    testIndex.set(key, index)
    return index
  }

  // Per test and kind of recorder: how often it was recorded, and how often each link was.
  const recordings =
    options.onVariance === undefined
      ? undefined
      : new Map<string, { index: number; of: number; links: Map<string, [TouchRef, number]> }>()
  const observe = (attributed: boolean, index: number, touches: ResolvedTest['touches']): void => {
    if (recordings === undefined) return
    const id = `${String(attributed)} ${String(index)}`
    const at = recordings.get(id) ?? { index, of: 0, links: new Map<string, [TouchRef, number]>() }
    recordings.set(id, at)
    at.of += 1
    for (const [link, ref] of new Map(touches.map((ref) => [`${ref[0]}\u0000${ref[1]}`, ref]))) {
      at.links.set(link, [ref, (at.links.get(link)?.[1] ?? 0) + 1])
    }
  }

  const attributedTests: ResolvedTest[] = []
  // The tests already listed on each function, so adding one is not a scan of them.
  const listed = new Map<FunctionEntry, Set<number>>()
  const addTouches = (index: number, touches: ResolvedTest['touches']): void => {
    for (const ref of touches) {
      let byKey = files.get(ref[0])
      if (byKey === undefined) {
        byKey = new Map()
        files.set(ref[0], byKey)
      }
      const existing = byKey.get(ref[1])
      if (existing === undefined) {
        const entry = { startLine: ref[2], endLine: ref[3], tests: [index] }
        byKey.set(ref[1], entry)
        listed.set(entry, new Set([index]))
        continue
      }
      existing.startLine = Math.min(existing.startLine, ref[2])
      existing.endLine = Math.max(existing.endLine, ref[3])
      const members = listed.get(existing)!
      if (!members.has(index)) {
        members.add(index)
        existing.tests.push(index)
      }
    }
  }

  for (const resolved of shards) {
    const shardIndex = included.length
    included.push(resolved.name)
    // A file whose transformed text the recording could not produce is partial:
    // its offsets cannot be verified against the bytes on disk, so a change to it
    // must run everything.
    for (const file of resolved.partialFiles ?? []) partial.add(file)
    // An empty window could have covered any file, so the loss is a property of the
    // shard and cannot be expressed as a path-level partial.
    if ((resolved.failedTakes ?? 0) > 0) {
      unhealthy.push(
        `${resolved.name}: ${String(resolved.failedTakes)} window(s) could not be taken; ` +
          'its coverage is incomplete',
      )
    }
    mergeRefs(load, resolved.load)
    mergeRefs(between, resolved.between)
    mergeRefs(teardown, resolved.teardown)

    const allTests: number[] = []
    const touchedTests = new Set<string>()
    for (const test of resolved.tests) {
      const testKey = `${test.title}\u0000${test.file ?? ''}\u0000${String(test.ordinal ?? 0)}`
      if (test.attributed === true) {
        // The owner may be recorded in another shard; keep the key and resolve it
        // after every shard has been indexed.
        touchedTests.add(testKey)
        attributedTests.push(test)
        continue
      }
      if (!options.includeNonGreen && test.status !== 'passed') {
        if (test.status === 'failed') {
          failedTests.set(testKey, {
            file: test.file,
            title: test.title,
            ...(test.ordinal === undefined || test.ordinal === 0 ? {} : { ordinal: test.ordinal }),
          })
        }
        continue
      }
      const index = indexOfTest(test)
      allTests.push(index)
      if (test.touches.length > 0) touchedTests.add(testKey)
      for (const [key, hash] of Object.entries(test.env ?? {})) {
        const entry = tests[index]
        if (entry === undefined) continue
        const recorded = (entry.env ??= {})
        const hashes = (recorded[key] ??= [])
        if (!hashes.includes(hash)) hashes.push(hash)
        hashes.sort()
      }
      for (const reason of test.opaque ?? []) {
        let set = opaque.get(reason)
        if (set === undefined) {
          set = new Set()
          opaque.set(reason, set)
        }
        set.add(index)
      }
      for (const file of test.reads ?? []) {
        for (const path of readPaths(file)) {
          let set = reads.get(path)
          if (set === undefined) {
            set = new Set()
            reads.set(path, set)
          }
          set.add(index)
        }
      }
      for (const dir of test.dirReads ?? []) {
        for (const kept of dirPaths(dir)) {
          let set = dirReads.get(kept)
          if (set === undefined) {
            set = new Set()
            dirReads.set(kept, set)
          }
          set.add(index)
        }
      }
      addTouches(index, test.touches)
      observe(false, index, test.touches)
    }

    // Import-phase reads: a helper called at spec load read a file before any
    // test window existed. The spec the adapter scoped it to owns it; when the
    // adapter could not name the file (a process that imports several specs),
    // every test in the shard does. A scope whose tests are not in the map falls
    // back to the shard rather than dropping the read.
    // Files this shard has function evidence for. A service's loader reads every module
    // it runs, so a bucket read of one of these is incidental and is dropped; keeping it
    // would send every change to that file to every test in the shard.
    const executedHere = new Set<string>()
    for (const ref of [...resolved.load, ...resolved.between, ...resolved.teardown]) {
      executedHere.add(ref[0])
    }
    for (const test of resolved.tests) for (const ref of test.touches) executedHere.add(ref[0])

    // Reads that fall to the whole shard are one fact about the shard, not one per test.
    const shardReads = new Set<string>()
    const shardDirReads = new Set<string>()
    for (const record of resolved.loadReads) {
      // Noted before attribution: a spec that defined no test still read these.
      if (record.import === true) {
        for (const path of record.reads) for (const kept of readPaths(path)) importReads.add(kept)
        for (const dir of record.dirReads) for (const kept of dirPaths(dir)) importDirs.add(kept)
      }
      let targets = allTests
      let wholeShard = true
      if (record.file !== null) {
        const matched = allTests.filter((index) => tests[index]?.file === record.file)
        if (matched.length > 0) {
          targets = matched
          wholeShard = false
        }
      }
      if (targets.length === 0) continue
      for (const [key, hash] of Object.entries(record.env ?? {})) {
        for (const index of targets) {
          const entry = tests[index]
          if (entry === undefined) continue
          const hashes = ((entry.env ??= {})[key] ??= [])
          if (!hashes.includes(hash)) hashes.push(hash)
          hashes.sort()
        }
      }
      for (const reason of record.opaque ?? []) {
        let set = opaque.get(reason)
        if (set === undefined) {
          set = new Set()
          opaque.set(reason, set)
        }
        for (const index of targets) set.add(index)
      }
      for (const path of record.reads) {
        for (const kept of readPaths(path)) {
          if (record.bucket === true && executedHere.has(kept)) continue
          if (wholeShard) {
            shardReads.add(kept)
            continue
          }
          let set = reads.get(kept)
          if (set === undefined) {
            set = new Set()
            reads.set(kept, set)
          }
          for (const index of targets) set.add(index)
        }
      }
      for (const dir of record.dirReads) {
        for (const kept of dirPaths(dir)) {
          if (wholeShard) {
            shardDirReads.add(kept)
            continue
          }
          let set = dirReads.get(kept)
          if (set === undefined) {
            set = new Set()
            dirReads.set(kept, set)
          }
          for (const index of targets) set.add(index)
        }
      }
    }
    if (shardReads.size > 0 || shardDirReads.size > 0) {
      readGroups.push({
        tests: [...new Set(allTests)].sort((a, b) => a - b),
        reads: [...shardReads].sort(),
        dirReads: [...shardDirReads].sort(),
      })
    }

    // Every test in this process shared the module instance that the load or
    // teardown touch came from. A service shard is the exception: it is not the
    // process the tests ran in, and its recorder opened a window for every test
    // title, so only a test that actually touched the service can observe what
    // it loaded.
    const service = resolved.header.role === 'service'
    shardObserverKeys.push(service ? touchedTests : null)
    shardObserverIndices.push(service ? null : new Set(allTests))
    for (const ref of [...resolved.load, ...resolved.teardown]) {
      let indices = loadShards.get(ref[0])
      if (indices === undefined) {
        indices = new Set()
        loadShards.set(ref[0], indices)
      }
      indices.add(shardIndex)
    }
  }

  const shardTests: number[][] = shardObserverKeys.map((keys, index) => {
    if (keys === null) return [...(shardObserverIndices[index] ?? [])].sort((a, b) => a - b)
    const out = new Set<number>()
    for (const key of keys) {
      const at = testIndex.get(key)
      if (at !== undefined) out.add(at)
    }
    return [...out].sort((a, b) => a - b)
  })

  // Correlated touches belong to the owner's test entry. If the owner was
  // non-green it is not in the map; do not invent a passing entry for it.
  for (const test of attributedTests) {
    const key = `${test.title}\u0000${test.file ?? ''}\u0000${String(test.ordinal ?? 0)}`
    const index = testIndex.get(key)
    if (index === undefined) continue
    addTouches(index, test.touches)
    observe(true, index, test.touches)
  }

  if (recordings !== undefined) {
    const repeated = [...recordings.values()].filter((at) => at.of > 1)
    options.onVariance!({
      compared: new Set(repeated.map((at) => at.index)).size,
      links: repeated.flatMap((at) => {
        const { file, title } = tests[at.index]!
        return [...at.links.values()]
          .filter(([, seen]) => seen < at.of)
          .map(([ref, seen]) => ({ test: { file, title }, file: ref[0], function: ref[1], seen, of: at.of }))
      }),
    })
  }

  const nonGreen = [...failedTests]
    .filter(([key]) => !testIndex.has(key))
    .map(([, entry]) => entry)
    .sort((a, b) => a.title.localeCompare(b.title) || (a.file ?? '').localeCompare(b.file ?? ''))

  const sortedFiles: Record<string, Record<string, FunctionEntry>> = {}
  for (const file of [...files.keys()].sort()) {
    const byKey = files.get(file)!
    const sorted: Record<string, FunctionEntry> = {}
    for (const key of [...byKey.keys()].sort()) {
      const entry = byKey.get(key)!
      entry.tests.sort((a, b) => a - b)
      sorted[key] = entry
    }
    sortedFiles[file] = sorted
  }

  const byPath = (a: TouchRef, b: TouchRef): number =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1

  const loadRefs = [...load.values()].sort(byPath)
  const betweenRefs = [...between.values()].sort(byPath)
  const teardownRefs = [...teardown.values()].sort(byPath)

  const seen = new Set<string>(Object.keys(sortedFiles))
  for (const ref of [...loadRefs, ...betweenRefs, ...teardownRefs]) seen.add(ref[0])

  const shardsForFile: Record<string, number[]> = {}
  for (const file of [...loadShards.keys()].sort()) {
    shardsForFile[file] = [...loadShards.get(file)!].sort((a, b) => a - b)
  }
  const indexed = (byFile: Map<string, Set<number>> | undefined): Record<string, number[]> => {
    const out: Record<string, number[]> = {}
    for (const file of [...(byFile?.keys() ?? [])].sort()) {
      out[file] = [...byFile!.get(file)!].sort((a, b) => a - b)
    }
    return out
  }

  return {
    version: MAP_VERSION,
    commit: options.commit,
    builtAt: options.builtAt ?? new Date().toISOString(),
    tests,
    files: sortedFiles,
    load: loadRefs,
    between: betweenRefs,
    teardown: teardownRefs,
    loadShards: shardsForFile,
    shardTests,
    reads: indexed(reads),
    dirReads: indexed(dirReads),
    ...(readGroups.length === 0 ? {} : { readGroups }),
    ...importReadsField(importReads, importDirs),
    ...(opaque.size === 0 ? {} : { opaque: indexed(opaque) }),
    // A test that failed in one shard and passed in another is in the map as green.
    ...(nonGreen.length === 0 ? {} : { nonGreen }),
    seen: [...seen].sort(),
    shards: included,
    dirty: options.dirty === true,
    ...(options.dirty === true && options.dirtyFiles !== undefined && options.dirtyFiles.length > 0
      ? { dirtyFiles: [...new Set(options.dirtyFiles)].sort() }
      : {}),
    ...(partial.size === 0 ? {} : { partial: [...partial].sort() }),
    ...(unhealthy.length === 0 ? {} : { unhealthy }),
  }
}

/**
 * Carries the tests an incremental build did not re-run into the new map.
 *
 * **Only evidence that is provably still true is carried.** Unchanged evidence is
 * carried as before. A touched function in a changed file is carried when its line
 * range maps exactly through the diff (`relocate`); module-scope entries and
 * functions the change overlaps are not. Reads and directory listings are
 * path-level, so a changed read file does not invalidate them. Whatever cannot be
 * carried is dropped and poisoned below: it must have been selected by the change
 * and re-recorded, and if it was not, the map says so instead of guessing.
 *
 * **A dropped test poisons what it used.** Every file it touched or read, and every
 * directory it listed, is added to `partial`; a later change to any of them forces
 * `mode: all`. That is deliberately coarse — one dropped test can widen several
 * files — because the alternative is an incremental map that answers a moved line
 * with the wrong tests.
 *
 * **A poisoned file stays poisoned.** If `base` is itself incremental, the tests it
 * could not carry are absent from `base.tests` and cannot be re-recorded here, so
 * this run cannot heal what `base` already admitted it did not know. Its `partial`
 * entries are carried forward; only a non-incremental build resets them.
 *
 * **A dropped opaque test keeps its declaration.** `recordOpaque` says the map
 * cannot name what the test depends on, so it must run on any change. No `partial`
 * entry can express that ("some other file changed"), so the entry survives with no
 * evidence at all: its line ranges and reads are dropped like any other dropped
 * test's, and the files it used are still poisoned.
 *
 * **Buckets are both runs'.** What the base saw run at load, between tests or at
 * teardown, and which of its tests were in a process that loaded each file, hold
 * for the tests it carries. A ref whose function was edited is dropped for what
 * this run saw, and the file is poisoned if this run did not load it.
 */
/**
 * Map an old-side line range through a diff when its bytes are provably unchanged.
 *
 * Every edit that ends above the range shifts it by `newCount - oldCount`; an edit
 * that overlaps the range means the range's content may have changed, and an
 * insertion point inside the range means the range grew or split. Either makes the
 * old evidence unusable, so the answer is `null` and the caller falls back to
 * `partial`.
 */
export function relocateRange(
  edits: readonly HunkEdit[],
  range: { start: number; end: number },
): { start: number; end: number } | null {
  let delta = 0
  for (const edit of edits) {
    if (edit.oldCount === 0) {
      // A pure insertion after `oldStart` (0 = before the first line).
      if (edit.oldStart < range.start) {
        delta += edit.newCount
        continue
      }
      if (edit.oldStart < range.end) return null
      continue
    }
    const oldEnd = edit.oldStart + edit.oldCount - 1
    if (edit.oldStart <= range.end && oldEnd >= range.start) return null
    if (oldEnd < range.start) delta += edit.newCount - edit.oldCount
  }
  return { start: range.start + delta, end: range.end + delta }
}

/** The union of both maps' dirty files, for a merged map that is dirty. */
function dirtyFilesOf(next: CoverageMap, base: CoverageMap): string[] {
  return [...new Set([...(next.dirtyFiles ?? []), ...(base.dirtyFiles ?? [])])].sort()
}

export function carryMap(
  base: CoverageMap,
  next: CoverageMap,
  changed: ReadonlySet<string>,
  relocate?: (
    file: string,
    range: { start: number; end: number },
  ) => { start: number; end: number } | null,
  due: ReadonlySet<number> = new Set(),
  /** A test that no longer exists, so a run without it still ran everything. */
  gone: (test: { file: string | null; title: string }) => boolean = () => false,
  /**
   * Positive evidence a test was renamed or deleted, and so is owed nothing. Not
   * running is not evidence: a filter inside one spec looks the same.
   */
  removed: (test: { file: string | null; title: string }) => boolean = () => false,
): CoverageMap {
  const keyOf = (test: TestEntry): string =>
    `${test.file ?? ''}\u0000${test.title}\u0000${String(test.ordinal ?? 0)}`
  const identity = (test: { file: string | null; title: string; ordinal?: number }): string =>
    `${test.file ?? ''}\u0000${test.title}\u0000${String(test.ordinal ?? 0)}`
  // A test that failed in the new run was re-run: its green base entry is stale,
  // and `nonGreen` is what keeps it selected.
  const nextKeys = new Set([...next.tests.map(keyOf), ...(next.nonGreen ?? []).map(identity)])
  const owed = new Map<string, NonGreenTest>()
  const owe = ({ file, title, ordinal }: NonGreenTest): void => {
    const entry: NonGreenTest = {
      file,
      title,
      ...(ordinal === undefined || ordinal === 0 ? {} : { ordinal }),
      carried: true,
    }
    if (!nextKeys.has(identity(entry))) owed.set(identity(entry), entry)
  }
  // Deleted by an edit to its spec, so its evidence leaves nothing in doubt. `removed`
  // alone also covers a test its unchanged spec merely did not declare this time. A
  // compiled spec is in no diff: its source, of the same name, is in the test's evidence.
  const stem = (path: string): string => path.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '')
  const deleted = (index: number): boolean => {
    const test = base.tests[index]!
    const spec = test.file
    if (spec === null || !removed(test)) return false
    return (
      changed.has(spec) ||
      [...(touchedByTest.get(index) ?? [])].some((file) => changed.has(file) && stem(file) === stem(spec))
    )
  }
  // A renamed or deleted test would otherwise be owed for ever.
  for (const entry of base.nonGreen ?? []) if (!removed(entry)) owe(entry)
  // A test the change selects that reported nothing has evidence nobody has checked
  // against the change. The exception is a spec that was edited and did run: a
  // title missing from it was renamed or deleted.
  const ranFiles = new Set(
    [...next.tests, ...(next.nonGreen ?? [])].map((test) => test.file),
  )
  for (const index of due) {
    const test = base.tests[index]
    if (test === undefined || removed(test)) continue
    if (test.file !== null && changed.has(test.file) && ranFiles.has(test.file)) continue
    owe(test)
  }
  // Decided by what ran, not by how the build was asked for: a run of every test
  // leaves nothing older than itself, whatever was carried in.
  const chainOf = (): Partial<Carried> => {
    const every = [...base.tests, ...(base.nonGreen ?? [])]
    if (every.every((test) => nextKeys.has(identity(test)) || gone(test))) {
      return { depth: 0, fullBase: next.commit, fullBuiltAt: next.builtAt }
    }
    if (base.carried === undefined) {
      return { depth: 1, fullBase: base.commit, fullBuiltAt: base.builtAt }
    }
    const { depth, fullBase, fullBuiltAt } = base.carried
    if (depth === undefined || fullBase === undefined || fullBuiltAt === undefined) return {}
    return { depth: depth + 1, fullBase, fullBuiltAt }
  }
  const unfinished = [
    ...new Set([
      ...(next.unfinished ?? []),
      ...(base.unfinished ?? []).filter((file) => !ranFiles.has(file)),
    ]),
  ].sort()
  const stillOwed = [...(next.nonGreen ?? []), ...owed.values()].sort(
    (a, b) => a.title.localeCompare(b.title) || (a.file ?? '').localeCompare(b.file ?? ''),
  )

  const addTo = (map: Map<number, Set<string>>, index: number, value: string): void => {
    let set = map.get(index)
    if (set === undefined) {
      set = new Set()
      map.set(index, set)
    }
    set.add(value)
  }

  // Evidence, indexed by base test. Built once, from the inverted map.
  const touchedByTest = new Map<number, Set<string>>()
  for (const [file, functions] of Object.entries(base.files)) {
    for (const entry of Object.values(functions)) {
      for (const index of entry.tests) addTo(touchedByTest, index, file)
    }
  }
  const readByTest = new Map<number, Set<string>>()
  for (const [file, indices] of Object.entries(base.reads ?? {})) {
    for (const index of indices) addTo(readByTest, index, file)
  }
  const dirByTest = new Map<number, Set<string>>()
  for (const [dir, indices] of Object.entries(base.dirReads ?? {})) {
    for (const index of indices) addTo(dirByTest, index, dir)
  }

  /**
   * Whether this test's evidence can be carried, and if so where it moved.
   *
   * The spec itself and line-based touches are the parts a change can invalidate.
   * A touched function on a changed file is carried only when its range maps
   * exactly; module-scope entries cannot (their range is the whole file). Reads and
   * directory listings are path-level: a test that read a changed file still
   * depends on it, so they do not block a carry.
   */
  const relocated = new Map<
    number,
    Array<{ file: string; key: string; startLine: number; endLine: number }>
  >()
  const canCarry = (test: TestEntry, index: number): boolean => {
    if (test.file !== null && changed.has(test.file)) return false
    const moved: Array<{ file: string; key: string; startLine: number; endLine: number }> = []
    for (const file of touchedByTest.get(index) ?? []) {
      if (!changed.has(file)) continue
      const functions = base.files[file]
      if (functions === undefined) return false
      for (const [key, entry] of Object.entries(functions)) {
        if (!entry.tests.includes(index)) continue
        if (key.startsWith('<module>')) return false
        const range = relocate?.(file, { start: entry.startLine, end: entry.endLine })
        if (range === undefined || range === null) return false
        moved.push({ file, key, startLine: range.start, endLine: range.end })
      }
    }
    relocated.set(index, moved)
    return true
  }

  const carried: number[] = []
  /**
   * Dropped tests that declared an invisible dependency (`recordOpaque`).
   *
   * Their evidence is stale and is not carried, but the declaration is the whole
   * answer for a test the map cannot see: dropping it would make the test vanish
   * from every future selection that is not about one of the files it happened to
   * touch. A `TestEntry` holds no evidence of its own, so re-adding the entry
   * carries the marker and nothing else.
   */
  const opaqueKept: number[] = []
  const opaqueByTest = new Map<number, string[]>()
  for (const [reason, indices] of Object.entries(base.opaque ?? {})) {
    for (const index of indices) {
      const reasons = opaqueByTest.get(index)
      if (reasons === undefined) opaqueByTest.set(index, [reason])
      else reasons.push(reason)
    }
  }

  // A base map can itself be incremental, and this run cannot heal what it could
  // not carry: a test missing from `base.tests` has no window to re-record. So its
  // `partial` markers survive. Dropping them let a chain of incremental builds
  // forget that a file's evidence was incomplete and answer a change to it with a
  // subset — the silent under-selection the whole design forbids.
  const partial = new Set([...(base.partial ?? []), ...(next.partial ?? [])])
  // Incompleteness cannot be healed by carrying tests forward: the missing window
  // was in the base's recording, and nothing here re-took it.
  const unhealthy = [...new Set([...(base.unhealthy ?? []), ...(next.unhealthy ?? [])])]
  for (const [index, test] of base.tests.entries()) {
    if (nextKeys.has(keyOf(test))) continue
    if (deleted(index)) continue
    if (canCarry(test, index)) {
      carried.push(index)
      continue
    }
    if (test.file !== null) partial.add(test.file)
    for (const file of touchedByTest.get(index) ?? []) partial.add(file)
    for (const file of readByTest.get(index) ?? []) partial.add(file)
    for (const dir of dirByTest.get(index) ?? []) partial.add(dir)
    if (opaqueByTest.has(index)) opaqueKept.push(index)
  }

  // A group is path-level evidence for every member, so one dropped member poisons the
  // group's files exactly as it would have per test. Checked per group, not per test,
  // which is what keeps a shard-wide read from being expanded here.
  const carriedSet = new Set(carried)
  for (const group of base.readGroups ?? []) {
    const lost = group.tests.some(
      (index) =>
        !carriedSet.has(index) &&
        !nextKeys.has(keyOf(base.tests[index]!)) &&
        !deleted(index),
    )
    if (!lost) continue
    for (const file of group.reads) partial.add(file)
    for (const dir of group.dirReads) partial.add(dir)
  }

  // A dropped test stops being an observer of what its process loaded. Owed, it
  // is selected anyway; otherwise a later change to such a file could be answered
  // without it, so poison the file.
  const lost = new Set(
    base.tests.flatMap((test, index) =>
      nextKeys.has(keyOf(test)) ||
      carriedSet.has(index) ||
      opaqueByTest.has(index) ||
      owed.has(identity(test)) ||
      deleted(index)
        ? []
        : [index],
    ),
  )
  for (const [file, shards] of Object.entries(base.loadShards ?? {})) {
    if (shards.some((shard) => base.shardTests?.[shard]?.some((index) => lost.has(index)))) {
      partial.add(file)
    }
  }

  const nextBucketFiles = new Set(
    [...next.load, ...next.between, ...next.teardown].map((ref) => ref[0]),
  )
  if (base.dirty === true) {
    // A file edited when the base was recorded and not re-recorded now may have
    // been reverted or changed since; it is in no HEAD diff, so `changed` cannot
    // say. Its carried evidence describes the dirty bytes: keep the tests, but make
    // a later change to the file escalate. A base without the list (an older map)
    // is treated as if every file it saw was dirty.
    const recorded = new Set([...next.seen, ...Object.keys(next.files)])
    const known = new Set([...base.seen, ...Object.keys(base.files)])
    for (const file of base.dirtyFiles ?? known) {
      if (known.has(file) && !recorded.has(file)) partial.add(file)
    }
    // Relocation compares base.commit with the worktree, but a dirty base's
    // ranges describe the dirty tree at that commit; a carried range can be
    // shifted twice. Poison the files rather than claim clean evidence.
    for (const moved of relocated.values()) {
      for (const entry of moved) partial.add(entry.file)
    }
  }

  const tests: TestEntry[] = [...next.tests]
  /** A carried entry, dated by the build that last ran it. */
  const aged = (index: number): TestEntry => {
    const entry = base.tests[index]!
    return { ...entry, recordedAt: entry.recordedAt ?? base.builtAt }
  }
  const newIndex = new Map<number, number>()
  for (const index of carried) {
    newIndex.set(index, tests.length)
    tests.push(aged(index))
  }
  const keptIndex = new Map<number, number>()
  for (const index of opaqueKept) {
    keptIndex.set(index, tests.length)
    tests.push(aged(index))
  }

  const cloneFunctions = (
    functions: Record<string, FunctionEntry>,
  ): Record<string, FunctionEntry> =>
    Object.fromEntries(
      Object.entries(functions).map(([key, entry]) => [
        key,
        { ...entry, tests: [...entry.tests] },
      ]),
    )
  const files: Record<string, Record<string, FunctionEntry>> = {}
  for (const [file, functions] of Object.entries(next.files)) files[file] = cloneFunctions(functions)

  const buckets: Record<'load' | 'between' | 'teardown', TouchRef[]> = {
    load: [...next.load],
    between: [...next.between],
    teardown: [...next.teardown],
  }

  // The base and the new run were numbered by different builds, so an equal key
  // can name two different functions. A function is its name and range: reuse the
  // key of an entry that is the same function, otherwise take the next free
  // ordinal for the name rather than widening whatever already holds `key`.
  const keyFor = (file: string, key: string, startLine: number, endLine: number): string => {
    const name = key.slice(0, key.lastIndexOf('@'))
    const ordinalOf = (candidate: string): number =>
      Number(candidate.slice(candidate.lastIndexOf('@') + 1))
    let targetKey: string | undefined
    let free = 0
    for (const [candidate, entry] of Object.entries(files[file] ?? {})) {
      if (candidate.slice(0, candidate.lastIndexOf('@')) !== name) continue
      if (entry.startLine === startLine && entry.endLine === endLine) targetKey = candidate
      free = Math.max(free, ordinalOf(candidate) + 1)
    }
    // Selection joins a function to the buckets by `file\0key`, so a carried
    // function must take the key its bucket ref already uses, and a fresh ordinal
    // must not collide with one.
    for (const bucket of [buckets.load, buckets.between, buckets.teardown]) {
      for (const [bucketFile, bucketKey, bucketStart, bucketEnd] of bucket) {
        if (bucketFile !== file || bucketKey.slice(0, bucketKey.lastIndexOf('@')) !== name) continue
        if (targetKey === undefined && bucketStart === startLine && bucketEnd === endLine) {
          targetKey = bucketKey
        }
        free = Math.max(free, ordinalOf(bucketKey) + 1)
      }
    }
    return targetKey ?? `${name}@${String(free)}`
  }

  const addEntry = (
    file: string,
    key: string,
    startLine: number,
    endLine: number,
    at: number,
  ): void => {
    const target = (files[file] ??= {})
    const targetKey = keyFor(file, key, startLine, endLine)
    const existing = target[targetKey]
    if (existing === undefined) {
      target[targetKey] = { startLine, endLine, tests: [at] }
      return
    }
    if (!existing.tests.includes(at)) existing.tests.push(at)
  }

  // What the base saw run while a module loaded, between tests or at teardown still
  // happens for the tests carried from it. Dropping it let a change to a function
  // the base ran at load select only the tests that had called it.
  for (const bucket of ['load', 'between', 'teardown'] as const) {
    const held = new Set(buckets[bucket].map((ref) => `${ref[0]}\u0000${ref[1]}`))
    for (const [file, key, startLine, endLine] of base[bucket]) {
      let range = { start: startLine, end: endLine }
      // A module-body ref is about the file, whatever its length is now.
      if (changed.has(file) && !key.startsWith('<module>')) {
        const moved = relocate?.(file, range)
        if (moved === undefined || moved === null) {
          // Edited: only a run that loaded the file again can say what it does now.
          if (!nextBucketFiles.has(file)) partial.add(file)
          continue
        }
        range = moved
        if (base.dirty === true) partial.add(file)
      }
      const targetKey = keyFor(file, key, range.start, range.end)
      if (held.has(`${file}\u0000${targetKey}`)) continue
      held.add(`${file}\u0000${targetKey}`)
      buckets[bucket].push([file, targetKey, range.start, range.end])
    }
  }

  for (const [index, at] of newIndex) {
    const moved = relocated.get(index) ?? []
    for (const file of touchedByTest.get(index) ?? []) {
      if (changed.has(file)) {
        for (const entry of moved) {
          if (entry.file === file) addEntry(file, entry.key, entry.startLine, entry.endLine, at)
        }
        continue
      }
      const functions = base.files[file]
      if (functions === undefined) continue
      for (const [key, entry] of Object.entries(functions)) {
        if (!entry.tests.includes(index)) continue
        addEntry(file, key, entry.startLine, entry.endLine, at)
      }
    }
  }

  const merge = (
    from: Record<string, number[]> | undefined,
    byTest: Map<number, Set<string>>,
  ): Record<string, number[]> => {
    const out: Record<string, number[]> = {}
    for (const [path, indices] of Object.entries(from ?? {})) out[path] = [...indices]
    for (const [index, at] of newIndex) {
      for (const path of byTest.get(index) ?? []) {
        // Read and directory evidence is path-level: a test that read a changed
        // file still depends on it. Only line-based evidence needs relocation.
        ;(out[path] ??= []).push(at)
      }
    }
    for (const path of Object.keys(out)) out[path] = [...new Set(out[path]!)].sort((a, b) => a - b)
    return out
  }

  // What a whole base process was charged with, who now has it. A run narrowed to
  // some spec files never loads the others, which a full run would. So a test run
  // again keeps it, and a new test in its process this time gets it too, having no
  // earlier record of its own.
  const ranAt = new Map(next.tests.map((test, index) => [keyOf(test), index]))
  const processesOf = new Map<number, number[]>()
  for (const [group, members] of (next.shardTests ?? []).entries()) {
    for (const index of members) {
      const groups = processesOf.get(index)
      if (groups === undefined) processesOf.set(index, [group])
      else groups.push(group)
    }
  }
  const knownKeys = new Set(base.tests.map(keyOf))
  const inheritors = (members: readonly number[]): number[] => {
    const heirs = new Set<number>()
    const processes = new Set<number>()
    for (const index of members) {
      const kept = newIndex.get(index) ?? keptIndex.get(index)
      if (kept !== undefined) {
        heirs.add(kept)
        continue
      }
      const ran = ranAt.get(keyOf(base.tests[index]!))
      if (ran === undefined) continue
      heirs.add(ran)
      for (const group of processesOf.get(ran) ?? []) processes.add(group)
    }
    for (const group of processes) {
      for (const index of next.shardTests![group]!) {
        if (!knownKeys.has(keyOf(next.tests[index]!))) heirs.add(index)
      }
    }
    return [...heirs].sort((a, b) => a - b)
  }

  // Next's groups keep their indices (its tests come first).
  const readGroups: ReadGroup[] = (next.readGroups ?? []).map((group) => ({
    tests: [...group.tests],
    reads: [...group.reads],
    dirReads: [...group.dirReads],
  }))
  for (const group of base.readGroups ?? []) {
    const members = inheritors(group.tests)
    if (members.length === 0) continue
    readGroups.push({ tests: members, reads: [...group.reads], dirReads: [...group.dirReads] })
  }

  const opaque: Record<string, number[]> = {}
  for (const [reason, indices] of Object.entries(next.opaque ?? {})) opaque[reason] = [...indices]
  for (const [reason, indices] of Object.entries(base.opaque ?? {})) {
    for (const index of indices) {
      const at = newIndex.get(index) ?? keptIndex.get(index)
      if (at === undefined) continue
      ;(opaque[reason] ??= []).push(at)
    }
  }
  for (const reason of Object.keys(opaque)) {
    opaque[reason] = [...new Set(opaque[reason]!)].sort((a, b) => a - b)
  }

  // Who loaded each file: this run's processes, and the base's for the tests it
  // knew. Without the base's half the answer would be too narrow, so a base that
  // cannot say leaves the map unable to, and such a change answers `all`.
  const observers: Pick<CoverageMap, 'shardTests' | 'loadShards'> = {}
  if (base.shardTests !== undefined && base.loadShards !== undefined) {
    const shardTests = (next.shardTests ?? []).map((members) => [...members])
    const at = new Map(shardTests.map((members, index) => [members.join(), index]))
    const baseAt = base.shardTests.map((members) => {
      const moved = inheritors(members)
      if (moved.length === 0) return undefined
      let index = at.get(moved.join())
      if (index === undefined) {
        index = shardTests.push(moved) - 1
        at.set(moved.join(), index)
      }
      return index
    })
    const loadShards = new Map(
      Object.entries(next.loadShards ?? {}).map(([file, shards]) => [file, new Set(shards)]),
    )
    for (const [file, shards] of Object.entries(base.loadShards)) {
      for (const shard of shards) {
        const index = baseAt[shard]
        if (index === undefined) continue
        let set = loadShards.get(file)
        if (set === undefined) loadShards.set(file, (set = new Set()))
        set.add(index)
      }
    }
    observers.shardTests = shardTests
    observers.loadShards = Object.fromEntries(
      [...loadShards].map(([file, shards]) => [file, [...shards].sort((a, b) => a - b)]),
    )
  }

  // The base's own mid-edit evidence lasts only while a test is carried from it.
  const dirtyEvidence = [
    ...new Set([...(next.dirtyEvidence ?? []), ...(carried.length > 0 ? (base.dirtyEvidence ?? []) : [])]),
  ].sort()

  return {
    version: MAP_VERSION,
    commit: next.commit,
    builtAt: next.builtAt,
    ...((next.dirty === true || base.dirty === true) ? { dirty: true } : {}),
    ...(dirtyFilesOf(next, base).length === 0 ? {} : { dirtyFiles: dirtyFilesOf(next, base) }),
    ...(dirtyEvidence.length === 0 ? {} : { dirtyEvidence }),
    tests,
    files,
    ...(Object.keys(opaque).length === 0 ? {} : { opaque }),
    ...(stillOwed.length === 0 ? {} : { nonGreen: stillOwed }),
    reads: merge(next.reads, readByTest),
    dirReads: merge(next.dirReads, dirByTest),
    ...(readGroups.length === 0 ? {} : { readGroups }),
    ...importReadsField(
      [...(next.importReads?.reads ?? []), ...(base.importReads?.reads ?? [])],
      [...(next.importReads?.dirReads ?? []), ...(base.importReads?.dirReads ?? [])],
    ),
    ...buckets,
    ...observers,
    seen: [...new Set([...base.seen, ...next.seen])].sort(),
    shards: [...next.shards, `carried:${base.commit}`],
    ...(unfinished.length === 0 ? {} : { unfinished }),
    ...(partial.size === 0 ? {} : { partial: [...partial].sort() }),
    ...(unhealthy.length === 0 ? {} : { unhealthy }),
    carried: { base: base.commit, tests: carried.length, ...chainOf() },
  }
}

/**
 * Resolve every shard, then merge.
 *
 * One `FileCache` for the build: a generated file is read and indexed once, no
 * matter how many scripts or shards name it. The resolution itself is
 * `resolveShard`, once per distinct `(script, function)` (ADR-0002).
 */
export function buildMap(shards: ShardInput[], options: MapBuildOptions): CoverageMap {
  const cache = new FileCache()
  const resolved = shards.map((shard) =>
    resolveShard(shard, {
      ...(options.scan === undefined ? {} : { scan: options.scan }),
      cache,
      ...(options.mayBeGone === undefined ? {} : { mayBeGone: options.mayBeGone }),
    }),
  )
  return mergeShards(resolved, options)
}

/**
 * Where a commit's map lives. `stateDir` is the config's state directory, rooted
 * at the repository; `.cbd` is the default.
 */
export function mapDir(
  root: string,
  commit: string,
  stateDir = '.cbd',
  mapsDir?: string,
): string {
  // `mapsDir` is the directory holding one subdirectory per commit. It may be
  // absolute — the case it exists for is a checkout shared by several worktrees —
  // and it replaces `<stateDir>/maps` rather than nesting under it.
  const base = mapsDir === undefined ? join(root, stateDir, 'maps') : resolve(root, mapsDir)
  return join(base, commit)
}

export function mapPath(
  root: string,
  commit: string,
  stateDir = '.cbd',
  mapsDir?: string,
): string {
  return join(mapDir(root, commit, stateDir, mapsDir), 'map.json')
}

/**
 * A path as the map stores it: relative to `root` when it is under it.
 *
 * A map recorded in one worktree used to carry absolute paths, so a copy in
 * another worktree answered `unknown-file` for every file (`cbd-0na.5`). Storing
 * repository-relative paths and resolving them against the root that loads the
 * map makes the map portable across worktrees, sandboxes and CI checkouts of the
 * same commit. A path outside the root (a relocated dependency, a global cache)
 * has no stable relative form and stays absolute.
 */
export const storePath = (root: string, path: string, pathModule: typeof nodePath = nodePath): string => {
  if (!pathModule.isAbsolute(path)) return path
  const rel = pathModule.relative(root, path)
  if (rel === '' || rel === '..' || rel.startsWith(`..${pathModule.sep}`) || pathModule.isAbsolute(rel)) {
    return path
  }
  // Always `/`: a map recorded on Windows must load on Linux and the reverse.
  return rel.split(pathModule.sep).join('/')
}

/** The inverse of `storePath`: absolute paths are left alone (pre-relative maps). */
export const loadPath = (root: string, path: string, pathModule: typeof nodePath = nodePath): string =>
  pathModule.isAbsolute(path) ? path : pathModule.resolve(root, path)

/**
 * The same canonical root `createCbd` uses: Node resolves module URLs through
 * symlinks, so a map recorded under `/private/var/...` must load under
 * `/private/var/...` even when the caller names `/var/...`.
 */
const canonicalRoot = (root: string): string => {
  try {
    return realpath(resolve(root))
  } catch {
    return resolve(root)
  }
}

const mapRef = (root: string, ref: TouchRef, to: (root: string, path: string) => string): TouchRef => [
  to(root, ref[0]),
  ref[1],
  ref[2],
  ref[3],
]

function importReadsField(
  reads: Iterable<string>,
  dirReads: Iterable<string>,
): { importReads?: ImportReads } {
  const field = { reads: [...new Set(reads)].sort(), dirReads: [...new Set(dirReads)].sort() }
  return field.reads.length === 0 && field.dirReads.length === 0 ? {} : { importReads: field }
}

function mapPaths(
  map: CoverageMap,
  root: string,
  to: (root: string, path: string) => string,
): CoverageMap {
  return {
    ...map,
    tests: map.tests.map((entry) => {
      if (entry.file === null) return entry
      const file = to(root, entry.file)
      // The id is `file::title`, so it has to move with the path. Leaving it
      // alone stored an absolute id even after the file itself was made
      // relative, so the map still named the recording machine's checkout.
      return {
        ...entry,
        file,
        ...(entry.id === undefined ? {} : { id: testId(file, entry.title) }),
      }
    }),
    files: Object.fromEntries(
      Object.entries(map.files).map(([file, functions]) => [to(root, file), functions]),
    ),
    ...(map.partial === undefined ? {} : { partial: map.partial.map((path) => to(root, path)) }),
    ...(map.unfinished === undefined
      ? {}
      : { unfinished: map.unfinished.map((path) => to(root, path)) }),
    ...(map.nonGreen === undefined
      ? {}
      : {
          nonGreen: map.nonGreen.map((entry) =>
            entry.file === null ? entry : { ...entry, file: to(root, entry.file) },
          ),
        }),
    ...(map.dirtyFiles === undefined
      ? {}
      : { dirtyFiles: map.dirtyFiles.map((path) => to(root, path)) }),
    ...(map.dirtyEvidence === undefined
      ? {}
      : { dirtyEvidence: map.dirtyEvidence.map((path) => to(root, path)) }),
    load: map.load.map((ref) => mapRef(root, ref, to)),
    between: map.between.map((ref) => mapRef(root, ref, to)),
    teardown: map.teardown.map((ref) => mapRef(root, ref, to)),
    ...(map.loadShards === undefined
      ? {}
      : {
          loadShards: Object.fromEntries(
            Object.entries(map.loadShards).map(([file, shards]) => [to(root, file), shards]),
          ),
        }),
    ...(map.reads === undefined
      ? {}
      : {
          reads: Object.fromEntries(
            Object.entries(map.reads).map(([file, tests]) => [to(root, file), tests]),
          ),
        }),
    ...(map.dirReads === undefined
      ? {}
      : {
          dirReads: Object.fromEntries(
            Object.entries(map.dirReads).map(([dir, tests]) => [to(root, dir), tests]),
          ),
        }),
    ...(map.readGroups === undefined
      ? {}
      : {
          readGroups: map.readGroups.map((group) => ({
            tests: group.tests,
            reads: group.reads.map((file) => to(root, file)),
            dirReads: group.dirReads.map((dir) => to(root, dir)),
          })),
        }),
    ...(map.importReads === undefined
      ? {}
      : {
          importReads: {
            reads: map.importReads.reads.map((file) => to(root, file)),
            dirReads: map.importReads.dirReads.map((dir) => to(root, dir)),
          },
        }),
    seen: map.seen.map((file) => to(root, file)),
  }
}

export function saveMap(
  root: string,
  map: CoverageMap,
  stateDir = '.cbd',
  mapsDir?: string,
): { path: string; bytes: number } {
  const dir = mapDir(root, map.commit, stateDir, mapsDir)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'map.json')
  const json = JSON.stringify(mapPaths(map, canonicalRoot(root), storePath))
  // Write beside the target and rename: a kill mid-write must not truncate the
  // only copy of the commit's map.
  const temporary = `${path}.${String(process.pid)}.tmp`
  writeFileSync(temporary, json)
  renameSync(temporary, path)
  return { path, bytes: Buffer.byteLength(json) }
}

export interface LoadedMap {
  map: CoverageMap
  path: string
  bytes: number
  /** Parse time, so the cost of reading a map can be weighed against rebuilding. */
  parseMs: number
}

export function loadMap(
  root: string,
  commit: string,
  stateDir = '.cbd',
  mapsDir?: string,
): LoadedMap {
  const path = mapPath(root, commit, stateDir, mapsDir)
  const raw = readFileSync(path, 'utf8')
  const started = performance.now()
  const stored = JSON.parse(raw) as CoverageMap
  const parseMs = performance.now() - started
  if (
    typeof stored.version !== 'number' ||
    stored.version < OLDEST_READABLE_VERSION ||
    stored.version > MAP_VERSION
  ) {
    throw new Error(`map at ${path} is version ${stored.version}, expected ${MAP_VERSION}`)
  }
  return {
    map: mapPaths(stored, canonicalRoot(root), loadPath),
    path,
    bytes: Buffer.byteLength(raw),
    parseMs,
  }
}

/** One function a test reached, in the map's coordinates. */
export interface ReachedFunction {
  file: string
  key: string
  startLine: number
  endLine: number
}

/**
 * Every function one test reached — the inverse of `testsForFunction`.
 *
 * The map is stored the other way round because selection asks "which tests reach
 * this function"; this direction exists for the human question behind `cbd reaches`
 * ("what does this test cover?"), and it is a scan of the function index rather
 * than a second index, because the map is read far more often than queried this way.
 */
export function functionsForTest(map: CoverageMap, index: number): ReachedFunction[] {
  const out: ReachedFunction[] = []
  for (const [file, functions] of Object.entries(map.files)) {
    for (const [key, entry] of Object.entries(functions)) {
      if (!entry.tests.includes(index)) continue
      out.push({ file, key, startLine: entry.startLine, endLine: entry.endLine })
    }
  }
  return out.sort((a, b) =>
    a.file === b.file ? a.key.localeCompare(b.key) : a.file.localeCompare(b.file),
  )
}

/** The tests that reach a given function. The question the tool exists to answer. */
export function testsForFunction(map: CoverageMap, file: string, key: string): TestEntry[] {
  const entry = map.files[file]?.[key]
  if (entry === undefined) return []
  return entry.tests.map((index) => map.tests[index]!).filter(Boolean)
}

/** Every function the map knows about in a file, executed or not. */
export function functionsInFile(map: CoverageMap, file: string): string[] {
  return Object.keys(map.files[file] ?? {}).sort()
}

/**
 * The tests that reach one source line — `cbd-2ev`'s question, and §8.3's rules 4
 * and 5 applied to a single line.
 *
 * A line inside a mapped function selects the tests that touched that function. A
 * line outside every function an import, a top-level constant, a class field
 * initializer — could be read by anything in the file, so every test that touched
 * the file is the honest answer; this is the same fallback `select` takes for a
 * hunk that lands in no function, and for the same reason: it over-selects rather
 * than guesses.
 *
 * A line inside *several* nested functions is the union of all of them. V8 emits a
 * row per function, so an outer function's range contains an inner one's; taking
 * only the innermost would miss the tests that ran the outer and not the inner.
 *
 * An unknown file returns `[]`. The caller decides what that means — `select`
 * treats an unknown file and an untested one as opposite answers, and the map
 * alone cannot tell which question is being asked.
 */
export function testsForLine(map: CoverageMap, file: string, line: number): TestEntry[] {
  const functions = map.files[file]
  if (functions === undefined) return []

  const indices = new Set<number>()
  let inside = false
  for (const [key, entry] of Object.entries(functions)) {
    // The module body's V8 range is the whole file, but it is module scope, not
    // a function: a line that only the module body contains is outside every
    // function and takes the file-level answer (`cbd-73r.1`).
    if (key.startsWith('<module>')) continue
    if (line < entry.startLine || line > entry.endLine) continue
    inside = true
    for (const index of entry.tests) indices.add(index)
  }
  if (!inside) {
    for (const entry of Object.values(functions)) for (const index of entry.tests) indices.add(index)
  }
  return [...indices]
    .sort((a, b) => a - b)
    .map((index) => map.tests[index]!)
    .filter(Boolean)
}

/**
 * Tests that read `file`: its per-test entry and every group that lists it.
 * Ascending, no duplicates.
 */
export function testsReading(map: CoverageMap, file: string): number[] {
  const found = new Set<number>(map.reads?.[file] ?? [])
  for (const group of map.readGroups ?? []) {
    if (!group.reads.includes(file)) continue
    for (const index of group.tests) found.add(index)
  }
  return [...found].sort((a, b) => a - b)
}

/**
 * Tests that listed a directory `path` is under, per the caller's `isUnder`.
 * Ascending, no duplicates.
 */
export function testsListing(
  map: CoverageMap,
  path: string,
  isUnder: (path: string, dir: string) => boolean,
): number[] {
  const found = new Set<number>()
  for (const [dir, tests] of Object.entries(map.dirReads ?? {})) {
    if (!isUnder(path, dir)) continue
    for (const index of tests) found.add(index)
  }
  for (const group of map.readGroups ?? []) {
    if (!group.dirReads.some((dir) => isUnder(path, dir))) continue
    for (const index of group.tests) found.add(index)
  }
  return [...found].sort((a, b) => a - b)
}
