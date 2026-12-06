/**
 * Record the files a test reads, for oracles coverage cannot see.
 *
 * A test that greps `drain.ts`, lists `edge/pipeline/src`, or has `tsc` read a
 * declaration executes none of the file it depends on. V8 coverage therefore has
 * no edge to draw, and a change to the read file looked unrelated. The tracker
 * wraps the public `node:fs` / `node:fs/promises` read, stat and directory APIs
 * **in the test process** and reports each path to the open test window; the
 * build then carries `reads` / `dirReads` into the map, and selection treats a
 * change to one as reaching the test.
 *
 * **What this can and cannot see.** It sees calls through the public `fs` module
 * after `syncBuiltinESMExports()`, so named ESM imports and libraries that call
 * `fs.readFileSync` at call time (including `ts.sys`) are captured. It does not
 * see a module that captured a function reference before the install, native
 * addons, a child process (Node or otherwise), or a separately started service.
 * Those remain the job of `alwaysSelect`; the docs and the README say so rather
 * than implying read tracking is complete.
 *
 * **Only the open window is charged.** A read during test-file import, between
 * tests, or after the last test has no test to attribute it to. The load/between
 * buckets already escalate those dependencies, and guessing would be worse than
 * the gap.
 *
 * Reads are reported at **call time**, not completion: the path is known then, and
 * an async read that finishes after the window still belongs to the test that
 * asked for it. The sink may be one recorder per process (japa) or one per test
 * file (Vitest/Jest); installs form a stack, and the newest is the active one.
 */
import fs from 'node:fs'
import promises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalPath } from './paths.js'

/** What the recorder exposes to the tracker. */
export interface ReadSink {
  noteRead(path: string): void
  noteReadDir(path: string): void
  /**
   * What a file held when this sink's tracker saw it read, as a SHA-1 of its bytes,
   * once for each change of bytes between reads. A build compares them with the
   * file it finds afterwards: a file edited while the tests ran and put back leaves
   * a clean tree and no other trace.
   *
   * `undefined` says this process wrote the file itself: the bytes it reads from then
   * on are its own doing, so they are not fingerprinted, but the path was read.
   */
  noteStamp?(path: string, sha1: string | undefined): void
  /**
   * Changes when the sink starts over (a new run), so the tracker forgets which files
   * it already fingerprinted for it and fingerprints them again.
   */
  readonly stampEpoch?: number
}

/** `source` is a copy origin: a file or, for a recursive `cp`, a directory tree. */
type Kind = 'file' | 'dir' | 'link' | 'source'
type AnyFn = (...args: unknown[]) => unknown
type Target = Record<string, unknown>

interface Installed {
  sink: ReadSink
  /** The file's size and mtime when last fingerprinted for this sink: unchanged, it is not hashed again. */
  stamped: Map<string, string>
  /** Paths this process has written: a test's own edits are not an outside change. */
  written: Set<string>
  /** The sink's `stampEpoch` when `stamped` and `written` were filled. */
  epoch: number | undefined
}

const stack: Installed[] = []

/** A file larger than this is not fingerprinted: hashing it would cost more than the read it follows. */
const STAMP_LIMIT = 8 * 1024 * 1024

/**
 * The SHA-1 of what `path` holds now, with the size and mtime that identify those
 * bytes, or `undefined` for a directory, a file too large to be worth it, and one
 * that is missing or unreadable (an existence check). A hash is taken only when
 * `known` is not the file's current identity.
 */
function stampOf(path: string, known: string | undefined): { identity: string; sha1?: string } | undefined {
  if (path.split(sep).includes('node_modules')) return undefined
  suppressed += 1
  try {
    const stat = fs.statSync(path)
    if (!stat.isFile() || stat.size > STAMP_LIMIT) return undefined
    const identity = `${stat.size}:${stat.mtimeMs}:${stat.ino}`
    if (identity === known) return { identity }
    return { identity, sha1: createHash('sha1').update(fs.readFileSync(path)).digest('hex') }
  } catch {
    return undefined
  } finally {
    suppressed -= 1
  }
}
let saved: Array<{ target: Target; name: string; original: AnyFn }> | null = null
let suppressed = 0

