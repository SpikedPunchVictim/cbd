/**
 * `createCbd(config)` — the five verbs over one bound config (ADR-0003).
 *
 * Real git and real shard files: the verbs are the product surface, so a stub map
 * would prove the wiring but not that `build` writes what `select` later reads.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { realpath } from '../src/paths.js'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'
import { loadConfig } from '../src/config.js'
import { DirtyRecordingError } from '../src/resolve.js'
import { createCbd, dirtyFiles, mapDependsOn, nearestMapCommit, writeStartSnapshot, type BuildResult } from '../src/factory.js'
import { loadMap, saveMap, type CoverageMap } from '../src/map.js'
import type { Change } from '../src/changes.js'
import type { Selection } from '../src/select.js'
import type { TouchRef } from '../src/shard.js'
import { IncompleteShardError, SHARD_VERSION } from '../src/shard.js'
import { tempRepo, type TempRepo } from './support/git.js'

const ref = (file: string, key: string, start: number, end: number): TouchRef => [
  file,
  key,
  start,
  end,
]

function lineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

/**
 * A v2 shard for the verbs, written from map-coordinate `TouchRef`s.
 *
 * The recorder would produce script ids and byte ranges, and the build resolves
 * them; the factory's tests care about the verbs, not the recording, so this helper
 * does the recording's job: it points each touch at the real file the test wrote and
 * turns the requested lines into offsets. A file a test only *sees* (a load bucket
 * for a module that no test reaches) is created with enough lines to hold it — that
 * is what makes it resolvable and therefore `seen`.
 */
function shardText(
  commit: string,
  tests: Array<{
    title: string
    file: string | null
    touches: TouchRef[]
    reads?: string[]
    dirReads?: string[]
  }>,
  options: { buckets?: Partial<Record<'load' | 'between' | 'teardown', TouchRef[]>>; end?: boolean } = {},
): string {
  const records: unknown[] = [{ type: 'shard', version: 2, commit, pid: 1, startedAt: 'T0' }]
  const scripts = new Map<string, { id: string; url: string; size: number; mtimeMs: number }>()
  const texts = new Map<string, string>()
  const functions = new Set<string>()

  const textFor = (file: string, endLine: number): string => {
    const cached = texts.get(file)
    if (cached !== undefined) return cached
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      mkdirSync(dirname(file), { recursive: true })
      text = '// synthetic\n'.repeat(Math.max(endLine, 1))
      writeFileSync(file, text)
    }
    texts.set(file, text)
    return text
  }

  const rowsFor = (touches: TouchRef[]): Record<string, [number, number][]> => {
    const out: Record<string, [number, number][]> = {}
    for (const [file, key, startLine, endLine] of touches) {
      const text = textFor(file, endLine)
      let script = scripts.get(file)
      if (script === undefined) {
        const stat = statSync(file)
        script = {
          id: String(scripts.size + 1),
          url: pathToFileURL(file).href,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        }
        scripts.set(file, script)
        records.push({ type: 'script', scriptId: script.id, url: script.url, size: script.size, mtimeMs: script.mtimeMs })
      }
      const starts = lineStarts(text)
      const lineStart = starts[Math.min(startLine, starts.length) - 1] ?? 0
      // Offset 0 is V8's module body, and the build names it `<module>`. A named
      // function never starts there, so nudge a synthetic one inside line 1.
      const start = lineStart === 0 && text.length > 1 ? 1 : lineStart
      const end = Math.max(start, starts[Math.min(endLine, starts.length) - 1] ?? start)
      const id = `${file}\u0000${String(start)}`
      if (!functions.has(id)) {
        functions.add(id)
        records.push({
          type: 'function',
          scriptId: script.id,
          start,
          end,
          // The map key is `name@ordinal`; the fixture uses `@0` throughout.
          name: key.replace(/@\d+$/, ''),
        })
      }
      ;(out[script.id] ??= []).push([start, end])
    }
    return out
  }

  for (const entry of tests) {
    records.push({
      type: 'test',
      title: entry.title,
      file: entry.file,
      status: 'passed',
      durationMs: 1,
      touches: rowsFor(entry.touches),
      ...(entry.reads === undefined ? {} : { reads: entry.reads }),
      ...(entry.dirReads === undefined ? {} : { dirReads: entry.dirReads }),
    })
  }
  for (const kind of ['load', 'between', 'teardown'] as const) {
    const touches = options.buckets?.[kind]
    if (touches !== undefined) records.push({ type: kind, touches: rowsFor(touches) })
  }
  if (options.end !== false) records.push({ type: 'end', tests: tests.length, finishedAt: 'T1' })
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
}

function writeShard(root: string, name: string, text: string): string {
  const dir = join(root, '.cbd', 'shards')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, text)
  return path
}

