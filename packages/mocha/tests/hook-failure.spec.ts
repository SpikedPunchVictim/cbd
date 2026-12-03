/**
 * A failing hook cuts tests off before they report anything. A selection built
 * from that run must still run them.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'
import { parseShard } from '@spikedpunch/cbd/adapter'
import { createCbd, loadConfig, type Cbd } from '@spikedpunch/cbd'
import { realpath } from '@spikedpunch/cbd/adapter'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const auto = pathToFileURL(join(packageRoot, 'dist', 'src', 'auto.js')).href
const mocha = createRequire(import.meta.url).resolve('mocha/bin/mocha.js')

const DB = "export function open() {\n  throw new Error('db down')\n}\nexport function query() {\n  return 42\n}\n"
const ADD = 'export function add(a, b) {\n  return a + b\n}\n'

/** Records `spec` once over a fresh repository, builds, and hands over the project. */
function recorded(
  spec: string,
  args: string[],
  body: (
    cbd: () => Cbd,
    write: (path: string, content: string) => void,
    shard: string,
    /** Commits the working tree, records it again and builds. */
    rerun: () => string,
  ) => void,
): void {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-mocha-hook-')))
  const git = (...argv: string[]): string => execFileSync('git', argv, { cwd: root, encoding: 'utf8' })
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  try {
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'CBD Test')
    git('config', 'commit.gpgsign', 'false')
    write('.gitignore', '.cbd/\n')
    write('package.json', '{"type":"module"}\n')
    write('cbd.config.json', '{"include":["src/**","test/**"],"testFiles":["test/**"]}\n')
    write('src/db.js', DB)
    write('src/add.js', ADD)
    write('test/db.spec.js', "import assert from 'node:assert'\nimport {open, query} from '../src/db.js'\n" + spec)
    write(
      'test/add.spec.js',
      "import assert from 'node:assert'\nimport {add} from '../src/add.js'\nit('adds', () => assert.equal(add(1, 2), 3))\n",
    )
    git('add', '-A')
    git('commit', '-q', '-m', 'base')

    const shard = join(root, '.cbd', 'shards', 'run.ndjson')
    const cbd = (): Cbd => createCbd(loadConfig(root)?.config ?? { root })
    const record = (): string => {
      rmSync(dirname(shard), { recursive: true, force: true })
      mkdirSync(dirname(shard), { recursive: true })
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CBD_SHARD: shard,
        CBD_COMMIT: git('rev-parse', 'HEAD').trim(),
      }
      delete env.CBD_SELECTION
      delete env.CBD_SOCKET_DIR
      delete env.NODE_OPTIONS
      delete env.NODE_TEST_CONTEXT
      const run = spawnSync(process.execPath, ['--import', auto, mocha, ...args, 'test/*.spec.js'], {
        cwd: root,
        env,
        encoding: 'utf8',
      })
      assert.ok(existsSync(shard), `no shard was written:\n${run.stdout}\n${run.stderr}`)
      cbd().build()
      return shard
    }
    record()
    body(cbd, write, shard, () => {
      git('add', '-A')
      git('commit', '-q', '-m', 'next')
      return record()
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

for (const hook of ['before', 'beforeEach']) {
  test(`tests cut off by a failing ${hook} hook still run after a later change`, () => {
    recorded(
      `describe('db', () => {\n  ${hook}(() => open())\n  it('queries', () => assert.equal(query(), 42))\n` +
        "  describe('deeper', () => {\n    it('queries twice', () => assert.equal(query() + query(), 84))\n  })\n})\n",
      [],
      (cbd, write) => {
        write('src/db.js', DB.replace('return 42', 'return 41'))
        const { selection, selected } = cbd().select()
        const titles = selected.map((entry) => entry.title)
        assert.equal(selection.mode, 'subset')
        assert.deepEqual(
          titles.filter((title) => title.startsWith('db ')).sort(),
          ['db deeper queries twice', 'db queries'],
        )
      },
    )
  })
}

test('skipped and filtered-out tests are not reported as cut off', () => {
  recorded(
    "it('kept queries', () => assert.equal(query(), 42))\nit.skip('kept skipped', () => {})\n" +
      "it('left out', () => {})\nit('kept self-skip', function () { this.skip() })\n" +
      "describe.skip('kept off', () => {\n  it('nested', () => {})\n})\n",
    ['--grep', 'kept|adds'],
    (cbd, write) => {
      write('src/add.js', ADD.replace('a + b', 'b + a'))
      const { selection, selected } = cbd().select()
      assert.equal(selection.mode, 'subset')
      assert.equal(selection.owed, undefined)
      assert.deepEqual(selected.map((entry) => entry.title).sort(), ['adds'])
    },
  )
})

test('the shard names every declared test, skipped and filtered-out ones included', () => {
  recorded(
    "it('kept', () => {})\nit.skip('static skip', () => {})\nit('left out', () => {})\n" +
      "describe('group', () => {\n  it('inner', () => {})\n})\n",
    ['--grep', 'kept'],
    (_cbd, _write, shard) => {
      const declared = parseShard(readFileSync(shard, 'utf8'), shard).flatMap((entry) =>
        entry.type === 'declared' && entry.file.endsWith('db.spec.js') ? [entry] : [],
      )
      const titles = declared.flatMap((entry) => entry.titles)
      assert.deepEqual(titles.sort(), ['group inner', 'kept', 'left out', 'static skip'])
      assert.deepEqual(declared.flatMap((entry) => entry.skipped ?? []), ['static skip'])
    },
  )
})

test('a .only run keeps the tests it pruned: still declared, and owed ones still owed', () => {
  const spec = (only: string): string =>
    `describe('db', () => {\n  it${only}('opens', () => {})\n` +
    "  it('queries', () => assert.equal(query(), 42))\n  it.skip('later', () => {})\n})\n"
  recorded(spec(''), [], (cbd, write, _shard, rerun) => {
    const head = "import assert from 'node:assert'\nimport {open, query} from '../src/db.js'\n"
    write('src/db.js', DB.replace('return 42', 'return 41'))
    rerun()
    write('test/db.spec.js', head + spec('.only'))
    const shard = rerun()

    const declared = parseShard(readFileSync(shard, 'utf8'), shard).flatMap((entry) =>
      entry.type === 'declared' && entry.file.endsWith('db.spec.js') ? [entry] : [],
    )
    assert.deepEqual(declared.flatMap((entry) => entry.titles).sort(), ['db later', 'db opens', 'db queries'])
    assert.deepEqual(declared.flatMap((entry) => entry.skipped ?? []), ['db later'])

    write('test/db.spec.js', head + spec(''))
    write('src/add.js', ADD.replace('a + b', 'b + a'))
    assert.ok(cbd().select().selected.some((entry) => entry.title === 'db queries'))
  })
})
