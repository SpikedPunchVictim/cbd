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
import { realpath, scanFromEnv } from '@spikedpunch/cbd/adapter'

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
  /** `keep` adds to the shards of the previous run, as a second lane would. */
  record(files?: string[], keep?: boolean): void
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
    record(files, keep) {
      const shards = join(root, '.cbd', 'shards')
      if (keep !== true) rmSync(shards, { recursive: true, force: true })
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

  test('a row added to a table a spec makes tests from runs its file whole', () => {
    withProject('.', (project) => {
      seed(project)
      project.write('src/rules.js', 'export const rules = [\n  1,\n]\n')
      project.write(
        'test/rules.test.js',
        spec("import {rules} from '../src/rules.js'", 'for (const n of rules) test(`rule ${n}`, () => assert.ok(n))'),
      )
      project.commit()
      project.record()
      project.build()
      project.write('src/rules.js', 'export const rules = [\n  1,\n  2,\n]\n')
      const { selection } = project.cbd().select()
      assert.equal(selection.mode, 'subset')
      assert.deepEqual(selection.files, [join(project.root, 'test/rules.test.js')])
    })
  })

  test('a change in a sibling package that a test imports runs that test', () => {
    withProject('packages/a', (project) => {
      project.write('packages/a/cbd.config.json', '{}\n')
      project.write('packages/b/src/x.js', 'export function x() {\n  return 1\n}\n')
      project.write(
        'packages/a/test/x.test.js',
        spec("import {x} from '../../b/src/x.js'", "test('uses x', () => assert.equal(x(), 1))"),
      )
      project.commit()
      project.record()
      project.build()
      project.write('packages/b/src/x.js', 'export function x() {\n  return 2\n}\n')
      assertRuns(project, 'uses x')
    })
  })

  test('only changes outside the root that the tests are connected to count', () => {
    withProject('packages/a', (project) => {
      project.write('packages/a/cbd.config.json', '{}\n')
      project.write('packages/a/src/own.js', 'export function own() {\n  return 1\n}\n')
      project.write('packages/b/src/x.js', 'export function x() {\n  return 1\n}\n')
      project.write('packages/b/package.json', '{"type":"module"}\n')
      project.write('packages/c/src/y.js', 'export function y() {\n  return 1\n}\n')
      project.write(
        'packages/a/test/x.test.js',
        spec("import {x} from '../../b/src/x.js'", "test('uses x', () => assert.equal(x(), 1))"),
      )
      project.write(
        'packages/a/test/own.test.js',
        spec("import {own} from '../src/own.js'", "test('uses own', () => assert.equal(own(), 1))"),
      )
      project.commit()
      project.record()
      project.build()

      // A package no test touches, edited or new, is not this project's change.
      project.write('packages/c/src/y.js', 'export function y() {\n  return 2\n}\n')
      project.write('packages/c/src/new.js', 'export const z = 1\n')
      const quiet = project.cbd().select()
      assert.equal(quiet.selection.mode, 'subset')
      assert.deepEqual(quiet.selected, [])

      // A new file beside code a test runs, or a dependency manifest above the
      // root, can change what the tests load.
      project.write('packages/b/src/new.js', 'export const w = 1\n')
      assertRuns(project, 'uses x')
      rmSync(join(project.root, '../b/src/new.js'))
      project.write('pnpm-lock.yaml', 'lockfileVersion: 9\n')
      assertRuns(project, 'uses own')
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

  test('a test added through a data file runs', () => {
    withProject('.', (project) => {
      seed(project)
      project.write('test/cases.json', '[[1,2,3],[2,2,4]]\n')
      project.write(
        'test/table.test.js',
        spec(
          "import {readFileSync} from 'node:fs'\nimport {add} from '../src/math.js'",
          "for (const [a, b, sum] of JSON.parse(readFileSync(new URL('./cases.json', import.meta.url))))",
          '  test(`add ${a} ${b}`, () => assert.equal(add(a, b), sum))',
        ),
      )
      project.commit()
      project.record()
      project.build()
      project.write('test/cases.json', '[[1,2,3],[2,2,4],[5,5,11]]\n')
      assertRuns(project, 'add 5 5')
    })
  })

  test('only a data file read while a test file loads runs everything', () => {
    withProject('.', (project) => {
      seed(project)
      project.write('src/other.js', 'export function one() {\n  return 1\n}\n')
      project.write('test/expected.json', '[1]\n')
      project.write(
        'test/inside.test.js',
        spec(
          "import {readFileSync} from 'node:fs'\nimport {one} from '../src/other.js'",
          "test('one', () => assert.equal(one(), JSON.parse(readFileSync(new URL('./expected.json', import.meta.url)))[0]))",
        ),
      )
      project.commit()
      project.record()
      project.build()
      project.write('test/expected.json', '[1, 2]\n')
      const read = project.cbd().select()
      assert.equal(read.selection.mode, 'subset')
      assert.deepEqual(read.selected.map((entry) => entry.title), ['one'])
      project.write('test/expected.json', '[1]\n')
      project.write('src/other.js', 'export function one() {\n  return 2 - 1\n}\n')
      const edited = project.cbd().select()
      assert.equal(edited.selection.mode, 'subset')
      assert.deepEqual(edited.selected.map((entry) => entry.title), ['one'])
    })
  })

  test('a test running a second relocated copy of the source runs when the source changes', () => {
    withProject('.', (project) => {
      seed(project, { include: ['src/**', 'test/**', 'lanes/**'] })
      for (const lane of ['1', '2']) {
        project.write(`lanes/${lane}/src/math.js`, MATH)
        project.write(
          `test/lane${lane}.test.js`,
          spec(
            `import {add} from '../lanes/${lane}/src/math.js'`,
            `test('through lane ${lane}', () => assert.equal(add(1, 1), 2))`,
          ),
        )
      }
      project.commit()
      project.record()
      // One rule is all `CBD_RELOCATE_FROM`/`TO` can express today.
      project.build({
        scan: {
          ...scanFromEnv(),
          relocate: [{ from: join(project.root, 'lanes/1'), to: project.root }],
        },
      })
      project.write('src/math.js', MATH.replace('a + b', 'b + a'))
      assertRuns(project, 'through lane 2')
    })
  })

  test('lanes recorded with their own relocation rule need none at build', () => {
    withProject('.', (project) => {
      seed(project, { include: ['src/**', 'test/**', 'lanes/**'] })
      for (const lane of ['1', '2']) {
        project.write(`lanes/${lane}/src/math.js`, MATH)
        project.write(
          `test/lane${lane}.test.js`,
          spec(
            `import {add} from '../lanes/${lane}/src/math.js'`,
            `test('through lane ${lane}', () => assert.equal(add(1, 1), 2))`,
          ),
        )
      }
      project.write('docs/notes.md', 'one\n')
      project.commit()
      for (const lane of ['1', '2']) {
        process.env.CBD_RELOCATE_FROM = join(project.root, 'lanes', lane)
        process.env.CBD_RELOCATE_TO = project.root
        try {
          project.record([`test/lane${lane}.test.js`], lane === '2')
        } finally {
          delete process.env.CBD_RELOCATE_FROM
          delete process.env.CBD_RELOCATE_TO
        }
      }
      const built = project.cbd().build()
      assert.equal(built.unseenCode, undefined)
      project.write('src/math.js', MATH.replace('a + b', 'b + a'))
      const titles = project.cbd().select().selected.map((entry) => entry.title).sort()
      assert.deepEqual(titles, ['through lane 1', 'through lane 2'])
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
