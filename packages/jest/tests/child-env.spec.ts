/**
 * A runner that a test starts must not inherit this run's selection (it would run
 * nothing and pass) or its shard. The environment still needs both for the next file.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { writeSelection } from '@spikedpunch/cbd'
import { parseShard } from '@spikedpunch/cbd/adapter'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const jest = join(packageRoot, 'node_modules', 'jest', 'bin', 'jest.js')
const dist = join(packageRoot, 'dist')

// Both ways to pass an environment on: the default, and the test's own copy of it.
const spec = (title: string): string => `const { spawnSync } = require('node:child_process')
const { appendFileSync } = require('node:fs')
const { join } = require('node:path')
const SEEN = 'process.stdout.write(String(process.env.CBD_SHARD) + " " + String(process.env.CBD_SELECTION))'
const log = (line) => appendFileSync(join(__dirname, 'seen.log'), line + '\\n')
const seen = (options) => spawnSync(process.execPath, ['-e', SEEN], { encoding: 'utf8', ...options }).stdout
it('${title}', () => { log(seen({})); log(seen({ env: process.env })) })
it('${title} unselected', () => log('ran unselected'))
`

for (const mode of [['--runInBand'], ['--maxWorkers=2']]) {
  // `b` is named whole, which a later file of one process has to see too.
  test(`a child sees neither variable, and every file stays narrowed (${mode[0]!})`, () => {
    const dir = mkdtempSync(join(packageRoot, 'cbd-jest-child-'))
    try {
      for (const name of ['a', 'b', 'c']) writeFileSync(join(dir, `${name}.test.js`), spec(name))
      writeFileSync(
        join(dir, 'jest.config.cjs'),
        `const { withCbd } = require(${JSON.stringify(join(dist, 'cjs', 'config.cjs'))})\n` +
          `module.exports = withCbd({ rootDir: __dirname, testEnvironment: ` +
          `${JSON.stringify(join(dist, 'cjs', 'environment.cjs'))} })\n`,
      )
      writeSelection(
        join(dir, 'selection.json'),
        ['a', 'c'].map((title) => ({ id: title, file: null, title })),
        [join(dir, 'b.test.js')],
      )
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CBD_SHARD: join(dir, 'run.ndjson'),
        CBD_COMMIT: 'child',
        CBD_SELECTION: join(dir, 'selection.json'),
      }
      delete env.CBD_SOCKET_DIR
      delete env.NODE_OPTIONS
      const run = spawnSync(process.execPath, [jest, '--config', join(dir, 'jest.config.cjs'), ...mode], {
        cwd: dir,
        env,
        encoding: 'utf8',
      })
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
      const lines = readFileSync(join(dir, 'seen.log'), 'utf8').trim().split('\n')
      assert.deepEqual(lines.sort(), ['ran unselected', ...Array<string>(6).fill('undefined undefined')].sort())
      const titles = readdirSync(dir)
        .filter((name) => name.endsWith('.ndjson'))
        .flatMap((name) => parseShard(readFileSync(join(dir, name), 'utf8'), name))
        .flatMap((entry) => (entry.type === 'test' ? [entry.title] : []))
      assert.deepEqual(titles.sort(), ['a', 'b', 'b unselected', 'c'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }).timeout(90_000)
}
