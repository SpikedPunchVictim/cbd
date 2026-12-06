/**
 * The preload runs in every node process that inherits `NODE_OPTIONS`.
 *
 * That is how the adapter reaches a run nobody edited, and it is also how a test's
 * child process reaches it. Only the runner may write the run's one shard: a child
 * that reset it would erase every test recorded before it started.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url))
// Compiled, this spec lives in `dist/tests`, so `../src` is `dist/src`.
const AUTO = new URL('../src/auto.js', import.meta.url).href

/**
 * A runner-shaped process: it runs mocha, then starts a child and reports its own pid.
 *
 * The child inherits everything the runner has left in its environment — which is
 * the question: whether the preload cleared `CBD_SHARD` once this process took the
 * shard, before a test could spawn a child.
 */
const DRIVER = `import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
const Mocha = createRequire(process.argv[2])('mocha')
new Mocha().run(() => {})
const child = spawnSync(process.execPath, ['-e', '0'], { stdio: 'inherit' })
if (child.status !== 0) process.exit(1)
process.stdout.write(String(process.pid))
process.exit(0)
`

test('a child process spawned by the runner does not touch the shard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-mocha-preload-'))
  const shard = join(dir, 'run.ndjson')
  const driver = join(dir, 'driver.mjs')
  writeFileSync(shard, '')
  writeFileSync(driver, DRIVER)
  try {
    const runner = spawnSync(process.execPath, [driver, join(PACKAGE_ROOT, 'package.json')], {
      cwd: PACKAGE_ROOT,
      env: {
        ...process.env,
        CBD_SHARD: shard,
        CBD_COMMIT: 'c0ffee',
        NODE_OPTIONS: `--import ${AUTO}`,
      },
      encoding: 'utf8',
    })
    assert.equal(runner.status, 0, runner.stderr)

    const [header] = readFileSync(shard, 'utf8').trim().split('\n')
    assert.ok(header !== undefined)
    // The runner's own preload wrote this header. A second process resetting the
    // file would have replaced it with its own pid, which is the loss this test
    // exists for: every record the runner had written would be gone.
    assert.equal((JSON.parse(header) as { pid: number }).pid, Number(runner.stdout))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * `NODE_OPTIONS` also reaches a launcher (`npx mocha`, `npm test`): a process that
 * starts the runner but never runs mocha itself. It must leave the shard, and the
 * variable that names it, to the process that does.
 */
test('a launcher that never runs mocha leaves the shard and the variable alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-mocha-preload-'))
  const shard = join(dir, 'run.ndjson')
  try {
    const launcher = spawnSync(process.execPath, ['-p', 'process.env.CBD_SHARD'], {
      cwd: PACKAGE_ROOT,
      env: { ...process.env, CBD_SHARD: shard, NODE_OPTIONS: `--import ${AUTO}` },
      encoding: 'utf8',
    })
    assert.equal(launcher.status, 0, launcher.stderr)
    assert.equal(launcher.stdout.trim(), shard)
    assert.equal(existsSync(shard), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * A preload that refuses the core module graph.
 *
 * Registered ahead of the adapter in `NODE_OPTIONS`, so a static import of the
 * core anywhere in `auto.ts` fails the process. That is the invariant: an inert
 * child (no shard, no selection) must cost a bare node, not the whole adapter.
 */
const GUARD = `import { registerHooks } from 'node:module'
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@spikedpunch/cbd/adapter') {
      throw new Error('the inert preload loaded the core')
    }
    return nextResolve(specifier, context)
  },
})
`

test('an inert process loads neither the core nor the mocha adapter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-mocha-inert-'))
  const guard = join(dir, 'guard.mjs')
  writeFileSync(guard, GUARD)
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.CBD_SHARD
  delete env.CBD_SELECTION
  env.NODE_OPTIONS = `--import ${pathToFileURL(guard).href} --import ${AUTO}`
  try {
    const inert = spawnSync(process.execPath, ['-e', '0'], { env, encoding: 'utf8' })
    assert.equal(inert.status, 0, inert.stderr)

    // The control proves the guard works: the same preload in a recorded process
    // does reach the core, so a silent guard could not pass this pair.
    const recorded = spawnSync(process.execPath, ['-e', '0'], {
      env: { ...env, CBD_SHARD: join(dir, 'run.ndjson'), CBD_COMMIT: 'c0ffee' },
      encoding: 'utf8',
    })
    assert.notEqual(recorded.status, 0)
    assert.match(`${recorded.stderr}${recorded.stdout}`, /inert preload loaded the core/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function writeSelectionFile(dir: string, titles: string[]): string {
  const path = join(dir, 'selection.json')
  writeFileSync(path, JSON.stringify({ titles }))
  return path
}

/** Runs `script` as a recording runner; answers the result and each shard's text. */
function recordDriver(script: string, options: { selection?: string[]; record?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-mocha-second-'))
  const driver = join(dir, 'driver.mjs')
  writeFileSync(driver, `import { createRequire } from 'node:module'
const Mocha = createRequire(process.argv[2])('mocha')
const run = (title, body = () => {}) => {
  const mocha = new Mocha({ reporter: 'dot' })
  mocha.suite.addTest(new Mocha.Test(title, body))
  return new Promise((done) => mocha.run(done))
}
${script}
`)
  try {
    const runner = spawnSync(process.execPath, [driver, join(PACKAGE_ROOT, 'package.json')], {
      cwd: PACKAGE_ROOT,
      env: {
        ...process.env,
        CBD_SHARD: options.record === false ? undefined : join(dir, 'run.ndjson'),
        CBD_SELECTION:
          options.selection === undefined ? undefined : writeSelectionFile(dir, options.selection),
        CBD_COMMIT: 'c0ffee',
        NODE_OPTIONS: `--import ${AUTO}`,
      },
      encoding: 'utf8',
    })
    const shards = readdirSync(dir)
      .filter((name) => name.endsWith('.ndjson'))
      .map((name) => readFileSync(join(dir, name), 'utf8'))
    return { runner, shards }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a second mocha instance after the first fails the recording', () => {
  const { runner, shards } = recordDriver("await run('first')\nawait run('second')")
  assert.notEqual(runner.status, 0, runner.stderr)
  assert.match(runner.stderr, /second Mocha instance/)
  // One shard has no end record, so a build refuses the run.
  assert.ok(shards.some((text) => !text.includes('"type":"end"')), shards.join('---'))
})

test('a mocha that a test runs is that test\'s own business', () => {
  const { runner, shards } = recordDriver("await run('outer', async () => { await run('inner') })")
  assert.equal(runner.status, 0, runner.stderr)
  assert.doesNotMatch(runner.stderr, /second Mocha instance/)
  assert.equal(shards.length, 1)
})

const INNER = "await run('outer', async () => { await run('inner', () => { process.stdout.write('INNER-RAN\\n') }) })"

test('a selection narrows the suite, not the mocha a test of it starts', () => {
  const { runner } = recordDriver(INNER, { selection: ['outer'] })
  assert.equal(runner.status, 0, runner.stderr)
  assert.match(runner.stdout, /INNER-RAN/)
})

test('a selection does not narrow the mocha a test starts when nothing is recorded', () => {
  const { runner } = recordDriver(INNER, { selection: ['outer'], record: false })
  assert.equal(runner.status, 0, runner.stderr)
  assert.match(runner.stdout, /INNER-RAN/)
})