/** A repository with one commit and a shard for it: the shape every verb starts from. */
function prepared(): {
  repo: TempRepo
  a: string
  spec: string
  commit: string
  cleanup: () => void
} {
  const repo = tempRepo()
  // The factory canonicalizes its root, and Node reports a `/var` fixture as
  // `/private/var`; the map keys have to be the canonical ones to match.
  const root = realpath(repo.root)
  const a = join(root, 'src/a.ts')
  const spec = join(root, 'tests/a.spec.ts')
  repo.write('src/a.ts', 'export function add(a, b) {\n  return a + b;\n}\n')
  repo.write('tests/a.spec.ts', "import { add } from '../src/a.js'\n")
  const commit = repo.commit('base')
  writeShard(
    repo.root,
    'run.ndjson',
    shardText(commit, [
      { title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
      { title: 'reads', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
    ]),
  )
  return { repo, a, spec, commit, cleanup: () => repo.cleanup() }
}

test.group('createCbd', () => {
  test('build merges the shards for the commit and writes a loadable map', () => {
    const { repo, a, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      const result = cbd.build()

      assert.equal(result.commit, commit)
      assert.equal(result.tests, 2)
      assert.equal(result.files, 1)
      assert.equal(result.path, join(realpath(repo.root), '.cbd/maps', commit, 'map.json'))
      assert.deepEqual(result.shards, [join('.cbd', 'shards', 'run.ndjson')])

      const loaded = loadMap(repo.root, commit)
      assert.deepEqual(Object.keys(loaded.map.files), [a])
      assert.deepEqual(loaded.map.tests.map((entry) => entry.title), ['adds', 'reads'])
    } finally {
      cleanup()
    }
  })

  test('build ignores a shard recorded at another commit unless it is named', () => {
    const { repo, a, commit, cleanup } = prepared()
    try {
      writeShard(repo.root, 'stale.ndjson', shardText('deadbeef', [
        { title: 'stale test', file: null, touches: [ref(a, 'add@0', 1, 3)] },
      ]))
      const cbd = createCbd({ root: repo.root })
      assert.equal(cbd.build().tests, 2, 'the default glob is commit-filtered')

      const explicit = cbd.build({
        shards: [join(repo.root, '.cbd/shards/run.ndjson'), join(repo.root, '.cbd/shards/stale.ndjson')],
      })
      assert.equal(explicit.tests, 3, 'an explicit list is the caller’s choice')
      assert.equal(explicit.commit, commit)
    } finally {
      cleanup()
    }
  })

  // A killed run leaves a shard with no footer; it is not this commit's evidence,
  // and refusing the whole build for it made one interrupted run poison every
  // later build until the file was removed by hand.
  test('an incomplete shard from another commit does not fail the default build', () => {
    const { repo, cleanup } = prepared()
    try {
      writeShard(repo.root, 'killed.ndjson', `${JSON.stringify({
        type: 'shard', version: SHARD_VERSION, commit: 'deadbeef', pid: 1, startedAt: 'T0',
      })}\n`)
      const cbd = createCbd({ root: repo.root })

      const result = cbd.build()
      assert.equal(result.tests, 2)
      assert.deepEqual(result.shards, [join('.cbd', 'shards', 'run.ndjson')])

      // The same file at this commit is still refused: it is evidence this map
      // would otherwise be built from.
      writeShard(repo.root, 'killed.ndjson', `${JSON.stringify({
        type: 'shard', version: SHARD_VERSION, commit: result.commit, pid: 1, startedAt: 'T0',
      })}\n`)
      assert.throws(() => cbd.build(), /no end record/)
    } finally {
      cleanup()
    }
  })

  test('a partial build at a mapped commit keeps the tests that did not run', () => {
    for (const options of [{}, { incremental: true }]) {
      const { repo, a, spec, commit, cleanup } = prepared()
      try {
        const cbd = createCbd({ root: repo.root })
        cbd.build()
        writeShard(
          repo.root,
          'run.ndjson',
          shardText(commit, [{ title: 'adds', file: join(dirname(spec), 'other.spec.ts'), touches: [ref(a, 'add@0', 1, 3)] }]),
        )
        cbd.build(options)
        const titles = loadMap(repo.root, commit).map.tests.map((entry) => entry.title).sort()
        assert.deepEqual(titles, ['adds', 'adds', 'reads'])
      } finally {
        cleanup()
      }
    }
  })

  test('a map from before 1.0.0 counts as no map', () => {
    const { repo, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      const { path } = cbd.build()
      const outdate = (): void =>
        writeFileSync(path, readFileSync(path, 'utf8').replace('"version":3', '"version":2'))
      outdate()
      assert.equal(nearestMapCommit(repo.root), undefined)
      assert.throws(() => cbd.select(), /no map.*before 1\.0\.0/s)
      // Neither kind of build trips over it; each replaces it from the shards.
      for (const incremental of [false, true]) {
        outdate()
        cbd.build({ incremental })
        assert.equal(loadMap(repo.root, commit).map.version, 3)
      }
    } finally {
      cleanup()
    }
  })

  test('a script git ignores and a test deleted does not stop the build', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      repo.write('.gitignore', 'gen/\n.cbd/\n')
      const preload = join(dirname(dirname(a)), 'gen/preload.js')
      const record = (): void => {
        writeShard(
          repo.root,
          'run.ndjson',
          shardText(commit, [{ title: 'adds', file: spec, touches: [ref(preload, 'boot@0', 1, 2)] }]),
        )
      }
      record()
      rmSync(preload)
      const cbd = createCbd({ root: repo.root })
      assert.deepEqual(cbd.build().unseenCode, [join('gen', 'preload.js')])

      // A missing script git does not ignore could be a real change.
      const kept = join(dirname(dirname(a)), 'src/gone.js')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(commit, [{ title: 'adds', file: spec, touches: [ref(kept, 'boot@0', 1, 2)] }]),
      )
      rmSync(kept)
      assert.throws(() => cbd.build(), /cannot read/)
    } finally {
      cleanup()
    }
  })

  test('tests that ran code outside the repository are selected on every change', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      // Any real text file outside the fixture repository and the temp directory: this
      // spec, unless the checkout is itself under the temp directory.
      const here = fileURLToPath(import.meta.url)
      const underTemp = [tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp'])].some((dir) => {
        // Another drive gives an absolute path back, not a `..` one.
        const rel = relative(realpath(dir), here)
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
      })
      const sibling = underTemp ? process.execPath : here
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(commit, [
          { title: 'linked', file: spec, touches: [ref(sibling, 'add@0', 1, 3)] },
          { title: 'local', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
          { title: 'elsewhere', file: spec, touches: [] },
        ]),
      )
      const cbd = createCbd({ root: repo.root })
      const built = cbd.build()
      assert.equal(built.unseenCode?.length, 1, `outside file ${sibling}, repo ${repo.root}, built ${JSON.stringify(built.unseenCode)}`)
      // Editing `a` reaches its own test and, with it, the one no diff can speak for.
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      assert.deepEqual(cbd.select().selected.map((entry) => entry.title).sort(), ['linked', 'local'])
    } finally {
      cleanup()
    }
  })

  test('an owed test is dropped when its spec no longer declares it, not when it did not run', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      const record = (titles: string[], declared: string[], failing?: string): string[] => {
        const text = shardText(
          commit,
          titles.map((title) => ({ title, file: spec, touches: [ref(a, 'add@0', 1, 3)] })),
        )
        const lines = text.trimEnd().split('\n').map((line) => {
          const record = JSON.parse(line) as { type: string; title?: string; status?: string }
          if (record.type === 'test' && record.title === failing) record.status = 'failed'
          return JSON.stringify(record)
        })
        lines.splice(1, 0, JSON.stringify({ type: 'declared', file: spec, titles: declared }))
        writeShard(repo.root, 'run.ndjson', lines.join('\n') + '\n')
        cbd.build({ incremental: true })
        return (loadMap(repo.root, commit).map.nonGreen ?? []).map((entry) => entry.title)
      }
      writeShard(repo.root, 'run.ndjson', shardText(commit, [{ title: 'other', file: spec, touches: [] }]))
      cbd.build()
      assert.deepEqual(record(['other', 'old'], ['other', 'old'], 'old'), ['old'])
      assert.deepEqual(record(['other'], ['other', 'old']), ['old'])
      assert.deepEqual(record(['other', 'new'], ['other', 'new']), [])
    } finally {
      cleanup()
    }
  })

  test('a new test file that no run loaded is owed whole; helpers and run files are not', () => {
    const { repo, spec, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      const root = realpath(repo.root)
      const body = "test('x', () => {})\n"
      repo.write('.gitignore', 'out/\n.cbd/\n')
      repo.write('tests/new.spec.ts', body)
      repo.write('tests/ran.spec.ts', body)
      repo.write('tests/built.spec.ts', body)
      repo.write('tests/helper.ts', 'export const one = 1\n')
      const next = repo.commit('more')
      repo.write('out/tests/built.spec.js', body)
      const run = (files: string[], at = next): BuildResult => {
        writeShard(
          repo.root,
          'run.ndjson',
          shardText(at, files.map((file) => ({ title: 'x', file, touches: [] }))),
        )
        return cbd.build()
      }
      const owed = join(root, 'tests/new.spec.ts')
      const result = run([spec, join(root, 'tests/ran.spec.ts'), join(root, 'out/tests/built.spec.js')])
      assert.deepEqual(result.unrun, [owed])
      assert.deepEqual(loadMap(repo.root, next).map.unfinished, [owed])

      // Still owed after a later build that did not run it, gone once it has.
      assert.deepEqual(run([spec]).unrun, [owed])
      assert.equal(run([spec, owed]).unrun, undefined)
      assert.equal(loadMap(repo.root, next).map.unfinished, undefined)

      // A moved spec is as new as an added one: its old path is gone from the map.
      repo.git(['mv', 'tests/new.spec.ts', 'tests/moved.spec.ts'])
      const moved = repo.commit('move')
      assert.deepEqual(run([spec], moved).unrun, [join(root, 'tests/moved.spec.ts')])
      assert.ok(commit)
    } finally {
      cleanup()
    }
  })

  test('a built spec does not stand in for an unrun one of the same name', () => {
    const { repo, spec, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      const root = realpath(repo.root)
      const body = "test('x', () => {})\n"
      repo.write('.gitignore', 'out/\n.cbd/\n')
      repo.write('unit/b.spec.ts', body)
      repo.write('int/b.spec.ts', body)
      const next = repo.commit('twins')
      repo.write('out/unit/b.spec.js', body)
      repo.write('out/int/b.spec.js', body)
      const run = (files: string[]): string[] | undefined => {
        writeShard(
          repo.root,
          'run.ndjson',
          shardText(next, files.map((file) => ({ title: 'x', file: join(root, file), touches: [] }))),
        )
        return cbd.build().unrun
      }
      // One output cannot say which of the two it was built from.
      assert.deepEqual(run([relative(root, spec), 'out/unit/b.spec.js']), [
        join(root, 'int/b.spec.ts'),
        join(root, 'unit/b.spec.ts'),
      ])
      assert.equal(run(['out/unit/b.spec.js', 'out/int/b.spec.js']), undefined)
    } finally {
      cleanup()
    }
  })

  test('a test that never passed is not forgotten by a build that leaves its spec out', () => {
    const { repo, spec, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      const bad = join(realpath(repo.root), 'tests/bad.spec.ts')
      repo.write('tests/bad.spec.ts', "test('bad', () => {})\n")
      const failing = shardText(commit, [{ title: 'bad', file: bad, touches: [] }]).replace(
        '"status":"passed"',
        '"status":"failed"',
      )
      writeShard(repo.root, 'bad.ndjson', failing)
      cbd.build({ includeNonGreen: false })
      assert.deepEqual(loadMap(repo.root, commit).map.nonGreen?.map((t) => t.title), ['bad'])
      rmSync(join(repo.root, '.cbd/shards/bad.ndjson'))
      writeShard(repo.root, 'run.ndjson', shardText(commit, [{ title: 'adds', file: spec, touches: [] }]))
      cbd.build()
      assert.ok(loadMap(repo.root, commit).map.nonGreen?.some((t) => t.title === 'bad'))
    } finally {
      cleanup()
    }
  })

  test('an uncommitted file outside the root that a test only read stops the map', () => {
    const repo = tempRepo()
    try {
      const top = realpath(repo.root)
      const root = join(top, 'pkg')
      const spec = join(root, 'tests/a.spec.ts')
      const data = join(top, 'lib/data.json')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('pkg/tests/a.spec.ts', "test('reads', () => {})\n")
      repo.write('lib/data.json', '{}\n')
      repo.write('lib/other.json', '{}\n')
      const commit = repo.commit('base')
      writeShard(root, 'run.ndjson', shardText(commit, [{ title: 'reads', file: spec, touches: [], reads: [data] }]))
      const cbd = createCbd({ root })
      repo.write('lib/other.json', '[]\n')
      cbd.build()
      assert.equal(loadMap(root, commit).map.dirty, false)
      repo.write('lib/data.json', '[]\n')
      assert.throws(() => cbd.build(), /\.\.[\\/]lib[\\/]data\.json/)
    } finally {
      repo.cleanup()
    }
  })

  test('a change to a file or directory a test read outside the root selects it', () => {
    const repo = tempRepo()
    try {
      const top = realpath(repo.root)
      const root = join(top, 'pkg')
      const spec = join(root, 'tests/a.spec.ts')
      const data = join(top, 'testdata/limits.json')
      const folder = join(top, 'fixtures')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('pkg/tests/a.spec.ts', "test('reads', () => {})\ntest('lists', () => {})\n")
      repo.write('testdata/limits.json', '{"limit": 5}\n')
      repo.write('fixtures/one.txt', 'one\n')
      repo.write('unrelated/notes.txt', 'notes\n')
      const commit = repo.commit('base')
      writeShard(root, 'run.ndjson', shardText(commit, [
        { title: 'reads', file: spec, touches: [], reads: [data] },
        { title: 'lists', file: spec, touches: [], dirReads: [folder] },
      ]))
      const cbd = createCbd({ root })
      cbd.build()
      const selected = (): string[] => cbd.select().selected.map((test) => test.title).sort()
      repo.write('unrelated/notes.txt', 'changed\n')
      assert.deepEqual(selected(), [])
      repo.write('testdata/limits.json', '{"limit": 6}\n')
      assert.deepEqual(selected(), ['reads'])
      repo.write('fixtures/two.txt', 'two\n')
      assert.deepEqual(selected(), ['lists', 'reads'])
    } finally {
      repo.cleanup()
    }
  })

  test('a read made in a hook, and a directory listed, above the root count', () => {
    const repo = tempRepo()
    try {
      const top = realpath(repo.root)
      const root = join(top, 'pkg')
      const spec = join(root, 'tests/a.spec.ts')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('pkg/tests/a.spec.ts', "test('reads', () => {})\ntest('lists', () => {})\n")
      repo.write('shared/config.json', '{"mode":"fast"}\n')
      repo.write('packages/foo/package.json', '{}\n')
      repo.write('unrelated/notes.txt', 'notes\n')
      const commit = repo.commit('base')
      const lines = shardText(commit, [
        { title: 'reads', file: spec, touches: [] },
        { title: 'lists', file: spec, touches: [], dirReads: [join(top, 'packages')] },
      ]).split('\n')
      // A root hook read it, so it belongs to every test of the process.
      lines.splice(1, 0, JSON.stringify({ type: 'loadReads', file: null, reads: [join(top, 'shared/config.json')], dirReads: [] }))
      writeShard(root, 'run.ndjson', lines.join('\n'))
      const cbd = createCbd({ root })
      cbd.build()
      const selected = (): string[] => cbd.select().selected.map((test) => test.title).sort()

      const depends = mapDependsOn(loadMap(root, commit).map)
      assert.equal(depends(join(top, 'shared/config.json')), true)
      assert.equal(depends(join(top, 'packages/bar/deep/x.txt')), true)
      assert.equal(depends(join(top, 'unrelated/notes.txt')), false)

      repo.write('unrelated/notes.txt', 'changed\n')
      assert.deepEqual(selected(), [])
      repo.write('shared/config.json', '{"mode":"slow"}\n')
      assert.deepEqual(selected(), ['lists', 'reads'])
      repo.git(['checkout', '--', 'shared/config.json'])
      assert.deepEqual(selected(), [])
      // A new file below a listed directory, not only one directly in it.
      repo.write('packages/bar/notes.txt', 'x\n')
      assert.deepEqual(selected(), ['lists'])
      rmSync(join(top, 'packages/bar'), { recursive: true })
      // A new package nothing imports is unknown, which answers all.
      repo.write('packages/baz/package.json', '{}\n')
      assert.equal(cbd.select().selection.mode, 'all')
    } finally {
      repo.cleanup()
    }
  })

  test('a read joined to its source by a source map counts as the source', () => {
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      repo.write('.gitignore', '.cbd/\ndist/\n')
      repo.write('tests/a.spec.ts', "test('reads', () => {})\n")
      repo.write('src/flags.json', '{"slow":false}\n')
      repo.write('other/notes.txt', 'n\n')
      const commit = repo.commit('base')
      // The build output is ignored by git; the test opened it, and its map names the source.
      repo.write('dist/flags.json', '{"slow":false}\n')
      repo.write('dist/flags.json.map', '{"version":3,"sources":["../src/flags.json"],"mappings":""}\n')
      writeShard(root, 'run.ndjson', shardText(commit, [
        { title: 'reads', file: spec, touches: [], reads: [join(root, 'dist/flags.json')] },
      ]))
      const cbd = createCbd({ root })

      repo.write('other/notes.txt', 'changed\n')
      cbd.build({ full: true })
      repo.git(['checkout', '--', 'other/notes.txt'])

      repo.write('src/flags.json', '{"slow":true}\n')
      assert.throws(() => cbd.build({ full: true }), DirtyRecordingError)
    } finally {
      repo.cleanup()
    }
  })

  test('a dirty package.json counts when the recording ran code beside it', () => {
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      const code = join(root, 'lib/a.js')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('tests/a.spec.ts', "test('uses lib', () => {})\n")
      repo.write('lib/a.js', 'exports.f = function f() {\n  return 1\n}\n')
      repo.write('lib/package.json', '{"main":"a.js"}\n')
      repo.write('elsewhere/package.json', '{"name":"x"}\n')
      const commit = repo.commit('base')
      writeShard(root, 'run.ndjson', shardText(commit, [
        { title: 'uses lib', file: spec, touches: [ref(code, 'f@0', 1, 3)] },
      ]))
      const cbd = createCbd({ root })

      // A manifest of a directory nothing ran from is not the recording's.
      repo.write('elsewhere/package.json', '{"name":"y"}\n')
      cbd.build({ full: true })
      repo.git(['checkout', '--', 'elsewhere/package.json'])

      repo.write('lib/package.json', '{"main":"b.js"}\n')
      assert.throws(() => cbd.build({ full: true }), DirtyRecordingError)
    } finally {
      repo.cleanup()
    }
  })

  test('a symlink retargeted since the commit counts as the file it pointed to', () => {
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      const first = join(root, 'lib/impl-a.js')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('tests/a.spec.ts', "test('uses impl', () => {})\n")
      repo.write('lib/impl-a.js', 'exports.f = function f() {\n  return 1\n}\n')
      repo.write('lib/impl-b.js', 'exports.f = function f() {\n  return 2\n}\n')
      symlinkSync('impl-a.js', join(root, 'lib/impl.js'))
      const commit = repo.commit('base')
      writeShard(root, 'run.ndjson', shardText(commit, [
        { title: 'uses impl', file: spec, touches: [ref(first, 'f@0', 1, 3)] },
      ]))
      const cbd = createCbd({ root })

      rmSync(join(root, 'lib/impl.js'))
      symlinkSync('impl-b.js', join(root, 'lib/impl.js'))
      assert.throws(() => cbd.build({ full: true }), DirtyRecordingError)
    } finally {
      repo.cleanup()
    }
  })

  test('a symlink reached through another link counts as the file at the end of the chain', () => {
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('tests/a.spec.ts', "test('uses impl', () => {})\n")
      repo.write('lib/impl-a.js', 'exports.f = function f() {\n  return 1\n}\n')
      repo.write('lib/impl-b.js', 'exports.f = function f() {\n  return 2\n}\n')
      symlinkSync('impl-a.js', join(root, 'lib/alias.js'))
      symlinkSync('alias.js', join(root, 'lib/impl.js'))
      const commit = repo.commit('base')
      writeShard(root, 'run.ndjson', shardText(commit, [
        { title: 'uses impl', file: spec, touches: [ref(join(root, 'lib/impl-a.js'), 'f@0', 1, 3)] },
      ]))
      rmSync(join(root, 'lib/impl.js'))
      symlinkSync('impl-b.js', join(root, 'lib/impl.js'))
      assert.throws(() => createCbd({ root }).build({ full: true }), DirtyRecordingError)
    } finally {
      repo.cleanup()
    }
  })

  test('a directory symlink retargeted since the commit counts as the files that ran under it', () => {
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('tests/a.spec.ts', "test('uses lib', () => {})\n")
      repo.write('src/x.js', 'exports.f = function f() {\n  return 1\n}\n')
      repo.write('src2/x.js', 'exports.f = function f() {\n  return 2\n}\n')
      repo.write('other/y.js', 'exports.g = function g() {\n  return 3\n}\n')
      symlinkSync('src', join(root, 'lib'))
      const commit = repo.commit('base')
      // Required as ../lib/x.js, the test is recorded under the real path.
      writeShard(root, 'run.ndjson', shardText(commit, [
        { title: 'uses lib', file: spec, touches: [ref(join(root, 'src/x.js'), 'f@0', 1, 3)] },
      ]))
      const cbd = createCbd({ root })

      rmSync(join(root, 'lib'))
      symlinkSync('src2', join(root, 'lib'))
      assert.throws(() => cbd.build({ full: true }), DirtyRecordingError)

      // Counter-check: a link nothing that ran sits under is only a dirty tree.
      writeShard(root, 'run.ndjson', shardText(commit, [
        { title: 'uses lib', file: spec, touches: [ref(join(root, 'other/y.js'), 'g@0', 1, 3)] },
      ]))
      cbd.build({ full: true })
      assert.equal(loadMap(root, commit).map.dirty, true)
    } finally {
      repo.cleanup()
    }
  })

  test('code a test ran from a git submodule is marked as a change no diff reports', () => {
    const origin = tempRepo()
    const repo = tempRepo()
    try {
      origin.write('x.js', 'exports.f = function f() {\n  return 1\n}\n')
      origin.write('data.json', '{"a":1}\n')
      origin.commit('sub')
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('tests/a.spec.ts', "test('uses sub', () => {})\n")
      repo.commit('base')
      repo.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', realpath(origin.root), 'sub'])
      const commit = repo.commit('add sub')
      writeShard(root, 'run.ndjson', shardText(commit, [
        { title: 'uses sub', file: spec, touches: [ref(join(root, 'sub/x.js'), 'f@0', 1, 3)], reads: [join(root, 'sub/data.json')] },
      ]))
      const cbd = createCbd({ root })

      // The superproject's diff never reports an edit inside it, so the tests are marked.
      cbd.build({ full: true })
      assert.ok(Object.keys(loadMap(root, commit).map.opaque ?? {}).some((key) => /sub[\\/]x\.js, which is in a git submodule/.test(key)))

      // A submodule with uncommitted edits is a dirty recording of what ran in it.
      writeFileSync(join(root, 'sub/data.json'), '{"a":2}\n')
      assert.throws(() => cbd.build({ full: true }), DirtyRecordingError)
    } finally {
      repo.cleanup()
      origin.cleanup()
    }
  })

  test('a repository whose index listing is larger than the git output cap still builds', () => {
    // `git ls-files --stage` is the one call that grows with every tracked file.
    // A shim in front of git answers it with 17 MiB, past the 16 MiB a capped call allows.
    if (process.platform === 'win32') return
    const repo = tempRepo()
    const shimDir = mkdtempSync(join(tmpdir(), 'cbd-git-shim-'))
    const path = process.env.PATH
    try {
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('tests/a.spec.ts', "test('uses it', () => {})\n")
      repo.write('src/a.js', 'exports.f = function f() {\n  return 1\n}\n')
      const commit = repo.commit('base')
      const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
      writeFileSync(
        join(shimDir, 'git'),
        `#!/bin/sh\ncase "$*" in *"ls-files --stage -z"*) head -c 17000000 /dev/zero | tr '\\0' x; exit 0;; esac\nexec "${real}" "$@"\n`,
      )
      chmodSync(join(shimDir, 'git'), 0o755)
      writeShard(root, 'run.ndjson', shardText(commit, [
        { title: 'uses it', file: spec, touches: [ref(join(root, 'src/a.js'), 'f@0', 1, 3)] },
      ]))
      process.env.PATH = `${shimDir}:${path ?? ''}`
      createCbd({ root }).build({ full: true })
      process.env.PATH = path
      assert.equal(loadMap(root, commit).map.tests.length, 1)
    } finally {
      process.env.PATH = path
      rmSync(shimDir, { recursive: true, force: true })
      repo.cleanup()
    }
  })

  for (const [name, dir, register] of [
    ['a submodule whose path holds a space', 'my lib', 'submodule'],
    ['a nested repository added as a gitlink with no .gitmodules', 'emb', 'gitlink'],
  ] as const) {
    test(`code run from ${name} is marked, not a crash`, () => {
      const origin = tempRepo()
      const repo = tempRepo()
      try {
        origin.write('x.js', 'exports.f = function f() {\n  return 1\n}\n')
        origin.commit('nested')
        const root = realpath(repo.root)
        const spec = join(root, 'tests/a.spec.ts')
        repo.write('.gitignore', '.cbd/\n')
        repo.write('tests/a.spec.ts', "test('uses it', () => {})\n")
        repo.commit('base')
        if (register === 'submodule') {
          repo.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', realpath(origin.root), dir])
        } else {
          repo.git(['clone', '-q', realpath(origin.root), dir])
          repo.git(['add', dir])
        }
        const commit = repo.commit('add it')
        writeShard(root, 'run.ndjson', shardText(commit, [
          { title: 'uses it', file: spec, touches: [ref(join(root, dir, 'x.js'), 'f@0', 1, 3)] },
        ]))
        createCbd({ root }).build({ full: true })
        assert.ok(
          Object.keys(loadMap(root, commit).map.opaque ?? {}).some((key) => /which is in a git submodule/.test(key)),
        )
      } finally {
        repo.cleanup()
        origin.cleanup()
      }
    })
  }

  test('a file read outside any test window counts as read, so a dirty one is refused', () => {
    // A hook that runs after the first test reads outside every window: no `reads`
    // entry names the file, only its fingerprint does.
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      const data = join(root, 'data/flags.json')
      const other = join(root, 'data/other.json')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('tests/a.spec.ts', "test('reads', () => {})\n")
      repo.write('data/flags.json', '{"slow":false}\n')
      repo.write('data/other.json', '{"a":1}\n')
      const commit = repo.commit('base')
      writeFileSync(data, '{"slow":true}\n')
      writeFileSync(other, '{"a":2}\n')
      const lines = shardText(commit, [{ title: 'reads', file: spec, touches: [], reads: [] }]).split('\n')
      const end = lines.findIndex((line) => line.includes('"type":"end"'))
      const stamp = (stamps: Record<string, string[]>): void => {
        const text = [...lines]
        text.splice(end, 0, JSON.stringify({ type: 'readStamps', stamps }))
        writeShard(root, 'run.ndjson', text.join('\n'))
      }
      const cbd = createCbd({ root })

      // Counter-check: an edited file no test read leaves a dirty map, not a refusal.
      stamp({})
      cbd.build({ full: true })
      assert.equal(loadMap(root, commit).map.dirty, true)

      // The fingerprint matches the bytes now: only the read itself can refuse.
      stamp({ [data]: [createHash('sha1').update('{"slow":true}\n').digest('hex')] })
      assert.throws(
        () => cbd.build({ full: true }),
        (error: unknown) => error instanceof DirtyRecordingError && /data[\\/]flags\.json/.test(error.message),
      )
    } finally {
      repo.cleanup()
    }
  })

  test('a read that changed while the tests ran and was restored is refused', () => {
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      const data = join(root, 'data/flags.json')
      const scratch = join(root, 'scratch.json')
      repo.write('.gitignore', '.cbd/\nscratch.json\n')
      repo.write('tests/a.spec.ts', "test('reads', () => {})\n")
      repo.write('data/flags.json', '{"slow":false}\n')
      const commit = repo.commit('base')
      writeFileSync(scratch, 'x\n')
      const sha = (text: string): string => createHash('sha1').update(text).digest('hex')
      const record = (stamps: Record<string, string[]>): void => {
        const lines = shardText(commit, [{ title: 'reads', file: spec, touches: [], reads: [data, scratch] }]).split('\n')
        const end = lines.findIndex((line) => line.includes('"type":"end"'))
        lines.splice(end, 0, JSON.stringify({ type: 'readStamps', stamps }))
        writeShard(root, 'run.ndjson', lines.join('\n'))
      }
      const cbd = createCbd({ root })

      // Same bytes as at the first read: builds. An ignored scratch file may change freely.
      record({ [data]: [sha('{"slow":false}\n')], [scratch]: [sha('before\n')] })
      cbd.build({ full: true })

      // The test saw other bytes than the commit holds, and the tree was put back.
      record({ [data]: [sha('{"slow":true}\n')] })
      assert.throws(
        () => cbd.build({ full: true }),
        (error: unknown) =>
          error instanceof DirtyRecordingError && /data[\\/]flags\.json changed while the tests ran/.test(error.message),
      )

      // A file the run wrote itself holds no version to compare, so restoring it passes.
      record({ [data]: [sha('{"slow":false}\n')], [scratch]: [] })
      cbd.build({ full: true })
      record({ [data]: [] })
      cbd.build({ full: true })

      // A later read of the same file saw the commit's bytes again: the earlier answer still counts.
      record({ [data]: [sha('{"slow":true}\n'), sha('{"slow":false}\n')] })
      assert.throws(() => cbd.build({ full: true }), DirtyRecordingError)
    } finally {
      repo.cleanup()
    }
  })

  test('a git status that fails is an error, not a clean tree', () => {
    const repo = tempRepo()
    try {
      repo.write('a.txt', 'a\n')
      repo.commit('base')
      repo.write('b.txt', 'b\n')
      assert.deepEqual(dirtyFiles(repo.root, '.cbd', undefined).map((file) => basename(file)), ['b.txt'])

      writeFileSync(join(repo.root, '.git', 'index'), 'not an index')
      assert.throws(() => dirtyFiles(repo.root, '.cbd', undefined), /^Error: cbd: git status failed/)
    } finally {
      repo.cleanup()
    }
  })

  test('outside a repository nothing differs from a commit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cbd-nogit-'))
    try {
      assert.deepEqual(dirtyFiles(dir, '.cbd', undefined), [])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('building for a commit the repository does not have says so', () => {
    const { repo, spec, cleanup } = prepared()
    try {
      const unknown = '0'.repeat(40)
      const shard = writeShard(repo.root, 'run.ndjson', shardText(unknown, [{ title: 'adds', file: spec, touches: [] }]))

      assert.throws(
        () => createCbd({ root: repo.root }).build({ commit: unknown, shards: [shard] }),
        /^Error: cbd: commit 0{7} is not in this repository/,
      )
    } finally {
      cleanup()
    }
  })

  test('a file edited when the run started still counts after it is reverted', () => {
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      const data = join(root, 'data/limits.json')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('tests/a.spec.ts', "test('reads', () => {})\n")
      repo.write('data/limits.json', '{"limit": 5}\n')
      const commit = repo.commit('base')
      const cbd = createCbd({ root })
      const record = (): string =>
        writeShard(root, 'run.ndjson', shardText(commit, [{ title: 'reads', file: spec, touches: [], reads: [data] }]))

      // A clean start: the same recording builds.
      const shard = record()
      writeStartSnapshot(root, '.cbd', undefined, shard)
      cbd.build({ full: true })

      // Edited when the run started, reverted before the build.
      repo.write('data/limits.json', '{"limit": 6}\n')
      writeStartSnapshot(root, '.cbd', undefined, shard)
      repo.git(['checkout', '--', 'data/limits.json'])
      assert.throws(
        () => cbd.build({ full: true }),
        (error: unknown) =>
          error instanceof DirtyRecordingError &&
          // The file is clean now; the note is what makes it count, so it is named.
          /edited when a run started.*\.cbd[\\/]shards[\\/]run\.start\.json/.test(error.message),
      )
    } finally {
      repo.cleanup()
    }
  })

  test('a later run under the same shard name does not forget what the earlier one started dirty', () => {
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const spec = join(root, 'tests/a.spec.ts')
      const data = join(root, 'data/limits.json')
      repo.write('.gitignore', '.cbd/\n')
      repo.write('tests/a.spec.ts', "test('reads', () => {})\n")
      repo.write('data/limits.json', '{"limit": 5}\n')
      const commit = repo.commit('base')
      const shard = writeShard(root, 'run.ndjson', shardText(commit, [{ title: 'reads', file: spec, touches: [], reads: [data] }]))
      repo.write('data/limits.json', '{"limit": 6}\n')
      writeStartSnapshot(root, '.cbd', undefined, shard)
      repo.git(['checkout', '--', 'data/limits.json'])
      // The second run starts clean and reuses the name; the first run's shards are still there.
      writeStartSnapshot(root, '.cbd', undefined, shard)
      assert.throws(() => createCbd({ root }).build({ full: true }), DirtyRecordingError)
    } finally {
      repo.cleanup()
    }
  })

  test('a recording over uncommitted edits to code the tests ran builds no map', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      const record = (): void => {
        writeShard(repo.root, 'run.ndjson', shardText(commit, [{ title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)] }]))
      }
      record()
      cbd.build({ full: true })
      const mapFile = join(realpath(repo.root), '.cbd/maps', commit, 'map.json')
      const before = readFileSync(mapFile, 'utf8')

      // These line numbers are the edited file's, not the commit's.
      repo.write('src/a.ts', '// new line\nexport function add(a, b) {\n  return a + b;\n}\n')
      record()
      assert.throws(() => cbd.build({ full: true }), (error: unknown) => {
        assert.ok(error instanceof DirtyRecordingError)
        assert.match(error.message, /src[\\/]a\.ts/)
        return true
      })
      // The map for the commit is as it was, so the edit still selects from it.
      assert.equal(readFileSync(mapFile, 'utf8'), before)
      repo.write('src/a.ts', '// new line\nexport function add(a, b) {\n  return b + a;\n}\n')
      assert.equal(cbd.select().selection.mode, 'subset')

      repo.git(['checkout', '--', 'src/a.ts'])
      record()
      cbd.build({ full: true })
    } finally {
      cleanup()
    }
  })

  test('edits committed between the recording and the build count as uncommitted', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      repo.write('src/a.ts', '// new line\nexport function add(a, b) {\n  return a + b;\n}\n')
      writeShard(repo.root, 'run.ndjson', shardText(commit, [{ title: 'adds', file: spec, touches: [ref(a, 'add@0', 2, 4)] }]))
      repo.commit('while the tests ran')
      const cbd = createCbd({ root: repo.root })
      assert.throws(() => cbd.build({ commit }), DirtyRecordingError)
    } finally {
      cleanup()
    }
  })

  test('uncommitted files the tests did not depend on do not stop the map', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      repo.write('notes.md', 'draft\n')
      repo.write('fixtures/unlisted.txt', 'x\n')
      writeShard(repo.root, 'run.ndjson', shardText(commit, [{ title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)] }]))
      const result = createCbd({ root: repo.root }).build({ full: true })
      assert.equal(result.tests, 1)
      assert.equal(loadMap(repo.root, commit).map.dirty, true)
    } finally {
      cleanup()
    }
  })

  test('data read while a spec loaded counts as depended on', () => {
    const { repo, a, spec, cleanup } = prepared()
    try {
      repo.write('fixtures/config.json', '{"mode":"fast"}\n')
      const head = repo.commit('fixture')
      repo.write('fixtures/config.json', '{"mode":"slow"}\n')
      const lines = shardText(head, [{ title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)] }]).split('\n')
      const config = join(realpath(repo.root), 'fixtures/config.json')
      lines.splice(1, 0, JSON.stringify({ type: 'loadReads', file: null, reads: [config], dirReads: [] }))
      writeShard(repo.root, 'run.ndjson', lines.join('\n'))
      assert.throws(() => createCbd({ root: repo.root }).build({ full: true }), /fixtures[\\/]config\.json/)
    } finally {
      cleanup()
    }
  })

  test('a file anywhere under a directory the tests listed counts as depended on', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const root = realpath(repo.root)
      repo.write('fixtures/one.txt', '1\n')
      const head = repo.commit('fixture')
      repo.write('fixtures/sub/two.txt', '2\n')
      const lines = shardText(head, [{ title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)], dirReads: [join(root, 'fixtures')] }]).split('\n')
      writeShard(repo.root, 'run.ndjson', lines.join('\n'))
      assert.throws(() => createCbd({ root: repo.root }).build({ full: true }), /fixtures[\\/]sub[\\/]two\.txt/)
      assert.notEqual(head, commit)
    } finally {
      cleanup()
    }
  })

  test('a change to code that ran at load runs the loading spec files whole', () => {
    const { repo, a, spec, cleanup } = prepared()
    try {
      const rules = join(dirname(a), 'rules.ts')
      repo.write('src/rules.ts', "export const rules = [\n  'one',\n]\n")
      const head = repo.commit('rules')
      writeShard(repo.root, 'run.ndjson', shardText(head, [{ title: 'rule one', file: spec, touches: [] }], { buckets: { load: [ref(rules, '<module>@0', 1, 3)] } }))
      const cbd = createCbd({ root: repo.root })
      cbd.build()

      // The new row's test is in no map, so only the whole file reaches it.
      repo.write('src/rules.ts', "export const rules = [\n  'one',\n  'two',\n]\n")
      assert.deepEqual(cbd.select().selection.files, [spec])

      // An edit to a function no spec ran at load still names tests only.
      repo.write('src/rules.ts', "export const rules = [\n  'one',\n]\n")
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      assert.equal(cbd.select().selection.files, undefined)
    } finally {
      cleanup()
    }
  })

  test('build reports the shards of another commit that it left out', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      assert.equal(cbd.build().skippedShards, undefined)

      const other = '0'.repeat(40)
      writeShard(repo.root, 'older.ndjson', shardText(other, [{ title: 'old', file: spec, touches: [ref(a, 'add@0', 1, 3)] }]))
      const result = cbd.build()
      assert.equal(result.commit, commit)
      assert.deepEqual(result.skippedShards, [{ path: join('.cbd', 'shards', 'older.ndjson'), commit: other }])
    } finally {
      cleanup()
    }
  })

  test('an incremental build owes a declared test that no map has a result for', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      const record = (titles: string[], declared: Record<string, string[]>): string[] => {
        const lines = shardText(
          commit,
          titles.map((title) => ({ title, file: spec, touches: [ref(a, 'add@0', 1, 3)] })),
        )
          .trimEnd()
          .split('\n')
        lines.splice(1, 0, JSON.stringify({ type: 'declared', file: spec, ...declared }))
        writeShard(repo.root, 'run.ndjson', `${lines.join('\n')}\n`)
        cbd.build({ incremental: true })
        return (loadMap(repo.root, commit).map.nonGreen ?? []).map((entry) => entry.title)
      }
      writeShard(repo.root, 'run.ndjson', shardText(commit, [{ title: 'adds', file: spec, touches: [] }]))
      cbd.build()
      // 'added' is new and the run's selection left it out; the other two will not run at all.
      const declared = { titles: ['adds', 'added', 'off', 'ruled out'], skipped: ['off'], idle: ['ruled out'] }
      assert.deepEqual(record(['adds'], declared), ['added'])
      assert.ok(cbd.select().selection.owed?.some((test) => test.title === 'added'))
      // Owed until it reports, and not a moment longer.
      assert.deepEqual(record(['adds'], declared), ['added'])
      assert.deepEqual(record(['adds', 'added'], declared), [])
    } finally {
      cleanup()
    }
  })

  test('a plain build carries forward a test the run declared and did not run', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      const record = (titles: string[], skipped?: string[], idle?: string[]): string[] => {
        const lines = shardText(
          commit,
          titles.map((title) => ({ title, file: spec, touches: [ref(a, 'add@0', 1, 3)] })),
        )
          .trimEnd()
          .split('\n')
        if (skipped !== undefined) {
          const declared = { type: 'declared', file: spec, titles: ['adds', 'reads'], skipped, idle }
          lines.splice(1, 0, JSON.stringify(declared))
        }
        writeShard(repo.root, 'run.ndjson', `${lines.join('\n')}\n`)
        cbd.build()
        const { map } = loadMap(repo.root, commit)
        return [...map.tests, ...(map.nonGreen ?? [])].map((test) => test.title).sort()
      }
      record(['adds', 'reads'], [])
      // The file ran, so only what it declares says the run was a narrowed one.
      assert.deepEqual(record(['adds'], []), ['adds', 'reads'])
      // `idle` covers a filtered-out test as well as a skipped one, so it is kept.
      assert.deepEqual(record(['adds'], [], ['reads']), ['adds', 'reads'])
      // A test the file now skips was not left out by anyone: nothing is carried.
      assert.deepEqual(record(['adds'], ['reads']), ['adds'])
    } finally {
      cleanup()
    }
  })

  test('an incremental build keeps what the earlier map saw run while modules loaded', () => {
    const { repo, spec, cleanup } = prepared()
    try {
      repo.write('src/m.ts', 'export function init() {\n  return 1;\n}\nexport function add() {\n  return 2;\n}\n')
      const other = join(dirname(spec), 'other.spec.ts')
      repo.write(relative(realpath(repo.root), other), '// spec\n')
      repo.write('src/h.ts', 'export function setup() {\n  return 1;\n}\n')
      const commit = repo.commit('m')
      const m = join(realpath(repo.root), 'src/m.ts')
      // Both are seen only by the first process, and only while it loads.
      const setup = ref(join(realpath(repo.root), 'src/h.ts'), 'setup@0', 1, 3)
      const body = ref(other, '<module>@0', 1, 1)
      const [init, add] = [ref(m, 'init@0', 1, 3), ref(m, 'add@0', 4, 6)]
      const cbd = createCbd({ root: repo.root })
      // One process calls `init` while it loads; another calls it from inside a test.
      writeShard(
        repo.root,
        'one.ndjson',
        shardText(commit, [{ title: 'reads', file: other, touches: [] }], { buckets: { load: [init, setup, body] } }),
      )
      const second = shardText(commit, [{ title: 'adds', file: spec, touches: [init, add] }])
      writeShard(repo.root, 'two.ndjson', second)
      cbd.build()
      const chosen = (): { mode: string; titles: string[] } => {
        const { selection, selected } = cbd.select({ commit })
        return { mode: selection.mode, titles: selected.map((test) => test.title).sort() }
      }
      // Only the second process is recorded again.
      rmSync(join(repo.root, '.cbd', 'shards'), { recursive: true, force: true })
      writeShard(repo.root, 'two.ndjson', second)
      cbd.build({ incremental: true })

      repo.write('src/m.ts', 'export function init() {\n  return 9;\n}\nexport function add() {\n  return 2;\n}\n')
      assert.deepEqual(chosen(), { mode: 'subset', titles: ['adds', 'reads'] })
      // A function nothing ran at load still selects only its own tests.
      repo.write('src/m.ts', 'export function init() {\n  return 1;\n}\nexport function add() {\n  return 9;\n}\n')
      assert.deepEqual(chosen(), { mode: 'subset', titles: ['adds'] })
      // A helper and a spec the update never saw still narrow to their own tests.
      repo.write('src/m.ts', 'export function init() {\n  return 1;\n}\nexport function add() {\n  return 2;\n}\n')
      repo.write('src/h.ts', 'export function setup() {\n  return 9;\n}\n')
      assert.deepEqual(chosen(), { mode: 'subset', titles: ['reads'] })
      repo.write('src/h.ts', 'export function setup() {\n  return 1;\n}\n')
      repo.write(relative(realpath(repo.root), other), '// spec, edited\n')
      assert.deepEqual(chosen(), { mode: 'subset', titles: ['reads'] })
    } finally {
      cleanup()
    }
  })

  test('requireClean refuses a build over uncommitted changes and names them', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root, requireClean: true })
      assert.equal(existsSync(cbd.build().path), true)
      // Not a file the tests ran: requireClean counts it anyway.
      repo.write('notes.md', 'draft\n')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(commit, [
          { title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
          { title: 'reads', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
        ]),
      )
      assert.throws(() => cbd.build(), /requireClean.*notes\.md/s)
      assert.equal(createCbd({ root: repo.root }).build().tests, 2)
    } finally {
      cleanup()
    }
  })

  test('an uncommitted sibling edit stops a map that depends on it, and only then', () => {
    const repo = tempRepo()
    try {
      const top = realpath(repo.root)
      const root = join(top, 'pkg')
      const lib = join(top, 'lib/add.js')
      const spec = join(root, 'add.spec.js')
      const source = 'export function add(a, b) {\n  return a + b\n}\n'
      repo.write('lib/add.js', source)
      repo.write('other/readme.js', 'one\n')
      repo.write('pkg/add.spec.js', "import '../lib/add.js'\n")
      repo.write('.gitignore', '.cbd/\n')
      const commit = repo.commit('base')
      const cbd = createCbd({ root })
      const record = (): void => {
        writeShard(root, 'run.ndjson', shardText(commit, [{ title: 'adds', file: spec, touches: [ref(lib, 'add@0', 1, 3)] }]))
      }
      repo.write('other/readme.js', 'two\n')
      record()
      cbd.build()
      assert.equal(loadMap(root, commit).map.dirty, false)
      repo.write('lib/add.js', source.replace('a + b', 'b + a'))
      record()
      assert.throws(() => cbd.build(), DirtyRecordingError)
    } finally {
      repo.cleanup()
    }
  })

  test('testFilePolicy "file" names a changed test file, and not a deleted one', () => {
    const { repo, spec, cleanup } = prepared()
    try {
      createCbd({ root: repo.root }).build()
      const cbd = createCbd({ root: repo.root, select: { testFilePolicy: 'file' } })
      assert.equal(cbd.select().selection.files, undefined)
      writeFileSync(spec, `${readFileSync(spec, 'utf8')}\n// edited\n`)
      assert.deepEqual(cbd.select().selection.files, [spec])
      rmSync(spec)
      assert.equal(cbd.select().selection.files, undefined)
    } finally {
      cleanup()
    }
  })

  test('split divides a subset by test file, covering it exactly once', () => {
    const { repo, a, commit, cleanup } = prepared()
    try {
      const specs = ['one', 'two', 'three'].map((name) => {
        repo.write(`tests/${name}.spec.ts`, '//\n')
        return join(realpath(repo.root), `tests/${name}.spec.ts`)
      })
      const head = repo.commit('specs')
      assert.notEqual(head, commit)
      writeShard(repo.root, 'run.ndjson', shardText(head, specs.flatMap((file, at) => [
        { title: `first ${String(at)}`, file, touches: [ref(a, 'add@0', 1, 3)] },
        { title: `second ${String(at)}`, file, touches: [ref(a, 'add@0', 1, 3)] },
      ])))
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      const parts = [1, 2].map((index) => cbd.select({ split: { index, total: 2 } }))
      const whole = cbd.select()
      assert.deepEqual(
        parts.flatMap((part) => part.selected.map((test) => test.title)).sort(),
        whole.selected.map((test) => test.title).sort(),
      )
      assert.deepEqual(parts.map((part) => part.selected.length).sort(), [2, 4])
      assert.equal(parts[0]!.selection.tests.length, parts[0]!.selected.length)
      // Jobs that divided the same work the same way agree on the key; others do not.
      assert.equal(parts[0]!.splitKey, parts[1]!.splitKey)
      assert.notEqual(cbd.select({ split: { index: 1, total: 3 } }).splitKey, parts[0]!.splitKey)
      assert.equal(whole.splitKey, undefined)
      assert.throws(() => cbd.select({ split: { index: 3, total: 2 } }), /split/)
    } finally {
      cleanup()
    }
  })

  test('a run that left out only what the spec skips still counts as a full one', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      const record = (skipped: string[]): void => {
        const lines = shardText(commit, [{ title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)] }])
          .trimEnd()
          .split('\n')
        lines.splice(-1, 0, JSON.stringify({ type: 'declared', file: spec, titles: ['adds', 'reads'], skipped }))
        writeShard(repo.root, 'run.ndjson', `${lines.join('\n')}\n`)
        cbd.build({ incremental: true })
      }
      record([])
      assert.equal(loadMap(repo.root, commit).map.carried!.depth, 1)
      record(['reads'])
      assert.equal(loadMap(repo.root, commit).map.carried!.depth, 0)
    } finally {
      cleanup()
    }
  })

  test('a whole file with no test to name runs everything', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      repo.write('src/b.ts', 'export function sub(a, b) {\n  return a - b;\n}\n')
      const head = repo.commit('b')
      const cut = join(dirname(spec), 'cut.spec.ts')
      repo.write(relative(realpath(repo.root), cut), '// spec\n')
      assert.notEqual(head, commit)
      writeShard(repo.root, 'run.ndjson', shardText(head, [{ title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)] }]))
      const skipped = shardText(head, [{ title: 'later', file: cut, touches: [] }], { end: false })
      writeShard(repo.root, 'cut.ndjson', skipped.replace('"status":"passed"', '"status":"skipped"'))
      const cbd = createCbd({ root: repo.root, select: { unknownPolicy: 'ignore' } })
      cbd.build({ partial: true })
      // A change no test depends on: nothing selects a test by name.
      const note = join(dirname(a), 'notes.txt')
      const changes = [{ path: note, status: 'A' as const, hunks: [], newHunks: [], insertions: [] }]
      const { selection } = cbd.select({ commit: head, changes })
      assert.equal(selection.mode, 'all', JSON.stringify(selection))
    } finally {
      cleanup()
    }
  })

  test('refresh adds the tests recorded longest ago, and owes nothing for them', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const other = join(realpath(repo.root), 'src/b.ts')
      repo.write('src/b.ts', 'export function sub(a, b) {\n  return a - b;\n}\n')
      const head = repo.commit('b')
      const touching: Record<string, TouchRef> = {
        adds: ref(a, 'add@0', 1, 3),
        subtracts: ref(other, 'sub@0', 1, 3),
      }
      const record = (at: string, titles: string[], commit = head): void => {
        writeShard(repo.root, 'run.ndjson', shardText(commit, titles.map((title) => (
          { title, file: spec, touches: [touching[title]!] }
        ))))
      }
      const cbd = createCbd({ root: repo.root, select: { refresh: 1 } })
      record('first', ['adds', 'subtracts'])
      cbd.build({ full: true })
      assert.notEqual(commit, head)

      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      const edited = repo.commit('edit a')
      record('second', ['adds'], edited)
      cbd.build({ incremental: true })
      const carried = loadMap(repo.root, edited).map.tests.find((test) => test.title === 'subtracts')!
      assert.ok(carried.recordedAt !== undefined)

      // Refresh rides along with a change; a clean tree stays a zero-test selection.
      repo.write('src/a.ts', 'export function add(a, b) {\n  return a + b + 0;\n}\n')
      const answer = cbd.select()
      assert.ok(answer.selection.reasons.some((reason) => reason.kind === 'refresh'))
      assert.deepEqual(answer.selected.map((test) => test.title).sort(), ['adds', 'subtracts'])
      repo.git(['checkout', '--', 'src/a.ts'])
      record('third', ['adds'], edited)
      cbd.build({ incremental: true })
      assert.equal(loadMap(repo.root, edited).map.nonGreen, undefined)
    } finally {
      cleanup()
    }
  })

  test('a chain of partial maps records its last full build, and expires', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      const full = loadMap(repo.root, commit).map
      assert.equal(full.carried, undefined)
      const record = (...titles: string[]): void => {
        writeShard(
          repo.root,
          'run.ndjson',
          shardText(commit, titles.map((title) => ({ title, file: spec, touches: [ref(a, 'add@0', 1, 3)] }))),
        )
        cbd.build({ incremental: true })
      }
      const chain = (): unknown[] => {
        const carried = loadMap(repo.root, commit).map.carried!
        return [carried.depth, carried.fullBase, carried.fullBuiltAt]
      }
      const limited = createCbd({ root: repo.root, select: { maxUpdates: 2 } })

      record('adds')
      assert.deepEqual(chain(), [1, commit, full.builtAt])
      assert.equal(limited.select().selection.mode, 'subset')

      record('adds')
      assert.deepEqual(chain(), [2, commit, full.builtAt])
      assert.deepEqual(limited.select().selection.reasons, [{ kind: 'all', why: 'chain-expired' }])

      // Every test ran again, so nothing in the map is older than this run, whatever
      // flag the build was given.
      record('adds', 'reads')
      assert.equal(loadMap(repo.root, commit).map.carried!.depth, 0)
      assert.equal(limited.select().selection.mode, 'subset')
    } finally {
      cleanup()
    }
  })

  test('a map expires when its last full build is too many commits old', () => {
    const { repo, cleanup } = prepared()
    try {
      createCbd({ root: repo.root }).build()
      const limited = createCbd({ root: repo.root, select: { maxFullAgeCommits: 1 } })
      repo.write('notes.md', 'one\n')
      repo.commit('one')
      assert.equal(limited.select().selection.reasons.some((r) => r.kind === 'all' && r.why === 'chain-expired'), false)
      repo.write('notes.md', 'two\n')
      repo.commit('two')
      assert.equal(limited.select().selection.reasons.some((r) => r.kind === 'all' && r.why === 'chain-expired'), true)
    } finally {
      cleanup()
    }
  })

  test('a test deleted from an edited spec leaves nothing partial', () => {
    for (const { edited, compiled } of [
      { edited: true, compiled: false },
      { edited: false, compiled: false },
      // The runner reports a generated file, which no diff names.
      { edited: true, compiled: true },
    ]) {
      const prep = prepared()
      const { repo, a, cleanup } = prep
      try {
        const cbd = createCbd({ root: repo.root })
        let { spec } = prep
        const touches = [ref(a, 'add@0', 1, 3)]
        if (compiled) {
          touches.push(ref(spec, 'body@0', 1, 1))
          spec = join(dirname(dirname(a)), 'out/a.spec.js')
          repo.write('out/a.spec.js', '// built\n')
          const built = repo.commit('built')
          const record = ['adds', 'reads'].map((title) => ({ title, file: spec, touches }))
          writeShard(repo.root, 'run.ndjson', shardText(built, record))
        }
        cbd.build()
        repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
        if (edited) repo.write('tests/a.spec.ts', "// 'reads' is gone\n")
        const next = repo.commit('next')
        const lines = shardText(next, [{ title: 'adds', file: spec, touches }])
          .trimEnd()
          .split('\n')
        lines.splice(1, 0, JSON.stringify({ type: 'declared', file: spec, titles: ['adds'] }))
        writeShard(repo.root, 'run.ndjson', `${lines.join('\n')}\n`)
        cbd.build({ incremental: true })
        const partial = loadMap(repo.root, next).map.partial ?? []
        // With the spec untouched the title may only be hidden, say by an environment
        // variable, so what it ran stays in doubt.
        assert.equal(partial.length > 0, !edited, partial.join())
      } finally {
        cleanup()
      }
    }
  })

  test('a compiled spec that is only unbuilt is neither forgotten nor left unselected', () => {
    const modes = [{}, { incremental: true }]
    for (const options of modes) {
      for (const owed of [false, true]) {
        for (const deleted of [false, true]) {
          const { repo, a, spec, cleanup } = prepared()
          try {
            const root = dirname(dirname(a))
            const other = join(root, 'tests/b.spec.ts')
            const compiled = join(root, 'out/a.spec.js')
            repo.write('.gitignore', 'out/\n.cbd/\n')
            repo.write('tests/b.spec.ts', "test('b', () => {})\n")
            repo.write('out/a.spec.js', '// built\n')
            const first = repo.commit('built')
            const touched = ref(a, 'add@0', 1, 3)
            const record = (commit: string, tests: Array<[string, string]>, failing: string[]): void => {
              const text = shardText(
                commit,
                tests.map(([title, file]) => ({
                  title,
                  file,
                  touches: file === compiled ? [touched, ref(spec, 'body@0', 1, 1)] : [touched],
                })),
              )
              const lines = text.split('\n').map((line) =>
                failing.some((title) => line.includes(`"title":"${title}"`))
                  ? line.replace('"status":"passed"', '"status":"failed"')
                  : line,
              )
              writeShard(repo.root, 'run.ndjson', lines.join('\n'))
            }
            const cbd = createCbd({ root: repo.root })
            record(first, [['a1', compiled], ['b1', other]], owed ? ['a1'] : [])
            cbd.build()

            rmSync(join(root, 'out'), { recursive: true })
            if (deleted) rmSync(spec)
            repo.write('notes.md', 'two\n')
            const next = repo.commit('next')
            record(next, [['b1', other]], [])
            cbd.build(options)

            const { map } = loadMap(repo.root, next)
            const known = [...map.tests, ...(map.nonGreen ?? [])].map((test) => test.title)
            const label = JSON.stringify({ ...options, owed, deleted })
            assert.equal(known.includes('a1'), !deleted, label)
            repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
            const { selection } = cbd.select()
            const named = [
              ...selection.tests.map((index) => map.tests[index]!.title),
              ...(selection.owed ?? []).map((test) => test.title),
            ]
            assert.equal(selection.mode === 'all' || named.includes('a1'), !deleted, label)
          } finally {
            cleanup()
          }
        }
      }
    }
  })

  test('a deleted source with a same-named one elsewhere leaves its compiled tests', () => {
    for (const twin of [true, false]) {
      const { repo, a, cleanup } = prepared()
      try {
        const root = dirname(dirname(a))
        // Characters git would read as a pattern.
        const source = join(root, 'tests/[id].spec.ts')
        const compiled = join(root, 'out/[id].spec.js')
        repo.write('.gitignore', 'out/\n.cbd/\n')
        repo.write('tests/[id].spec.ts', "test('x', () => {})\n")
        if (twin) repo.write('e2e/[id].spec.ts', "test('y', () => {})\n")
        repo.write('out/[id].spec.js', '// built\n')
        const first = repo.commit('built')
        const touches = [ref(a, 'add@0', 1, 3), ref(source, 'body@0', 1, 1)]
        writeShard(repo.root, 'run.ndjson', shardText(first, [{ title: 'x', file: compiled, touches }]))
        const cbd = createCbd({ root: repo.root })
        cbd.build()
        rmSync(join(root, 'out'), { recursive: true })
        rmSync(source)
        const next = repo.commit('gone')
        writeShard(repo.root, 'run.ndjson', shardText(next, []))
        cbd.build({ incremental: true })
        const { map } = loadMap(repo.root, next)
        assert.equal(map.tests.length + (map.nonGreen ?? []).length, twin ? 1 : 0, String(twin))
      } finally {
        cleanup()
      }
    }
  })

  test('a narrowed re-record keeps the files its process loaded before', () => {
    const { repo, a, spec, cleanup } = prepared()
    try {
      const root = dirname(dirname(a))
      const other = join(dirname(spec), 'b.spec.ts')
      // Only the sibling spec imports it.
      const support = join(root, 'src/support.ts')
      repo.write('tests/b.spec.ts', "import '../src/support.js'\n")
      repo.write('src/support.ts', 'globalThis.flag = 1\n')
      repo.write('data/table.json', '[1]\n')
      let head = repo.commit('b')
      const cbd = createCbd({ root: repo.root })
      const touches = [ref(a, 'add@0', 1, 3)]
      const lines = shardText(head, [
        { title: 'a', file: spec, touches },
        { title: 'b', file: other, touches },
      ], { buckets: { load: [ref(support, '<module>@0', 1, 1)] } }).split('\n')
      // Read between tests, so charged to every test of the process.
      lines.splice(1, 0, JSON.stringify({ type: 'loadReads', file: null, reads: [join(root, 'data/table.json')] }))
      writeShard(repo.root, 'run.ndjson', lines.join('\n'))
      cbd.build()

      // Narrowed to a.spec, so its sibling and what it imports never load.
      repo.write('notes.md', 'two\n')
      head = repo.commit('two')
      writeShard(repo.root, 'run.ndjson', shardText(head, [
        { title: 'a', file: spec, touches },
        { title: 'added', file: spec, touches },
      ]))
      cbd.build({ incremental: true })

      const { map } = loadMap(repo.root, head)
      for (const [path, text] of [
        ['src/support.ts', 'globalThis.flag = 2\n'],
        ['data/table.json', '[2]\n'],
      ] as const) {
        repo.write(path, text)
        const { selection } = cbd.select()
        const named = selection.tests.map((index) => map.tests[index]!.title).sort()
        assert.deepEqual(named, ['a', 'added', 'b'], `${path} ${JSON.stringify(selection.reasons)}`)
        repo.git(['checkout', '--', path])
      }
    } finally {
      cleanup()
    }
  })

  test('an incremental build treats a rename as a change to both paths', () => {
    const { repo, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      repo.git(['mv', 'src/a.ts', 'src/b.ts'])
      const renamed = repo.commit('rename a to b')
      assert.notEqual(renamed, commit)
      // The recording at the new commit ran nothing: every base test must be
      // dropped, not carried with evidence for a file that no longer exists.
      writeShard(repo.root, 'after.ndjson', shardText(renamed, []))

      const result = cbd.build({ commit: renamed, incremental: true })
      assert.equal(result.incremental?.base, commit)
      assert.equal(result.incremental?.carried, 0)

      const map = loadMap(repo.root, renamed).map
      assert.equal(map.tests.length, 0)
      assert.ok(map.partial?.some((path) => path.replaceAll('\\', '/').endsWith('/src/a.ts')))
    } finally {
      cleanup()
    }
  })

  test('an incremental build relocates an unchanged function across an insertion above it', () => {
    const repo = tempRepo()
    const root = realpath(repo.root)
    const a = join(root, 'src/a.ts')
    const spec = join(root, 'tests/a.spec.ts')
    try {
      repo.write(
        'src/a.ts',
        [
          'function g() {', // 1
          '  return 1', // 2
          '}', // 3
          '', // 4
          'function f() {', // 5
          '  return 2', // 6
          '}', // 7
        ].join('\n') + '\n',
      )
      repo.write('tests/a.spec.ts', "import { f } from '../src/a.js'\n")
      const base = repo.commit('base')
      writeShard(
        root,
        'run.ndjson',
        shardText(base, [
          { title: 'adds', file: spec, touches: [ref(a, 'f@0', 5, 7)] },
          { title: 'other', file: spec, touches: [ref(a, 'g@0', 1, 3)] },
        ]),
      )
      const cbd = createCbd({ root })
      cbd.build()

      repo.write(
        'src/a.ts',
        [
          'function g() {', // 1
          '  const a = 1', // 2
          '  const b = 2', // 3
          '  return 1', // 4
          '}', // 5
          '', // 6
          'function f() {', // 7
          '  return 2', // 8
          '}', // 9
        ].join('\n') + '\n',
      )
      const mapCommit = repo.commit('map')
      // The select-mode recording ran only `other`; `adds` must be carried with
      // f's range relocated from 5..7 to 7..9.
      writeShard(
        root,
        'after.ndjson',
        shardText(mapCommit, [
          { title: 'other', file: spec, touches: [ref(a, 'g@0', 1, 5)] },
        ]),
      )

      const result = cbd.build({ commit: mapCommit, incremental: true })
      assert.equal(result.incremental?.base, base)
      assert.equal(result.incremental?.carried, 1)

      const map = loadMap(root, mapCommit).map
      assert.deepEqual(map.tests.map((test) => test.title).sort(), ['adds', 'other'])
      const adds = map.tests.findIndex((test) => test.title === 'adds')
      assert.deepEqual(map.files[a]?.['f@0'], { startLine: 7, endLine: 9, tests: [adds] })
      assert.equal(map.partial, undefined)
    } finally {
      repo.cleanup()
    }
  })

  test('build refuses an interrupted shard, and --partial is the opt-in', () => {
    const { repo, a, commit, cleanup } = prepared()
    try {
      const partial = writeShard(repo.root, 'killed.ndjson', shardText(commit, [
        { title: 'only', file: null, touches: [ref(a, 'add@0', 1, 3)] },
      ], { end: false }))
      const cbd = createCbd({ root: repo.root })
      assert.throws(() => cbd.build(), (error: unknown) => error instanceof IncompleteShardError)
      assert.throws(() => cbd.build({ shards: [partial] }), /no end record/)

      const result = cbd.build({ shards: [partial], partial: true })
      assert.equal(result.tests, 1)
    } finally {
      cleanup()
    }
  })

  test('a test file recorded partway runs whole until a complete recording', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const touches = [ref(a, 'add@0', 1, 3)]
      const killed = writeShard(repo.root, 'killed.ndjson', shardText(commit, [
        { title: 'first', file: spec, touches },
      ], { end: false }))
      const cbd = createCbd({ root: repo.root })
      cbd.build({ shards: [killed], partial: true })
      assert.deepEqual(
        cbd.stats().perTestFile.map(({ tests, nonGreen, complete }) => [tests, nonGreen, complete]),
        [[1, 0, false]],
      )

      // The change need not reach anything the file is known to touch.
      repo.write('src/a.ts', readFileSync(a, 'utf8') + '// trailing\n')
      const { selection } = cbd.select()
      assert.deepEqual(selection.files, [spec])
      assert.ok(selection.reasons.some((reason) => reason.kind === 'unfinished'))
      repo.git(['checkout', '--', 'src/a.ts'])

      const whole = writeShard(repo.root, 'whole.ndjson', shardText(commit, [
        { title: 'first', file: spec, touches },
      ]))
      cbd.build({ shards: [whole] })
      assert.equal(cbd.select().selection.files, undefined)
      assert.equal(cbd.stats().perTestFile[0]!.complete, true)
    } finally {
      cleanup()
    }
  })

  test('every changed path gets a disposition, and strict can allow a warning by code', () => {
    const { repo, a, commit, cleanup } = prepared()
    try {
      writeShard(repo.root, 'run.ndjson', shardText(commit, [
        { title: 'adds', file: null, touches: [ref(a, 'add@0', 1, 3)] },
      ]))
      const config = {
        root: repo.root,
        select: { maxAgeCommits: 0, include: (path: string) => path.endsWith('.ts') },
      }
      const cbd = createCbd(config)
      cbd.build()
      repo.commit('later')
      repo.write('src/a.ts', readFileSync(a, 'utf8').replace('a + b', 'b + a'))
      repo.write('notes.txt', 'x\n')

      const { selection } = cbd.select()
      assert.deepEqual(
        selection.paths!.map((entry) => [relative(realpath(repo.root), entry.path), entry.disposition]),
        [['notes.txt', 'ignored'], [join('src', 'a.ts'), 'selected']],
      )
      assert.deepEqual(selection.warningDetails!.map((warning) => warning.code), ['old-map'])
      assert.equal(cbd.select({ strict: true }).selection.mode, 'all')
      assert.equal(cbd.select({ strict: true, allow: ['old-map'] }).selection.mode, 'subset')
    } finally {
      cleanup()
    }
  })

  test('stateDir moves both the shards and the map', () => {
    const repo = tempRepo()
    try {
      const a = join(realpath(repo.root), 'src/a.ts')
      repo.write('src/a.ts', 'export function add() { return 1 }\n')
      const commit = repo.commit('base')
      const dir = join(repo.root, 'build/cbd/shards')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'run.ndjson'),
        shardText(commit, [{ title: 'adds', file: null, touches: [ref(a, 'add@0', 1, 1)] }]),
      )

      const cbd = createCbd({ root: repo.root, stateDir: 'build/cbd' })
      const result = cbd.build()
      assert.equal(result.path, join(realpath(repo.root), 'build/cbd/maps', commit, 'map.json'))
    } finally {
      repo.cleanup()
    }
  })

  test('reaches answers whether one test covers a file or a line', () => {
    const { repo, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      const file = cbd.reaches('adds', 'src/a.ts')
      assert.equal(file.reaches, true)
      assert.equal(file.seen, true)
      assert.deepEqual(file.functions.map((fn) => fn.key), ['add@0'])
      assert.deepEqual(file.files, [join(realpath(repo.root), 'src/a.ts')])

      // Inside the function, including its boundaries.
      assert.equal(cbd.reaches('adds', 'src/a.ts:1').reaches, true)
      assert.equal(cbd.reaches('adds', 'src/a.ts:3').reaches, true)
      // Outside every function: the file-level rule answers with the test that
      // touched the file, which is §8.3 rule 5 at line scale.
      assert.equal(cbd.reaches('adds', 'src/a.ts:99').reaches, true)
      // A file the map never saw is not reached, and says it is unknown.
      const unknown = cbd.reaches('adds', 'src/nope.ts')
      assert.equal(unknown.seen, false)
      assert.equal(unknown.reaches, false)
      // A test the recording never ran cannot be resolved.
      assert.throws(() => cbd.reaches('no such test', 'src/a.ts'), /no test titled/)
    } finally {
      cleanup()
    }
  })

  test('reaches refuses a bare title that names tests in more than one file', () => {
    const { repo, spec, commit, cleanup } = prepared()
    try {
      const root = realpath(repo.root)
      const other = join(root, 'tests/b.spec.ts')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(commit, [
          { title: 'same name', file: spec, touches: [ref(join(root, 'src/a.ts'), 'add@0', 1, 3)] },
          { title: 'same name', file: other, touches: [ref(join(root, 'src/a.ts'), 'add@0', 1, 3)] },
        ]),
      )
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      assert.throws(() => cbd.reaches('same name', 'src/a.ts'), /names 2 tests/)
      const chosen = cbd.reaches('same name', 'src/a.ts', { file: other })
      assert.equal(chosen.test.file, other)
      assert.equal(chosen.reaches, true)
    } finally {
      cleanup()
    }
  })

  test('stats reports the function index and the widest files', () => {
    const { repo, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      const stats = cbd.stats()
      assert.equal(stats.functions, 1)
      assert.deepEqual(stats.functionsPerFile, { median: 1, p90: 1, max: 1 })
      assert.deepEqual(stats.testsPerFunction, { median: 2, p90: 2, max: 2 })
      assert.deepEqual(
        stats
          .topFiles
          .map((file) => [relative(realpath(repo.root), file.file).replaceAll('\\', '/'), file.tests, file.functions]),
        [['src/a.ts', 2, 1]],
      )
      assert.deepEqual(stats.suites, [{ dir: 'tests', tests: 2 }])
      assert.deepEqual(stats.changed, { files: 0, unknown: [] })
    } finally {
      cleanup()
    }
  })

  test('stats names changes since the map and the files it has never seen', () => {
    const { repo, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      repo.write('src/new.ts', 'export const x = 1\n')

      const stats = cbd.stats()
      assert.equal(stats.changed.files, 2)
      assert.deepEqual(stats.changed.unknown, [join('src', 'new.ts')])
    } finally {
      cleanup()
    }
  })

  test('select diffs the map’s commit against the worktree and names the tests', () => {
    const { repo, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')

      const { selection, changes, map, selected } = cbd.select()
      assert.equal(selection.mode, 'subset')
      assert.deepEqual(
        selection.tests.map((index) => index),
        [0, 1],
      )
      // The indices resolved against the map this call loaded, so a consumer that
      // only has the result can render titles without re-reading the map.
      assert.deepEqual(selected.map((entry) => entry.title), ['adds', 'reads'])
      assert.equal(changes.length, 1)
      assert.equal(map.commit, commit)
      assert.equal(map.distance, 0)
      assert.equal(map.dirty, false)
    } finally {
      cleanup()
    }
  })

  test('emitCheck narrows an erased module-scope edit and leaves a real one alone', () => {
    const { repo, a, cleanup } = prepared()
    const toolchain = realpath(mkdtempSync(join(tmpdir(), 'cbd-emit-factory-')))
    try {
      // The project's TypeScript lives next to its tsconfig, outside the repository.
      mkdirSync(join(toolchain, 'node_modules'))
      symlinkSync(
        realpath(fileURLToPath(new URL('../../node_modules/typescript5', import.meta.url))),
        join(toolchain, 'node_modules', 'typescript'),
        'dir',
      )
      const tsconfig = join(toolchain, 'tsconfig.json')
      writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext' } }))
      const pin = (JSON.parse(readFileSync(join(toolchain, 'node_modules/typescript/package.json'), 'utf8')) as { version: string }).version
      const emitCheck = [{ glob: join(dirname(a), '**'), tsconfig, typescript: pin }]
      const original = readFileSync(a, 'utf8')

      const plain = createCbd({ root: repo.root })
      plain.build()
      repo.write('src/a.ts', `${original}export type Id = string\n`)
      assert.deepEqual(plain.select().selection.tests, [0, 1], 'without the opt-in, module scope widens')

      const narrowed = createCbd({ root: repo.root, select: { emitCheck } }).select().selection
      assert.deepEqual(narrowed.tests, [])
      assert.deepEqual(
        narrowed.reasons.map((reason) => reason.kind),
        ['module-scope-unchanged'],
      )

      assert.deepEqual(
        narrowed.reasons,
        [{ kind: 'module-scope-unchanged', file: a, typescript: pin }],
      )

      // A compiler other than the one the tests run with proves nothing: ignore it and say why.
      const wrong = createCbd({
        root: repo.root,
        select: { emitCheck: [{ ...emitCheck[0]!, typescript: '0.0.1' }] },
      }).select().selection
      assert.deepEqual(wrong.tests, [0, 1])
      assert.ok(
        wrong.warnings.some((warning) => /emitCheck skipped for .*: resolved typescript .*, pinned 0\.0\.1/.test(warning)),
        wrong.warnings.join('\n'),
      )

      repo.write('src/a.ts', `${original}export const id = 1\n`)
      const real = createCbd({ root: repo.root, select: { emitCheck } }).select().selection
      assert.deepEqual(real.tests, [0, 1])
      assert.deepEqual(
        real.reasons.map((reason) => reason.kind),
        ['file'],
      )
    } finally {
      rmSync(toolchain, { recursive: true, force: true })
      cleanup()
    }
  })

  test('emitCheck gives no verdict on a what-if change, which has no new text to compare', () => {
    const repo = tempRepo()
    const toolchain = realpath(mkdtempSync(join(tmpdir(), 'cbd-emit-whatif-')))
    try {
      mkdirSync(join(toolchain, 'node_modules'))
      symlinkSync(
        realpath(fileURLToPath(new URL('../../node_modules/typescript5', import.meta.url))),
        join(toolchain, 'node_modules', 'typescript'),
        'dir',
      )
      const tsconfig = join(toolchain, 'tsconfig.json')
      writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext' } }))
      const pin = (JSON.parse(readFileSync(join(toolchain, 'node_modules/typescript/package.json'), 'utf8')) as { version: string }).version
      const root = realpath(repo.root)
      const a = join(root, 'src/a.ts')
      const spec = join(root, 'tests/a.spec.ts')
      repo.write('src/a.ts', 'const limit = 3\nexport function add(a, b) {\n  return a + b + limit\n}\n')
      repo.write('tests/a.spec.ts', "import { add } from '../src/a.js'\n")
      const commit = repo.commit('base')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(commit, [
          { title: 'adds', file: spec, touches: [ref(a, 'add@0', 2, 4)] },
          { title: 'loads', file: spec, touches: [] },
        ]),
      )
      const emitCheck = [{ glob: join(dirname(a), '**'), tsconfig, typescript: pin }]
      createCbd({ root: repo.root }).build()

      // Line 1 is module scope. Nothing is edited, so the file's text is identical
      // at base and head, and "identical" proves nothing about a change not yet made.
      const line = { start: 1, end: 1 }
      const changes = [{ path: a, status: 'M' as const, hunks: [line], newHunks: [line], insertions: [] }]
      const without = createCbd({ root: repo.root }).select({ commit, changes }).selection
      const withCheck = createCbd({ root: repo.root, select: { emitCheck } }).select({ commit, changes }).selection

      assert.ok(!withCheck.reasons.some((reason) => reason.kind === 'module-scope-unchanged'))
      assert.ok(!withCheck.reasons.some((reason) => reason.kind === 'binding-read'))
      assert.deepEqual(withCheck.reasons, without.reasons)
      assert.deepEqual(withCheck.tests, without.tests)
      assert.deepEqual(withCheck.warnings, without.warnings)
    } finally {
      rmSync(toolchain, { recursive: true, force: true })
      repo.cleanup()
    }
  })

  test('emitCheck escalates an enum edit end to end', () => {
    const repo = tempRepo()
    const toolchain = realpath(mkdtempSync(join(tmpdir(), 'cbd-emit-enum-')))
    try {
      const root = realpath(repo.root)
      const a = join(root, 'src/a.ts')
      const spec = join(root, 'tests/a.spec.ts')
      repo.write('src/a.ts', "export enum Mode {\n  On = 'on',\n}\nexport function add(a, b) {\n  return a + b;\n}\n")
      repo.write('tests/a.spec.ts', "import { add } from '../src/a.js'\n")
      const commit = repo.commit('base')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(commit, [
          { title: 'adds', file: spec, touches: [ref(a, 'add@0', 4, 6)] },
          { title: 'reads', file: spec, touches: [ref(a, 'add@0', 4, 6)] },
        ]),
      )
      mkdirSync(join(toolchain, 'node_modules'))
      symlinkSync(
        realpath(fileURLToPath(new URL('../../node_modules/typescript5', import.meta.url))),
        join(toolchain, 'node_modules', 'typescript'),
        'dir',
      )
      const tsconfig = join(toolchain, 'tsconfig.json')
      writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext' } }))
      const pin = (JSON.parse(readFileSync(join(toolchain, 'node_modules/typescript/package.json'), 'utf8')) as { version: string }).version
      const emitCheck = [{ glob: join(dirname(a), '**'), tsconfig, typescript: pin }]

      const cbd = createCbd({ root: repo.root, select: { emitCheck } })
      cbd.build()
      repo.write('src/a.ts', "export enum Mode {\n  On = 'on',\n  Off = 'off',\n}\nexport function add(a, b) {\n  return a + b;\n}\n")
      const selection = createCbd({ root: repo.root, select: { emitCheck } }).select().selection
      assert.deepEqual(selection.tests, [0, 1])
      assert.ok(!selection.reasons.some((reason) => reason.kind === 'module-scope-unchanged'))
    } finally {
      rmSync(toolchain, { recursive: true, force: true })
      repo.cleanup()
    }
  })

  test('emitCheck vouches for a load-only file except inside a function that ran at load', () => {
    const repo = tempRepo()
    const toolchain = realpath(mkdtempSync(join(tmpdir(), 'cbd-emit-load-')))
    try {
      const root = realpath(repo.root)
      const a = join(root, 'src/a.ts')
      const b = join(root, 'src/b.ts')
      const spec = join(root, 'tests/a.spec.ts')
      const source = (boot: number, unused: number): string =>
        `export function boot() {\n  return ${String(boot)};\n}\nexport function unused() {\n  return ${String(unused)};\n}\nboot();\n`
      repo.write('src/a.ts', 'export function add(a, b) {\n  return a + b;\n}\n')
      repo.write('src/b.ts', source(1, 1))
      repo.write('tests/a.spec.ts', "import { add } from '../src/a.js'\n")
      const commit = repo.commit('base')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(
          commit,
          [
            { title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
            { title: 'other', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
          ],
          { buckets: { load: [ref(b, 'boot@0', 1, 3)] } },
        ),
      )
      mkdirSync(join(toolchain, 'node_modules'))
      symlinkSync(
        realpath(fileURLToPath(new URL('../../node_modules/typescript5', import.meta.url))),
        join(toolchain, 'node_modules', 'typescript'),
        'dir',
      )
      const tsconfig = join(toolchain, 'tsconfig.json')
      writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext' } }))
      const pin = (JSON.parse(readFileSync(join(toolchain, 'node_modules/typescript/package.json'), 'utf8')) as { version: string }).version
      const emitCheck = [{ glob: join(dirname(a), '**'), tsconfig, typescript: pin }]

      createCbd({ root: repo.root, select: { emitCheck } }).build()

      repo.write('src/b.ts', source(1, 2))
      const never = createCbd({ root: repo.root, select: { emitCheck } }).select().selection
      assert.deepEqual(never.tests, [])
      assert.deepEqual(never.reasons, [{ kind: 'module-scope-unchanged', file: b, typescript: pin }])

      repo.write('src/b.ts', source(2, 1))
      const ran = createCbd({ root: repo.root, select: { emitCheck } }).select().selection
      assert.ok(!ran.reasons.some((reason) => reason.kind === 'module-scope-unchanged'))
      assert.ok(ran.mode === 'all' || ran.tests.length > 0)
    } finally {
      rmSync(toolchain, { recursive: true, force: true })
      repo.cleanup()
    }
  })

  test('emitCheck narrows a pure initializer only functions read to the tests of those functions', () => {
    const repo = tempRepo()
    const toolchain = realpath(mkdtempSync(join(tmpdir(), 'cbd-emit-binding-')))
    try {
      const root = realpath(repo.root)
      const a = join(root, 'src/a.ts')
      const spec = join(root, 'tests/a.spec.ts')
      const source = (decl: string): string =>
        `${decl}\nexport function reads(s: string) {\n  return U.test(s)\n}\nexport function other() {\n  return 1\n}\n`
      repo.write('src/a.ts', source('const U = /a/'))
      repo.write('tests/a.spec.ts', "import { reads } from '../src/a.js'\n")
      const commit = repo.commit('base')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(commit, [
          { title: 'reads', file: spec, touches: [ref(a, 'reads@0', 2, 4)] },
          { title: 'other', file: spec, touches: [ref(a, 'other@0', 5, 7)] },
        ]),
      )
      mkdirSync(join(toolchain, 'node_modules'))
      symlinkSync(
        realpath(fileURLToPath(new URL('../../node_modules/typescript5', import.meta.url))),
        join(toolchain, 'node_modules', 'typescript'),
        'dir',
      )
      const tsconfig = join(toolchain, 'tsconfig.json')
      writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext' } }))
      const pin = (JSON.parse(readFileSync(join(toolchain, 'node_modules/typescript/package.json'), 'utf8')) as { version: string }).version
      const emitCheck = [{ glob: join(dirname(a), '**'), tsconfig, typescript: pin }]
      createCbd({ root: repo.root, select: { emitCheck } }).build()

      repo.write('src/a.ts', source('const U = /b/'))
      const plain = createCbd({ root: repo.root }).select().selection
      assert.deepEqual(plain.tests, [0, 1], 'without the opt-in the module-scope rule takes the whole file')

      const narrowed = createCbd({ root: repo.root, select: { emitCheck } }).select().selection
      assert.deepEqual(narrowed.tests, [0])
      assert.deepEqual(narrowed.reasons, [
        { kind: 'binding-read', file: a, binding: 'U', typescript: pin, tests: [0] },
      ])

      repo.write('src/a.ts', source('const U = new RegExp("b")'))
      const impure = createCbd({ root: repo.root, select: { emitCheck } }).select().selection
      assert.deepEqual(impure.tests, [0, 1])
      assert.ok(!impure.reasons.some((reason) => reason.kind === 'binding-read'))

      repo.write('src/a.ts', `${source('const U = /b/')}export { U }\n`)
      const exported = createCbd({ root: repo.root, select: { emitCheck } }).select().selection
      assert.deepEqual(exported.tests, [0, 1])
    } finally {
      rmSync(toolchain, { recursive: true, force: true })
      repo.cleanup()
    }
  })

  test('a root inside the repository resolves only its own changes', () => {
    const repo = tempRepo()
    try {
      const pkg = join(realpath(repo.root), 'pkg')
      const a = join(pkg, 'src/a.ts')
      const spec = join(pkg, 'tests/a.spec.ts')
      repo.write('pkg/src/a.ts', 'export function add(a, b) {\n  return a + b;\n}\n')
      repo.write('pkg/tests/a.spec.ts', "import { add } from '../src/a.js'\n")
      const commit = repo.commit('base')
      writeShard(pkg, 'run.ndjson', shardText(commit, [
        { title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
        { title: 'reads', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
      ]))
      // Outside the root, and untracked: neither the dirty check nor the diff may
      // count it, or a monorepo package could never record a clean map.
      repo.write('other/untracked.ts', 'export const x = 1;\n')

      const cbd = createCbd({ root: pkg })
      cbd.build()
      repo.write('pkg/src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')

      const { selection, changes, map } = cbd.select()
      assert.equal(map.dirty, false)
      assert.deepEqual(
        changes.map((change) => change.path),
        [a],
        'git’s paths are relative to the root, not the repository',
      )
      assert.equal(selection.mode, 'subset')
      assert.deepEqual(selection.tests, [0, 1])
    } finally {
      repo.cleanup()
    }
  })

  test('build keeps reads only under the root, inside include, and outside node_modules', () => {
    const repo = tempRepo()
    const root = realpath(repo.root)
    const a = join(root, 'src/a.ts')
    const docs = join(root, 'docs/note.md')
    const dep = join(root, 'node_modules/pkg/index.js')
    const outside = join(dirname(root), 'outside.ts')
    const spec = join(root, 'tests/a.spec.ts')
    try {
      repo.write('src/a.ts', 'export function add(a, b) {\n  return a + b;\n}\n')
      repo.write('docs/note.md', 'docs\n')
      repo.write('tests/a.spec.ts', "import { add } from '../src/a.js'\n")
      const commit = repo.commit('base')
      writeShard(
        root,
        'run.ndjson',
        shardText(commit, [
          {
            title: 'adds',
            file: spec,
            touches: [ref(a, 'add@0', 1, 3)],
            reads: [a, docs, dep, outside],
            dirReads: [join(root, 'src'), join(root, 'node_modules')],
          },
        ]),
      )

      // The map's read scope is the selection's: a change that could not select
      // this test (excluded, above the root, or inside node_modules) is not a
      // dependency the map needs to carry.
      const cbd = createCbd({
        root,
        select: { include: (path) => path.startsWith(join(root, 'src')) },
      })
      cbd.build()
      const loaded = loadMap(root, commit)
      assert.deepEqual(Object.keys(loaded.map.reads ?? {}), [a])
      assert.deepEqual(Object.keys(loaded.map.dirReads ?? {}), [join(root, 'src')])
    } finally {
      repo.cleanup()
    }
  })

  test('select lists only the changes the config includes', () => {
    const { repo, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      repo.write('docs/note.md', 'docs\n')
      repo.write('pnpm-lock.yaml', 'lockfileVersion: 9\n')
      repo.commit('changed all three')
      const root = realpath(repo.root)

      const scoped = createCbd({
        root: repo.root,
        select: { include: (path) => path.endsWith('a.ts') },
      })
      const { changes, selection } = scoped.select()
      assert.deepEqual(
        changes.map((change) => change.path),
        [join(root, 'src/a.ts')],
        'an excluded file is not part of this selection’s question',
      )
      assert.equal(selection.mode, 'subset')

      // `alwaysAll` is the exception (§8.3 rule 1): a lockfile outside include
      // still forces everything, because the config said so explicitly.
      const locked = createCbd({
        root: repo.root,
        select: { include: (path) => path.endsWith('a.ts'), alwaysAll: ['**/pnpm-lock.yaml'] },
      })
      const lockedResult = locked.select()
      assert.deepEqual(lockedResult.changes.map((change) => change.path).sort(), [
        join(root, 'pnpm-lock.yaml'),
        join(root, 'src/a.ts'),
      ])
      assert.equal(lockedResult.selection.mode, 'all')
    } finally {
      cleanup()
    }
  })

  test('a changed package.json is in scope whatever include says, and its answer is safe', () => {
    const { repo, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      repo.write('package.json', '{"name":"fixture"}\n')
      repo.commit('add a manifest')
      const root = realpath(repo.root)

      const scoped = createCbd({
        root: repo.root,
        select: { include: (path) => path.endsWith('a.ts') },
      })
      const { changes, selection } = scoped.select()
      assert.deepEqual(changes.map((change) => change.path), [join(root, 'package.json')])
      // The root manifest's directory holds every evidence file, so the map cannot
      // name a test that depends only on code outside it.
      assert.equal(selection.mode, 'all')
      assert.deepEqual(selection.ignored, [])
    } finally {
      cleanup()
    }
  })

  test('select keeps the old path of a file renamed out of include', () => {
    const { repo, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      repo.git(['mv', 'src/a.ts', 'archive-a.ts'])
      repo.commit('move a out of src')
      const root = realpath(repo.root)

      const scoped = createCbd({
        root: repo.root,
        select: { include: (path) => path.startsWith(join(root, 'src')) },
      })
      const { selection, selected } = scoped.select()
      // The old path's tests touched code that moved away; the new path is out of
      // scope and must not be what decides it.
      assert.equal(selection.mode, 'subset')
      assert.deepEqual(selected.map((entry) => entry.title).sort(), ['adds', 'reads'])
      assert.deepEqual(selection.ignored, [join(root, 'archive-a.ts')])
    } finally {
      cleanup()
    }
  })

  /**
   * A base older than the map's commit. Everything between them is already in
   * the map, but its hunks are in the base's line numbers: f moves from 5..7 to
   * 15..17 because g grew above it. Matching the base's line 6 against the map
   * points at g, so the test that reaches the changed f is silently dropped.
   */
  test('select --since reads a base older than the map in the map’s coordinates', () => {
    const repo = tempRepo()
    const root = realpath(repo.root)
    const a = join(root, 'src/a.ts')
    const spec = join(root, 'tests/a.spec.ts')
    try {
      repo.write(
        'src/a.ts',
        ['const x = 1', 'function g() {', '  return 1', '}', 'function f() {', '  return 2', '}'].join(
          '\n',
        ) + '\n',
      )
      repo.write('tests/a.spec.ts', "import { f } from '../src/a.js'\n")
      const base = repo.commit('base')

      repo.write(
        'src/a.ts',
        [
          'const x = 1',
          'function g() {',
          ...Array.from({ length: 10 }, (_, i) => `  let p${String(i)} = ${String(i)}`),
          '  return 1',
          '}',
          'function f() {',
          '  return 20',
          '}',
        ].join('\n') + '\n',
      )
      const mapCommit = repo.commit('map')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(mapCommit, [
          { title: 'tf', file: spec, touches: [ref(a, 'f@0', 15, 17)] },
          { title: 'tg', file: spec, touches: [ref(a, 'g@0', 2, 14)] },
        ]),
      )
      const cbd = createCbd({ root: repo.root })
      cbd.build()

      // Both functions changed between the base and the map commit, so both
      // tests are selected — but only if f's hunk is read at line 16, where the
      // map measured it.
      const result = cbd.select({ since: base })
      assert.equal(result.selection.mode, 'subset')
      assert.deepEqual(result.selected.map((entry) => entry.title).sort(), ['tf', 'tg'])
    } finally {
      repo.cleanup()
    }
  })

  /**
   * Rule 0 asks whether the config a map was built under still matches the one
   * loaded now. A config above `--root` is outside the relative diff, so it is
   * checked against the map's commit directly; comparing it with an older base
   * instead would force the whole suite for a config change the map already
   * contains.
   */
  test('select does not force all for a config change that predates the map', () => {
    const repo = tempRepo()
    const top = realpath(repo.root)
    const app = join(top, 'packages/app')
    const config = join(top, 'cbd.config.json')
    const a = join(app, 'src/a.ts')
    const spec = join(app, 'tests/a.spec.ts')
    try {
      repo.write('cbd.config.json', '{"include":["src/**"]}\n')
      repo.write('packages/app/src/a.ts', 'export const a = 1\n')
      repo.write('packages/app/tests/a.spec.ts', "import { a } from '../src/a.js'\n")
      const base = repo.commit('config v1')

      repo.write('cbd.config.json', '{"include":["src/**","lib/**"]}\n')
      repo.commit('config v2')
      repo.write('packages/app/src/a.ts', 'export const a = 2\n')
      const mapCommit = repo.commit('map')

      writeShard(
        app,
        'run.ndjson',
        shardText(mapCommit, [{ title: 'reads a', file: spec, touches: [ref(a, 'a@0', 1, 1)] }]),
      )
      const cbd = createCbd({ root: app, configFile: config })
      cbd.build()

      const result = cbd.select({ since: base })
      assert.equal(result.selection.mode, 'subset')
      assert.deepEqual(result.selected.map((entry) => entry.title), ['reads a'])
    } finally {
      repo.cleanup()
    }
  })

  test('a map that is behind HEAD reports its distance, and maxAgeCommits can force all', () => {
    const { repo, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      const built = cbd.build()
      repo.write('src/other.ts', 'export const other = 1;\n')
      repo.commit('after the map')

      const { map } = cbd.select()
      assert.equal(map.distance, 1)

      const strict = createCbd({ root: repo.root, select: { maxAgeCommits: 0, strict: true } })
      assert.equal(strict.select().selection.mode, 'all')
      assert.match(strict.select().selection.warnings.join(' '), /maxAgeCommits/)

      // The build is still keyed by the commit it named.
      assert.equal(built.commit, map.commit)
    } finally {
      cleanup()
    }
  })

  test('select refuses when there is no map for the commit, and says where it looked', () => {
    const repo = tempRepo()
    try {
      repo.write('src/a.ts', 'export const a = 1;\n')
      repo.commit('base')
      const cbd = createCbd({ root: repo.root })
      assert.throws(() => cbd.select(), /no map in the last 200 commits/)
    } finally {
      repo.cleanup()
    }
  })

  test('explain on a module-scope line states the load observers select would add', () => {
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const lib = join(root, 'src/lib.ts')
      const other = join(root, 'src/other.ts')
      repo.write(
        'src/lib.ts',
        'export function add(a, b) {\n  return a + b;\n}\nexport const LIMIT = 3\nexport function setup() {}\n',
      )
      repo.write('src/other.ts', 'export function noop() {\n  return 0;\n}\n')
      const commit = repo.commit('base')
      // Two shards both loaded lib.ts; only the first has a test that ran add().
      writeShard(
        repo.root,
        'one.ndjson',
        shardText(
          commit,
          [
            { title: 'adds', file: null, touches: [ref(lib, 'add@0', 1, 3)] },
            { title: 'also one', file: null, touches: [ref(other, 'noop@0', 1, 3)] },
          ],
          { buckets: { load: [ref(lib, 'setup@0', 5, 5)] } },
        ),
      )
      writeShard(
        repo.root,
        'two.ndjson',
        shardText(
          commit,
          [{ title: 'only two', file: null, touches: [ref(other, 'noop@0', 1, 3)] }],
          { buckets: { load: [ref(lib, 'setup@0', 5, 5)] } },
        ),
      )
      const cbd = createCbd({ root: repo.root })
      cbd.build()

      const changes = [
        {
          path: lib,
          status: 'M' as const,
          hunks: [{ start: 4, end: 4 }],
          newHunks: [{ start: 4, end: 4 }],
          insertions: [],
        },
      ]
      const selected = cbd.select({ changes }).selected.length
      const module = cbd.explain('src/lib.ts:4')
      assert.equal(module.selection?.mode, 'subset')
      assert.equal(module.selection?.tests, selected)
      assert.equal(selected, 3)
      assert.deepEqual(module.tests, ['adds'])
      assert.deepEqual(
        module.selection?.reasons.map((reason) => [reason.kind, reason.count]),
        [['file', 3]],
      )

      // A function line is answered by the function, and select agrees.
      const fn = cbd.explain('src/lib.ts:2')
      assert.deepEqual(fn.tests, ['adds'])
      assert.equal(fn.selection?.tests, 1)
      assert.deepEqual(
        fn.selection?.reasons.map((reason) => [reason.kind, reason.count]),
        [['function', 1]],
      )
      // Without a line the what-if is the whole file.
      assert.equal(cbd.explain('src/lib.ts').selection?.mode, 'subset')
    } finally {
      repo.cleanup()
    }
  })

  test('explain on a file with no code runs select: read and listing evidence answer it', () => {
    const repo = tempRepo()
    try {
      const root = realpath(repo.root)
      const lib = join(root, 'src/lib.ts')
      const readme = join(root, 'docs/README.md')
      const listed = join(root, 'data/rows.json')
      repo.write('src/lib.ts', 'export function add(a, b) {\n  return a + b;\n}\n')
      repo.write('docs/README.md', 'docs\n')
      repo.write('data/rows.json', '[]\n')
      repo.write('data/other.json', '[]\n')
      const commit = repo.commit('base')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(commit, [
          {
            title: 'adds',
            file: null,
            touches: [ref(lib, 'add@0', 1, 3)],
            reads: [readme],
            dirReads: [join(root, 'data')],
          },
        ]),
      )
      const cbd = createCbd({ root: repo.root })
      cbd.build()

      for (const file of ['docs/README.md', 'data/rows.json']) {
        const result = cbd.explain(file)
        assert.equal(result.seen, false, file)
        assert.equal(result.selection?.mode, 'subset', file)
        // The README was read; rows.json is only under a listed directory, and a
        // content edit does not change the set of names, so nothing observes it.
        assert.equal(result.selection?.tests, file === 'docs/README.md' ? 1 : 0, file)
      }
      // A file nothing read is still unknown: select runs all.
      repo.write('docs/unread.md', 'x\n')
      assert.equal(cbd.explain('docs/unread.md').selection?.mode, 'all')
      assert.equal(lib.length > 0 && listed.length > 0, true)
    } finally {
      repo.cleanup()
    }
  })

  test('explain answers a file, a line, and a bucket', () => {
    const { repo, a, commit, cleanup } = prepared()
    try {
      const loadedOnly = join(realpath(repo.root), 'src/startup.ts')
      repo.write('src/startup.ts', '// setup\n// setup\n')
      const head = repo.commit('startup')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(
          head,
          [
            { title: 'adds', file: null, touches: [ref(a, 'add@0', 1, 3)] },
            { title: 'reads', file: null, touches: [ref(a, 'add@0', 1, 3)] },
          ],
          { buckets: { load: [ref(loadedOnly, 'setup@0', 1, 2)] } },
        ),
      )
      const cbd = createCbd({ root: repo.root })
      cbd.build()

      const file = cbd.explain('src/a.ts')
      assert.equal(file.seen, true)
      assert.deepEqual(file.functions.map((fn) => fn.key), ['add@0'])
      assert.deepEqual(file.tests, ['adds', 'reads'])

      const line = cbd.explain('src/a.ts:2')
      assert.equal(line.line, 2)
      assert.deepEqual(line.tests, ['adds', 'reads'])

      const startup = cbd.explain('src/startup.ts')
      assert.deepEqual(startup.buckets, ['load'])
      assert.deepEqual(startup.tests, [])

      const unknown = cbd.explain('src/nope.ts')
      assert.equal(unknown.seen, false)
      assert.deepEqual(unknown.functions, [])
    } finally {
      cleanup()
    }
  })

  test('stats counts what the map knows, including what no test reaches', () => {
    const { repo, a, spec, commit, cleanup } = prepared()
    try {
      const loadedOnly = join(realpath(repo.root), 'src/seen-only.ts')
      repo.write('src/seen-only.ts', '// seen\n// seen\n')
      const head = repo.commit('seen only')
      writeShard(
        repo.root,
        'run.ndjson',
        shardText(
          head,
          [
            { title: 'adds', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
            { title: 'reads', file: spec, touches: [ref(a, 'add@0', 1, 3)] },
          ],
          {
            buckets: {
              load: [ref(loadedOnly, 'setup@0', 1, 2)],
              teardown: [ref(loadedOnly, 'setup@0', 1, 2)],
            },
          },
        ),
      )
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      const stats = cbd.stats()
      assert.equal(stats.tests, 2)
      assert.equal(stats.files, 1)
      assert.equal(stats.seen, 2)
      assert.equal(stats.untested, 1)
      assert.deepEqual(stats.untestedFiles, [loadedOnly], 'the count and the names agree')
      assert.deepEqual(stats.buckets, { load: 1, between: 0, teardown: 1 })
      assert.equal(stats.testFiles.files, 1)
      assert.equal(stats.testFiles.max, 2)
    } finally {
      cleanup()
    }
  })

  test('verify takes outcomes as data and reports a planted miss', () => {
    const { repo, a, commit, cleanup } = prepared()
    try {
      const cbd = createCbd({ root: repo.root })
      cbd.build()
      repo.write('src/a.ts', 'export function add(a, b) {\n  return a + b + 0;\n}\n')
      const changes: Change[] = [
        { path: a, status: 'M', hunks: [{ start: 2, end: 2 }] },
      ]
      const selection: Selection = {
        mode: 'subset',
        reasons: [],
        tests: [0],
        unmapped: [],
        untested: [],
        ignored: [],
        warnings: [],
        map: { commit, distance: 0, dirty: false, builtAt: 'T0' },
      }
      const groundTruth = new Map<string, TouchRef[]>([
        ['adds', [ref(a, 'add@0', 1, 3)]],
        ['reads', [ref(a, 'add@0', 1, 3)]],
      ])
      const verification = cbd.verify(selection, changes, groundTruth)
      assert.equal(verification.ranEverything, false)
      assert.deepEqual(verification.misses, [{ test: 'reads', file: a, key: 'add@0' }])
    } finally {
      cleanup()
    }
  })
})