/**
 * Run internal work whose file reads are not test dependencies.
 *
 * The recorder projects captured coverage inside a test boundary, and a queued
 * source may do that after the next test has started. Those reads belong to the
 * tool, not the test; without this they made the next test look like it had read
 * every source the previous window touched.
 *
 * Exported on the adapter seam for a consumer's own harness: a test-kit that
 * globs the tree or stats every spec to check its registry would otherwise be
 * recorded as a read by every test in every shard, so a changed spec would select
 * the whole package. Wrap that scan — and only tool work like it — in this.
 */
export function withoutReadTracking<T>(fn: () => T): T {
  suppressed += 1
  try {
    return fn()
  } finally {
    suppressed -= 1
  }
}

const FILE_FS = [
  'readFileSync',
  'readFile',
  'createReadStream',
  'existsSync',
  'statSync',
  'stat',
  'lstatSync',
  'lstat',
  'accessSync',
  'access',
] as const
const OPEN_FS = ['openSync', 'open'] as const
const OPEN_PROMISES = ['open'] as const
// The first argument is the file read: the source of a copy.
const SOURCE_FS = ['copyFileSync', 'copyFile', 'cpSync', 'cp', 'openAsBlob'] as const
const SOURCE_PROMISES = ['copyFile', 'cp'] as const
// A link's own path, not what it points at: `canonicalPath` would follow it to the target.
const LINK_FS = ['readlinkSync', 'readlink'] as const
const LINK_PROMISES = ['readlink'] as const
// Calls that change the file named by the argument at each index.
const WRITE_FS: Record<string, readonly number[]> = {
  writeFileSync: [0],
  writeFile: [0],
  appendFileSync: [0],
  appendFile: [0],
  createWriteStream: [0],
  truncateSync: [0],
  truncate: [0],
  copyFileSync: [1],
  copyFile: [1],
  cpSync: [1],
  cp: [1],
  renameSync: [0, 1],
  rename: [0, 1],
}
const WRITE_PROMISES: Record<string, readonly number[]> = {
  writeFile: [0],
  appendFile: [0],
  truncate: [0],
  copyFile: [1],
  cp: [1],
  rename: [0, 1],
}
const DIR_FS = ['readdirSync', 'readdir', 'opendirSync', 'opendir'] as const
const FILE_PROMISES = ['readFile', 'stat', 'lstat', 'access'] as const
const DIR_PROMISES = ['readdir', 'opendir'] as const

/**
 * The path argument of an fs call, canonical, or `undefined` for a file
 * descriptor or an unsupported value.
 *
 * A missing path (an `existsSync` check) has its nearest existing ancestor
 * canonicalized, so a later creation of that file still matches the build's root
 * even through a symlinked checkout.
 */
function pathOf(value: unknown): string | undefined {
  const resolved = absolutePathOf(value)
  return resolved === undefined ? undefined : canonicalPath(resolved)
}

function absolutePathOf(value: unknown): string | undefined {
  let path: string
  if (typeof value === 'string') path = value
  else if (Buffer.isBuffer(value)) path = value.toString()
  else if (value instanceof URL) {
    try {
      path = fileURLToPath(value)
    } catch {
      return undefined
    }
  } else return undefined
  return resolve(path)
}

/** A symlink's own path: only its directory is canonicalized, never the link. */
function linkPathOf(value: unknown): string | undefined {
  const resolved = absolutePathOf(value)
  if (resolved === undefined) return undefined
  return join(canonicalPath(dirname(resolved)), basename(resolved))
}

/** The identity kept for a path this process has written, which is never hashed. */
const OWN_WRITE = 'written'

/** Remember that this process writes `value`; its later versions are its own. */
function noteWrite(value: unknown): void {
  if (suppressed > 0) return
  const path = pathOf(value)
  const installed = stack[stack.length - 1]
  if (path === undefined || installed === undefined) return
  startOver(installed)
  installed.written.add(path)
}

/** Forget what was fingerprinted or written for a sink that has started a new run. */
function startOver(installed: Installed): void {
  if (installed.epoch === installed.sink.stampEpoch) return
  installed.epoch = installed.sink.stampEpoch
  installed.stamped.clear()
  installed.written.clear()
}

