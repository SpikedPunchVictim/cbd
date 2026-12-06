/**
 * A runner that a test starts must not inherit this run's selection (it would run
 * nothing and pass) or its shard. mocha's parallel workers still need the selection.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const autoEntry = join(packageRoot, 'dist', 'src', 'auto.js')

const spec = (title: string): string => `const { spawnSync } = require('node:child_process')
const { appendFileSync } = require('node:fs')
const { join } = require('node:path')
const SEEN = 'process.stdout.write(String(process.env.CBD_SHARD) + " " + String(process.env.CBD_SELECTION))'
const log = (line) => appendFileSync(join(__dirname, 'seen.log'), line + '\\n')
it('${title}', () => log(spawnSync(process.execPath, ['-e', SEEN], { encoding: 'utf8' }).stdout))
it('${title} unselected', () => log('ran unselected'))
`

for (const parallel of [false, true]) {
  test(`a child sees neither variable${parallel ? ' under --parallel' : ''}`, () => {
    const dir = mkdtempSync(join(packageRoot, 'cbd-mocha-child-'))
    try {
      writeFileSync(join(dir, 'a.spec.cjs'), spec('a'))
      writeFileSync(join(dir, 'b.spec.cjs'), spec('b'))
      writeFileSync(join(dir, 'selection.json'), JSON.stringify({ titles: ['a', 'b'] }))
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CBD_SELECTION: join(dir, 'selection.json'),
        CBD_COMMIT: 'child',
        CBD_MOCHA_ROOT: packageRoot,
        NODE_OPTIONS: `--import ${pathToFileURL(autoEntry).href}`,
      }
      delete env.CBD_SOCKET_DIR
      delete env.CBD_MOCHA_SELECTION_GUARD
      delete env.CBD_SHARD
      // Parallel workers cannot record, so the shard is only the serial run's.
      if (!parallel) env.CBD_SHARD = join(dir, 'run.ndjson')
      const mocha = createRequire(join(packageRoot, 'package.json')).resolve('mocha/bin/mocha.js')
      const run = spawnSync(
        process.execPath,
        [mocha, '--exit', join(dir, '*.spec.cjs'), ...(parallel ? ['--parallel', '--jobs', '2'] : [])],
        { cwd: packageRoot, env, encoding: 'utf8' },
      )
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
      assert.deepEqual(readFileSync(join(dir, 'seen.log'), 'utf8').trim().split('\n'), [
        'undefined undefined',
        'undefined undefined',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }).timeout(60_000)
}
