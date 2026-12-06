/**
 * Vitest runs no hook for a file whose tests are all skipped, so the setup file
 * cannot end its shard, and a build refuses the run. The reporter can see that the
 * file was skipped and ends it.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { parseShard, realpath } from '@spikedpunch/cbd/adapter'
import { shardPathFor } from '../src/identity.js'
import CbdReporter from '../src/reporter.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const vitest = join(packageRoot, 'node_modules', 'vitest', 'vitest.mjs')
const setup = join(packageRoot, 'dist', 'src', 'setup.js')
const reporter = join(packageRoot, 'dist', 'src', 'reporter.js')

const FILES = {
  'off.spec.mjs': `import { describe, test } from 'vitest'
describe.skip('off', () => { test('never', () => {}) })
test.todo('later')
test.skip('static', () => {})
`,
  'on.spec.mjs': `import { test } from 'vitest'\ntest('ok', () => {})\n`,
  'other.spec.mjs': `import { test } from 'vitest'\ntest('zeta', () => {})\n`,
  'only.spec.mjs': `import { test } from 'vitest'\ntest.skip('pinned', () => {})\ntest.only('chosen', () => {})\n`,
  'broken.spec.mjs': `import { test } from 'vitest'\ntest.skip('s', () => {})\nthrow new Error('no load')\n`,
}

interface Shard {
  complete: boolean
  titles: string[]
  idle: string[]
  file: string | undefined
}

/** Records the named files and returns each one's shard. */
function record(
  names: Array<keyof typeof FILES>,
  reporters: string[],
  args: string[] = [],
  selection?: string[],
): { shards: Map<string, Shard>; dir: string; status: number | null } {
  const dir = realpath(mkdtempSync(join(packageRoot, 'cbd-vitest-skip-')))
  try {
    for (const name of names) writeFileSync(join(dir, name), FILES[name])
    writeFileSync(
      join(dir, 'vitest.config.mjs'),
      `export default { test: { include: ['*.spec.mjs'], setupFiles: [${JSON.stringify(setup)}], ` +
        `reporters: ${JSON.stringify(['default', ...reporters])} } }\n`,
    )
    const env: NodeJS.ProcessEnv = { ...process.env, CBD_SHARD: join(dir, 'run.ndjson'), CBD_COMMIT: 'skip' }
    delete env.CBD_SELECTION
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    if (selection !== undefined) {
      env.CBD_SELECTION = join(dir, 'selection.json')
      writeFileSync(env.CBD_SELECTION, JSON.stringify({ titles: selection }))
    }
    const run = spawnSync(process.execPath, [vitest, 'run', '--config', 'vitest.config.mjs', ...args], {
      cwd: dir,
      env,
      encoding: 'utf8',
    })
    const written = readdirSync(dir).filter((name) => name.endsWith('.ndjson'))
    const shards = new Map<string, Shard>()
    for (const name of names) {
      const shard = written.find((entry) => entry.startsWith(`run.${name}.`))
      assert.ok(shard, `no shard for ${name}\n${run.stdout}\n${run.stderr}`)
      const text = readFileSync(join(dir, shard), 'utf8')
      let records: ReturnType<typeof parseShard> = []
      let complete = true
      try {
        records = parseShard(text, shard)
      } catch (error) {
        assert.match(String(error), /no end record/)
        complete = false
      }
      const declared = records.find((entry) => entry.type === 'declared')
      shards.set(name, {
        complete,
        titles: [...(declared?.titles ?? [])].sort(),
        idle: [...(declared?.idle ?? [])].sort(),
        file: declared?.file,
      })
    }
    return { shards, dir, status: run.status }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the reporter ends the shard of a wholly skipped file, naming its tests', () => {
  const { shards, dir, status } = record(['off.spec.mjs', 'on.spec.mjs'], [reporter])
  assert.equal(status, 0)
  assert.deepEqual(shards.get('off.spec.mjs'), {
    complete: true,
    titles: ['later', 'off > never', 'static'],
    idle: ['later', 'off > never', 'static'],
    file: join(dir, 'off.spec.mjs'),
  })
  assert.equal(shards.get('on.spec.mjs')!.complete, true)
}).timeout(60_000)