function note(kind: Kind, value: unknown): void {
  if (suppressed > 0) return
  const path = kind === 'link' ? linkPathOf(value) : pathOf(value)
  const installed = stack[stack.length - 1]
  const sink = installed?.sink
  if (path === undefined || installed === undefined || sink === undefined) return
  try {
    if (kind === 'dir' || kind === 'source') sink.noteReadDir(path)
    if (kind !== 'dir') sink.noteRead(path)
    if ((kind === 'file' || kind === 'source') && sink.noteStamp !== undefined) {
      startOver(installed)
      if (installed.written.has(path)) {
        if (installed.stamped.get(path) !== OWN_WRITE) {
          installed.stamped.set(path, OWN_WRITE)
          sink.noteStamp(path, undefined)
        }
      } else {
        const stamp = stampOf(path, installed.stamped.get(path))
        if (stamp !== undefined) {
          installed.stamped.set(path, stamp.identity)
          if (stamp.sha1 !== undefined) sink.noteStamp(path, stamp.sha1)
        }
      }
    }
  } catch {
    // A tracker never breaks the read it is observing.
  }
}

const MODULE_CODE = /\.[cm]?[jt]sx?$/i

/**
 * Whether `wrapper` was called by Node's module loader to load code.
 *
 * Some Node versions load modules through the public `fs`. Executed code is
 * coverage's to answer; counting the load as a read made every imported file a
 * dependency of every test in a one-process run. Imported JSON and other data stay
 * reads: coverage never sees them.
 */
function loadsCode(value: unknown, wrapper: AnyFn): boolean {
  const path = absolutePathOf(value)
  if (path === undefined || !MODULE_CODE.test(path)) return false
  const limit = Error.stackTraceLimit
  const caller: { stack?: string } = {}
  Error.stackTraceLimit = 1
  Error.captureStackTrace(caller, wrapper)
  const found = String(caller.stack).includes('node:internal/modules/')
  Error.stackTraceLimit = limit
  return found
}

function wrap(original: AnyFn, kind: Kind): AnyFn {
  const wrapper = function (this: unknown, ...args: unknown[]): unknown {
    // Untracked as a whole: `readFileSync` opens the file through a wrapped `open`.
    if (suppressed === 0 && kind === 'file' && loadsCode(args[0], wrapper)) {
      return withoutReadTracking(() => original.apply(this, args))
    }
    note(kind, args[0])
    return original.apply(this, args)
  }
  return wrapper
}

/**
 * Whether `open` flags permit reading. Opening for read is the dependency: a
 * later `read` or `FileHandle.readFile` goes through a descriptor with no path, so
 * the open is the one place the path is known. Only a write-only mode (`w`, `a`,
 * `wx`, `as`, `O_WRONLY`) is not a read; anything unrecognised counts as one, so
 * a surprising flag over-selects rather than hides a dependency.
 */
function opensForRead(flags: unknown): boolean {
  if (flags === undefined || flags === null) return true
  // The low two bits are the access mode (O_RDONLY 0, O_WRONLY 1, O_RDWR 2).
  if (typeof flags === 'number') return (flags & 3) !== fs.constants.O_WRONLY
  if (typeof flags === 'string') return flags.includes('+') || !/^[wa]/.test(flags)
  return true
}

/** Whether `open` flags permit writing: any `w`, `a` or `+` mode, or a write access mode. */
function opensForWrite(flags: unknown): boolean {
  if (typeof flags === 'number') return (flags & 3) !== fs.constants.O_RDONLY
  if (typeof flags === 'string') return /^[wa]/.test(flags) || flags.includes('+')
  return false
}

/** `open` wrapper: the path is a read only when the flags allow reading. */
function wrapOpen(original: AnyFn): AnyFn {
  const wrapper = function (this: unknown, ...args: unknown[]): unknown {
    // `open(path, cb)` and `open(path, flags, cb)`: a function is not flags.
    const flags = typeof args[1] === 'function' ? undefined : args[1]
    if (opensForWrite(flags)) noteWrite(args[0])
    if (opensForRead(flags) && !(suppressed === 0 && loadsCode(args[0], wrapper))) {
      note('file', args[0])
    }
    return original.apply(this, args)
  }
  return wrapper
}

