/**
 * A failing hook cuts tests off before they report anything. The shard has to name
 * them as failed, or no later change would select them.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'
import { parseShard } from '@spikedpunch/cbd/adapter'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const plugin = pathToFileURL(join(packageRoot, 'dist', 'src', 'index.js')).href

const SPEC = `import { test } from '@japa/runner'
test.group('all', (group) => {
  group.setup(() => { throw new Error('db down') })
  test('first', () => {})
  test('static skip', () => {}).skip()
  test('later')
})
test.group('each', (group) => {
  group.each.setup(() => { throw new Error('db down') })
  test('under each', () => {})
})
test('ok', () => {})
`

let declared: string[] = []
let skippedTitles: string[] = []

/** Runs the spec recording, and returns every test record as `title status`. */
function record(failSuite: boolean, spec = SPEC, args: string[] = []): string[] {
  const dir = mkdtempSync(join(packageRoot, 'cbd-japa-hook-'))
  try {
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n')
    writeFileSync(join(dir, 'a.spec.js'), spec)
    writeFileSync(
      join(dir, 'run.js'),
      `import { configure, processCLIArgs, run } from '@japa/runner'
import { cbd } from ${JSON.stringify(plugin)}
processCLIArgs(process.argv.slice(2))
configure({
  suites: [{ name: 'unit', files: ['a.spec.js'], configure: (suite) => {
    if (${String(failSuite)}) suite.setup(() => { throw new Error('db down') })
  } }],
  plugins: [cbd()],
})
run()
`,
    )
    const shard = join(dir, 'run.ndjson')
    const env: NodeJS.ProcessEnv = { ...process.env, CBD_SHARD: shard, CBD_COMMIT: 'hook' }
    delete env.CBD_SELECTION
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    const result = spawnSync(process.execPath, ['run.js', ...args], { cwd: dir, env, encoding: 'utf8' })
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
    const records = parseShard(readFileSync(shard, 'utf8'), shard)
    declared = records.flatMap((entry) => (entry.type === 'declared' ? entry.titles : []))
    skippedTitles = records.flatMap((entry) => (entry.type === 'declared' ? (entry.skipped ?? []) : []))
    return records
      .flatMap((entry) => (entry.type === 'test' ? [`${entry.title}: ${entry.status}`] : []))
      .sort()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('tests cut off by a failing group setup are recorded as failed', () => {
  assert.deepEqual(record(false), ['first: failed', 'ok: passed', 'under each: failed'])
})

test('the shard names every declared test, skipped and cut off ones included', () => {
  record(false)
  assert.deepEqual(declared.sort(), ['first', 'later', 'ok', 'static skip', 'under each'])
  // A todo has no body, so it is listed with the skipped: it will never report.
  assert.deepEqual(skippedTitles.sort(), ['later', 'static skip'])
})

test('tests cut off by a failing suite setup are recorded as failed', () => {
  assert.deepEqual(record(true), ['first: failed', 'ok: failed', 'under each: failed'])
})

test('tests --bail never ran are recorded as failed, not as skipped', () => {
  const spec = `import { test } from '@japa/runner'
test.group('g1', () => {
  test('passes', () => {})
  test('fails', () => { throw new Error('x') })
  test('after in group', () => {})
})
test.group('g2', () => { test('next group', () => {}) })
test('top level', () => {})
`
  assert.deepEqual(record(false, spec, ['--bail']), [
    'after in group: failed',
    'fails: failed',
    'next group: failed',
    'passes: passed',
    'top level: failed',
  ])
})
