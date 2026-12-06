/**
 * A runner that a test starts must not inherit this run's selection (it would run
 * nothing and pass) or its shard. The adapter itself still needs both, in every
 * file a reused worker runs.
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

const spec = (title: string): string => `import { test } from 'vitest'
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
const SEEN = 'process.stdout.write(String(process.env.CBD_SHARD) + " " + String(process.env.CBD_SELECTION))'
test('${title}', () => {
  const seen = spawnSync(process.execPath, ['-e', SEEN], { encoding: 'utf8' }).stdout
  appendFileSync('seen.log', seen + '\\n')
})
test('${title} unselected', () => { appendFileSync('seen.log', 'ran unselected\\n') })
`

for (const pool of ['forks', 'threads']) {
  test(`a child sees neither variable, and a reused ${pool} worker stays narrowed`, () => {
    const dir = mkdtempSync(join(packageRoot, 'cbd-vitest-child-'))
    try {
      writeFileSync(join(dir, 'a.spec.mjs'), spec('a'))
      writeFileSync(join(dir, 'b.spec.mjs'), spec('b'))
      writeFileSync(
        join(dir, 'vitest.config.mjs'),
        `export default { test: { include: ['*.spec.mjs'], pool: '${pool}', isolate: false, ` +
          `fileParallelism: false, setupFiles: [${JSON.stringify(setup)}] } }\n`,
      )
      writeFileSync(join(dir, 'selection.json'), JSON.stringify({ titles: ['a', 'b'] }))
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CBD_SHARD: join(dir, 'run.ndjson'),
        CBD_COMMIT: 'child',
        CBD_SELECTION: join(dir, 'selection.json'),
      }
      delete env.CBD_SOCKET_DIR
      delete env.NODE_OPTIONS
      const run = spawnSync(process.execPath, [vitest, 'run', '--config', 'vitest.config.mjs'], {
        cwd: dir,
        env,
        encoding: 'utf8',
      })
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
      assert.deepEqual(readFileSync(join(dir, 'seen.log'), 'utf8').trim().split('\n'), [
        'undefined undefined',
        'undefined undefined',
      ])
      const shards = readdirSync(dir).filter((name) => name.endsWith('.ndjson'))
      const titles = shards.flatMap((name) =>
        parseShard(readFileSync(join(dir, name), 'utf8'), name).flatMap((entry) =>
          entry.type === 'test' ? [entry.title] : [],
        ),
      )
      assert.deepEqual(titles.sort(), ['a', 'b'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }).timeout(60_000)
}
