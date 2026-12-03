/**
 * Ways a selected run could leave out a test that the change affects.
 *
 * Each case drives a real `node --test` recording over a throwaway repository,
 * then asks for a selection. The assertion is the requirement itself, not a
 * mechanism: the answer names the test, or it is `all`.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'
import { createCbd, loadConfig, type BuildOptions, type Cbd } from '@spikedpunch/cbd'
import { realpath } from '@spikedpunch/cbd/adapter'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const register = pathToFileURL(join(packageRoot, 'dist', 'src', 'register.js')).href
const reporter = pathToFileURL(join(packageRoot, 'dist', 'src', 'reporter.js')).href

interface Project {
  repo: string
  /** The cbd root; the repository itself unless a case says otherwise. */
  root: string
  write(path: string, content: string): void
  commit(): string
  /** Records the named test files (default: all) into a fresh shard directory. */
  record(files?: string[]): void
  build(options?: BuildOptions): void
  cbd(): Cbd
}

function withProject(rootDir: string, body: (project: Project) => void): void {
  const repo = realpath(mkdtempSync(join(tmpdir(), 'cbd-misses-')))
  const root = join(repo, rootDir)
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  const cbd = (): Cbd => createCbd(loadConfig(root)?.config ?? { root })
  const project: Project = {
    repo,
    root,
    write,
    cbd,
    commit() {
      git('add', '-A')
      git('commit', '-q', '-m', 'step')
      return git('rev-parse', 'HEAD').trim()
    },
    record(files) {
      const shards = join(root, '.cbd', 'shards')
      rmSync(shards, { recursive: true, force: true })
      mkdirSync(shards, { recursive: true })
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CBD_SHARD: join(shards, 'run.ndjson'),
        CBD_COMMIT: git('rev-parse', 'HEAD').trim(),
      }
      // The package's own suite may itself be recorded; a child must not inherit that.
      delete env.CBD_SELECTION
      delete env.CBD_SOCKET_DIR
      delete env.NODE_OPTIONS
      delete env.NODE_TEST_CONTEXT
      const result = spawnSync(process.execPath, [
        '--import', register, '--test',
        '--test-reporter=spec', '--test-reporter-destination=stdout',
        `--test-reporter=${reporter}`, '--test-reporter-destination=stderr',
        ...(files ?? []),
      ], {
        cwd: root,
        env,
        encoding: 'utf8',
      })
      // Some cases record a failing test on purpose.
      assert.ok(result.status === 0 || result.status === 1, result.stderr)
    },
    build(options) {
      cbd().build(options)
    },
  }
  try {
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'CBD Test')
    git('config', 'commit.gpgsign', 'false')
    write('.gitignore', '.cbd/\nlanes/\n')
    write('package.json', '{"type":"module"}\n')
    body(project)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

function assertRuns(project: Project, title: string): void {
  const { selection, selected } = project.cbd().select()
  const titles = selected.map((entry) => entry.title)
  assert.ok(
    selection.mode === 'all' || titles.includes(title),
    `"${title}" would not run; the selection is [${titles.join(', ')}]`,
  )
}

const spec = (imports: string, ...tests: string[]): string =>
  `import test from 'node:test'\nimport assert from 'node:assert'\n${imports}\n${tests.join('\n')}\n`

const MATH = 'export function add(a, b) {\n  return a + b\n}\nexport function mul(a, b) {\n  return a * b\n}\n'

/** Two source functions, one spec each, committed with the default config. */
function seed(project: Project, config: Record<string, unknown> = {}): void {
  project.write(
    'cbd.config.json',
    JSON.stringify({ include: ['src/**', 'test/**'], testFiles: ['test/**/*.test.js'], ...config }),
  )
  project.write('src/math.js', MATH)
  project.write(
    'test/add.test.js',
    spec("import {add} from '../src/math.js'", "test('adds', () => assert.equal(add(1, 2), 3))"),
  )
  project.write(
    'test/mul.test.js',
    spec("import {mul} from '../src/math.js'", "test('multiplies', () => assert.equal(mul(2, 3), 6))"),
  )
}

