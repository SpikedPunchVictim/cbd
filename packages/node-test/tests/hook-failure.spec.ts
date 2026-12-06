/**
 * A failing hook cuts tests off before any hook of ours sees them. The reporter has
 * to name them as failed, or no later change would select them.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'
import { buildMap } from '@spikedpunch/cbd'
import { parseShard, realpath } from '@spikedpunch/cbd/adapter'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const register = pathToFileURL(join(packageRoot, 'dist', 'src', 'register.js')).href
const reporter = pathToFileURL(join(packageRoot, 'dist', 'src', 'reporter.js')).href

const SPEC = `import { describe, test, before, beforeEach } from 'node:test'
describe('all', () => {
  before(() => { throw new Error('db down') })
  test('first', () => {})
  describe('deeper', () => { test('second', () => {}) })
  test('static skip', { skip: true }, () => {})
})
describe('each', () => {
  beforeEach(() => { throw new Error('db down') })
  test('third', () => {})
})
test('ok', () => {})
`

function record(withReporter: boolean, spec = SPEC): { records: string[]; owed: string[]; stderr: string } {
  const dir = realpath(mkdtempSync(join(tmpdir(), 'cbd-node-test-hook-')))
  try {
    writeFileSync(join(dir, 'a.test.mjs'), spec)
    const env: NodeJS.ProcessEnv = { ...process.env, CBD_SHARD: join(dir, 'run.ndjson'), CBD_COMMIT: 'hook' }
    delete env.CBD_SELECTION
    delete env.CBD_SOCKET_DIR
    delete env.CBD_NODE_TEST_REPORTER
    delete env.NODE_OPTIONS
    delete env.NODE_TEST_CONTEXT
    const flags = withReporter
      ? [
          '--test-reporter=spec', '--test-reporter-destination=stdout',
          `--test-reporter=${reporter}`, '--test-reporter-destination=stderr',
        ]
      : []
    const run = spawnSync(process.execPath, ['--import', register, '--test', ...flags, 'a.test.mjs'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    })
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`)
    const shards = readdirSync(dir)
      .filter((name) => name.endsWith('.ndjson'))
      .map((name) => ({ name, records: parseShard(readFileSync(join(dir, name), 'utf8'), name) }))
    const owed = withReporter
      ? (buildMap(shards, { commit: 'hook' }).nonGreen ?? []).map((entry) => entry.title)
      : []
    const records = shards
      .flatMap((shard) => shard.records)
      .flatMap((entry) =>
        entry.type === 'test' ? [`${entry.title}: ${entry.status} ${String(entry.file === join(dir, 'a.test.mjs'))}`] : [],
      )
    return { records: [...new Set(records)].sort(), owed, stderr: `${run.stdout}${run.stderr}` }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('tests cut off by a failing before hook are recorded as failed', () => {
  const { records, owed } = record(true)
  assert.deepEqual(owed.sort(), ['all > deeper > second', 'all > first', 'each > third'])
  assert.deepEqual(records, [
    'all > deeper > second: failed true',
    'all > first: failed true',
    'each > third: failed true',
    'ok: passed true',
  ])
})

test('a recording without the reporter records nothing and says why', () => {
  const { records, stderr } = record(false)
  assert.deepEqual(records, [])
  assert.match(stderr, /recording needs the CBD reporter/)
})

// The tests before the throw ran and passed; the ones after it were never declared.
test('a spec that throws partway through loading leaves the recording incomplete', () => {
  const spec = `import test from 'node:test'
test('old', () => {})
await new Promise((resolve) => setTimeout(resolve, 20))
throw new Error('mid-load')
test('new', () => {})
`
  assert.throws(() => record(true, spec), /no end record/)
})
