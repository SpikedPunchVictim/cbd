/**
 * `--bail` stops after a failing suite and never starts the others, which then
 * have no shard at all. A map of such a run would not know their tests.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { parseShard } from '@spikedpunch/cbd/adapter'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const jest = join(packageRoot, 'node_modules', 'jest', 'bin', 'jest.js')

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

/** Runs one spec recording, and returns whether its shard was completed. */
function completes(spec: string, args: string[]): boolean {
  const dir = mkdtempSync(join(packageRoot, 'cbd-jest-bail-'))
  try {
    writeFileSync(join(dir, 'a.test.js'), spec)
    writeFileSync(
      join(dir, 'jest.config.cjs'),
      `module.exports = { rootDir: __dirname, testEnvironment: ${JSON.stringify(
        join(packageRoot, 'dist', 'cjs', 'environment.cjs'),
      )} }\n`,
    )
    const env: NodeJS.ProcessEnv = { ...process.env, CBD_SHARD: join(dir, 'run.ndjson'), CBD_COMMIT: 'bail' }
    delete env.CBD_SELECTION
    delete env.CBD_SOCKET_DIR
    delete env.NODE_OPTIONS
    const result = spawnSync(
      process.execPath,
      [jest, '--config', join(dir, 'jest.config.cjs'), '--runInBand', ...args],
      { cwd: dir, env, encoding: 'utf8' },
    )
    const [shard] = readdirSync(dir).filter((name) => name.endsWith('.ndjson'))
    assert.ok(shard, `no shard:\n${result.stdout}\n${result.stderr}`)
    return complete(join(dir, shard))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const FAILING = `test('fails', () => { throw new Error('x') })\n`
const PASSING = `test('passes', () => {})\n`

test('a failing suite under --bail leaves its shard incomplete', () => {
  assert.equal(completes(FAILING, ['--bail']), false)
})

test('a passing suite under --bail, or a failing one without it, completes', () => {
  assert.equal(completes(PASSING, ['--bail']), true)
  assert.equal(completes(FAILING, []), true)
})