test.group('misses', () => {
  test('a test that failed at recording and is the only one reaching the code still runs', () => {
    withProject('.', (project) => {
      seed(project)
      const neg = 'export function neg(a) {\n  return a\n}\n'
      project.write('src/math.js', MATH + neg)
      project.write(
        'test/neg.test.js',
        spec("import {neg} from '../src/math.js'", "test('negates', () => assert.equal(neg(1), -1))"),
      )
      project.commit()
      project.record()
      project.build()
      project.write('src/math.js', MATH + neg.replace('return a', 'return +a'))
      assertRuns(project, 'negates')
    })
  })

  test('a new test that failed in a partial update still runs after the next one', () => {
    withProject('.', (project) => {
      seed(project)
      const base = project.commit()
      project.record()
      project.build()
      project.write(
        'test/add.test.js',
        spec(
          "import {add} from '../src/math.js'",
          "test('adds', () => assert.equal(add(1, 2), 3))",
          "test('adds zero', () => assert.equal(add(0, 0), 1))",
        ),
      )
      project.commit()
      project.record(['test/add.test.js'])
      project.build({ incremental: true, base })
      project.write('src/math.js', MATH.replace('a + b', 'b + a'))
      assertRuns(project, 'adds zero')
    })
  })

  test('a plain build of an incomplete run keeps the tests that did not run reachable', () => {
    withProject('.', (project) => {
      seed(project)
      project.commit()
      project.record()
      project.build()
      project.write('test/add.test.js', spec("import {add} from '../src/math.js'", "test('adds', () => assert.equal(add(1, 2), 3))", '// touched'))
      project.commit()
      project.record(['test/add.test.js'])
      project.build()
      project.write('src/math.js', MATH.replace('a * b', 'a * b + 1'))
      assertRuns(project, 'multiplies')
    })
  })

  test('a selected test that never ran is not trusted after a file it read changed', () => {
    withProject('.', (project) => {
      seed(project)
      project.write('src/conf.json', '{"mode":"a"}\n')
      project.write('src/pa.js', 'export function pa() {\n  return 1\n}\n')
      project.write('src/pb.js', 'export function pb() {\n  return 1\n}\n')
      project.write(
        'test/conf.test.js',
        spec(
          "import {readFileSync} from 'node:fs'",
          "test('follows conf', async () => {",
          "  const conf = JSON.parse(readFileSync(new URL('../src/conf.json', import.meta.url)))",
          "  const module = conf.mode === 'a' ? await import('../src/pa.js') : await import('../src/pb.js')",
          '  assert.equal((module.pa ?? module.pb)(), 1)',
          '})',
        ),
      )
      project.write(
        'test/other.test.js',
        spec("import {pb} from '../src/pb.js'", "test('uses pb', () => assert.ok(pb() > 0))"),
      )
      const base = project.commit()
      project.record()
      project.build()
      project.write('src/conf.json', '{"mode":"b"}\n')
      project.commit()
      // `follows conf` is selected, but its command never runs.
      project.record(['test/add.test.js', 'test/mul.test.js', 'test/other.test.js'])
      project.build({ incremental: true, base })
      project.write('src/pb.js', 'export function pb() {\n  return 9\n}\n')
      assertRuns(project, 'follows conf')
    })
  })

  test('a test that failed when re-run is not carried as green', () => {
    withProject('.', (project) => {
      seed(project)
      project.write('src/conf.json', '{"n":3}\n')
      project.write('src/unrelated.js', 'export function one() {\n  return 1\n}\n')
      project.write(
        'test/unrelated.test.js',
        spec("import {one} from '../src/unrelated.js'", "test('one', () => assert.equal(one(), 1))"),
      )
      project.write(
        'test/conf.test.js',
        spec(
          "import {readFileSync} from 'node:fs'\nimport {add} from '../src/math.js'",
          "test('conf sum', () => {",
          "  const conf = JSON.parse(readFileSync(new URL('../src/conf.json', import.meta.url)))",
          '  assert.equal(add(1, 2), conf.n)',
          '})',
        ),
      )
      const base = project.commit()
      project.record()
      project.build()
      project.write('src/conf.json', '{"n":4}\n')
      project.commit()
      // Every file is imported, so no source file is left unrecorded; only `conf sum` fails.
      project.record()
      project.build({ incremental: true, base })
      // An unrelated edit: the still-failing test has to run all the same.
      project.write('src/unrelated.js', 'export function one() {\n  return +1\n}\n')
      assertRuns(project, 'conf sum')
    })
  })

  test('a failed test leaves the selection once it passes, or once its file is gone', () => {
    withProject('.', (project) => {
      seed(project)
      project.write('src/other.js', 'export function one() {\n  return 1\n}\n')
      project.write(
        'test/other.test.js',
        spec("import {one} from '../src/other.js'", "test('one', () => assert.equal(one(), 1))"),
      )
      const broken = (want: number): string =>
        spec("import {one} from '../src/other.js'", `test('broken', () => assert.equal(one(), ${String(want)}))`)
      project.write('test/broken.test.js', broken(2))
      project.write('test/gone.test.js', spec('', "test('gone', () => assert.fail())"))
      project.commit()
      project.record()
      project.build()

      const titles = (): string[] => project.cbd().select().selected.map((entry) => entry.title).sort()
      assert.deepEqual(titles(), ['broken', 'gone'], 'only the failed tests, with nothing changed')

      rmSync(join(project.root, 'test/gone.test.js'))
      assert.ok(!titles().includes('gone'))

      project.write('test/broken.test.js', broken(1))
      const base = project.cbd().select().map.commit
      project.commit()
      project.record()
      project.build({ incremental: true, base })
      assert.deepEqual(titles(), [])
    })
  })

  test('running what was selected leaves nothing owed, and the next answer stays narrow', () => {
    withProject('.', (project) => {
      seed(project)
      const other = 'export function one() {\n  return 1\n}\n'
      project.write('src/other.js', other)
      project.write(
        'test/other.test.js',
        spec("import {one} from '../src/other.js'", "test('one', () => assert.equal(one(), 1))"),
      )
      const base = project.commit()
      project.record()
      project.build()
      project.write('src/other.js', other.replace('return 1', 'return +1'))
      assert.deepEqual(project.cbd().select().selected.map((entry) => entry.title), ['one'])
      project.commit()
      project.record(['test/other.test.js'])
      project.build({ incremental: true, base })
      const { selection, selected } = project.cbd().select()
      assert.equal(selection.mode, 'subset')
      assert.equal(selection.owed, undefined)
      assert.deepEqual(selected, [])
    })
  })

  test('a plain build of a complete run starts clean, even after a test is renamed', () => {
    withProject('.', (project) => {
      seed(project)
      project.commit()
      project.record()
      project.build()
      project.write(
        'test/mul.test.js',
        spec("import {mul} from '../src/math.js'", "test('times', () => assert.equal(mul(2, 3), 6))"),
      )
      project.commit()
      project.record()
      const result = project.cbd().build()
      assert.equal(result.incremental, undefined)
      assert.deepEqual(project.cbd().select().selected, [])
    })
  })
})
