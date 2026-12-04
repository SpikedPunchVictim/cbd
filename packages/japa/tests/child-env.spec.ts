/**
 * A runner that a test starts must not inherit this run's selection (it would run
 * nothing and pass) or its shard.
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
const register = pathToFileURL(join(packageRoot, 'dist', 'src', 'register.js')).href

const RUNNER = `import { configure, processCLIArgs, run } from '@japa/runner'
import { cbd } from '${plugin}'
processCLIArgs([])
configure({ files: ['*.spec.mjs'], plugins: [cbd({})] })
await run()
`
const SPEC = `import { test } from '@japa/runner'
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
const SEEN = 'process.stdout.write(String(process.env.CBD_SHARD) + " " + String(process.env.CBD_SELECTION))'
test('chosen', () => {
  appendFileSync('seen.log', spawnSync(process.execPath, ['-e', SEEN], { encoding: 'utf8' }).stdout + '\\n')
})
test('other', () => { appendFileSync('seen.log', 'ran other\\n') })
`

for (const preload of [false, true]) {
  test(`a child sees neither variable (${preload ? 'preload' : 'plugin'})`, () => {
    const dir = mkdtempSync(join(packageRoot, 'cbd-japa-child-'))
    try {
      writeFileSync(join(dir, 'run.mjs'), RUNNER)
      writeFileSync(join(dir, 'a.spec.mjs'), SPEC)
      writeFileSync(join(dir, 'selection.json'), JSON.stringify({ titles: ['chosen'] }))
      const shard = join(dir, 'run.ndjson')
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CBD_SHARD: shard,
        CBD_COMMIT: 'child',
        CBD_SELECTION: join(dir, 'selection.json'),
      }
      delete env.CBD_SOCKET_DIR
      delete env.NODE_OPTIONS
      if (preload) env.NODE_OPTIONS = `--import ${register}`
      const run = spawnSync(process.execPath, ['run.mjs'], { cwd: dir, env, encoding: 'utf8' })
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
      assert.equal(readFileSync(join(dir, 'seen.log'), 'utf8'), 'undefined undefined\n')
      assert.deepEqual(
        parseShard(readFileSync(shard, 'utf8'), shard).flatMap((entry) =>
          entry.type === 'test' ? [entry.title] : [],
        ),
        ['chosen'],
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }).timeout(60_000)
}