// A filter is not the file's own doing: its tests exist and would otherwise run.
test('a file the name filter empties is left unended', () => {
  const { shards } = record(['on.spec.mjs', 'other.spec.mjs'], [reporter], ['-t', 'ok'])
  assert.equal(shards.get('other.spec.mjs')!.complete, false)
}).timeout(60_000)

// Nothing runs here either, but a filter or `.only` is why the selected test did not.
test('a selected test hidden by a filter or by .only still fails the run', () => {
  const off = ['off.spec.mjs', 'on.spec.mjs'] as const
  assert.equal(record([...off], [reporter], ['-t', 'zzz'], ['off > never']).status, 1)
  assert.equal(record(['only.spec.mjs'], [reporter], [], ['pinned']).status, 1)
}).timeout(60_000)

test('without the reporter the shard stays incomplete, so a build refuses it', () => {
  const { shards } = record(['off.spec.mjs', 'on.spec.mjs'], [])
  assert.equal(shards.get('off.spec.mjs')!.complete, false)
}).timeout(60_000)

test('a file that failed to load keeps its incomplete shard', () => {
  const { shards, status } = record(['broken.spec.mjs'], [reporter])
  assert.equal(status, 1)
  assert.equal(shards.get('broken.spec.mjs')!.complete, false)
}).timeout(60_000)

// Selecting a test that is now skipped is how `cbd update` moves past the commit
// that skipped it. Failing that run would leave the map stuck there.
test('a selection of tests that are skipped in the source passes, a stale one fails', () => {
  const skipped = record(['off.spec.mjs', 'on.spec.mjs'], [reporter], [], ['off > never'])
  assert.equal(skipped.status, 0)
  assert.equal(skipped.shards.get('off.spec.mjs')!.complete, true)
  assert.equal(record(['off.spec.mjs', 'on.spec.mjs'], [reporter], [], ['gone']).status, 1)
}).timeout(60_000)

// A cancelled run (`--bail`, an abort) marks the tests it did not reach as skipped.
// Ending their shard would drop them from the map without a word.
test('tests skipped by a cancelled run do not end a shard', () => {
  const dir = mkdtempSync(join(packageRoot, 'cbd-vitest-cancel-'))
  const before = { shard: process.env.CBD_SHARD, commit: process.env.CBD_COMMIT }
  try {
    process.env.CBD_SHARD = join(dir, 'run.ndjson')
    process.env.CBD_COMMIT = 'skip'
    const file = join(dir, 'a.spec.mjs')
    writeFileSync(file, '')
    const shard = shardPathFor(process.env.CBD_SHARD, file)
    const header = `${JSON.stringify({ type: 'shard', version: 2, commit: 'skip', pid: 1, startedAt: 'T0' })}\n`
    const ended = (reason: string, state: string, note?: string, errors: unknown[] = []): boolean => {
      writeFileSync(shard, header)
      const one = { fullName: 'a', result: () => ({ state: 'skipped', note }) }
      new CbdReporter().onTestRunEnd(
        [{ moduleId: file, state: () => state, errors: () => errors, children: { allTests: () => [one] } }],
        [],
        reason,
      )
      return readFileSync(shard, 'utf8') !== header
    }
    assert.equal(ended('passed', 'skipped'), true, 'the control: a plain skipped file is ended')
    assert.equal(ended('interrupted', 'skipped'), false)
    assert.equal(ended('failed', 'skipped', 'The test run was aborted'), false)
    assert.equal(ended('failed', 'failed'), false)
    assert.equal(ended('failed', 'skipped', undefined, [new Error('x')]), false)
  } finally {
    if (before.shard === undefined) delete process.env.CBD_SHARD
    else process.env.CBD_SHARD = before.shard
    if (before.commit === undefined) delete process.env.CBD_COMMIT
    else process.env.CBD_COMMIT = before.commit
    rmSync(dir, { recursive: true, force: true })
  }
})
