/**
 * A runner that a test starts must not inherit this run's selection (it would run
 * nothing and pass) or its shard. node:test's parent still has to pass both on to
 * the process of each test file.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'
import { parseShard } from '@spikedpunch/cbd/adapter'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const register = pathToFileURL(join(packageRoot, 'dist', 'src', 'register.js')).href
const reporter = pathToFileURL(join(packageRoot, 'dist', 'src', 'reporter.js')).href

const spec = (title: string): string => `import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
const SEEN = 'process.stdout.write(String(process.env.CBD_SHARD) + " " + String(process.env.CBD_SELECTION))'
const log = (line) => appendFileSync(new URL('seen.log', import.meta.url), line + '\\n')
test('${title}', () => log(spawnSync(process.execPath, ['-e', SEEN], { encoding: 'utf8' }).stdout))
test('${title} unselected', () => log('ran unselected'))
`

test('a child sees neither variable, and every file stays narrowed', () => {
  const dir = mkdtempSync(join(packageRoot, 'cbd-node-test-child-'))
  try {
    writeFileSync(join(dir, 'a.test.mjs'), spec('a'))
    writeFileSync(join(dir, 'b.test.mjs'), spec('b'))
    writeFileSync(join(dir, 'selection.json'), JSON.stringify({ titles: ['a', 'b'] }))
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CBD_SHARD: join(dir, 'run.ndjson'),
      CBD_COMMIT: 'child',
      CBD_SELECTION: join(dir, 'selection.json'),
    }
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    delete env.NODE_TEST_CONTEXT
    const run = spawnSync(
      process.execPath,
      [
        '--import', register, '--test', '--test-concurrency=1',
        '--test-reporter=spec', '--test-reporter-destination=stdout',
        `--test-reporter=${reporter}`, '--test-reporter-destination=stderr',
        'a.test.mjs', 'b.test.mjs',
      ],
      { cwd: dir, env, encoding: 'utf8' },
    )
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
    assert.deepEqual(readFileSync(join(dir, 'seen.log'), 'utf8').trim().split('\n'), [
      'undefined undefined',
      'undefined undefined',
    ])
    const titles = readdirSync(dir)
      .filter((name) => name.endsWith('.ndjson'))
      .flatMap((name) => parseShard(readFileSync(join(dir, name), 'utf8'), name))
      .flatMap((entry) => (entry.type === 'test' ? [entry.title] : []))
    assert.deepEqual(titles.sort(), ['a', 'b'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}).timeout(60_000)

test('process isolation turned off in NODE_OPTIONS is noticed', () => {
  // Some Node releases refuse the flag in NODE_OPTIONS, so there is nothing to notice.
  const probe = spawnSync(process.execPath, ['-e', '0'], {
    env: { ...process.env, NODE_OPTIONS: '--test-isolation="none"' },
    encoding: 'utf8',
  })
  if (probe.status !== 0) return
  const dir = mkdtempSync(join(packageRoot, 'cbd-node-test-child-'))
  try {
    writeFileSync(join(dir, 'a.test.mjs'), spec('a'))
    writeFileSync(join(dir, 'selection.json'), JSON.stringify({ titles: ['a'] }))
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CBD_SELECTION: join(dir, 'selection.json'),
      NODE_OPTIONS: '--test-isolation="none"',
    }
    delete env.CBD_SHARD
    delete env.CBD_SOCKET_DIR
    delete env.NODE_TEST_CONTEXT
    const run = spawnSync(process.execPath, ['--import', register, '--test', 'a.test.mjs'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    })
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
    assert.match(run.stderr, /without process isolation/)
    assert.equal(readFileSync(join(dir, 'seen.log'), 'utf8').split('\n')[0], 'undefined undefined')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}).timeout(60_000)
