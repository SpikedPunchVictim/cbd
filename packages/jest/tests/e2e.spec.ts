/**
 * The adapter against a real Jest run (Jest 30).
 *
 * The environment and the selection setup are the built CommonJS entries named by
 * the fixture's config; nothing here calls the Recorder directly. Asserted: one
 * complete shard per test file, the failed window present in the shard but absent
 * from the map, the skipped test absent, `@load` holding the imported module, and
 * `CBD_SELECTION` narrowing the run to one test.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { realpath } from '@spikedpunch/cbd/adapter'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { buildMap, testsForFunction } from '@spikedpunch/cbd'
import { parseShard } from '@spikedpunch/cbd/adapter'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
// The CLI's own script, run with node: the `.bin` shim is a `.cmd` on Windows.
const jest = join(packageRoot, 'node_modules', 'jest', 'bin', 'jest.js')
const config = join(packageRoot, 'fixture', 'jest.cbd.config.cjs')
const concurrentConfig = join(packageRoot, 'fixture', 'jest.concurrent.config.cjs')
const mathFile = realpath(join(packageRoot, 'fixture', 'src', 'math.js'))

function run(dir: string, shard: string, titles?: string[]): void {
  const env: NodeJS.ProcessEnv = { ...process.env, CBD_SHARD: shard, CBD_COMMIT: 'jest-e2e' }
  delete env.CBD_SELECTION
  delete env.CBD_SOCKET_DIR
  delete env.NODE_OPTIONS
  if (titles !== undefined) {
    const selection = join(dir, 'selection.json')
    writeFileSync(selection, JSON.stringify({ titles }))
    env.CBD_SELECTION = selection
  }
  // The fixture deliberately has a failing test; Jest exits 1 for it.
  const result = spawnSync(process.execPath, [jest, '--config', config, '--runInBand'], {
    cwd: packageRoot,
    env,
    encoding: 'utf8',
  })
  assert.ok(result.status === 0 || result.status === 1, `jest failed to run:\n${result.stderr}`)
}

const shardsIn = (dir: string): string[] =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.ndjson') && !name.endsWith('.service.ndjson'))
    .map((name) => join(dir, name))

function recordsIn(path: string) {
  return parseShard(readFileSync(path, 'utf8'), path)
}

test('a run writes one shard per test file, and the map answers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-e2e-'))
  try {
    run(dir, join(dir, 'run.ndjson'))
    const shards = shardsIn(dir)
    assert.equal(shards.length, 2, `expected one shard per test file, got ${shards.join(', ')}`)

    const tests = shards.flatMap((shard) => recordsIn(shard).filter((r) => r.type === 'test'))
    assert.deepEqual(
      tests.map((entry) => [entry.title, entry.status]).sort(),
      [
        ['outer > fails', 'failed'],
        ['outer > inner > nested passes', 'passed'],
        ['outer > passes', 'passed'],
        ['rows > row a', 'passed'],
        ['rows > row b', 'passed'],
        ['second file', 'passed'],
      ].sort(),
    )
    assert.equal(tests.some((entry) => entry.title === 'outer > skipped'), false)

    const inputs = shards.map((shard) => ({ name: shard, records: recordsIn(shard) }))
    const map = buildMap(inputs, { commit: 'jest-e2e' })
    // The failed window is not trustworthy and must not reach the map.
    assert.equal(map.tests.length, 5)
    assert.deepEqual(
      testsForFunction(map, mathFile, 'add@0').map((entry) => entry.title).sort(),
      // The failing test also called `add`, but its window is not trustworthy.
      ['outer > inner > nested passes', 'outer > passes'],
    )
    assert.ok(
      map.load.some((ref) => ref[0] === mathFile),
      'the import phase was not captured in @load',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CBD_SELECTION narrows the run through Jest\'s name pattern', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-select-'))
  try {
    run(dir, join(dir, 'run.ndjson'), ['outer > passes'])
    const titles = shardsIn(dir).flatMap((shard) =>
      recordsIn(shard)
        .filter((record) => record.type === 'test')
        .map((record) => record.title),
    )
    assert.deepEqual(titles, ['outer > passes'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The reason selection moved to the config: Jest's pattern sees the expanded row
// name, so `test.each` rows are selectable. A setup-file wrapper would skip them.
test('a concurrent run is refused and leaves no complete shard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-concurrent-'))
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CBD_SHARD: join(dir, 'run.ndjson'),
      CBD_COMMIT: 'jest-e2e',
    }
    delete env.CBD_SELECTION
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS

    const result = spawnSync(process.execPath, [jest, '--config', concurrentConfig, '--runInBand'], {
      cwd: packageRoot,
      env,
      encoding: 'utf8',
    })
    assert.notEqual(result.status, 0, 'a concurrent recording must fail, not be recorded')
    assert.match(`${result.stdout}\n${result.stderr}`, /running tests concurrently/)

    // No end record: a build must refuse the shard rather than accept coverage
    // charged to the wrong window.
    for (const shard of shardsIn(dir)) {
      assert.equal(
        readFileSync(shard, 'utf8').includes('"type":"end"'),
        false,
        `${shard} has an end record, so an overlapping run could be built`,
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an each row can be selected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-each-'))
  try {
    run(dir, join(dir, 'run.ndjson'), ['rows > row a'])
    const titles = shardsIn(dir).flatMap((shard) =>
      recordsIn(shard)
        .filter((record) => record.type === 'test')
        .map((record) => record.title),
    )
    assert.deepEqual(titles, ['rows > row a'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Jest reports tests the pattern filtered out as skipped and exits 0, so a selection
// that names nothing the suite has would pass having run nothing.
test('a selection that matches no test fails the run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-zero-'))
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, CBD_COMMIT: 'jest-e2e' }
    delete env.CBD_SHARD
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    const selection = join(dir, 'selection.json')
    writeFileSync(selection, JSON.stringify({ titles: ['no such test'] }))
    env.CBD_SELECTION = selection
    const result = spawnSync(process.execPath, [jest, '--config', config, '--runInBand'], {
      cwd: packageRoot,
      env,
      encoding: 'utf8',
    })
    assert.notEqual(result.status, 0, `jest passed having run nothing:\n${result.stderr}`)
    assert.match(result.stderr, /no test ran/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a selection that matches a test passes the guard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-one-'))
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, CBD_COMMIT: 'jest-e2e' }
    delete env.CBD_SHARD
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    const selection = join(dir, 'selection.json')
    writeFileSync(selection, JSON.stringify({ titles: ['outer > passes'] }))
    env.CBD_SELECTION = selection
    const result = spawnSync(process.execPath, [jest, '--config', config, '--runInBand'], {
      cwd: packageRoot,
      env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /no test ran/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a file the selection names whole runs every test in it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-whole-'))
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CBD_SHARD: join(dir, 'run.ndjson'),
      CBD_COMMIT: 'jest-e2e',
      CBD_SELECTION: join(dir, 'selection.json'),
    }
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    const whole = realpath(join(packageRoot, 'fixture', 'tests', 'b.test.js'))
    writeFileSync(
      env.CBD_SELECTION!,
      JSON.stringify({ version: 3, selected: [{ title: 'outer > passes', file: 'a' }], files: [whole] }),
    )
    const result = spawnSync(process.execPath, [jest, '--config', config, '--runInBand'], {
      cwd: packageRoot,
      env,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const titles = shardsIn(dir).flatMap((shard) =>
      recordsIn(shard)
        .filter((record) => record.type === 'test' && record.status !== 'skipped')
        .map((record) => (record as { title: string }).title),
    )
    assert.deepEqual(titles.sort(), ['outer > passes', 'second file'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a recording fails when a test file runs under another environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-foreign-'))
  // Inside the fixture so Jest finds it; removed below.
  const foreign = join(packageRoot, 'fixture', 'tests', 'foreign.test.js')
  const skipped = join(packageRoot, 'fixture', 'tests', 'skipped.test.js')
  try {
    writeFileSync(skipped, "test.skip('never', () => {})\n")
    writeFileSync(foreign, "/**\n * @jest-environment node\n */\ntest('elsewhere', () => {})\n")
    const env: NodeJS.ProcessEnv = { ...process.env, CBD_SHARD: join(dir, 'run.ndjson'), CBD_COMMIT: 'jest-e2e' }
    delete env.CBD_SELECTION
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    const result = spawnSync(
      process.execPath,
      [jest, '--config', config, '--maxWorkers=2', 'foreign', 'skipped', 'b.test'],
      { cwd: packageRoot, env, encoding: 'utf8' },
    )
    assert.notEqual(result.status, 0, result.stderr)
    assert.match(result.stderr, /not recorded[\s\S]*foreign\.test\.js/)
    // A file under cbd's environment is not named, even with every test skipped.
    assert.doesNotMatch(result.stderr, /^  .*(b|skipped)\.test\.js$/m)
    // The marker left for the file is a shard a build refuses.
    const marker = shardsIn(dir).find((path) => path.includes('foreign.test.js'))
    assert.ok(marker, `no marker shard in ${shardsIn(dir).join(', ')}`)
    assert.throws(() => recordsIn(marker), /no end record/)
  } finally {
    rmSync(foreign, { force: true })
    rmSync(skipped, { force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a second recording at the same CBD_SHARD is not taken for a missing one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-again-'))
  try {
    run(dir, join(dir, 'run.ndjson'))
    // The second recording goes beside the first, whose files stay old.
    const past = new Date(Date.now() - 60_000)
    for (const shard of shardsIn(dir)) utimesSync(shard, past, past)
    const env: NodeJS.ProcessEnv = { ...process.env, CBD_SHARD: join(dir, 'run.ndjson'), CBD_COMMIT: 'jest-e2e' }
    delete env.CBD_SELECTION
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    const again = spawnSync(process.execPath, [jest, '--config', config, '--runInBand', 'b.test'], {
      cwd: packageRoot,
      env,
      encoding: 'utf8',
    })
    assert.equal(again.status, 0, again.stderr)
    assert.doesNotMatch(again.stderr, /not recorded/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--reporters on the command line is refused, since it would remove the checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-reporters-'))
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, CBD_SHARD: join(dir, 'run.ndjson'), CBD_COMMIT: 'jest-e2e' }
    delete env.CBD_SELECTION
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    for (const flag of [['--reporters=default'], ['--reporters', 'default']]) {
      const result = spawnSync(
        process.execPath,
        [jest, '--config', config, '--runInBand', 'b.test', ...flag],
        { cwd: packageRoot, env, encoding: 'utf8' },
      )
      assert.notEqual(result.status, 0, result.stderr)
      assert.match(result.stderr, /--reporters/)
      assert.match(result.stderr, /in the Jest config/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
