/**
 * `CBD_SELECTION` — the file `cbd collect` writes and an adapter reads.
 *
 * The failure modes are the point: a missing variable is "no filter" (normal), but
 * a file that exists and cannot be understood must not quietly become one, because
 * "no filter" runs the whole suite and looks like a slow run rather than a bug.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import {
  namesFile,
  readSelection,
  holdRunVariables,
  readSelectionPlan,
  runVariable,
  readSelectionTests,
  writeSelection,
  scanFromEnv,
  granularityFromEnv,
  lightFromEnv,
  LIGHT_ENV,
  GRANULARITY_ENV,
  INCLUDE_SELF_ENV,
  SELECTION_ENV,
} from '../src/env.js'
import { canonicalPath } from '../src/paths.js'

function tempDir(): { dir: string; path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-selection-'))
  return {
    dir,
    path: join(dir, 'selection.json'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test.group('CBD_SELECTION', () => {
  test('no variable means no filter', () => {
    assert.equal(readSelection({}), undefined)
    assert.equal(readSelection({ [SELECTION_ENV]: '' }), undefined)
  })

  test('a selection naming whole files is read as a plan, and refused by a title reader', () => {
    const { dir, path, cleanup } = tempDir()
    try {
      const spec = join(dir, 'a.spec.ts')
      writeFileSync(spec, '')
      writeSelection(path, [{ file: spec, title: 'adds' }], [spec])
      const env = { [SELECTION_ENV]: path }
      const plan = readSelectionPlan(env)!
      assert.deepEqual([plan.titles, plan.files], [['adds'], [spec]])
      assert.equal(namesFile(plan.files, spec), true)
      assert.equal(namesFile(plan.files, join(dir, 'b.spec.ts')), false)
      // An adapter that knows only titles would skip a test the file gained.
      assert.throws(() => readSelection(env), /titles/)
      assert.throws(() => readSelectionTests(env), /titles/)
    } finally {
      cleanup()
    }
  })

  test('a selection naming no whole file keeps the version 2 shape', () => {
    const { path, cleanup } = tempDir()
    try {
      writeSelection(path, [{ file: null, title: 'adds' }])
      const env = { [SELECTION_ENV]: path }
      assert.deepEqual(readSelection(env), ['adds'])
      assert.deepEqual(readSelectionPlan(env)!.files, [])
    } finally {
      cleanup()
    }
  })

  test('a selection file yields its bare titles', () => {
    const { path, cleanup } = tempDir()
    try {
      writeFileSync(path, JSON.stringify({ titles: ['adds', 'reads'] }))
      assert.deepEqual(readSelection({ [SELECTION_ENV]: path }), ['adds', 'reads'])
    } finally {
      cleanup()
    }
  })

  test('a file that cannot be read is an error', () => {
    const { dir, cleanup } = tempDir()
    try {
      const missing = join(dir, 'absent.json')
      assert.throws(
        () => readSelection({ [SELECTION_ENV]: missing }),
        /cannot read the selection/,
      )
      writeFileSync(missing, '{ not json')
      assert.throws(
        () => readSelection({ [SELECTION_ENV]: missing }),
        /cannot read the selection/,
      )
    } finally {
      cleanup()
    }
  })

  test('the shape is checked, and an empty list is refused', () => {
    const { path, cleanup } = tempDir()
    try {
      writeFileSync(path, JSON.stringify({ titles: [1] }))
      assert.throws(
        () => readSelection({ [SELECTION_ENV]: path }),
        /must contain \{ "titles": string\[\] \}/,
      )

      writeFileSync(path, JSON.stringify({ titles: [] }))
      assert.throws(() => readSelection({ [SELECTION_ENV]: path }), /is empty/)
    } finally {
      cleanup()
    }
  })
})

// A v2 file names tests the way the map does. The titles stay derivable, so an
// adapter that can only filter by title keeps working.
test.group('selection v2', () => {
  test('the tests are exposed both structurally and as titles', () => {
    const { path, cleanup } = tempDir()
    try {
      writeFileSync(
        path,
        JSON.stringify({
          version: 2,
          tests: [
            { id: 'tests/a.spec.ts::adds', file: 'tests/a.spec.ts', title: 'adds' },
            {
              id: 'tests/a.spec.ts::divides',
              file: 'tests/a.spec.ts',
              title: 'divides',
              titlePath: ['math', 'divides'],
              line: 12,
            },
          ],
        }),
      )
      const env = { [SELECTION_ENV]: path }
      assert.deepEqual(readSelectionTests(env), [
        { id: 'tests/a.spec.ts::adds', file: 'tests/a.spec.ts', title: 'adds' },
        {
          id: 'tests/a.spec.ts::divides',
          file: 'tests/a.spec.ts',
          title: 'divides',
          titlePath: ['math', 'divides'],
          line: 12,
        },
      ])
      assert.deepEqual(readSelection(env), ['adds', 'divides'])
    } finally {
      cleanup()
    }
  })

  test('a v1 file has no structural form but still yields titles', () => {
    const { path, cleanup } = tempDir()
    try {
      writeFileSync(path, JSON.stringify({ titles: ['adds'] }))
      const env = { [SELECTION_ENV]: path }
      assert.equal(readSelectionTests(env), undefined)
      assert.deepEqual(readSelection(env), ['adds'])
    } finally {
      cleanup()
    }
  })

  test('a malformed v2 entry is an error, not a fall back to titles', () => {
    const { path, cleanup } = tempDir()
    try {
      writeFileSync(path, JSON.stringify({ version: 2, tests: [{ id: 'x', title: 1 }] }))
      assert.throws(() => readSelection({ [SELECTION_ENV]: path }), /malformed test at index 0/)
    } finally {
      cleanup()
    }
  })
})

// Recording CBD's own suites needs the self-root floor lifted. A value of `0` is
// "off", like an absent one; only the two documented spellings turn it on.
test.group(INCLUDE_SELF_ENV, () => {
  test('absent or off leaves the scan unchanged', () => {
    assert.equal(scanFromEnv({}), undefined)
    assert.equal(scanFromEnv({ [INCLUDE_SELF_ENV]: '' }), undefined)
    assert.equal(scanFromEnv({ [INCLUDE_SELF_ENV]: '0' }), undefined)
  })

  test('1 and true lift the floor', () => {
    assert.deepEqual(scanFromEnv({ [INCLUDE_SELF_ENV]: '1' }), { includeSelf: true })
    assert.deepEqual(scanFromEnv({ [INCLUDE_SELF_ENV]: 'true' }), { includeSelf: true })
  })

  test('it composes with the other scan rules', () => {
    assert.deepEqual(
      scanFromEnv({
        [INCLUDE_SELF_ENV]: '1',
        CBD_PROJECTION_FROM: '/out',
        CBD_PROJECTION_TO: '/src',
      }),
      { projection: [{ from: '/out', to: '/src' }], includeSelf: true },
    )
  })
})

test('empty projection and relocation values are unset', () => {
  assert.equal(
    scanFromEnv({ CBD_PROJECTION_FROM: '', CBD_PROJECTION_TO: '/repo' }),
    undefined,
  )
  assert.equal(
    scanFromEnv({ CBD_RELOCATE_FROM: '', CBD_RELOCATE_TO: '/repo' }),
    undefined,
  )
})

test('granularity is opt-in: only "group" leaves the default behind', () => {
  assert.equal(granularityFromEnv({}), undefined)
  assert.equal(granularityFromEnv({ [GRANULARITY_ENV]: 'test' }), undefined)
  assert.equal(granularityFromEnv({ [GRANULARITY_ENV]: 'group' }), 'group')
  assert.equal(granularityFromEnv({ [GRANULARITY_ENV]: 'anything' }), undefined)
})

test('the light setting names whole spec files and single tests', () => {
  const { dir, cleanup } = tempDir()
  try {
    const path = join(dir, 'light.json')
    // The setting names files by their canonical paths, whatever the platform spells them like.
    const tests = join(canonicalPath(dir), 'tests')
    const rules = join(tests, 'rules.spec.ts')
    const single = join(tests, 'a.spec.ts')
    writeFileSync(path, JSON.stringify({ files: [join(tests, 'rules*')], tests: [[single, 'slow']] }))
    const light = lightFromEnv({ [LIGHT_ENV]: path })
    assert.equal(light('anything', rules), true)
    assert.equal(light('slow', single), true)
    assert.equal(light('quick', single), false)
    assert.equal(light('slow', null), false)
  } finally {
    cleanup()
  }
})

test('without the light setting every test is counted; a broken one fails loudly', () => {
  assert.equal(lightFromEnv({})('a', '/r/a.spec.ts'), false)
  assert.throws(() => lightFromEnv({ [LIGHT_ENV]: '/no/such/file' }), /CBD_LIGHT/)
})

// A runner that a test starts would inherit them: narrowed to this run's titles it
// runs nothing and exits 0.
test('held run variables stay readable here and are gone for a child', () => {
  const env: NodeJS.ProcessEnv = { CBD_SHARD: '/s.ndjson', CBD_SELECTION: '/sel.json', OTHER: 'x' }
  holdRunVariables(env)
  holdRunVariables(env)
  assert.equal(env.CBD_SHARD, undefined)
  assert.equal(env.CBD_SELECTION, undefined)
  assert.equal(runVariable('CBD_SHARD', env), '/s.ndjson')
  assert.equal(runVariable('CBD_SELECTION', env), '/sel.json')
  assert.equal(env.OTHER, 'x')

  // The copy a child gets names this process, which it is not.
  const child = { ...env, CBD_SELECTION_HELD: `${String(process.pid + 1)}:/sel.json` }
  assert.equal(runVariable('CBD_SELECTION', child), undefined)
  assert.equal(readSelectionPlan(child), undefined)
  // A child that is itself told something obeys that.
  assert.equal(runVariable('CBD_SELECTION', { ...child, CBD_SELECTION: '/new.json' }), '/new.json')
})
