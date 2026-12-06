/**
 * A failing hook cuts tests off before they report anything. The shard has to name
 * them as failed, or no later change would select them.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { parseShard } from '@spikedpunch/cbd/adapter'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const vitest = join(packageRoot, 'node_modules', 'vitest', 'vitest.mjs')
const setup = join(packageRoot, 'dist', 'src', 'setup.js')

/** `parseShard` refuses a shard with no end record. */
function complete(path: string): boolean {
  try {
    parseShard(readFileSync(path, 'utf8'), path)
    return true
  } catch (error) {
    assert.match(String(error), /no end record/)
    return false
  }
}

const SPEC = `import { describe, test, beforeAll } from 'vitest'
describe('all', () => {
  beforeAll(() => { throw new Error('db down') })
  test('first', () => {})
  describe('deeper', () => { test('second', () => {}) })
  test.skip('static skip', () => {})
})
describe.skip('off', () => { test('never', () => {}) })
test.todo('later')
test('ok', () => {})
`
const TOP = `import { test, beforeAll } from 'vitest'
beforeAll(() => { throw new Error('db down') })
test('under a file hook', () => {})
`

let declared: string[] = []
let idle: string[] = []

/** Runs the two specs recording, and returns every test record as `title status`. */
function record(selection?: string[]): string[] {
  const dir = mkdtempSync(join(packageRoot, 'cbd-vitest-hook-'))
  try {
    writeFileSync(join(dir, 'a.spec.mjs'), SPEC)
    writeFileSync(join(dir, 'b.spec.mjs'), TOP)
    writeFileSync(
      join(dir, 'vitest.config.mjs'),
      `export default { test: { include: ['*.spec.mjs'], setupFiles: [${JSON.stringify(setup)}] } }\n`,
    )
    const env: NodeJS.ProcessEnv = { ...process.env, CBD_SHARD: join(dir, 'run.ndjson'), CBD_COMMIT: 'hook' }
    delete env.CBD_SELECTION
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    if (selection !== undefined) {
      const path = join(dir, 'selection.json')
      writeFileSync(path, JSON.stringify({ titles: selection }))
      env.CBD_SELECTION = path
    }
    const run = spawnSync(process.execPath, [vitest, 'run', '--config', 'vitest.config.mjs'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    })
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`)
    const records = readdirSync(dir)
      .filter((name) => name.endsWith('.ndjson'))
      .flatMap((name) => parseShard(readFileSync(join(dir, name), 'utf8'), name))
    declared = records.flatMap((entry) => (entry.type === 'declared' ? entry.titles : []))
    idle = records.flatMap((entry) => (entry.type === 'declared' ? (entry.idle ?? []) : []))
    return records
      .flatMap((entry) => (entry.type === 'test' ? [`${entry.title}: ${entry.status}`] : []))
      .sort()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('tests cut off by a failing beforeAll are recorded as failed, static skips are not', () => {
  assert.deepEqual(record(), [
    'all > deeper > second: failed',
    'all > first: failed',
    'ok: passed',
    'under a file hook: failed',
  ])
})

test('the shard names every declared test, skipped and filtered ones included', () => {
  record(['ok'])
  assert.deepEqual(declared.sort(), [
    'all > deeper > second',
    'all > first',
    'all > static skip',
    'later',
    'off > never',
    'ok',
    'under a file hook',
  ])
})

test('a test the selection filtered out is not reported as cut off', () => {
  assert.deepEqual(record(['all > first', 'ok']), ['all > first: failed', 'ok: passed'])
})

// Bail also stops files that never started, which then have no shard at all. The
// failing file's shard is left without its end record, so a build refuses the run.
test('a failing file under --bail leaves its shard incomplete', () => {
  const ends = (spec: string, args: string[]): boolean => {
    const dir = mkdtempSync(join(packageRoot, 'cbd-vitest-bail-'))
    try {
      writeFileSync(join(dir, 'a.spec.mjs'), spec)
      writeFileSync(
        join(dir, 'vitest.config.mjs'),
        `export default { test: { include: ['*.spec.mjs'], setupFiles: [${JSON.stringify(setup)}] } }\n`,
      )
      const env: NodeJS.ProcessEnv = { ...process.env, CBD_SHARD: join(dir, 'run.ndjson'), CBD_COMMIT: 'bail' }
      delete env.CBD_SELECTION
      delete env.CBD_SOCKET_DIR
      delete env.NODE_OPTIONS
      spawnSync(process.execPath, [vitest, 'run', '--config', 'vitest.config.mjs', ...args], {
        cwd: dir,
        env,
        encoding: 'utf8',
      })
      const [shard] = readdirSync(dir).filter((name) => name.endsWith('.ndjson'))
      assert.ok(shard)
      return complete(join(dir, shard))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const failing = `import { test } from 'vitest'\ntest('fails', () => { throw new Error('x') })\n`
  assert.equal(ends(failing, ['--bail=1']), false)
  assert.equal(ends(failing, []), true)
  assert.equal(ends(`import { test } from 'vitest'\ntest('passes', () => {})\n`, ['--bail=1']), true)
})

test('the shard says which tests Vitest ruled out, not those the selection left out', () => {
  record(['ok'])
  assert.deepEqual(idle.sort(), ['all > static skip', 'later', 'off > never'])
})
