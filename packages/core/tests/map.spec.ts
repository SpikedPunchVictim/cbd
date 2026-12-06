/**
 * The merge half of a build, against already-resolved shards.
 *
 * Resolution has its own spec (`resolve.spec.ts`) because it needs a real tree of
 * generated files; everything here is about what the map does once the touches are
 * in its coordinates — merging, widening, non-green exclusion, and the queries.
 */
import assert from 'node:assert/strict'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { realpath } from '../src/paths.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import {
  functionsForTest,
  functionsInFile,
  loadMap,
  mapDir,
  carryMap,
  mergeShards,
  saveMap,
  testsForFunction,
  testsForLine,
  testsListing,
  testsReading,
  relocateRange,
  type CoverageMap,
  type LinkVariance,
} from '../src/map.js'
import type { ResolvedShard, ResolvedTest } from '../src/resolve.js'
import type { ShardHeader, ShardRecord, TouchRef } from '../src/shard.js'
import { select } from '../src/select.js'
import { resolveShard } from '../src/resolve.js'

const isUnderDir = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`)

const A = '/repo/src/a.ts'
const B = '/repo/src/b.ts'

function header(commit = 'c0ffee', pid = 1): ShardHeader {
  return { type: 'shard', version: 2, commit, pid, startedAt: 'T0' }
}

/** A second process's shard, so a test can say the pid is provenance and not identity. */
function headerFrom(pid: number, commit = 'c0ffee'): ShardHeader {
  return header(commit, pid)
}

function shard(
  name: string,
  tests: ResolvedTest[],
  buckets: {
    load?: TouchRef[]
    between?: TouchRef[]
    teardown?: TouchRef[]
    loadReads?: ResolvedShard['loadReads']
  } = {},
): ResolvedShard {
  return {
    name,
    header: header(),
    tests,
    load: buckets.load ?? [],
    between: buckets.between ?? [],
    teardown: buckets.teardown ?? [],
    loadReads: buckets.loadReads ?? [],
  }
}

function testRecord(
  title: string,
  touches: TouchRef[],
  status: 'passed' | 'failed' | 'skipped' = 'passed',
): ResolvedTest {
  return { title, file: null, status, durationMs: 1, touches }
}

const ref = (file: string, key: string, start: number, endLine: number): TouchRef => [
  file,
  key,
  start,
  endLine,
]

test('a shard becomes a map keyed by file and function', () => {
  const map = mergeShards(
    [
      shard('s1', [
        testRecord('adds', [ref(A, 'add@0', 1, 3)]),
        testRecord('multiplies', [ref(A, 'multiply@0', 5, 7)]),
      ]),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(Object.keys(map.files), [A])
  assert.deepEqual(Object.keys(map.files[A]!), ['add@0', 'multiply@0'])
  assert.equal(map.tests.length, 2)
})

// Every test reaching the same functions must not make each reach a scan of the
// tests already recorded against that function.
test('many tests sharing many functions merge in linear time', () => {
  const touches = Array.from({ length: 50 }, (_, i) => ref(A, `fn${String(i)}@0`, i * 10 + 1, i * 10 + 5))
  const tests = Array.from({ length: 16000 }, (_, i) => testRecord(`t${String(i)}`, touches))
  const started = performance.now()
  const map = mergeShards([shard('s1', tests)], { commit: 'c0ffee' })
  const elapsed = performance.now() - started
  assert.equal(map.files[A]!['fn0@0']!.tests.length, 16000)
  assert.ok(elapsed < 750, `merging took ${String(Math.round(elapsed))} ms`)
})

test('variance names the links a test had in only some of its recordings', () => {
  const add = ref(A, 'add@0', 1, 3)
  const sub = ref(A, 'sub@0', 5, 7)
  const served = ref(B, 'serve@0', 1, 3)
  let report: LinkVariance | undefined
  mergeShards(
    [
      shard('run1', [testRecord('adds', [add, sub]), testRecord('once', [add])]),
      // A service's evidence is compared with a service's, not with the runner's.
      shard('run1.service', [{ ...testRecord('adds', [served]), attributed: true }]),
      shard('run2', [testRecord('adds', [add])]),
      shard('run2.service', [{ ...testRecord('adds', [served]), attributed: true }]),
    ],
    { commit: 'c0ffee', onVariance: (found) => (report = found) },
  )
  assert.deepEqual(report, {
    compared: 1,
    links: [{ test: { file: null, title: 'adds' }, file: A, function: 'sub@0', seen: 1, of: 2 }],
  })
})

// A failed test's window is not trustworthy, so it earns no touches and no entry
// in `tests`; its outcome is still history, kept apart where selection never looks.
test('a failed test is listed as non-green and never as a test of the map', () => {
  const map = mergeShards(
    [
      shard('s1', [
        testRecord('adds', [ref(A, 'add@0', 1, 3)]),
        { ...testRecord('breaks', [ref(A, 'add@0', 1, 3)], 'failed'), file: B },
        testRecord('later', [], 'skipped'),
      ]),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(
    map.tests.map((t) => t.title),
    ['adds'],
  )
  assert.deepEqual(map.nonGreen, [{ file: B, title: 'breaks' }])
  assert.deepEqual(testsForFunction(map, A, 'add@0').map((t) => t.title), ['adds'])
})

// The query the tool exists to answer.
test('a function maps back to the tests that reach it', () => {
  const map = mergeShards(
    [
      shard('s1', [
        testRecord('adds', [ref(A, 'add@0', 1, 3)]),
        testRecord('multiplies', [ref(A, 'add@0', 1, 3), ref(B, 'helper@0', 1, 2)]),
      ]),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(
    testsForFunction(map, A, 'add@0').map((t) => t.title),
    ['adds', 'multiplies'],
  )
  assert.deepEqual(
    testsForFunction(map, B, 'helper@0').map((t) => t.title),
    ['multiplies'],
  )
  assert.deepEqual(testsForFunction(map, A, 'neverRan@0'), [])
})

// `cbd-2ev`: the blast radius question is per line, not per function.
test('a line maps to the tests that reach it, and the file is the fallback', () => {
  const map = mergeShards(
    [
      shard('s1', [
        testRecord('adds', [ref(A, 'add@0', 10, 12)]),
        testRecord('multiplies', [ref(A, 'multiply@0', 20, 22), ref(B, 'helper@0', 1, 2)]),
      ]),
    ],
    { commit: 'c0ffee' },
  )

  // Inside a function, boundaries included.
  assert.deepEqual(testsForLine(map, A, 10).map((t) => t.title), ['adds'])
  assert.deepEqual(testsForLine(map, A, 22).map((t) => t.title), ['multiplies'])
  // Between functions — an import or a top-level constant — the whole file's tests.
  assert.deepEqual(testsForLine(map, A, 15).map((t) => t.title), ['adds', 'multiplies'])
  // A file the map has never seen has no opinion to offer.
  assert.deepEqual(testsForLine(map, '/repo/src/unknown.ts', 1), [])
})

test('a line inside nested functions is the union, not the innermost', () => {
  const map = mergeShards(
    [
      shard('s1', [
        testRecord('outer only', [ref(A, 'outer@0', 1, 30)]),
        testRecord('inner too', [ref(A, 'inner@4', 10, 12)]),
      ]),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(testsForLine(map, A, 11).map((t) => t.title), ['outer only', 'inner too'])
  assert.deepEqual(testsForLine(map, A, 20).map((t) => t.title), ['outer only'])
})

test('two shards merge, and a test appearing in both is recorded once', () => {
  const map = mergeShards(
    [
      shard('s1', [testRecord('adds', [ref(A, 'add@0', 1, 3)])]),
      shard('s2', [testRecord('adds', [ref(A, 'add@0', 1, 3)])]),
    ],
    { commit: 'c0ffee' },
  )
  assert.equal(map.tests.length, 1)
  assert.deepEqual(map.files[A]?.['add@0']?.tests, [0])
  assert.deepEqual(map.shards, ['s1', 's2'])
})

// A window that could not be taken is an empty window, which could have covered any
// file. Nothing path-level says that, so the map records it per shard.
test('a shard that lost windows makes the map unhealthy and its files partial', () => {
  const map = mergeShards(
    [
      {
        ...shard('s1', [testRecord('adds', [ref(A, 'add@0', 1, 3)])]),
        partialFiles: [A],
        failedTakes: 2,
      },
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(map.partial, [A])
  assert.equal(map.unhealthy?.length, 1)
  assert.match(map.unhealthy?.[0] ?? '', /^s1: 2 window/)
})

test('a whole map has neither partial files nor an unhealthy marker', () => {
  const map = mergeShards([shard('s1', [testRecord('adds', [ref(A, 'add@0', 1, 3)])])], {
    commit: 'c0ffee',
  })
  assert.equal(map.partial, undefined)
  assert.equal(map.unhealthy, undefined)
})

test('the same name with different ranges in two shards stays two functions', () => {
  // Keys are per-process ordinals, so equal keys with different ranges are different
  // functions; unioning them used to invent one function spanning both.
  const map = mergeShards(
    [
      shard('s1', [testRecord('x', [ref(A, 'add@0', 4, 6)])]),
      shard('s2', [testRecord('y', [ref(A, 'add@0', 2, 8)])]),
    ],
    { commit: 'c0ffee' },
  )
  // The enclosing range sorts first, so it takes the first ordinal.
  assert.deepEqual(map.files[A], {
    'add@0': { startLine: 2, endLine: 8, tests: [1] },
    'add@1': { startLine: 4, endLine: 6, tests: [0] },
  })
})

// Amendment 5. A test that aborted early executed less than it should have, so
// its touches under-select — and under-selection is the one unacceptable failure.
test('a test that did not pass is kept out of the map by default', () => {
  const records: ResolvedShard[] = [
    shard('s1', [
      testRecord('green', [ref(A, 'add@0', 1, 3)], 'passed'),
      testRecord('red', [ref(A, 'multiply@0', 5, 7)], 'failed'),
      testRecord('skipped', [ref(B, 'helper@0', 1, 2)], 'skipped'),
    ]),
  ]
  const defaulted = mergeShards(records, { commit: 'c0ffee' })
  assert.deepEqual(defaulted.tests.map((t) => t.title), ['green'])
  assert.equal(defaulted.files[A]?.['multiply@0'], undefined)
  assert.equal(defaulted.files[B], undefined)

  const permissive = mergeShards(records, { commit: 'c0ffee', includeNonGreen: true })
  assert.deepEqual(permissive.tests.map((t) => t.title), ['green', 'red', 'skipped'])
})

test('load and between buckets merge across shards by function identity', () => {
  const map = mergeShards(
    [
      shard('s1', [], { load: [ref(A, '<module>@0', 0, 9)] }),
      shard('s2', [], {
        load: [ref(A, '<module>@0', 0, 9)],
        between: [ref(B, 'timer@0', 2, 2)],
      }),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(map.load, [[A, '<module>@0', 0, 9]])
  assert.deepEqual(map.between, [[B, 'timer@0', 2, 2]])
})

test('a service shard attributes load only to the tests that touched it', () => {
  // The adapters open a window for every test on the service recorder too, so a
  // shard that names a test is not evidence the test observed the service.
  const service: ResolvedShard = {
    name: 'service',
    header: { ...header(), role: 'service' },
    tests: [
      testRecord('over HTTP', [ref(A, 'route@0', 1, 3)]),
      testRecord('in this process', []),
    ],
    load: [ref(A, '<module>@0', 0, 9)],
    between: [],
    teardown: [],
    loadReads: [],
  }
  const map = mergeShards([service], { commit: 'c0ffee' })
  assert.deepEqual(map.shardTests?.[0], [0])
  assert.deepEqual(map.loadShards?.[A], [0])
})

test('a test shard attributes load to every test in the process', () => {
  const map = mergeShards(
    [shard('s1', [testRecord('adds', [ref(A, 'add@0', 1, 3)]), testRecord('reads', [])], {
      load: [ref(B, '<module>@0', 0, 9)],
    })],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(map.shardTests?.[0], [0, 1])
  assert.deepEqual(map.loadShards?.[B], [0])
})

test('reads and directory reads merge per file', () => {
  const map = mergeShards(
    [
      shard('s1', [
        { ...testRecord('reads', []), reads: [A, '/repo/data.json'], dirReads: ['/repo/specs'] },
      ]),
      shard('s2', [{ ...testRecord('lists', []), reads: [A] }]),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(map.reads, { [A]: [0, 1], '/repo/data.json': [0] })
  assert.deepEqual(map.dirReads, { '/repo/specs': [0] })
})

test('reads under node_modules are dropped; a caller can narrow further', () => {
  const NOTES = join('/repo', 'src', 'my-node_modules-notes.md')
  const SPECS = join('/repo', 'specs')
  const entries = [
    {
      ...testRecord('reads', []),
      reads: [A, join('/repo', 'node_modules', 'pkg', 'index.js'), NOTES],
      dirReads: [SPECS, join('/repo', 'node_modules', 'pkg')],
    },
  ]

  // A segment match: a source file whose name merely contains node_modules stays.
  const map = mergeShards([shard('s1', entries)], { commit: 'c0ffee' })
  assert.deepEqual(map.reads, { [A]: [0], [NOTES]: [0] })
  assert.deepEqual(map.dirReads, { [SPECS]: [0] })

  const narrowed = mergeShards([shard('s1', entries)], {
    commit: 'c0ffee',
    keepRead: (path) => path !== A,
  })
  assert.deepEqual(narrowed.reads, { [NOTES]: [0] })
})

test('a read of a build output is also recorded at the source its map names', () => {
  const root = mkdtempSync(join(tmpdir(), 'cbd-readmap-'))
  try {
    mkdirSync(join(root, 'dist'), { recursive: true })
    mkdirSync(join(root, 'src'), { recursive: true })
    const built = join(root, 'dist/x.js')
    writeFileSync(built, '// built\n')
    writeFileSync(
      `${built}.map`,
      JSON.stringify({ version: 3, sources: ['../src/x.ts'], names: [], mappings: '' }),
    )

    // The include-shaped filter drops the build path and keeps the source, which
    // is the path a selection diff can actually contain.
    const map = mergeShards(
      [shard('s1', [{ ...testRecord('reads', []), reads: [built] }])],
      { commit: 'c0ffee', keepRead: (path) => path.startsWith(join(root, 'src')) },
    )
    assert.deepEqual(map.reads, { [join(root, 'src/x.ts')]: [0] })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('projection rules map a read of build output back to its source', () => {
  const map = mergeShards(
    [
      shard('s1', [
        { ...testRecord('reads', []), reads: [join('/repo', 'out', 'a.js')], dirReads: [join('/repo', 'out')] },
      ]),
    ],
    {
      commit: 'c0ffee',
      scan: { projection: [{ from: join('/repo', 'out'), to: join('/repo', 'src') }] },
      keepRead: (path) => path.startsWith(join('/repo', 'src')),
    },
  )
  assert.deepEqual(map.reads, { [join('/repo', 'src', 'a.ts')]: [0] })
  assert.deepEqual(map.dirReads, { [join('/repo', 'src')]: [0] })
})

test('import-phase reads are attributed to the spec the adapter named', () => {
  const spec = '/repo/tests/a.spec.ts'
  const other = '/repo/tests/other.spec.ts'
  const map = mergeShards(
    [
      shard(
        's1',
        [
          { ...testRecord('a', []), file: spec },
          { ...testRecord('b', []), file: spec },
          { ...testRecord('c', []), file: other },
        ],
        { loadReads: [{ file: spec, reads: ['/repo/data.json'], dirReads: ['/repo/specs'] }] },
      ),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(map.reads, { '/repo/data.json': [0, 1] })
  assert.deepEqual(map.dirReads, { '/repo/specs': [0, 1] })
})

test('a spec-scoped opaque declaration marks only that spec\'s tests', () => {
  const spec = '/repo/tests/a.spec.ts'
  const map = mergeShards(
    [
      shard(
        's1',
        [
          { ...testRecord('a', []), file: spec },
          { ...testRecord('b', []), file: '/repo/tests/other.spec.ts' },
        ],
        { loadReads: [{ file: spec, reads: ['/repo/dep.ts'], dirReads: [], opaque: ['import opaque'] }] },
      ),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(map.opaque, { 'import opaque': [0] })
  assert.deepEqual(map.reads, { '/repo/dep.ts': [0] })
})

test('an unscoped import-phase read belongs to every test in the shard', () => {
  const map = mergeShards(
    [
      shard('s1', [testRecord('a', []), testRecord('b', [])], {
        loadReads: [{ file: null, reads: ['/repo/data.json'], dirReads: [] }],
      }),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(testsReading(map, '/repo/data.json'), [0, 1])
})

test('an opaque declaration made outside any window marks every test in the shard', () => {
  const map = mergeShards(
    [
      shard('s1', [testRecord('a', []), testRecord('b', [])], {
        loadReads: [{ file: null, reads: [], dirReads: [], opaque: ['hook spawns a tool'] }],
      }),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(map.opaque, { 'hook spawns a tool': [0, 1] })
})

test('a scope that names no recorded test falls back to the whole shard', () => {
  const map = mergeShards(
    [
      shard('s1', [testRecord('a', [])], {
        loadReads: [{ file: '/repo/tests/absent.spec.ts', reads: ['/repo/data.json'], dirReads: [] }],
      }),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(testsReading(map, '/repo/data.json'), [0])
})

test('relocateRange shifts a range only when no edit overlaps it', () => {
  // Two lines inserted before the file.
  assert.deepEqual(
    relocateRange([{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 }], { start: 5, end: 7 }),
    { start: 7, end: 9 },
  )
  // A replacement above the range shifts it by the difference in counts.
  assert.deepEqual(
    relocateRange([{ oldStart: 1, oldCount: 2, newStart: 1, newCount: 3 }], { start: 5, end: 7 }),
    { start: 6, end: 8 },
  )
  // A changed line inside the range, and an insertion inside it, are not movable.
  assert.equal(
    relocateRange([{ oldStart: 6, oldCount: 1, newStart: 6, newCount: 1 }], { start: 5, end: 7 }),
    null,
  )
  assert.equal(
    relocateRange([{ oldStart: 5, oldCount: 0, newStart: 6, newCount: 1 }], { start: 5, end: 7 }),
    null,
  )
  // An insertion after the range leaves it alone.
  assert.deepEqual(
    relocateRange([{ oldStart: 7, oldCount: 0, newStart: 8, newCount: 1 }], { start: 5, end: 7 }),
    { start: 5, end: 7 },
  )
})

test('carryMap relocates an unchanged function across an insertion above it', () => {
  const SPEC_A = '/repo/tests/a.spec.ts'
  const SPEC_B = '/repo/tests/b.spec.ts'
  const base = mergeShards(
    [
      shard('s1', [
        { ...testRecord('shifted', [ref(A, 'f@0', 5, 7)]), file: SPEC_A },
        { ...testRecord('recorded', [ref(B, 'b@0', 1, 2)]), file: SPEC_B },
      ]),
    ],
    { commit: 'c0ffee', builtAt: 'T1' },
  )
  const next = mergeShards(
    [shard('s2', [{ ...testRecord('recorded', [ref(B, 'b@0', 1, 2)]), file: SPEC_B }])],
    { commit: 'beef', builtAt: 'T2' },
  )
  const edits = [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 }]
  const carried = carryMap(base, next, new Set([A]), (file, range) =>
    file === A ? relocateRange(edits, range) : null,
  )
  assert.deepEqual(carried.tests.map((test) => test.title), ['recorded', 'shifted'])
  assert.deepEqual(carried.files[A]?.['f@0'], { startLine: 7, endLine: 9, tests: [1] })
  assert.equal(carried.partial, undefined)
})

test('carryMap keeps a read dependency when the read file changed', () => {
  const SPEC = '/repo/tests/a.spec.ts'
  const base = mergeShards(
    [shard('s1', [{ ...testRecord('reader', []), file: SPEC, reads: ['/repo/data.json'] }])],
    { commit: 'c0ffee', builtAt: 'T1' },
  )
  const next = mergeShards([shard('s2', [])], { commit: 'beef', builtAt: 'T2' })
  const carried = carryMap(base, next, new Set(['/repo/data.json']))
  assert.deepEqual(carried.tests.map((test) => test.title), ['reader'])
  assert.deepEqual(carried.reads, { '/repo/data.json': [0] })
  assert.equal(carried.partial, undefined)
})

test('the map records which shards produced it', () => {
  const map = mergeShards([shard('one.jsonl', [])], { commit: 'c0ffee' })
  assert.deepEqual(map.shards, ['one.jsonl'])
  assert.equal(map.version, 3)
  assert.equal(map.commit, 'c0ffee')
})

test('saving and loading round-trips, reporting bytes and parse time', () => {
  const root = mkdtempSync(join(tmpdir(), 'cbd-map-'))
  try {
    const built = mergeShards(
      [
        shard('s1', [testRecord('adds', [ref(A, 'add@0', 1, 3)])], {
          between: [ref(B, 'timer@0', 1, 1)],
        }),
      ],
      { commit: 'c0ffee', builtAt: 'T2' },
    )
    const { path, bytes } = saveMap(root, built)
    assert.equal(path, join(mapDir(root, 'c0ffee'), 'map.json'))
    assert.ok(bytes > 0)

    const loaded = loadMap(root, 'c0ffee')
    assert.equal(loaded.bytes, bytes)
    assert.ok(loaded.parseMs >= 0)
    assert.deepEqual(loaded.map, built)
    assert.deepEqual(
      testsForFunction(loaded.map, A, 'add@0').map((t) => t.title),
      ['adds'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mapsDir puts the map where a shared checkout can find it', () => {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-map-root-')))
  const shared = realpath(mkdtempSync(join(tmpdir(), 'cbd-map-shared-')))
  try {
    const built = mergeShards([shard('s1', [testRecord('adds', [ref(A, 'add@0', 1, 3)])])], {
      commit: 'c0ffee',
      builtAt: 'T2',
    })
    const { path } = saveMap(root, built, '.cbd', shared)
    assert.equal(path, join(shared, 'c0ffee', 'map.json'))
    // The default layout is untouched when mapsDir is absent.
    assert.equal(mapDir(root, 'c0ffee'), join(root, '.cbd', 'maps', 'c0ffee'))

    const loaded = loadMap(root, 'c0ffee', '.cbd', shared)
    assert.deepEqual(loaded.map, built)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(shared, { recursive: true, force: true })
  }
})

test('carryMap carries untouched tests and marks what it could not', () => {
  const DATA = '/repo/data/schema.json'
  const DATA2 = '/repo/data/other.json'
  const base = mergeShards(
    [
      shard('s1', [
        { ...testRecord('adds', [ref(A, 'add@0', 1, 3)]), file: '/repo/tests/a.spec.ts' },
        {
          ...testRecord('reads', [ref(A, 'add@0', 1, 3)]),
          file: '/repo/tests/a.spec.ts',
          reads: [DATA],
        },
        {
          ...testRecord('other', [ref(B, 'b@0', 1, 2)]),
          file: '/repo/tests/b.spec.ts',
          reads: [DATA2],
        },
      ]),
    ],
    { commit: 'c0ffee', builtAt: 'T1' },
  )
  // The incremental run recorded only `adds`; `reads` used a changed file and was
  // not re-run, `other` used only unchanged files.
  const next = mergeShards(
    [shard('s2', [{ ...testRecord('adds', [ref(A, 'add@0', 1, 3)]), file: '/repo/tests/a.spec.ts' }])],
    { commit: 'beef', builtAt: 'T2' },
  )

  const carried = carryMap(base, next, new Set([A]))
  assert.deepEqual(carried.tests.map((test) => test.title), ['adds', 'other'])
  assert.deepEqual(carried.carried, {
    base: 'c0ffee',
    tests: 1,
    depth: 1,
    fullBase: 'c0ffee',
    fullBuiltAt: 'T1',
  })
  // The dropped test's evidence is poisoned, not guessed at: the file it used,
  // the data it read, and the spec it lived in.
  assert.deepEqual(carried.partial, [A, DATA, '/repo/tests/a.spec.ts'].sort())
  // The carried test keeps its evidence on the unchanged file, re-indexed.
  assert.deepEqual(carried.files[B]?.['b@0']?.tests, [1])
  assert.deepEqual(carried.reads, { [DATA2]: [1] })
  assert.ok(carried.shards.includes('carried:c0ffee'))
  // Buckets belong to the new run only; the old process is gone.
  assert.deepEqual(carried.load, [])
})

test('a file loaded by a test the new map cannot name is poisoned', () => {
  const SPEC = '/repo/tests/a.spec.ts'
  const LOADED = '/repo/src/loaded.ts'
  // `drops` touched A, which changed, and nothing says it is owed. `stays` shared
  // its process, so the load evidence still has an observer, but not `drops`.
  const base = mergeShards(
    [
      shard(
        's1',
        [
          { ...testRecord('drops', [ref(A, 'add@0', 1, 3)]), file: SPEC },
          { ...testRecord('stays', []), file: '/repo/tests/b.spec.ts' },
        ],
        { load: [ref(LOADED, 'init@0', 1, 2)] },
      ),
    ],
    { commit: 'c0ffee', builtAt: 'T1' },
  )
  const next = mergeShards([shard('s2', [])], { commit: 'beef', builtAt: 'T2' })

  const unnamed = carryMap(base, next, new Set([A]))
  assert.ok(unnamed.partial?.includes(LOADED))

  // Owed, it is selected whatever changes, so the loaded file keeps its narrow answer.
  const owed = carryMap(base, next, new Set([A]), undefined, new Set([0]))
  assert.deepEqual(owed.nonGreen?.map((test) => test.title), ['drops'])
  assert.ok(!owed.partial?.includes(LOADED))
})

test('a later incremental build keeps the partial files an earlier one admitted', () => {
  const DATA = '/repo/data/schema.json'
  const SPEC = '/repo/tests/a.spec.ts'
  const base = mergeShards(
    [
      shard('s1', [
        { ...testRecord('reads', [ref(A, 'add@0', 1, 3)]), file: SPEC, reads: [DATA] },
        { ...testRecord('other', [ref(B, 'b@0', 1, 2)]), file: '/repo/tests/b.spec.ts' },
      ]),
    ],
    { commit: 'c0ffee', builtAt: 'T1' },
  )
  // The first incremental run dropped `reads` because the source it used changed. The
  // second recorded nothing, so it cannot heal what the first one admitted it did
  // not know — the marker has to survive the chain, or a change to the data file
  // would answer with a subset that silently omits the test.
  const second = carryMap(
    base,
    mergeShards([shard('s2', [])], { commit: 'beef', builtAt: 'T2' }),
    new Set([A]),
  )
  assert.deepEqual(second.partial, [A, DATA, SPEC].sort())

  const third = carryMap(
    second,
    mergeShards([shard('s3', [])], { commit: 'f00d', builtAt: 'T3' }),
    new Set(),
  )
  assert.deepEqual(third.partial, [A, DATA, SPEC].sort())

  const answer = select(third, [{ path: DATA, status: 'M', hunks: [] }])
  assert.equal(answer.mode, 'all')
  assert.ok(answer.reasons.some((reason) => reason.kind === 'all' && reason.why === 'partial'))
})

test('a re-recorded test keeps the mark its earlier process gave every test in it', () => {
  const SPEC_A = '/repo/tests/a.spec.ts'
  const SPEC_B = '/repo/tests/b.spec.ts'
  const base = mergeShards(
    [
      shard(
        's1',
        [
          { ...testRecord('a', [ref(A, 'add@0', 1, 3)]), file: SPEC_A },
          { ...testRecord('b', [ref(B, 'b@0', 1, 2)]), file: SPEC_B },
        ],
        { loadReads: [{ file: null, reads: [], dirReads: [], opaque: ['hook spawns a tool'] }] },
      ),
    ],
    { commit: 'c0ffee', builtAt: 'T1' },
  )
  // A narrowed run records only `a`, in a process that never ran the hook.
  const next = mergeShards(
    [shard('s2', [{ ...testRecord('a', [ref(A, 'add@0', 1, 3)]), file: SPEC_A }])],
    { commit: 'beef', builtAt: 'T2' },
  )
  const carried = carryMap(base, next, new Set())
  const marked = (carried.opaque?.['hook spawns a tool'] ?? []).map((index) => carried.tests[index]!.title).sort()
  assert.deepEqual(marked, ['a', 'b'])
})

test('a dropped opaque test keeps its marker instead of vanishing', () => {
  const SPEC = '/repo/tests/a.spec.ts'
  const base = mergeShards(
    [
      shard('s1', [
        {
          ...testRecord('drives a cli', [ref(A, 'add@0', 1, 3)]),
          file: SPEC,
          opaque: ['spawns the tool'],
        },
        { ...testRecord('other', [ref(B, 'b@0', 1, 2)]), file: '/repo/tests/b.spec.ts' },
      ]),
    ],
    { commit: 'c0ffee', builtAt: 'T1' },
  )
  // The recording changed A without re-running the opaque test: its window is
  // stale, but the declaration that it depends on something invisible is not.
  const carried = carryMap(
    base,
    mergeShards([shard('s2', [])], { commit: 'beef', builtAt: 'T2' }),
    new Set([A]),
  )
  assert.deepEqual(carried.tests.map((test) => test.title), ['other', 'drives a cli'])
  assert.equal(carried.files[A], undefined, 'stale coverage is not carried')
  assert.deepEqual(carried.opaque, { 'spawns the tool': [1] })
  assert.ok(carried.partial?.includes(A))

  // Any in-scope change still selects it, including one it never touched.
  const answer = select(carried, [{ path: B, status: 'M', hunks: [{ start: 1, end: 2 }] }])
  assert.equal(answer.mode, 'subset')
  assert.deepEqual(
    answer.tests.map((index) => carried.tests[index]!.title).sort(),
    ['drives a cli', 'other'],
  )
})

// `cbd-0na.5`: absolute paths made a recording work only in the worktree that
// made it. The map stores them relative to its root and resolves them on load.
test('a map saved in one checkout resolves in a second checkout of the same commit', () => {
  // Canonical roots, as `createCbd` uses: a recorded module URL resolves through
  // symlinks, so `/var` vs `/private/var` must not decide whether a path is inside.
  const first = realpath(mkdtempSync(join(tmpdir(), 'cbd-map-first-')))
  const second = realpath(mkdtempSync(join(tmpdir(), 'cbd-map-second-')))
  try {
    const source = join(first, 'src/a.ts')
    const spec = join(first, 'tests/a.spec.ts')
    const built = mergeShards(
      [
        shard(
          's1',
          [{ ...testRecord('adds', [ref(source, 'add@0', 1, 3)]), file: spec }],
          { load: [ref(source, '<module>@0', 0, 9)] },
        ),
      ],
      { commit: 'c0ffee' },
    )
    saveMap(first, built)

    const stored = JSON.parse(
      readFileSync(join(mapDir(first, 'c0ffee'), 'map.json'), 'utf8'),
    ) as {
      files: Record<string, unknown>
      tests: Array<{ file: string | null; id?: string }>
      seen: string[]
    }
    assert.deepEqual(Object.keys(stored.files), ['src/a.ts'])
    assert.equal(stored.tests[0]?.file, 'tests/a.spec.ts')
    // The id embeds the file, so it must be stored in the same coordinates the
    // file is; an absolute id kept naming the recording machine's checkout.
    assert.equal(stored.tests[0]?.id, 'tests/a.spec.ts::adds')
    assert.deepEqual(stored.seen, ['src/a.ts'])

    mkdirSync(mapDir(second, 'c0ffee'), { recursive: true })
    copyFileSync(
      join(mapDir(first, 'c0ffee'), 'map.json'),
      join(mapDir(second, 'c0ffee'), 'map.json'),
    )

    const loaded = loadMap(second, 'c0ffee')
    assert.deepEqual(Object.keys(loaded.map.files), [join(second, 'src/a.ts')])
    assert.equal(loaded.map.tests[0]?.file, join(second, 'tests/a.spec.ts'))
    assert.equal(loaded.map.tests[0]?.id, `${join(second, 'tests/a.spec.ts')}::adds`)
    assert.deepEqual(loaded.map.seen, [join(second, 'src/a.ts')])
    assert.deepEqual(
      testsForFunction(loaded.map, join(second, 'src/a.ts'), 'add@0').map((entry) => entry.title),
      ['adds'],
    )
  } finally {
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  }
})

test('loading a map that is not there fails loudly rather than returning empty', () => {
  const root = mkdtempSync(join(tmpdir(), 'cbd-map-'))
  try {
    assert.throws(() => loadMap(root, 'missing'), /ENOENT|no such file/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('functionsForTest is the inverse of the function index', () => {
  const map = mergeShards(
    [
      shard('s1', [
        testRecord('adds', [ref(A, 'add@0', 1, 3), ref(B, 'helper@0', 1, 2)]),
        testRecord('multiplies', [ref(A, 'multiply@0', 5, 7)]),
      ]),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(
    functionsForTest(map, 0).map((fn) => [fn.file, fn.key, fn.startLine, fn.endLine]),
    [
      [A, 'add@0', 1, 3],
      [B, 'helper@0', 1, 2],
    ],
  )
  assert.deepEqual(
    functionsForTest(map, 1).map((fn) => fn.key),
    ['multiply@0'],
  )
  assert.deepEqual(functionsForTest(map, 99), [])
})

test('functionsInFile lists what the map knows, sorted', () => {
  const map = mergeShards(
    [
      shard('s1', [
        testRecord('x', [ref(A, 'multiply@0', 5, 7), ref(A, 'add@0', 1, 3)]),
      ]),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(functionsInFile(map, A), ['add@0', 'multiply@0'])
  assert.deepEqual(functionsInFile(map, B), [])
})

/**
 * Two shards, one test — the shape a suite driving a separately started service
 * produces, and the reason `cbd-a3v.3` writes the service's coverage to its own
 * shard rather than trying to fit two processes into one.
 *
 * The test process records what the test itself ran; the service's shard records what
 * the service ran while that test was driving it. Both name the test the same way,
 * because both are driven by the same japa hooks. If the merge keyed tests by
 * anything shard-specific, this would produce *two* tests of the same name and a
 * change reaching either would select one of them — under-selecting by exactly the
 * server half, which is the failure this work exists to prevent.
 *
 * The files differ on purpose. Overlapping files would pass whether the maps merged
 * or merely collided, since the second entry would be a duplicate of the first.
 */
test('two shards naming one test union its touches rather than splitting it', () => {
  const map = mergeShards(
    [
      {
        ...shard('test-process', [testRecord('drives the key server', [ref(A, 'add@0', 1, 3)])]),
        header: headerFrom(9001),
      },
      {
        ...shard('service', [testRecord('drives the key server', [ref(B, 'handle@0', 10, 20)])]),
        header: headerFrom(9002),
      },
    ],
    { commit: 'c0ffee' },
  )

  assert.equal(map.tests.length, 1, 'one test, recorded twice, is still one test')
  assert.deepEqual(Object.keys(map.files).sort(), [A, B])
  assert.deepEqual(testsForFunction(map, B, 'handle@0').map((t) => t.title), [
    'drives the key server',
  ])
  // And the merged test reaches both halves, which is what makes a change to either
  // file select it.
  assert.deepEqual(
    [...new Set([...functionsInFile(map, A), ...functionsInFile(map, B)])].sort(),
    ['add@0', 'handle@0'],
  )
})

// A shard's pid is provenance, not identity: the merge must not depend on it, or
// two processes could never contribute to one test.
test('the pid in a shard header does not affect the merge', () => {
  const map = mergeShards(
    [
      shard('a', [testRecord('x', [ref(A, 'add@0', 1, 3)])]),
      {
        ...shard('b', [testRecord('x', [ref(B, 'helper@0', 1, 2)])]),
        header: headerFrom(4242),
      },
    ],
    { commit: 'c0ffee' },
  )
  assert.equal(map.tests[0]?.title, 'x')
  assert.deepEqual(Object.keys(map.files[A]!), ['add@0'])
  assert.deepEqual(Object.keys(map.files[B]!), ['helper@0'])
})

test('same title and file stay distinct with an ordinal', () => {
  const file = '/repo/tests/x.spec.ts'
  const map = mergeShards(
    [
      shard('s1', [
        { title: 'same', file, status: 'passed', durationMs: 1, touches: [ref(A, 'a@0', 1, 1)] },
        {
          title: 'same',
          file,
          ordinal: 1,
          status: 'passed',
          durationMs: 1,
          touches: [ref(A, 'b@0', 1, 1)],
        },
      ]),
    ],
    { commit: 'c0ffee' },
  )
  assert.equal(map.tests.length, 2)
  assert.deepEqual(
    map.tests.map((entry) => [entry.title, entry.file, entry.ordinal]),
    [
      ['same', file, undefined],
      ['same', file, 1],
    ],
  )
  // Each occurrence keeps its own coverage; a function reached only by the
  // second does not pull the first into the answer.
  assert.deepEqual(testsForFunction(map, A, 'a@0').map((entry) => entry.ordinal), [undefined])
  assert.deepEqual(testsForFunction(map, A, 'b@0').map((entry) => entry.ordinal), [1])
})

test('carryMap poisons a base load-only file instead of calling it untested', () => {
  const LOAD_ONLY = '/repo/src/load-only.ts'
  const entry = { title: 't', file: '/repo/t.spec.ts' }
  const base: CoverageMap = {
    version: 1,
    commit: 'a',
    builtAt: 'T0',
    tests: [entry],
    files: {},
    load: [[LOAD_ONLY, '<module>@0', 0, 5]],
    between: [],
    teardown: [],
    seen: [entry.file, LOAD_ONLY],
    shards: ['s'],
    dirty: true,
  }
  const next: CoverageMap = {
    version: 1,
    commit: 'b',
    builtAt: 'T1',
    tests: [entry],
    files: {},
    load: [],
    between: [],
    teardown: [],
    seen: [entry.file],
    shards: ['t'],
  }
  const carried = carryMap(base, next, new Set())
  assert.ok(carried.partial?.includes(LOAD_ONLY), 'the dropped load bucket must poison the file')
  assert.equal(carried.dirty, true, 'a dirty base is not clean evidence')
  const result = select(carried, [{ path: LOAD_ONLY, status: 'M', hunks: [{ start: 1, end: 1 }] }])
  assert.equal(result.mode, 'all')
})

function dirtyCarryFixture(dirtyFiles?: string[]): { base: CoverageMap; next: CoverageMap } {
  const X = '/repo/src/x.ts'
  const Y = '/repo/src/y.ts'
  const spec = '/repo/t.spec.ts'
  const base: CoverageMap = {
    version: 1,
    commit: 'a',
    builtAt: 'T0',
    tests: [
      { title: 'x', file: spec },
      { title: 'y', file: spec },
    ],
    files: {
      [X]: { 'x@0': { startLine: 1, endLine: 3, tests: [0] } },
      [Y]: { 'y@0': { startLine: 1, endLine: 3, tests: [1] } },
    },
    load: [],
    between: [],
    teardown: [],
    seen: [spec, X, Y],
    shards: ['s'],
    dirty: true,
    ...(dirtyFiles === undefined ? {} : { dirtyFiles }),
  }
  const next: CoverageMap = {
    version: 1,
    commit: 'b',
    builtAt: 'T1',
    tests: [{ title: 'y', file: spec }],
    files: { [Y]: { 'y@0': { startLine: 1, endLine: 3, tests: [0] } } },
    load: [],
    between: [],
    teardown: [],
    seen: [spec, Y],
    shards: ['t'],
  }
  return { base, next }
}

test('carryMap poisons a file the dirty base edited and the new run did not re-record', () => {
  const { base, next } = dirtyCarryFixture(['/repo/src/x.ts', '/repo/README.md'])
  const carried = carryMap(base, next, new Set())
  assert.deepEqual(carried.tests.map((test) => test.title).sort(), ['x', 'y'])
  assert.deepEqual(carried.partial, ['/repo/src/x.ts'])
  assert.deepEqual(carried.dirtyFiles, ['/repo/README.md', '/repo/src/x.ts'])
  const result = select(carried, [
    { path: '/repo/src/x.ts', status: 'M', hunks: [{ start: 1, end: 1 }] },
  ])
  assert.equal(result.mode, 'all')
})

test('carryMap poisons every un-re-recorded seen file of a dirty base with no dirtyFiles', () => {
  const { base, next } = dirtyCarryFixture()
  const carried = carryMap(base, next, new Set())
  assert.deepEqual(carried.tests.map((test) => test.title).sort(), ['x', 'y'])
  assert.deepEqual(carried.partial, ['/repo/src/x.ts'])
})

test('a listed directory survives a file include that rejects it', () => {
  const resolved: ResolvedShard = {
    name: 's',
    header: header(),
    tests: [
      {
        title: 't',
        file: '/repo/t.spec.ts',
        status: 'passed',
        durationMs: 1,
        touches: [],
        dirReads: ['/repo/src'],
      },
    ],
    load: [],
    between: [],
    teardown: [],
    loadReads: [],
  }
  const merged = mergeShards([resolved], {
    commit: 'c0ffee',
    keepRead: () => false,
    keepDir: (path) => path === '/repo/src',
  })
  assert.deepEqual(merged.dirReads, { '/repo/src': [0] })
})

test('correlated coverage never fabricates a passing test', () => {
  const spec = '/repo/t.spec.ts'
  const file = '/repo/src/a.ts'
  const failed: ResolvedTest = {
    title: 't',
    file: spec,
    status: 'failed',
    durationMs: 1,
    touches: [[file, 'f@0', 1, 2]],
  }
  const attributed: ResolvedTest = {
    title: 't',
    file: spec,
    status: 'passed',
    attributed: true,
    durationMs: 0,
    touches: [[file, 'g@0', 3, 4]],
  }
  const merged = mergeShards(
    [
      {
        name: 's',
        header: header(),
        tests: [failed, attributed],
        load: [],
        between: [],
        teardown: [],
        loadReads: [],
      },
    ],
    { commit: 'c0ffee' },
  )
  assert.equal(merged.tests.length, 0)
  assert.equal(merged.files[file], undefined)
})

test('correlated coverage unions into the green owner, by ordinal', () => {
  const spec = '/repo/t.spec.ts'
  const file = '/repo/src/a.ts'
  const owner: ResolvedTest = {
    title: 'dup',
    file: spec,
    status: 'passed',
    durationMs: 1,
    touches: [[file, 'f@0', 1, 2]],
  }
  const second: ResolvedTest = {
    title: 'dup',
    file: spec,
    ordinal: 1,
    status: 'passed',
    durationMs: 1,
    touches: [[file, 'h@0', 5, 6]],
  }
  const attributed: ResolvedTest = {
    title: 'dup',
    file: spec,
    ordinal: 1,
    status: 'passed',
    attributed: true,
    durationMs: 0,
    touches: [[file, 'g@0', 3, 4]],
  }
  const merged = mergeShards(
    [
      {
        name: 's',
        header: header(),
        tests: [owner, second, attributed],
        load: [],
        between: [],
        teardown: [],
        loadReads: [],
      },
    ],
    { commit: 'c0ffee' },
  )
  assert.equal(merged.tests.length, 2)
  assert.deepEqual(merged.files[file]?.['g@0']?.tests, [1], 'the correlated touch belongs to ordinal 1')
})

test('a service shard keeps the owners of attributed windows as load observers', () => {
  const spec = '/repo/t.spec.ts'
  const handler = '/repo/src/handler.ts'
  const server = '/repo/server.ts'
  const owner: ResolvedTest = {
    title: 'requests',
    file: spec,
    status: 'passed',
    durationMs: 1,
    touches: [[handler, 'handle@0', 1, 2]],
  }
  const attributed: ResolvedTest = {
    title: 'requests',
    file: spec,
    status: 'passed',
    attributed: true,
    durationMs: 0,
    touches: [[handler, 'handle@0', 1, 2]],
  }
  const merged = mergeShards(
    [
      {
        name: 'runner',
        header: header(),
        tests: [owner],
        load: [],
        between: [],
        teardown: [],
        loadReads: [],
      },
      {
        name: 'service',
        header: { ...header(), role: 'service' },
        tests: [attributed],
        load: [[server, '<module>@0', 0, 1]],
        between: [],
        teardown: [],
        loadReads: [],
      },
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(merged.shardTests?.[1], [0], 'the service shard observed the owner')
  assert.deepEqual(merged.loadShards?.[server], [1])
  const result = select(merged, [{ path: server, status: 'M', hunks: [{ start: 1, end: 1 }] }])
  assert.equal(result.mode, 'subset')
  assert.deepEqual(result.tests, [0])
})

// Declared variables keep their hashes in the map and their names on the test; the
// value itself never reaches either.
test('declared environment variables merge per test by name and hash', () => {
  const map = mergeShards(
    [
      shard('s1', [
        { ...testRecord('declares', []), env: { FLAG: 'aaaa0000aaaa0000' } },
      ]),
      shard('s2', [
        { ...testRecord('declares', []), env: { FLAG: 'bbbb1111bbbb1111' } },
        {
          ...testRecord('declares elsewhere', []),
          env: { FLAG: 'cccc2222cccc2222', MODE: 'dddd3333dddd3333' },
        },
      ]),
    ],
    { commit: 'c0ffee' },
  )
  const declares = map.tests.find((entry) => entry.title === 'declares')
  // One test id seen under two values keeps both.
  assert.deepEqual(declares?.env, { FLAG: ['aaaa0000aaaa0000', 'bbbb1111bbbb1111'] })
  // Another test's hashes are not pooled into it.
  const elsewhere = map.tests.find((entry) => entry.title === 'declares elsewhere')
  assert.deepEqual(elsewhere?.env, {
    FLAG: ['cccc2222cccc2222'],
    MODE: ['dddd3333dddd3333'],
  })
})

test('carryMap: a carried test keeps its own env hashes and a dropped test leaves none behind', () => {
  const base = mergeShards(
    [
      shard('s1', [
        { ...testRecord('kept', [ref(B, 'b@0', 1, 2)]), file: '/repo/tests/b.spec.ts', env: { X: 'aaaa0000aaaa0000' } },
        { ...testRecord('dropped', [ref(A, 'add@0', 1, 3)]), file: '/repo/tests/a.spec.ts', env: { X: 'bbbb1111bbbb1111' } },
      ]),
    ],
    { commit: 'c0ffee', builtAt: 'T1' },
  )
  const next = mergeShards([shard('s2', [])], { commit: 'beef', builtAt: 'T2' })
  const carried = carryMap(base, next, new Set([A]))
  assert.deepEqual(carried.tests.map((test) => test.title), ['kept'])
  assert.deepEqual(carried.tests[0]?.env, { X: ['aaaa0000aaaa0000'] })
  assert.equal(JSON.stringify(carried).includes('bbbb1111bbbb1111'), false)
})

test('carryMap: a carried function keeps the key its load ref already uses', () => {
  const F = '/repo/src/f.ts'
  const S = '/repo/tests/old.spec.ts'
  const base = {
    version: 1, commit: 'b', builtAt: 'T',
    tests: [{ id: 'x', title: 'old', file: S }],
    files: { [F]: { 'f@0': { startLine: 30, endLine: 40, tests: [0] } } },
    load: [], between: [], teardown: [], seen: [F, S], shards: ['s'], reads: {}, dirReads: {},
  } as unknown as CoverageMap
  const next = {
    version: 1, commit: 'n', builtAt: 'T',
    tests: [{ id: 'y', title: 'new', file: '/repo/tests/new.spec.ts' }],
    files: { [F]: { 'f@1': { startLine: 50, endLine: 60, tests: [0] } } },
    load: [[F, 'f@0', 30, 40]], between: [], teardown: [], seen: [F], shards: ['s2'], reads: {}, dirReads: {},
  } as unknown as CoverageMap
  const carried = carryMap(base, next, new Set())
  const keys = Object.entries(carried.files[F] ?? {}).filter(([, entry]) => entry.startLine === 30)
  assert.deepEqual(keys.map(([key]) => key), ['f@0'], 'same name and range as the load ref')
  const result = select(carried, [{ path: F, status: 'M', hunks: [{ start: 35, end: 35 }] }])
  assert.equal(result.mode, 'all', 'the load function is hit, so its observers cannot be named')
})

test('import-phase env hashes are attributed to the tests of the scoped spec', () => {
  const resolved = shard('s1', [
    { ...testRecord('in a', []), file: '/repo/tests/a.spec.ts' },
    { ...testRecord('in b', []), file: '/repo/tests/b.spec.ts' },
  ])
  resolved.loadReads = [
    { file: '/repo/tests/a.spec.ts', reads: [], dirReads: [], env: { FLAG: 'aaaa0000aaaa0000' } },
  ]
  const map = mergeShards([resolved], { commit: 'c0ffee' })
  assert.deepEqual(map.tests.find((entry) => entry.title === 'in a')?.env, {
    FLAG: ['aaaa0000aaaa0000'],
  })
  assert.equal(map.tests.find((entry) => entry.title === 'in b')?.env, undefined)
})

test('two shards that ran different anonymous functions keep distinct keys and ranges', () => {
  const map = mergeShards(
    [
      shard('s1', [testRecord('first', [ref(A, '<anonymous>@0', 96, 98)])]),
      shard('s2', [testRecord('second', [ref(A, '<anonymous>@0', 178, 180)])]),
    ],
    { commit: 'c0ffee' },
  )
  const ranges = Object.values(map.files[A]!).map((entry) => [entry.startLine, entry.endLine])
  assert.deepEqual(ranges, [
    [96, 98],
    [178, 180],
  ])
  assert.deepEqual(Object.keys(map.files[A]!), ['<anonymous>@0', '<anonymous>@1'])
})

test('a hunk at module scope between two shards\' anonymous functions is module scope', () => {
  const map = mergeShards(
    [
      shard('s1', [testRecord('first', [ref(A, '<anonymous>@0', 96, 98)])]),
      shard('s2', [testRecord('second', [ref(A, '<anonymous>@0', 178, 180)])]),
    ],
    { commit: 'c0ffee' },
  )
  const result = select(map, [{ path: A, status: 'M', hunks: [{ start: 99, end: 99 }] }])
  // Outside both functions the answer is every test that touched the file, not a
  // function hit on a phantom 96-180 range.
  assert.equal(result.mode, 'subset')
  assert.deepEqual(result.tests, [0, 1])
  assert.ok(!result.reasons.some((reason) => reason.kind === 'function'))
})

test('carryMap keeps a base function whose key equals a different function in the new run', () => {
  const SPEC_A = '/repo/tests/a.spec.ts'
  const SPEC_B = '/repo/tests/b.spec.ts'
  const base = mergeShards(
    [shard('s1', [{ ...testRecord('old', [ref(A, '<anonymous>@0', 178, 180)]), file: SPEC_A }])],
    { commit: 'c0ffee', builtAt: 'T1' },
  )
  const next = mergeShards(
    [shard('s2', [{ ...testRecord('new', [ref(A, '<anonymous>@0', 96, 98)]), file: SPEC_B }])],
    { commit: 'beef', builtAt: 'T2' },
  )
  const carried = carryMap(base, next, new Set([A]), (_file, range) => range)
  assert.deepEqual(carried.files[A], {
    '<anonymous>@0': { startLine: 96, endLine: 98, tests: [0] },
    '<anonymous>@1': { startLine: 178, endLine: 180, tests: [1] },
  })
})

test('a change to a file a service read at startup selects the shard\'s tests', () => {
  // The service read its routing file in the load take: no test window was open.
  const records: ShardRecord[] = [
    { ...header(), role: 'service' },
    { type: 'load', touches: {}, reads: ['/repo/routing.json'] },
    { type: 'test', title: 'a', file: null, status: 'passed', durationMs: 1, touches: {} },
    { type: 'test', title: 'b', file: null, status: 'passed', durationMs: 1, touches: {} },
    { type: 'end', tests: 2, finishedAt: 'T1' },
  ]
  const map = mergeShards([resolveShard({ name: 's.ndjson', records })], { commit: 'c0ffee' })
  const result = select(map, [
    { path: '/repo/routing.json', status: 'M', hunks: [{ start: 1, end: 1 }] },
  ])
  assert.deepEqual(result.tests, [0, 1])
})

test('a service\'s loader read of a module it also executed is not a read edge', () => {
  const map = mergeShards(
    [
      shard('s1', [testRecord('a', [ref(A, 'f@0', 1, 3)]), testRecord('b', [])], {
        loadReads: [{ file: null, reads: [A, '/repo/routing.json'], dirReads: [], bucket: true }],
      }),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(testsReading(map, '/repo/routing.json'), [0, 1])
  assert.deepEqual(testsReading(map, A), [])
})

// --- shard-wide reads are stored once -------------------------------------

const MANY = 50
const manyTests = (): ResolvedTest[] =>
  Array.from({ length: MANY }, (_, i) => testRecord(`t${String(i)}`, []))
const everyIndex = Array.from({ length: MANY }, (_, i) => i)

test('an unscoped import-phase read over N tests is serialized once, not N times', () => {
  const map = mergeShards(
    [
      shard('s1', manyTests(), {
        loadReads: [{ file: null, reads: ['/repo/data.json'], dirReads: ['/repo/specs'] }],
      }),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(map.reads, {})
  assert.deepEqual(map.dirReads, {})
  assert.equal(map.readGroups?.length, 1)
  assert.equal(JSON.stringify(map).split('/repo/data.json').length - 1, 1)
  assert.deepEqual(testsReading(map, '/repo/data.json'), everyIndex)
  assert.deepEqual(testsListing(map, '/repo/specs/x.json', isUnderDir), everyIndex)
})

test('selection for a change to a shard-wide read equals the per-test expansion', () => {
  const grouped = mergeShards(
    [
      shard('s1', manyTests(), {
        loadReads: [{ file: null, reads: ['/repo/data.json'], dirReads: [] }],
      }),
    ],
    { commit: 'c0ffee' },
  )
  const expanded: CoverageMap = {
    ...grouped,
    reads: { '/repo/data.json': everyIndex },
    readGroups: undefined,
  }
  const changes = [{ path: '/repo/data.json', status: 'M' as const, hunks: [{ start: 1, end: 1 }] }]
  assert.deepEqual(select(grouped, changes), select(expanded, changes))
  assert.deepEqual(select(grouped, changes).tests, everyIndex)
})

test('a group covers only its own shard\'s tests', () => {
  const map = mergeShards(
    [
      shard('s1', [testRecord('a', [])], {
        loadReads: [{ file: null, reads: ['/repo/one.json'], dirReads: [] }],
      }),
      shard('s2', [testRecord('b', [])], {
        loadReads: [{ file: null, reads: ['/repo/two.json'], dirReads: [] }],
      }),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(testsReading(map, '/repo/one.json'), [0])
  assert.deepEqual(testsReading(map, '/repo/two.json'), [1])
})

test('a per-test read and a group read of one file are unioned', () => {
  const map = mergeShards(
    [
      shard('s1', [testRecord('a', []), testRecord('b', [])], {
        loadReads: [
          { file: null, reads: ['/repo/data.json'], dirReads: [] },
          { file: '/repo/tests/none.spec.ts', reads: ['/repo/data.json'], dirReads: [] },
        ],
      }),
    ],
    { commit: 'c0ffee' },
  )
  assert.deepEqual(testsReading(map, '/repo/data.json'), [0, 1])
})

test('carryMap keeps a group over the tests it carries, renumbered', () => {
  const base = mergeShards(
    [
      shard('s1', [testRecord('old1', []), testRecord('old2', [])], {
        loadReads: [{ file: null, reads: ['/repo/data.json'], dirReads: [] }],
      }),
    ],
    { commit: 'b', builtAt: 'T1' },
  )
  const next = mergeShards([shard('s2', [testRecord('fresh', [])])], {
    commit: 'n',
    builtAt: 'T2',
  })
  const carried = carryMap(base, next, new Set())
  assert.deepEqual(carried.tests.map((t) => t.title), ['fresh', 'old1', 'old2'])
  assert.deepEqual(carried.reads, {})
  assert.deepEqual(testsReading(carried, '/repo/data.json'), [1, 2])
  assert.equal(carried.partial, undefined)
})

test('carryMap: a dropped group member poisons the group\'s files and leaves the others', () => {
  const S = '/repo/tests/gone.spec.ts'
  const base = mergeShards(
    [
      shard('s1', [testRecord('stays', []), { ...testRecord('goes', []), file: S }], {
        loadReads: [{ file: null, reads: ['/repo/data.json'], dirReads: ['/repo/specs'] }],
      }),
    ],
    { commit: 'b', builtAt: 'T1' },
  )
  const next = mergeShards([shard('s2', [])], { commit: 'n', builtAt: 'T2' })
  const carried = carryMap(base, next, new Set([S]))
  assert.deepEqual(carried.tests.map((t) => t.title), ['stays'])
  assert.deepEqual(testsReading(carried, '/repo/data.json'), [0])
  assert.ok(carried.partial?.includes('/repo/data.json'))
  assert.ok(carried.partial?.includes('/repo/specs'))
})

test('carryMap: a group member re-recorded by the new build is not poison', () => {
  const base = mergeShards(
    [
      shard('s1', [testRecord('same', []), testRecord('other', [])], {
        loadReads: [{ file: null, reads: ['/repo/data.json'], dirReads: [] }],
      }),
    ],
    { commit: 'b', builtAt: 'T1' },
  )
  const next = mergeShards([shard('s2', [testRecord('same', [])])], { commit: 'n', builtAt: 'T2' })
  const carried = carryMap(base, next, new Set())
  assert.equal(carried.partial, undefined)
  // Both: this run may simply not have loaded whatever read it.
  assert.deepEqual(testsReading(carried, '/repo/data.json'), [0, 1])
})

test('group paths are stored relative and resolved on load; the version is 3', () => {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-map-groups-')))
  try {
    const data = join(root, 'data.json')
    const built = mergeShards(
      [
        shard('s1', [testRecord('a', []), testRecord('b', [])], {
          loadReads: [{ file: null, reads: [data], dirReads: [join(root, 'specs')] }],
        }),
      ],
      { commit: 'c0ffee' },
    )
    saveMap(root, built)
    const stored = JSON.parse(readFileSync(join(mapDir(root, 'c0ffee'), 'map.json'), 'utf8')) as {
      version: number
      readGroups: Array<{ tests: number[]; reads: string[]; dirReads: string[] }>
    }
    assert.equal(stored.version, 3)
    assert.deepEqual(stored.readGroups, [{ tests: [0, 1], reads: ['data.json'], dirReads: ['specs'] }])
    const loaded = loadMap(root, 'c0ffee')
    assert.deepEqual(testsReading(loaded.map, data), [0, 1])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('loadMap refuses a map from before 1.0.0 and a newer one', () => {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-map-version-')))
  try {
    const built = mergeShards([shard('s1', [testRecord('a', [])])], { commit: 'c0ffee' })
    for (const version of [2, 4]) {
      saveMap(root, { ...built, version })
      assert.throws(() => loadMap(root, 'c0ffee'), new RegExp(`version ${String(version)}, expected 3`))
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('carryMap keeps a failed test owed until a run reports it', () => {
  const build = (commit: string, status?: 'passed' | 'failed') =>
    mergeShards(
      [shard('s', status === undefined ? [] : [testRecord('breaks', [ref(A, 'add@0', 1, 3)], status)])],
      { commit },
    )
  const green = build('c1', 'passed')

  const failedAgain = carryMap(green, build('c2', 'failed'), new Set())
  assert.deepEqual(failedAgain.tests, [], 'the stale green entry is not carried')
  assert.deepEqual(failedAgain.nonGreen, [{ file: null, title: 'breaks' }])
  assert.equal(failedAgain.partial, undefined, 'it is selected by name, so no file is poisoned')

  const notRun = carryMap(failedAgain, build('c3'), new Set())
  assert.deepEqual(notRun.nonGreen, [{ file: null, title: 'breaks', carried: true }])
  assert.deepEqual(select(notRun, []).owed, notRun.nonGreen)

  const fixed = carryMap(notRun, build('c4', 'passed'), new Set())
  assert.equal(fixed.nonGreen, undefined)
  assert.equal(select(fixed, []).owed, undefined)
})
