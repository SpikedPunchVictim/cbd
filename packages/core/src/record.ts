import { isAbsolute, resolve } from 'node:path'
import { canonicalPath } from './paths.js'

/**
 * The record API — what a test, or a helper it calls, can tell CBD.
 * **Plain functions, no runner context argument.** The roadmap's constraint is
 * that consumer code gets the API through the adapter contract and nothing else;
 * a helper like `sourceText(path)` should be able to say "this test read this
 * file" without knowing which runner is underneath. The functions here are
 * therefore free of runner types and free of an explicit test id: the recorder
 * that is open when they are called is the one that receives them.
 *
 * **Why not `AsyncLocalStorage`.** The roadmap proposes owning a context per test,
 * which is the right shape for concurrent execution. But none of the supported
 * runners lets a *plugin* wrap the test body: japa emits events around a function
 * it calls itself, and mocha/Vitest/Jest/`node:test` are the same from a reporter's
 * seat. A context established in a `beforeEach` does not necessarily survive into
 * the runner's invocation of the test. So the boundary the adapters already report
 * — start, end — stays the source of truth, and calls are attributed to the open
 * window. Vitest runs files in separate workers and only overlaps tests with its
 * opt-in `concurrent` API; a runner that overlaps by default would need an
 * adapter-side guarantee, which is recorded in the contract ADR.
 *
 * **Outside a window, a call is shard-wide, not guessed.** A call between two tests,
 * or after the last one, has no test to charge, so the recorder files it against
 * every test in the shard: over-selection, never a dropped dependency. A call made
 * while a spec file is importing is filed against that spec's tests. A call made after
 * the run is closed is still ignored: with no recorder open the API cannot tell a closed
 * shard from a run that is not recording at all, so it cannot warn without noise on every
 * unrecorded run. The change stays unknown to the map, which escalates to `all`, and
 * `alwaysSelect` remains the documented backstop.
 */

/** What the open recorder offers. Implemented by `Recorder`; no other implementation is expected. */
export interface RecordSink {
  /** A file the test read. */
  noteRead(path: string): void
  /** A directory the test listed. */
  noteReadDir(dir: string): void
  /** Something the test depends on that coverage cannot express. */
  noteOpaque(reason: string): void
  /**
   * A declared dependency: paths the test needs, as files.
   *
   * Separate from `noteRead` so a recorder can keep the two kinds apart in the
   * map if a rule ever needs to; today both select the reader on a change.
   */
  noteDependency(paths: readonly string[]): void
  /** Environment variables the open test consulted. */
  noteEnv(keys: readonly string[]): void
}

let active: RecordSink | null = null

/**
 * Makes `sink` the receiver of record calls until the returned function runs.
 *
 * The recorder calls this at test start and releases at test end. It returns a
 * restore function rather than clearing a global so that a nested recorder (a
 * service's, or a second source in one process) cannot leave the previous one
 * switched off.
 */
export function activateRecordSink(sink: RecordSink): () => void {
  const previous = active
  active = sink
  return () => {
    active = previous
  }
}

/** The sink currently receiving calls, if a recorder is open. */
export function recordSink(): RecordSink | null {
  return active
}

function absolute(path: string): string {
  // The recorder's read tracker already sees resolved paths; a helper may pass a
  // path relative to its own working directory, which is the natural thing to
  // write. The map's keys are realpaths (the build canonicalizes its root), so a
  // declared dependency through a symlink has to be canonicalized too — including
  // one that does not exist yet.
  return canonicalPath(isAbsolute(path) ? path : resolve(path))
}

/**
 * Declares that the running test read `path`.
 *
 * Call it inside the test (or a helper it calls). A call made while the spec file is
 * importing is attributed to that spec's tests.
 */
export function recordRead(path: string): void {
  active?.noteRead(absolute(path))
}

/**
 * Declares that the running test listed `dir`; an entry added to, removed from,
 * renamed, copied or retyped under it selects the test. A content edit of an
 * entry that is already listed is a `recordRead` dependency instead.
 */
export function recordDirRead(dir: string): void {
  active?.noteReadDir(absolute(dir))
}

/**
 * Declares files the running test depends on without reading them through `fs`.
 *
 * This is for a test that compiles against a package, compares a generated file,
 * or otherwise depends on something coverage cannot see. Each path is treated as
 * a read for selection.
 */
export function recordDependency(paths: string | readonly string[]): void {
  const list = typeof paths === 'string' ? [paths] : paths
  active?.noteDependency(list.map(absolute))
}

/**
 * Declares the environment variables the running test consults.
 *
 * Their values are never recorded — the shard keeps a hash — and selection compares
 * the current environment against those hashes, so a changed flag selects the tests
 * that declared it even when no file changed and no coverage could have seen it.
 * Declaring a variable the test does not read only over-selects; failing to declare
 * one leaves it invisible, which is the same boundary as any unrecorded dependency.
 */
export function recordEnv(keys: string | readonly string[]): void {
  const list = typeof keys === 'string' ? [keys] : keys
  active?.noteEnv(list)
}

/**
 * Marks the running test as depending on something entirely invisible.
 *
 * A test that spawns a tool, starts a service, or reaches another process has no
 * file to name. Such a test is selected by **any** in-scope change: the marker
 * says only that the map cannot answer for it. Prefer `recordDependency` or
 * `recordRead` when a path can be named — the marker is the honest fallback, not
 * a convenience.
 */
export function recordOpaque(reason: string): void {
  active?.noteOpaque(reason)
}