/** A write wrapper: the file at each named argument is this process's own from here on. */
function wrapWrite(original: AnyFn, indexes: readonly number[]): AnyFn {
  return function (this: unknown, ...args: unknown[]): unknown {
    for (const index of indexes) noteWrite(args[index])
    return original.apply(this, args)
  }
}

function patch(): Array<{ target: Target; name: string; original: AnyFn }> {
  const originals: Array<{ target: Target; name: string; original: AnyFn }> = []
  const wrapOpens = (target: Target, names: readonly string[]): void => {
    for (const name of names) {
      const original = target[name]
      if (typeof original !== 'function') continue
      originals.push({ target, name, original: original as AnyFn })
      target[name] = wrapOpen(original as AnyFn)
    }
  }
  const fsPromises = (fs as unknown as { promises: Target }).promises
  // `node:fs/promises` can be a distinct object from `fs.promises` on some Node
  // versions; patch the namespace the adapter imported as well, but never the
  // same object twice (a double wrap restores a wrapper and leaks it).
  const targets: Array<[Target, readonly string[], Kind]> = [
    [fs as unknown as Target, FILE_FS, 'file'],
    [fs as unknown as Target, SOURCE_FS, 'source'],
    [fs as unknown as Target, LINK_FS, 'link'],
    [fs as unknown as Target, DIR_FS, 'dir'],
    [promises as unknown as Target, SOURCE_PROMISES, 'source'],
    [promises as unknown as Target, FILE_PROMISES, 'file'],
    [promises as unknown as Target, LINK_PROMISES, 'link'],
    [promises as unknown as Target, DIR_PROMISES, 'dir'],
    ...(fsPromises === (promises as unknown as Target)
      ? []
      : ([
          [fsPromises, FILE_PROMISES, 'file'],
          [fsPromises, SOURCE_PROMISES, 'source'],
          [fsPromises, LINK_PROMISES, 'link'],
          [fsPromises, DIR_PROMISES, 'dir'],
        ] as Array<[Target, readonly string[], Kind]>)),
  ]
  for (const [target, names, kind] of targets) {
    for (const name of names) {
      const original = target[name]
      if (typeof original !== 'function') continue
      originals.push({ target, name, original: original as AnyFn })
      target[name] = wrap(original as AnyFn, kind)
    }
  }
  const wrapWrites = (target: Target, calls: Record<string, readonly number[]>): void => {
    for (const [name, indexes] of Object.entries(calls)) {
      const original = target[name]
      if (typeof original !== 'function') continue
      originals.push({ target, name, original: original as AnyFn })
      target[name] = wrapWrite(original as AnyFn, indexes)
    }
  }
  wrapWrites(fs as unknown as Target, WRITE_FS)
  wrapWrites(promises as unknown as Target, WRITE_PROMISES)
  if (fsPromises !== (promises as unknown as Target)) wrapWrites(fsPromises, WRITE_PROMISES)
  wrapOpens(fs as unknown as Target, OPEN_FS)
  wrapOpens(promises as unknown as Target, OPEN_PROMISES)
  if (fsPromises !== (promises as unknown as Target)) wrapOpens(fsPromises, OPEN_PROMISES)
  return originals
}

/**
 * Install a sink for this process. Returns an idempotent uninstall.
 *
 * Installs form a stack so a runner that runs several test files in one worker
 * (Vitest, Jest) can open a sink per file; the newest open window receives reads.
 * Patching is process-wide and is restored when the last sink is removed.
 */
export function installReadTracking(sink: ReadSink): () => void {
  const entry: Installed = { sink, stamped: new Map(), written: new Set(), epoch: sink.stampEpoch }
  if (stack.length === 0) {
    saved = patch()
    syncBuiltinESMExports()
  }
  stack.push(entry)
  let removed = false
  return (): void => {
    if (removed) return
    removed = true
    const index = stack.indexOf(entry)
    if (index !== -1) stack.splice(index, 1)
    if (stack.length === 0 && saved !== null) {
      for (const { target, name, original } of saved) target[name] = original
      saved = null
      syncBuiltinESMExports()
    }
  }
}