test('stats survives a map with more functions than the argument limit', () => {
  const repo = tempRepo()
  const root = realpath(repo.root)
  try {
    repo.write('src/a.ts', 'export function f() {}\n')
    const commit = repo.commit('base')
    const functions: Record<string, { startLine: number; endLine: number; tests: number[] }> = {}
    for (let index = 0; index < 130_000; index += 1) {
      functions[`f${String(index)}@0`] = { startLine: index + 1, endLine: index + 1, tests: [0] }
    }
    const map: CoverageMap = {
      version: 3,
      commit,
      builtAt: 'T0',
      tests: [{ title: 't', file: join(root, 'tests/a.spec.ts') }],
      files: { [join(root, 'src/a.ts')]: functions },
      load: [],
      between: [],
      teardown: [],
      seen: [join(root, 'src/a.ts'), join(root, 'tests/a.spec.ts')],
      shards: ['s'],
    }
    saveMap(root, map)
    const stats = createCbd({ root }).stats()
    assert.equal(stats.functions, 130_000)
    assert.equal(stats.functionsPerFile.max, 130_000)
  } finally {
    repo.cleanup()
  }
})

test('a chain limit must be a whole number, and maxUpdates at least 1', () => {
  const { repo, cleanup } = prepared()
  try {
    repo.write('cbd.config.json', '{ "maxUpdates": 0 }')
    assert.throws(() => loadConfig(repo.root), /maxUpdates" must be an integer of at least 1/)
    repo.write('cbd.config.json', '{ "maxUpdates": 2, "maxFullAgeCommits": 0 }')
    const select = loadConfig(repo.root)!.config.select!
    assert.deepEqual([select.maxUpdates, select.maxFullAgeCommits], [2, 0])
  } finally {
    cleanup()
  }
})
