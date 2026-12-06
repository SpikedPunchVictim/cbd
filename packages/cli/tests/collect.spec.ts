/**
 * `cbd collect` — the policy: select by default, build in-process, never hand a
 * runner an empty filter.
 *
 * The fake runner (`support/repo.ts`) reads the same environment a real adapter
 * reads and writes a real shard, so these tests cover the whole bridge: selection
 * and diff → selection file → child environment → shard → map.
 */
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '@japa/runner'
import { loadMap } from '@spikedpunch/cbd'
import { inspectorLockPath, resolveInspectorTarget } from '@spikedpunch/cbd/adapter'
import { EXIT } from '../src/cli.js'
import { spawnPlan } from '../src/collect.js'
import { invoke, prepared, shardText } from './support/repo.js'

interface Logged {
  shard: string
  commit: string
  selection: string | null
  selectionContent: string | null
  inspect: string | null
  allowRemote: string | null
  granularity: string | null
  light: { files: string[]; tests: Array<[string, string]> } | null
}

function logOf(path: string): Logged {
  return JSON.parse(readFileSync(path, 'utf8').trim()) as Logged
}

const mapDir = (root: string): string => join(root, '.cbd', 'maps')

test.group('cbd collect', () => {
  test('selects before the run, passes the selection file, and builds after it', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      repo.commit('edit a')
      const log = join(root, 'log.ndjson')

      const result = invoke(
        root,
        'collect',
        '--',
        process.execPath,
        runner,
        log,
        a,
        spec,
      )

      assert.equal(result.code, EXIT.ok)
      assert.match(result.out.join('\n'), /^selected 2 tests for 1 changed file$/m)
      assert.match(result.out.join('\n'), /^map \.cbd[\\/]maps[\\/][0-9a-f]{40}[\\/]map\.json: 2 tests/m)

      const logged = logOf(log)
      assert.equal(logged.commit, repo.head())
      assert.equal(typeof logged.selection, 'string')
      assert.match(logged.selection!, /\.cbd[\\/]selection-collect-[^\\/]+\.json$/)
      assert.equal(logged.shard.startsWith(join(root, '.cbd', 'shards') + sep), true)
      const selection = JSON.parse(logged.selectionContent!) as {
        version: number
        tests: Array<{ id: string; file: string | null; title: string }>
      }
      assert.equal(selection.version, 2)
      assert.deepEqual(
        selection.tests.map((test) => test.title),
        ['adds', 'reads'],
      )
      assert.deepEqual(
        selection.tests.map((test) => test.id),
        [`${spec}::adds`, `${spec}::reads`],
      )
    } finally {
      cleanup()
    }
  })

  // A server that never attached leaves a recording of the tests alone, and a map
  // of it selects nothing for a change to the server.
  test('--require-service fails and builds nothing when no service shard arrives', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, 'log.ndjson')
      const without = invoke(
        root, 'collect', '--no-select', '--require-service',
        '--', process.execPath, runner, log, a, spec,
      )
      assert.equal(without.code, EXIT.error)
      assert.match(without.err.join('\n'), /no service shard/)
      assert.equal(existsSync(mapDir(root)), false)

      const served = join(root, '.cbd', 'served.mjs')
      writeFileSync(
        served,
        // The runner exits itself, so the copy has to be made on the way out.
        "import { copyFileSync } from 'node:fs'\n" +
          "process.on('exit', () => copyFileSync(process.env.CBD_SHARD, " +
          "process.env.CBD_SHARD.replace(/ndjson$/, 'service.ndjson')))\n" +
          "await import('../runner.mjs')\n",
      )
      writeFileSync(join(root, 'cbd.config.json'), '{ "requireService": true }')
      const with_ = invoke(root, 'collect', '--no-select', '--', process.execPath, served, log, a, spec)
      assert.equal(with_.code, EXIT.ok, with_.err.join('\n'))
      assert.equal(existsSync(mapDir(root)), true)
    } finally {
      cleanup()
    }
  })

  test('the config granularity reaches the test process, and only "group" is set', () => {
    const plain = prepared()
    try {
      invoke(plain.root, 'collect', '--', process.execPath, plain.runner, join(plain.root, 'log.ndjson'), plain.a, plain.spec)
      assert.equal(logOf(join(plain.root, 'log.ndjson')).granularity, null)
    } finally {
      plain.cleanup()
    }

    const grouped = prepared({ config: { granularity: 'group' } })
    try {
      const result = invoke(
        grouped.root,
        'collect',
        '--',
        process.execPath,
        grouped.runner,
        join(grouped.root, 'log.ndjson'),
        grouped.a,
        grouped.spec,
      )
      assert.equal(result.code, EXIT.ok)
      assert.equal(logOf(join(grouped.root, 'log.ndjson')).granularity, 'group')
    } finally {
      grouped.cleanup()
    }
  })

  test('fastRecording tells the test process which files and slow tests to record lightly', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, 'log.ndjson')
      const lightWith = (fastRecording: object | undefined): Logged['light'] => {
        repo.write('cbd.config.json', JSON.stringify(fastRecording === undefined ? {} : { fastRecording }))
        rmSync(log, { force: true })
        const result = invoke(root, 'collect', '--no-select', '--no-build', '--', process.execPath, runner, log, a, spec)
        assert.equal(result.code, EXIT.ok, result.err.join('\n'))
        return logOf(log).light
      }
      const both = [[spec, 'adds'], [spec, 'reads']]
      assert.equal(invoke(root, 'build').code, EXIT.ok)

      assert.equal(lightWith(undefined), null)
      // The recorded tests took 1 ms.
      assert.deepEqual(lightWith({ files: ['tests/a*'], slowerThanMs: 5 }), {
        files: [join(root, 'tests/a*')],
        tests: [],
      })
      assert.deepEqual(lightWith({ slowerThanMs: 1 })!.tests, both)
      // A listed test runs faster in light mode, so it is kept until far below.
      assert.deepEqual(lightWith({ slowerThanMs: 10 })!.tests, both)
      assert.deepEqual(lightWith({ slowerThanMs: 100 })!.tests, [])
    } finally {
      cleanup()
    }
  })

  test('an older shard for the same commit is not merged into the rebuild', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      // The base shard was measured against the file as it was; rewriting it, even
      // to the same bytes, makes the shard stale. It belongs to an earlier run, so
      // the rebuild must use this run's shard and succeed instead of refusing on it.
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      repo.git(['checkout', '--', 'src/a.ts'])
      const log = join(root, 'log.ndjson')

      const result = invoke(root, 'collect', '--no-select', '--', process.execPath, runner, log, a, spec)

      assert.equal(result.code, EXIT.ok, 'a stale shard must not fail the test command')
      assert.doesNotMatch(result.err.join('\n'), /left the map .* unchanged/)
      assert.match(result.out.join('\n'), /^map .*: 2 tests/m)
      const stats = invoke(root, 'stats')
      assert.equal(stats.code, EXIT.ok)
      assert.match(stats.out[1]!, /^2 tests, 1 file reached/)
    } finally {
      cleanup()
    }
  })

  test('collect notes the files that differ when it starts, beside the shard', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      repo.write('data/limits.json', '{"limit": 6}\n')
      const log = join(root, 'log.ndjson')

      const result = invoke(root, 'collect', '--no-select', '--no-build', '--', process.execPath, runner, log, a, spec)

      assert.equal(result.code, EXIT.ok, result.err.join('\n'))
      const shards = join(root, '.cbd', 'shards')
      const notes = readdirSync(shards).filter((name) => name.endsWith('.start.json'))
      assert.equal(notes.length, 1)
      const noted = JSON.parse(readFileSync(join(shards, notes[0]!), 'utf8')) as { dirty: string[] }
      assert.deepEqual(noted.dirty.map((file) => file.replace(/\\/g, '/').slice(file.replace(/\\/g, '/').lastIndexOf('data/'))), ['data/limits.json'])
    } finally {
      cleanup()
    }
  })

  test('the first run has no map, says so, and records everything', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, 'log.ndjson')
      const result = invoke(root, 'collect', '--', process.execPath, runner, log, a, spec)

      assert.equal(result.code, EXIT.ok)
      assert.match(result.err.join('\n'), /no map yet; running the full suite/)
      assert.equal(logOf(log).selection, null)
      assert.match(result.out.join('\n'), /^map \.cbd[\\/]maps[\\/][0-9a-f]{40}[\\/]map\.json: 2 tests/m)
    } finally {
      cleanup()
    }
  })

  test('--no-select records without a selection', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      const log = join(root, 'log.ndjson')

      const result = invoke(
        root,
        'collect',
        '--no-select',
        '--',
        process.execPath,
        runner,
        log,
        a,
        spec,
      )

      assert.equal(result.code, EXIT.ok)
      assert.equal(logOf(log).selection, null)
      assert.doesNotMatch(result.out.join('\n'), /^selected/)
    } finally {
      cleanup()
    }
  })

  test('an empty selection runs nothing rather than an empty filter', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      const log = join(root, 'log.ndjson')

      const result = invoke(root, 'collect', '--', process.execPath, runner, log, a, spec)

      assert.equal(result.code, EXIT.ok)
      assert.equal(result.out[0], 'nothing to run: 0 tests selected for 0 changed files')
      assert.equal(existsSync(log), false, 'the test command was never spawned')
    } finally {
      cleanup()
    }
  })

  test('a failing run exits with the test command’s status and builds no map', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, 'log.ndjson')
      const result = invoke(
        root,
        'collect',
        '--no-select',
        '--',
        process.execPath,
        runner,
        log,
        a,
        spec,
        '2',
      )

      assert.equal(result.code, 2)
      assert.match(result.err.join('\n'), /the test command exited 2/)
      assert.match(result.err.join('\n'), /no map was built/)
      assert.doesNotMatch(result.out.join('\n'), /^map /m)
    } finally {
      cleanup()
    }
  })

  test('a failing run leaves the existing map untouched', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      const map = join(mapDir(root), repo.head(), 'map.json')
      const before = readFileSync(map, 'utf8')
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')

      const result = invoke(
        root,
        'collect',
        '--',
        process.execPath,
        runner,
        join(root, 'log.ndjson'),
        a,
        spec,
        '1',
      )

      assert.equal(result.code, 1)
      assert.match(result.err.join('\n'), /no map was built/)
      assert.equal(readFileSync(map, 'utf8'), before)
    } finally {
      cleanup()
    }
  })

  test('a narrowed run keeps the tests it skipped in the rebuilt map', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      const b = join(root, 'src', 'b.ts')
      const bSpec = join(root, 'tests', 'b.spec.ts')
      repo.write('src/b.ts', 'export function sub(a, b) {\n  return a - b;\n}\n')
      repo.write('tests/b.spec.ts', "import { sub } from '../src/b.js'\n")
      const head = repo.commit('add b')
      writeFileSync(
        join(root, '.cbd', 'shards', 'run.ndjson'),
        shardText(head, [
          { title: 'adds', file: spec, touches: [[a, 'add@0', 1, 3]] },
          { title: 'reads', file: spec, touches: [[a, 'add@0', 1, 3]] },
          { title: 'subtracts', file: bSpec, touches: [[b, 'sub@0', 1, 3]] },
        ]),
      )
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')

      const result = invoke(
        root,
        'collect',
        '--',
        process.execPath,
        runner,
        join(root, 'log.ndjson'),
        a,
        spec,
      )

      assert.equal(result.code, EXIT.ok)
      assert.match(result.out.join('\n'), /^selected 2 tests for 1 changed file$/m)
      const titles = loadMap(root, head).map.tests.map((entry) => entry.title).sort()
      assert.deepEqual(titles, ['adds', 'reads', 'subtracts'])
    } finally {
      cleanup()
    }
  })

  test('collect over an edited file the tests ran builds no map and keeps the old one', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      const head = repo.git(['rev-parse', 'HEAD']).trim()
      const file = loadMap(root, head).path
      const before = readFileSync(file, 'utf8')
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')

      const result = invoke(root, 'collect', '--no-select', '--', process.execPath, runner, join(root, 'log.ndjson'), a, spec)

      assert.equal(result.code, EXIT.ok)
      assert.match(result.err.join('\n'), /no map built.*src[\\/]a\.ts/)
      assert.equal(readFileSync(file, 'utf8'), before)
      // The map the edit started from still names the tests it reaches.
      const answer = JSON.parse(invoke(root, 'select', '--format', 'json').out.join('\n')) as {
        selection: { reasons: Array<{ kind: string; file?: string }> }
      }
      assert.ok(answer.selection.reasons.some((reason) => reason.kind === 'function' && reason.file === a))
    } finally {
      cleanup()
    }
  })

  test('a collect refused over an edited file removes the shards and note it wrote', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      const refused = invoke(root, 'collect', '--no-select', '--', process.execPath, runner, join(root, 'log.ndjson'), a, spec)
      assert.match(refused.err.join('\n'), /no map built/)
      assert.match(refused.err.join('\n'), /This run's shards were removed/)
      // What the refused run wrote could never build, so it is not left to refuse
      // every later build at this commit.
      const left = readdirSync(join(root, '.cbd', 'shards')).filter((name) => name.startsWith('collect-'))
      assert.deepEqual(left, [])
    } finally {
      cleanup()
    }
  })

  test('requireClean does not keep the shards of a run refused over an edited file', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      writeFileSync(join(root, 'cbd.config.json'), '{ "requireClean": true }')
      const refused = invoke(root, 'collect', '--no-select', '--', process.execPath, runner, join(root, 'log.ndjson'), a, spec)
      assert.match(refused.err.join('\n'), /This run's shards were removed/)
      // requireClean asks for a map or a failure, so a run that builds none is not a green one.
      assert.equal(refused.code, EXIT.error)
      assert.deepEqual(
        readdirSync(join(root, '.cbd', 'shards')).filter((name) => name.startsWith('collect-')),
        [],
      )
    } finally {
      cleanup()
    }
  })

  test('build names the shards of another commit that it left out', () => {
    const { root, a, spec, cleanup } = prepared()
    try {
      writeFileSync(join(root, '.cbd', 'shards', 'older.ndjson'), shardText('0'.repeat(40), [{ title: 'old', file: spec, touches: [[a, 'add@0', 1, 3]] }]))
      const result = invoke(root, 'build')
      assert.equal(result.code, EXIT.ok)
      assert.match(result.out.join('\n'), /left out 1 shard of another commit \(first: .*older\.ndjson, commit 0+\)/)
    } finally {
      cleanup()
    }
  })

  test('a commit made while the tests run builds no map', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      const committing = join(root, '.cbd', 'commit-and-run.mjs')
      writeFileSync(
        committing,
        `import { execFileSync } from 'node:child_process'
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'during', '--allow-empty'])
process.argv.splice(1, 1)
await import(${JSON.stringify(pathToFileURL(join(root, runner)).href)})
`,
      )
      const head = repo.git(['rev-parse', 'HEAD']).trim()
      const result = invoke(root, 'collect', '--no-select', '--', process.execPath, committing, runner, join(root, 'log.ndjson'), a, spec)
      assert.equal(result.code, EXIT.error)
      assert.match(result.err.join(" "), /HEAD moved/)
      assert.throws(() => loadMap(root, head))
    } finally {
      cleanup()
    }
  })

  test('a killed test command leaves no footer, so no map is built', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    try {
      const result = invoke(
        root,
        'collect',
        '--no-select',
        '--',
        process.execPath,
        runner,
        join(root, 'log.ndjson'),
        a,
        spec,
        '0',
        'SIGKILL',
      )

      assert.equal(result.code, EXIT.error)
      assert.match(result.err.join('\n'), /killed by SIGKILL/)
      assert.equal(existsSync(mapDir(root)), false)
    } finally {
      cleanup()
    }
  }).skip(process.platform === 'win32', 'Windows reports a killed process as an exit code, never as a signal')

  test('--no-build writes the shard and no map', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    try {
      const result = invoke(
        root,
        'collect',
        '--no-select',
        '--no-build',
        '--',
        process.execPath,
        runner,
        join(root, 'log.ndjson'),
        a,
        spec,
      )

      assert.equal(result.code, EXIT.ok)
      assert.equal(existsSync(mapDir(root)), false)
      const shards = readdirSync(join(root, '.cbd', 'shards'))
      assert.equal(shards.some((name) => name.startsWith('collect-')), true)
    } finally {
      cleanup()
    }
  })

  test('--shard names the file the runner writes', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, 'log.ndjson')
      const result = invoke(
        root,
        'collect',
        '--no-select',
        '--no-build',
        '--shard',
        'custom/run.ndjson',
        '--',
        process.execPath,
        runner,
        log,
        a,
        spec,
      )

      assert.equal(result.code, EXIT.ok)
      const shard = join(root, 'custom', 'run.ndjson')
      assert.equal(logOf(log).shard, shard)
      assert.equal(existsSync(shard), true)
    } finally {
      cleanup()
    }
  })

  test('a command that dies before recording is not reported as a shard', () => {
    const { root, cleanup } = prepared()
    try {
      // A module that cannot load is the shape from the field: the wrapper exits
      // non-zero before the runner ever installs the adapter, so no shard exists.
      const result = invoke(root, 'collect', '--', process.execPath, '-e', 'process.exit(1)')

      assert.equal(result.code, EXIT.error)
      const out = result.out.join('\n')
      assert.doesNotMatch(out, /recorded to/)
      assert.match(out, /no tests ran; nothing recorded/)
      // The build is not attempted, so there is no contradictory "no shards"
      // error and no map for a run that never happened.
      assert.doesNotMatch(result.err.join('\n'), /no shards/)
      assert.doesNotMatch(result.err.join('\n'), /cbd: cbd:/)
      const maps = join(root, '.cbd', 'maps')
      assert.equal(existsSync(maps) ? readdirSync(maps).length : 0, 0)
    } finally {
      cleanup()
    }
  })
  test('collect is only collect with "-- <command>"', () => {
    const { root, cleanup } = prepared()
    try {
      const cases: Array<[string[], RegExp]> = [
        [['collect'], /needs a test command after --/],
        [['collect', '--format', 'json', '--', 'node', 'x'], /does not take --format/],
        [['collect', 'node', 'x'], /needs a test command after --/],
        [['build', '--', 'node'], /only collect takes "-- <command>"/],
      ]
      for (const [argv, message] of cases) {
        const result = invoke(root, ...argv)
        assert.equal(result.code, EXIT.usage, argv.join(' '))
        assert.match(result.err.join('\n'), message, argv.join(' '))
      }
    } finally {
      cleanup()
    }
  })
})

test.group('cbd collect --target', () => {
  // The recorder lives in the test process, so the target travels there in the
  // environment the adapter already reads. The CLI's own copy of the value is only
  // for the checks it makes before spawning.
  test('hands the target to the test command, and allow-remote with it', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, 'log.ndjson')
      const result = invoke(
        root,
        'collect',
        '--no-select',
        '--no-build',
        '--target',
        '127.0.0.1:9230',
        '--allow-remote',
        '--',
        process.execPath,
        runner,
        log,
        a,
        spec,
      )
      assert.equal(result.code, EXIT.ok, result.err.join('\n'))
      const logged = logOf(log)
      assert.equal(logged.inspect, '127.0.0.1:9230')
      assert.equal(logged.allowRemote, '1')
    } finally {
      cleanup()
    }
  })

  test('a loopback target needs no allow-remote', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, 'log.ndjson')
      const result = invoke(
        root,
        'collect',
        '--no-select',
        '--no-build',
        '--target',
        '9230',
        '--',
        process.execPath,
        runner,
        log,
        a,
        spec,
      )
      assert.equal(result.code, EXIT.ok, result.err.join('\n'))
      assert.equal(logOf(log).inspect, '9230')
      assert.equal(logOf(log).allowRemote, null)
    } finally {
      cleanup()
    }
  })

  test('--allow-remote alone is a usage error', () => {
    const { root, cleanup } = prepared()
    try {
      const result = invoke(root, 'collect', '--allow-remote', '--', process.execPath, '-e', '0')
      assert.equal(result.code, EXIT.usage)
      assert.match(result.err.join('\n'), /--allow-remote needs --target/)
    } finally {
      cleanup()
    }
  })

  test('a target that cannot be read is a usage error, and nothing runs', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, 'log.ndjson')
      const result = invoke(
        root,
        'collect',
        '--target',
        'not-a-target',
        '--',
        process.execPath,
        runner,
        log,
        a,
        spec,
      )
      assert.equal(result.code, EXIT.usage)
      assert.match(result.err.join('\n'), /not a target/)
      assert.equal(existsSync(log), false, 'the suite must not be spawned')
    } finally {
      cleanup()
    }
  })

  // The attach happens in the test process, where the refusal would arrive as a
  // runner stack trace after the suite had started. Checking first is the point.
  test('a target another collector holds is refused before anything runs', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    const origin = resolveInspectorTarget({ port: 9230 }).origin
    const lock = inspectorLockPath(origin)
    mkdirSync(dirname(lock), { recursive: true })
    try {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, origin, token: 'held' }))
      const log = join(root, 'log.ndjson')
      const result = invoke(
        root,
        'collect',
        '--target',
        '9230',
        '--',
        process.execPath,
        runner,
        log,
        a,
        spec,
      )
      assert.equal(result.code, EXIT.error)
      const err = result.err.join('\n')
      assert.match(err, /already being recorded/)
      assert.doesNotMatch(err, /^\s+at /m, 'the refusal is one line, not a stack trace')
      assert.equal(existsSync(log), false, 'the suite must not be spawned')
    } finally {
      rmSync(lock, { force: true })
      cleanup()
    }
  })
})

test('builds when the adapter writes a derived shard path', () => {
  const { repo, root, a, spec, runner, cleanup } = prepared()
  try {
    repo.write(
      'derived.mjs',
      `import { execFileSync } from 'node:child_process'
import { renameSync } from 'node:fs'
const [runner, ...args] = process.argv.slice(2)
execFileSync(process.execPath, [runner, ...args], { stdio: 'inherit' })
const base = process.env.CBD_SHARD
renameSync(base, base.replace(/\\.ndjson$/, '.derived.ndjson'))
`,
    )
    const log = join(root, 'derived.log')
    const shard = join(root, '.cbd', 'shards', 'custom.ndjson')
    const result = invoke(
      root,
      'collect',
      '--no-select',
      '--shard',
      shard,
      '--',
      process.execPath,
      join(root, 'derived.mjs'),
      join(root, runner),
      log,
      a,
      spec,
    )
    assert.equal(result.code, EXIT.ok)
    assert.match(result.out.join('\n'), /^recorded 1 shard/m)
    assert.match(result.out.join('\n'), /^map /m)
    assert.equal(existsSync(shard), false, 'only the derived path was written')
  } finally {
    cleanup()
  }
})

test('detects a smaller complete rerun at the same shard path', () => {
  const { repo, root, a, spec, runner, cleanup } = prepared()
  try {
    const log = join(root, 'shrink.log')
    const shard = join(root, '.cbd', 'shards', 'fixed.ndjson')
    mkdirSync(dirname(shard), { recursive: true })
    writeFileSync(shard, 'x'.repeat(200_000))
    const result = invoke(
      root,
      'collect',
      '--no-select',
      '--shard',
      shard,
      '--',
      process.execPath,
      join(root, runner),
      log,
      a,
      spec,
    )
    assert.equal(result.code, EXIT.ok)
    assert.match(result.out.join('\n'), /^recorded 1 shard/m)
    assert.match(result.out.join('\n'), /^map /m)
  } finally {
    cleanup()
  }
})

test.group('cbd collect environment', () => {
  // The child inherits the shell's environment. A selection exported by an earlier
  // run is not one this run asked for, and a mode-all run that quietly recorded a
  // subset wrote a map that under-selects from then on.
  test('a stale CBD_SELECTION does not narrow a run that selected nothing', () => {
    const { root, a, spec, runner, cleanup } = prepared()
    const previous = process.env.CBD_SELECTION
    try {
      const selection = join(root, '.cbd', 'stale.json')
      mkdirSync(dirname(selection), { recursive: true })
      writeFileSync(
        selection,
        JSON.stringify({ version: 2, tests: [{ id: `${spec}::adds`, file: spec, title: 'adds' }] }),
      )
      process.env.CBD_SELECTION = selection

      const log = join(root, 'log.ndjson')
      const result = invoke(
        root,
        'collect',
        '--no-select',
        '--no-build',
        '--',
        process.execPath,
        runner,
        log,
        a,
        spec,
      )
      assert.equal(result.code, EXIT.ok, result.err.join('\n'))
      assert.equal(logOf(log).selection, null, 'the child must not see an inherited selection')
    } finally {
      if (previous === undefined) delete process.env.CBD_SELECTION
      else process.env.CBD_SELECTION = previous
      cleanup()
    }
  })

  // `cbd build` discovers shards by extension, so a path without one is written and
  // then never read: collect reported "nothing recorded" while a valid shard sat on
  // disk.
  test('--shard must name a .ndjson file', () => {
    const { root, cleanup } = prepared()
    try {
      const result = invoke(
        root,
        'collect',
        '--shard',
        'custom/run.txt',
        '--',
        process.execPath,
        '-e',
        '0',
      )
      assert.equal(result.code, EXIT.usage)
      assert.match(result.err.join('\n'), /--shard must name a \.ndjson file/)
    } finally {
      cleanup()
    }
  })

  // The file names a test set for this run only. A failed build used to return
  // before the cleanup, leaving it for nothing to read.
  test('a failed build removes the selection file it wrote', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    const outside = mkdtempSync(join(tmpdir(), 'cbd-collect-env-'))
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      const wrapper = join(outside, 'wrapper.mjs')
      writeFileSync(
        wrapper,
        `import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
execFileSync(process.execPath, [process.argv[2], ...process.argv.slice(3)], { stdio: 'inherit' })
appendFileSync(process.env.CBD_SHARD, 'not json\\n')
`,
      )

      const result = invoke(
        root,
        'collect',
        '--',
        process.execPath,
        wrapper,
        join(root, runner),
        join(outside, 'log.ndjson'),
        a,
        spec,
      )

      assert.equal(result.code, EXIT.error)
      const left = readdirSync(join(root, '.cbd')).filter((name) => name.startsWith('selection-'))
      assert.deepEqual(left, [])
    } finally {
      rmSync(outside, { recursive: true, force: true })
      cleanup()
    }
  })
})

// An inherited CBD_INSPECT is the same target by another route — the adapter will
// attach to it — so the CLI's checks have to run for it too, before the suite starts.
test('an inherited CBD_INSPECT is checked like --target', () => {
  const { root, cleanup } = prepared()
  const previous = process.env.CBD_INSPECT
  try {
    process.env.CBD_INSPECT = '10.0.0.5:9229'
    const log = join(root, 'log.ndjson')
    const result = invoke(root, 'collect', '--', process.execPath, '-e', '0')
    assert.equal(result.code, EXIT.usage)
    assert.match(result.err.join('\n'), /allowRemote/)
    assert.equal(existsSync(log), false)
  } finally {
    if (previous === undefined) delete process.env.CBD_INSPECT
    else process.env.CBD_INSPECT = previous
    cleanup()
  }
})

test('on win32 the test command goes through the shell with each word quoted', () => {
  assert.deepEqual(spawnPlan(['npm', 'test', '--', 'my file.js'], 'win32'), {
    file: 'npm',
    args: ['test', '--', '"my file.js"'],
    shell: true,
  })
})

test('elsewhere the test command is started directly, as typed', () => {
  assert.deepEqual(spawnPlan(['npm', 'test', 'my file.js'], 'linux'), {
    file: 'npm',
    args: ['test', 'my file.js'],
    shell: false,
  })
})

test.group('cbd begin, run, finish', () => {
  const node = process.execPath

  test('a command run in a session notes the files that differ when it starts', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('data/limits.json', '{"limit": 6}\n')
      const log = join(root, '.cbd', 'log.ndjson')
      assert.equal(invoke(root, 'begin').code, EXIT.ok)

      const ran = invoke(root, 'run', '--label', 'one', '--', process.execPath, runner, log, a, spec)

      assert.equal(ran.code, EXIT.ok, ran.err.join('\n'))
      const session = join(root, '.cbd', 'session')
      const found = readdirSync(session, { recursive: true, encoding: 'utf8' }).filter((name) =>
        name.endsWith('.start.json'),
      )
      assert.equal(found.length, 1)
    } finally {
      cleanup()
    }
  })

  test('two commands under one selection make one map', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      const commit = repo.commit('swap')
      const log = join(root, '.cbd', 'log.ndjson')

      const begun = invoke(root, 'begin')
      assert.equal(begun.code, EXIT.ok, begun.err.join('\n'))
      assert.match(begun.out.join('\n'), /^session \S+$/m)
      for (const label of ['one', 'two']) {
        const ran = invoke(root, 'run', '--label', label, '--', node, runner, log, a, spec)
        assert.equal(ran.code, EXIT.ok, ran.err.join('\n'))
        assert.match(logOf(log).selectionContent!, /adds/)
        rmSync(log)
      }
      const done = invoke(root, 'finish', '--format', 'json')
      assert.equal(done.code, EXIT.ok, done.err.join('\n'))
      const report = JSON.parse(done.out.join('\n')) as {
        notRun: unknown[]
        built: { commit: string; tests: number; shards: string[] }
      }
      assert.deepEqual(report.notRun, [])
      assert.deepEqual([report.built.commit, report.built.tests], [commit, 2])
      for (const label of ['one', 'two']) {
        assert.ok(report.built.shards.some((shard) => shard.includes(`${label}-`)), label)
      }
      assert.equal(existsSync(join(root, '.cbd', 'session')), false)
    } finally {
      cleanup()
    }
  })

  test('a failed command builds nothing until its label is rerun and passes', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, '.cbd', 'log.ndjson')
      assert.equal(invoke(root, 'begin').code, EXIT.ok)
      assert.equal(invoke(root, 'run', '--label', 'unit', '--', node, runner, log, a, spec, '1').code, 1)
      const refused = invoke(root, 'finish')
      assert.equal(refused.code, EXIT.error)
      assert.match(refused.out.join('\n'), /failed command: unit exited 1/)
      assert.equal(existsSync(mapDir(root)), false)

      assert.equal(invoke(root, 'run', '--label', 'unit', '--', node, runner, log, a, spec).code, EXIT.ok)
      const done = invoke(root, 'finish')
      assert.equal(done.code, EXIT.ok, done.out.join('\n') + done.err.join('\n'))
      assert.equal(existsSync(join(mapDir(root), repo.head())), true)
    } finally {
      cleanup()
    }
  })

  test('--allow-failures updates the map past a recorded test failure, and owes it', () => {
    for (const command of ['finish', 'collect'] as const) {
      const { repo, root, a, spec, runner, cleanup } = prepared()
      try {
        const log = join(root, '.cbd', 'log.ndjson')
        assert.equal(invoke(root, 'build').code, EXIT.ok)
        repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
        repo.commit('swap')
        const failing = [node, runner, log, a, spec, '1', '', 'adds']
        let done
        if (command === 'finish') {
          assert.equal(invoke(root, 'begin').code, EXIT.ok)
          assert.equal(invoke(root, 'run', '--', ...failing).code, 1)
          assert.equal(invoke(root, 'finish').code, EXIT.error)
          assert.equal(existsSync(join(mapDir(root), repo.head())), false)
          done = invoke(root, 'finish', '--allow-failures')
        } else {
          done = invoke(root, 'collect', '--allow-failures', '--', ...failing)
        }
        // The command still failed; only the map is updated.
        assert.equal(done.code, 1, `${command}: ${done.err.join('\n')}`)
        assert.equal(existsSync(join(mapDir(root), repo.head())), true, command)
        assert.match(invoke(root, 'select').out.join('\n'), /adds/, command)
      } finally {
        cleanup()
      }
    }
  })

  test('--allow-failures still builds nothing with no recorded failure or no earlier map', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, '.cbd', 'log.ndjson')
      const attempt = (...extra: string[]): number[] => {
        const failing = [node, runner, log, a, spec, '1', ...extra]
        assert.equal(invoke(root, 'begin').code, EXIT.ok)
        assert.equal(invoke(root, 'run', '--', ...failing).code, 1)
        return [
          invoke(root, 'finish', '--allow-failures').code,
          invoke(root, 'collect', '--allow-failures', '--', ...failing).code,
        ]
      }
      // No earlier map: a spec that failed to load would be missing from a first one.
      assert.deepEqual(attempt('', 'adds'), [EXIT.error, 1])
      assert.equal(existsSync(mapDir(root)), false)

      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      repo.commit('swap')
      // Exited 1 with every test passing: whatever broke is not in the shard.
      assert.deepEqual(attempt(), [EXIT.error, 1])
      assert.equal(existsSync(join(mapDir(root), repo.head())), false)
    } finally {
      cleanup()
    }
  })

  test('finish refuses a moved HEAD and a dirty tree, and run without begin is refused', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      const log = join(root, '.cbd', 'log.ndjson')
      const run = (): number => invoke(root, 'run', '--', node, runner, log, a, spec).code
      assert.equal(run(), EXIT.error)

      assert.equal(invoke(root, 'begin').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      assert.equal(run(), EXIT.ok)
      const dirty = invoke(root, 'finish')
      assert.equal(dirty.code, EXIT.error)
      assert.match(dirty.err.join('\n'), /no map built.*src[\\/]a\.ts/)

      repo.commit('moved')
      const moved = invoke(root, 'finish')
      assert.equal(moved.code, EXIT.error)
      assert.match(moved.err.join('\n'), /HEAD moved/)
      assert.equal(existsSync(mapDir(root)), false)
    } finally {
      cleanup()
    }
  })

  test('finish names the selected tests no command ran', () => {
    const { repo, root, a, spec, runner, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      repo.commit('swap')
      assert.equal(invoke(root, 'begin').code, EXIT.ok)
      // A command that records a shard with no tests in it.
      const empty = join(root, '.cbd', 'empty.mjs')
      writeFileSync(
        empty,
        "import { writeFileSync } from 'node:fs'\n" +
          "const records = [{ type: 'shard', version: 2, commit: process.env.CBD_COMMIT, pid: 1, startedAt: 'T0' }, " +
          "{ type: 'end', tests: 0, finishedAt: 'T1' }]\n" +
          "writeFileSync(process.env.CBD_SHARD, records.map((r) => JSON.stringify(r)).join('\\n') + '\\n')\n",
      )
      assert.equal(invoke(root, 'run', '--', node, empty).code, EXIT.ok)
      const done = invoke(root, 'finish', '--no-build')
      assert.equal(done.code, EXIT.ok, done.err.join('\n'))
      assert.deepEqual(
        done.out.filter((line) => line.startsWith('selected and not run:')).length,
        2,
      )
      // `--no-build` keeps the session, so the same runs can be judged again.
      assert.equal(invoke(root, 'finish', '--no-build', '--require-selected').code, EXIT.error)
      const collected = (...flags: string[]): number =>
        invoke(root, 'collect', '--no-build', ...flags, '--', node, empty).code
      assert.equal(collected(), EXIT.ok)
      assert.equal(collected('--require-selected'), EXIT.error)
      const log = join(root, '.cbd', 'log.ndjson')
      assert.equal(invoke(root, 'collect', '--no-build', '--require-selected', '--', node, runner, log, a, spec).code, EXIT.ok)
      assert.ok(a && spec && runner)
    } finally {
      cleanup()
    }
  })
})

test.group('--no-select over a command that leaves a suite out', () => {
  const node = process.execPath
  const kept = (root: string, head: string): number =>
    (JSON.parse(readFileSync(join(mapDir(root), head, 'map.json'), 'utf8')) as { tests: unknown[] }).tests.length

  test('neither finish nor collect replaces the map with the narrower run', () => {
    const { repo, root, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      const empty = join(root, '.cbd', 'empty.mjs')
      writeFileSync(
        empty,
        "import { writeFileSync } from 'node:fs'\n" +
          "const records = [{ type: 'shard', version: 2, commit: process.env.CBD_COMMIT, pid: 1, startedAt: 'T0' }, " +
          "{ type: 'end', tests: 0, finishedAt: 'T1' }]\n" +
          "writeFileSync(process.env.CBD_SHARD, records.map((r) => JSON.stringify(r)).join('\\n') + '\\n')\n",
      )

      assert.equal(invoke(root, 'begin', '--no-select').code, EXIT.ok)
      assert.equal(invoke(root, 'run', '--', node, empty).code, EXIT.ok)
      const done = invoke(root, 'finish')
      assert.equal(done.code, EXIT.ok, done.err.join('\n'))
      assert.equal(kept(root, repo.head()), 2)

      const collected = invoke(root, 'collect', '--no-select', '--', node, empty)
      assert.equal(collected.code, EXIT.ok, collected.err.join('\n'))
      assert.equal(kept(root, repo.head()), 2)
    } finally {
      cleanup()
    }
  })
})

test.group('cbd verify and select --against', () => {
  const node = process.execPath

  test('verify names a failing test the selection would have skipped', () => {
    const { repo, root, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      const suite = join(root, '.cbd', 'suite.mjs')
      const write = (title: string): void =>
        writeFileSync(
          suite,
          "import { writeFileSync } from 'node:fs'\n" +
            "const records = [{ type: 'shard', version: 2, commit: process.env.CBD_COMMIT, pid: 1, startedAt: 'T0' }, " +
            `{ type: 'test', index: 0, title: ${JSON.stringify(title)}, file: null, status: 'failed', touches: [] }, ` +
            "{ type: 'end', tests: 1, finishedAt: 'T1' }]\n" +
            "writeFileSync(process.env.CBD_SHARD, records.map((r) => JSON.stringify(r)).join('\\n') + '\\n')\n" +
            'process.exitCode = 1\n',
        )
      const verify = (): { code: number; missed: Array<{ title: string }> } => {
        const answer = invoke(root, 'verify', '--format', 'json', '--', node, suite)
        const report = JSON.parse(answer.out.join('\n')) as { missed: Array<{ title: string }> }
        return { code: answer.code, missed: report.missed }
      }

      write('never recorded')
      assert.deepEqual(verify(), { code: EXIT.error, missed: [{ file: null, title: 'never recorded' }] })

      const selected = JSON.parse(invoke(root, 'select', '--format', 'json').out.join('\n')) as {
        selected: Array<{ title: string }>
      }
      write(selected.selected[0]!.title)
      const hit = invoke(root, 'verify', '--', node, suite)
      assert.equal(existsSync(join(root, '.cbd', 'verify')), false)
      // A record that names no file is matched by title.
      assert.equal(hit.code, EXIT.ok, hit.out.join('\n') + hit.err.join('\n'))

      // Shadow mode keeps the command's own status, and the history keeps the miss.
      write('never recorded')
      assert.equal(invoke(root, 'verify', '--shadow', '--', node, suite).code, 1)
      writeFileSync(suite, 'process.exitCode = 7\n')
      const quiet = invoke(root, 'verify', '--shadow', '--', node, suite)
      assert.equal(quiet.code, 7)
      assert.match(quiet.err.join('\n'), /nothing was verified/)
      const history = JSON.parse(invoke(root, 'stats', '--selections', '--format', 'json').out.join('\n')) as {
        verified: { runs: number; withMiss: number; missed: number }
      }
      assert.deepEqual(
        [history.verified.runs, history.verified.withMiss, history.verified.missed],
        [3, 2, 2],
      )

      writeFileSync(suite, 'process.exitCode = 1\n')
      const silent = invoke(root, 'verify', '--', node, suite)
      assert.equal(silent.code, EXIT.error)
      assert.match(silent.err.join('\n'), /nothing was verified/)
    } finally {
      cleanup()
    }
  })

  test('--commit takes a short sha or a ref', () => {
    const { repo, root, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      for (const commit of ['HEAD', repo.head().slice(0, 10)]) {
        const answer = invoke(root, 'doctor', '--commit', commit)
        assert.equal(answer.code, EXIT.ok, answer.err.join('\n'))
      }
    } finally {
      cleanup()
    }
  })

  test('verify counts each test once when a service records beside it', () => {
    const { repo, root, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      const suite = join(root, '.cbd', 'suite.mjs')
      writeFileSync(
        suite,
        "import { writeFileSync } from 'node:fs'\n" +
          'for (const role of [undefined, \'service\']) {\n' +
          "  const records = [{ type: 'shard', version: 2, commit: process.env.CBD_COMMIT, pid: 1, startedAt: 'T0', role }, " +
          "{ type: 'test', index: 0, title: 'fails', file: null, status: 'failed', touches: [] }, " +
          "{ type: 'end', tests: 1, finishedAt: 'T1' }]\n" +
          "  const path = process.env.CBD_SHARD.replace(/\\.ndjson$/, (role ? '.service' : '') + '.ndjson')\n" +
          "  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\\n') + '\\n')\n" +
          '}\n' +
          'process.exitCode = 1\n',
      )
      const answer = invoke(root, 'verify', '--format', 'json', '--', node, suite)
      const report = JSON.parse(answer.out.join('\n')) as { ran: number; failed: unknown[] }
      assert.deepEqual([report.ran, report.failed], [1, [{ file: null, title: 'fails' }]])
    } finally {
      cleanup()
    }
  })

  test('verify gives no verdict when a spec the selection skips recorded nothing and the run failed', () => {
    const { repo, root, a, spec, cleanup } = prepared()
    try {
      const other = join(root, 'tests/other.spec.ts')
      repo.write('tests/other.spec.ts', '// other\n')
      const commit = repo.commit('other')
      // Rewrites the fixture's shard for the new commit, with a second spec beside it.
      writeFileSync(
        join(root, '.cbd', 'shards', 'run.ndjson'),
        shardText(commit, [
          { title: 'adds', file: spec, touches: [[a, 'add@0', 1, 3]] },
          { title: 'other', file: other, touches: [[other, 'helper@0', 1, 1]] },
        ]),
      )
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      const suite = join(root, '.cbd', 'suite.mjs')
      const verify = (...alsoRan: string[]) => {
        const records = [
          { type: 'shard', version: 2, pid: 1, startedAt: 'T0' },
          { type: 'test', index: 0, title: 'adds', file: spec, status: 'failed', touches: {} },
          ...alsoRan.map((file) => ({ type: 'test', index: 1, title: 'other', file, status: 'passed', touches: {} })),
          { type: 'end', tests: 1 + alsoRan.length, finishedAt: 'T1' },
        ]
        writeFileSync(
          suite,
          "import { writeFileSync } from 'node:fs'\n" +
            `const records = ${JSON.stringify(records)}\n` +
            'records[0].commit = process.env.CBD_COMMIT\n' +
            "writeFileSync(process.env.CBD_SHARD, records.map((r) => JSON.stringify(r)).join('\\n') + '\\n')\n" +
            'process.exitCode = 1\n',
        )
        return invoke(root, 'verify', '--', node, suite)
      }

      const unknown = verify()
      assert.equal(unknown.code, EXIT.error)
      assert.match(unknown.err.join('\n'), /nothing was verified.*other\.spec\.ts/s)
      const known = verify(other)
      assert.equal(known.code, EXIT.ok, known.out.join('\n') + known.err.join('\n'))
    } finally {
      cleanup()
    }
  })

  test('collect --repeat unions what each run of one command reached', () => {
    const { repo, root, spec, cleanup } = prepared()
    try {
      repo.write('src/b.ts', 'export function sub(a, b) {\n  return a - b;\n}\n')
      repo.write('src/c.ts', 'export function mul(a, b) {\n  return a * b;\n}\n')
      const commit = repo.commit('b and c')
      const adapter = import.meta.resolve('@spikedpunch/cbd/adapter')
      const suite = join(root, '.cbd', 'suite.mjs')
      const count = join(root, '.cbd', 'count')
      // Run n records the nth recording, so only a repeat sees both functions.
      const recordings = ['src/b.ts', 'src/c.ts'].map((file, index) =>
        shardText(commit, [
          { title: 'adds', file: spec, touches: [[join(root, file), `${index === 0 ? 'sub' : 'mul'}@0`, 1, 3]] },
        ]),
      )
      writeFileSync(
        suite,
        `import { FileSink } from ${JSON.stringify(adapter)}\n` +
          "import { existsSync, readFileSync, writeFileSync } from 'node:fs'\n" +
          `const count = ${JSON.stringify(count)}\n` +
          "const run = existsSync(count) ? Number(readFileSync(count, 'utf8')) : 0\n" +
          'writeFileSync(count, String(run + 1))\n' +
          'const sink = new FileSink(process.env.CBD_SHARD)\n' +
          'sink.reset()\n' +
          `for (const line of ${JSON.stringify(recordings)}[run % 2].trim().split('\\n')) sink.append(line)\n` +
          'process.exitCode = run === 2 ? 3 : 0\n',
      )
      const done = invoke(root, 'collect', '--no-select', '--repeat', '2', '--', node, suite)
      assert.equal(done.code, EXIT.ok, done.err.join('\n'))
      const { map } = loadMap(root, commit)
      assert.equal(map.tests.length, 1)
      assert.deepEqual(
        ['sub', 'mul'].filter((name) => JSON.stringify(map.files).includes(`${name}@0`)),
        ['sub', 'mul'],
      )
      const varied = invoke(root, 'build', '--variance')
      assert.match(varied.out.join('\n'), /variance: 2 links not in every recording, over 1 test .*\n {2}tests[\\/]a\.spec\.ts: 2 links in 1 test/)
      // The third run fails: its status is the answer, and no fourth run happens.
      assert.equal(invoke(root, 'collect', '--no-select', '--repeat', '3', '--', node, suite).code, 3)
      assert.equal(readFileSync(count, 'utf8'), '3')
    } finally {
      cleanup()
    }
  })

  test('select --against shows what only one of two maps chooses', () => {
    const { repo, root, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      const first = repo.head()
      execFileSync('git', ['commit', '--allow-empty', '-qm', 'second'], { cwd: root })
      const second = repo.head()
      const log = join(root, '.cbd', 'log.ndjson')
      assert.equal(invoke(root, 'collect', '--no-select', '--', node, join(root, 'runner.mjs'), log, join(root, 'src/a.ts'), join(root, 'tests/a.spec.ts')).code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')

      const answer = invoke(root, 'select', '--commit', first, '--against', second, '--format', 'json')
      assert.equal(answer.code, EXIT.ok, answer.err.join('\n'))
      const report = JSON.parse(answer.out.join('\n')) as {
        since: string
        base: { commit: string; selected: number }
        against: { commit: string }
        onlyBase: unknown[]
        onlyAgainst: unknown[]
      }
      assert.deepEqual([report.since, report.base.commit, report.against.commit], [first, first, second])
      assert.ok(report.base.selected > 0)
      assert.equal(invoke(root, 'select', '--against', second).code, EXIT.usage)
    } finally {
      cleanup()
    }
  })
})

test.group('cbd doctor', () => {
  test('names what a map owes and what it was built from', () => {
    const { repo, root, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      const codes = (): string[] => {
        const answer = invoke(root, 'doctor', '--format', 'json')
        assert.equal(answer.code, EXIT.ok, answer.err.join('\n'))
        return (JSON.parse(answer.out.join('\n')) as { findings: Array<{ code: string }> }).findings.map(
          (finding) => finding.code,
        )
      }
      assert.deepEqual(codes(), [])

      repo.write('notes.txt', 'x\n')
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      assert.deepEqual(codes(), ['dirty-map'])
      assert.match(invoke(root, 'doctor').out.join('\n'), /dirty-map: .*\n  notes\.txt/)
    } finally {
      cleanup()
    }
  })
})

test.group('cbd stats --selections', () => {
  test('counts the selections that answered all, and why', () => {
    const { repo, root, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      assert.equal(invoke(root, 'select').code, EXIT.ok)
      assert.equal(invoke(root, 'select', '--change', 'src/a.ts:1').code, EXIT.ok)
      repo.write('src/new.ts', 'export const x = 1\n')
      assert.equal(invoke(root, 'select').code, EXIT.all)

      const answer = invoke(root, 'stats', '--selections', '--format', 'json')
      assert.deepEqual(JSON.parse(answer.out.join('\n')), {
        selections: 2,
        all: 1,
        verified: { runs: 0, subsets: 0, withMiss: 0, missed: 0 },
        causes: [{ why: 'unknown-file', selections: 1, files: [join('src', 'new.ts')] }],
      })
    } finally {
      cleanup()
    }
  })
})

test.group('selected and not run', () => {
  test('collect says why each selected test did not run', () => {
    const { repo, root, spec, cleanup } = prepared()
    try {
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
      const selected = JSON.parse(invoke(root, 'select', '--format', 'json').out.join('\n')) as {
        selected: Array<{ title: string }>
      }
      const [first, second] = selected.selected.map((entry) => entry.title)
      const runner = join(root, '.cbd', 'partial.mjs')
      writeFileSync(
        runner,
        "import { writeFileSync } from 'node:fs'\n" +
          "const records = [{ type: 'shard', version: 2, commit: process.env.CBD_COMMIT, pid: 1, startedAt: 'T0' }, " +
          `{ type: 'test', index: 0, title: ${JSON.stringify(first)}, file: ${JSON.stringify(spec)}, status: 'skipped', touches: [] }, ` +
          `{ type: 'declared', file: ${JSON.stringify(spec)}, titles: [${JSON.stringify(first)}] }, ` +
          "{ type: 'end', tests: 1, finishedAt: 'T1' }]\n" +
          "writeFileSync(process.env.CBD_SHARD, records.map((r) => JSON.stringify(r)).join('\\n') + '\\n')\n",
      )
      const answer = invoke(root, 'collect', '--no-build', '--', process.execPath, runner)
      assert.equal(answer.code, EXIT.ok, answer.err.join('\n'))
      const lines = answer.out.filter((line) => line.startsWith('selected and not run:')).sort()
      assert.equal(lines.length, 2, answer.out.join('\n'))
      assert.ok(lines.some((line) => line.endsWith(`> ${first!} (skipped)`)), lines.join('\n'))
      assert.ok(
        lines.some((line) => line.includes(`> ${second!} (its file no longer declares it`)),
        lines.join('\n'),
      )
    } finally {
      cleanup()
    }
  })
})

test.group('cbd update', () => {
  const node = process.execPath
  type Fixture = ReturnType<typeof prepared>
  /** `{suite}` is the runner's seventh argument, which it ignores. */
  const update = (fixture: Fixture, flags: string[], exit = '', failed = '') => {
    const { root, a, spec, runner } = fixture
    const log = join(root, '.cbd', 'log.ndjson')
    return invoke(root, 'update', ...flags, '--', node, runner, log, a, spec, exit, '', failed, '{suite}')
  }
  const ran = (out: string[]): string[] =>
    out.flatMap((line) => /^(\S+): recorded/.exec(line)?.[1] ?? [])
  const swap = ({ repo }: Fixture): string => {
    repo.write('src/a.ts', 'export function add(a, b) {\n  return b + a;\n}\n')
    return repo.commit('swap')
  }
  const suites = ['--suite', 'edge:unit=tests/**', '--suite', 'other=elsewhere/**']

  test('runs the suites that have a selected test, and no other, then updates the map', () => {
    const fixture = prepared()
    try {
      assert.equal(invoke(fixture.root, 'build').code, EXIT.ok)
      const commit = swap(fixture)
      const done = update(fixture, suites)
      assert.equal(done.code, EXIT.ok, done.err.join('\n'))
      assert.deepEqual(ran(done.out), ['edge-unit'])
      assert.equal(existsSync(join(mapDir(fixture.root), commit)), true)

      // Nothing changed since: nothing to run.
      const idle = update(fixture, suites)
      assert.equal(idle.code, EXIT.ok, idle.err.join('\n'))
      assert.deepEqual(ran(idle.out), [])
    } finally {
      fixture.cleanup()
    }
  })

  // Left out of a full run, a suite's tests would be carried to the new commit
  // without being owed, and nothing would select them for this change again.
  test('runs every suite when the answer is all, and refuses a table that leaves one out', () => {
    const fixture = prepared()
    try {
      const { repo, root } = fixture
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('src/new.ts', 'export const added = 1\n')
      const commit = repo.commit('unmapped')
      const uncovered = update(fixture, ['--suite', 'other=elsewhere/**'])
      assert.equal(uncovered.code, EXIT.error)
      assert.match(uncovered.err.join('\n'), /every test has to run.*in no suite: tests[\\/]a\.spec\.ts/)
      assert.deepEqual(ran(uncovered.out), [])
      assert.equal(existsSync(join(mapDir(root), commit)), false)

      const done = update(fixture, suites)
      assert.equal(done.code, EXIT.ok, done.err.join('\n'))
      assert.deepEqual(ran(done.out), ['edge-unit', 'other'])
    } finally {
      fixture.cleanup()
    }
  })

  test('does not start a suite whose spec files were all deleted, when running everything', () => {
    const fixture = prepared()
    try {
      const { repo, root } = fixture
      repo.write('gone/x.spec.ts', 'export {}\n')
      const second = repo.commit('a second suite')
      writeFileSync(
        join(root, '.cbd', 'shards', 'run.ndjson'),
        shardText(second, [
          { title: 'adds', file: fixture.spec, touches: [[fixture.a, 'add@0', 1, 3]] },
        ]),
      )
      const mapped = invoke(root, 'build')
      assert.equal(mapped.code, EXIT.ok, mapped.err.join('\n'))
      rmSync(join(root, 'gone'), { recursive: true })
      repo.write('src/new.ts', 'export const added = 1\n')
      repo.commit('delete it')
      const done = update(fixture, [...suites, '--suite', 'gone=gone/**'])
      assert.equal(done.code, EXIT.ok, [...done.out, ...done.err].join('\n'))
      assert.deepEqual(ran(done.out), ['edge-unit', 'other'])
    } finally {
      fixture.cleanup()
    }
  })

  test('runs an edited spec whole, so a test the edit added runs now', () => {
    const fixture = prepared()
    try {
      const { repo, root } = fixture
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('tests/a.spec.ts', "import { add } from '../src/a.js'\n// a new test\n")
      repo.commit('edit the spec')
      assert.equal(update(fixture, suites).code, EXIT.ok)
      const selection = JSON.parse(logOf(join(root, '.cbd', 'log.ndjson')).selectionContent!) as {
        files?: string[]
      }
      assert.deepEqual(selection.files, [fixture.spec])
    } finally {
      fixture.cleanup()
    }
  })

  test('a new spec no command ran is reported, stays selected, and has to be in a suite', () => {
    const fixture = prepared()
    try {
      const { repo, root } = fixture
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      repo.write('tests/new.spec.ts', "test('new', () => {})\n")
      repo.commit('add a spec')
      const done = update(fixture, [...suites, '--require-selected'])
      assert.equal(done.code, EXIT.error)
      assert.match(done.out.join('\n'), /never run, selected whole until it does: tests[\\/]new\.spec\.ts/)
      // Any change in scope selects it, though nothing links it to the change.
      swap(fixture)
      const selected = invoke(root, 'select', '--format', 'json').out.join('\n')
      assert.match(selected, /"unfinished"/)

      repo.write('src/new.ts', 'export const added = 1\n')
      repo.commit('unmapped')
      const refused = update(fixture, ['--suite', 'one=tests/a.spec.ts'])
      assert.equal(refused.code, EXIT.error)
      assert.match(refused.err.join('\n'), /in no suite: tests[\\/]new\.spec\.ts/)
    } finally {
      fixture.cleanup()
    }
  })

  // A runner given a suite with no spec left exits 1, which would block every later update.
  test('does not run a suite whose specs were all deleted, nor call its tests unexplained', () => {
    const fixture = prepared()
    try {
      const { repo, root } = fixture
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      rmSync(fixture.spec)
      repo.commit('delete the spec')
      for (const table of [suites, ['--suite', 'other=elsewhere/**']]) {
        const done = update(fixture, [...table, '--require-selected'], '1')
        assert.equal(done.code, EXIT.ok, done.err.join('\n'))
        assert.deepEqual(ran(done.out), [])
      }
    } finally {
      fixture.cleanup()
    }
  })

  // git's file list passes Node's default output buffer in a large repository.
  test('works in a repository whose file list is over a megabyte', () => {
    // Paths this long pass Windows' limit, and the buffer is the same on every platform.
    if (process.platform === 'win32') return
    const fixture = prepared()
    try {
      const { repo, root } = fixture
      for (let index = 0; index < 5000; index += 1) {
        repo.write(`many/${'n'.repeat(220)}-${String(index)}`, '')
      }
      repo.commit('many files')
      assert.equal(update(fixture, suites).code, EXIT.ok)
      rmSync(fixture.spec)
      repo.commit('delete the spec')
      const done = update(fixture, suites)
      assert.equal(done.code, EXIT.ok, done.err.join('\n'))
    } finally {
      fixture.cleanup()
    }
  })

  test('refuses before running: a dirty tree, tests in no suite, a command without {suite}', () => {
    const fixture = prepared()
    try {
      const { repo, root, a } = fixture
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      swap(fixture)
      const unclaimed = update(fixture, ['--suite', 'other=elsewhere/**'])
      assert.equal(unclaimed.code, EXIT.error)
      assert.match(unclaimed.err.join('\n'), /none of the selected tests is in a suite/)

      repo.write('scratch.txt', 'x')
      const dirty = update(fixture, suites)
      assert.equal(dirty.code, EXIT.error)
      assert.match(dirty.err.join('\n'), /clean tree: scratch\.txt/)
      assert.deepEqual(ran(dirty.out), [])

      assert.equal(invoke(root, 'update', ...suites, '--', node, a).code, EXIT.usage)
      assert.equal(invoke(root, 'update', '--', node, '{suite}').code, EXIT.usage)
      assert.equal(
        invoke(root, 'update', '--suite', 'a:b=x', '--suite', 'a-b=y', '--', node, '{suite}').code,
        EXIT.usage,
      )
    } finally {
      fixture.cleanup()
    }
  })

  // A second `begin` replaces the session. The first update would go on in it and
  // build from whatever commands the other had not wiped.
  test('stops, building nothing, when another session replaces its own', () => {
    const fixture = prepared()
    try {
      const { root, a, spec, runner } = fixture
      const commit = swap(fixture)
      const wrapper = join(root, '.cbd', 'second.mjs')
      mkdirSync(dirname(wrapper), { recursive: true })
      const bin = fileURLToPath(new URL('../../bin/cbd.js', import.meta.url))
      writeFileSync(
        wrapper,
        `import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
if (process.argv.at(-1) === 'edge:unit') {
  execFileSync(process.execPath, [${JSON.stringify(bin)}, 'begin'], { env: { ...process.env, CBD_SELECTION: '' } })
  mkdirSync(dirname(process.env.CBD_SHARD), { recursive: true })
}
await import(${JSON.stringify(pathToFileURL(join(root, runner)).href)})
`,
      )
      const log = join(root, '.cbd', 'log.ndjson')
      const done = invoke(root, 'update', ...suites, '--', node, wrapper, log, a, spec, '0', '', '', '{suite}')
      assert.equal(done.code, EXIT.error)
      assert.match(done.err.join('\n'), /replaced this session/)
      assert.equal(existsSync(join(mapDir(root), commit)), false)
    } finally {
      fixture.cleanup()
    }
  })

  // `finish` refuses a map of uncommitted data, so say so before the suites run.
  test('refuses a changed file outside the root that the map saw run, before running', () => {
    const { repo, cleanup } = prepared()
    try {
      repo.write('app/src/a.ts', 'export function add(a, b) {\n  return a + b;\n}\n')
      repo.write('lib/b.ts', 'export function sub(a, b) {\n  return a - b;\n}\n')
      repo.write('app/.gitignore', '.cbd/\n')
      repo.write('app/cbd.config.json', '{}\n')
      const first = repo.commit('nested')
      const root = join(repo.root, 'app')
      const spec = join(root, 'a.spec.ts')
      mkdirSync(join(root, '.cbd', 'shards'), { recursive: true })
      writeFileSync(
        join(root, '.cbd', 'shards', 'a.ndjson'),
        shardText(first, [{ title: 'adds', file: spec, touches: [[join(repo.root, 'lib/b.ts'), 'sub@0', 1, 3]] }]),
      )
      const mapped = invoke(root, 'build')
      assert.equal(mapped.code, EXIT.ok, mapped.err.join('\n'))
      // One it never saw run is none of its business.
      repo.write('lib/unrelated.ts', 'export const x = 1\n')
      const other = invoke(root, 'update', '--suite', 'all=**', '--', node, '-e', '', '{suite}')
      assert.doesNotMatch(other.err.join('\n'), /clean tree/)
      assert.deepEqual(ran(other.out), ['all'])
      repo.write('lib/b.ts', 'export function sub(a, b) {\n  return -(b - a);\n}\n')
      const done = invoke(root, 'update', '--suite', 'all=**', '--', node, '-e', '', '{suite}')
      assert.equal(done.code, EXIT.error)
      assert.match(done.err.join('\n'), /clean tree.*lib[\\/]b\.ts/)
      assert.deepEqual(ran(done.out), [])
    } finally {
      cleanup()
    }
  })

  // Compiled test files are not there until a command builds them. Missing is not
  // deleted: left out of a full run, their suite's tests would drop from the map.
  test('refuses a full run whose table leaves out compiled tests not built yet', () => {
    const { repo, root, cleanup } = prepared()
    try {
      repo.write('.gitignore', '.cbd/\ndist/\n')
      repo.write('old.spec.ts', 'export {}\n')
      const first = repo.commit('ignore dist')
      const compiled = join(root, 'dist', 'b.spec.js')
      repo.write('dist/b.spec.js', 'export {}\n')
      mkdirSync(join(root, '.cbd', 'shards'), { recursive: true })
      writeFileSync(
        join(root, '.cbd', 'shards', 'a.ndjson'),
        shardText(first, [
          { title: 'adds', file: compiled, touches: [[join(root, 'src/a.ts'), 'add@0', 1, 3]] },
          { title: 'old', file: join(root, 'old.spec.ts'), touches: [] },
        ]),
      )
      assert.equal(invoke(root, 'build').code, EXIT.ok)
      rmSync(join(root, 'old.spec.ts'))
      rmSync(join(root, 'dist'), { recursive: true })
      repo.write('src/new.ts', 'export const added = 1\n')
      repo.commit('unmapped')
      const done = invoke(root, 'update', '--suite', 'other=elsewhere/**', '--', node, '-e', '', '{suite}')
      assert.equal(done.code, EXIT.error)
      assert.match(done.err.join('\n'), /every test has to run.*dist[\\/]b\.spec\.js/)
      assert.doesNotMatch(done.err.join('\n'), /old\.spec/)
      assert.deepEqual(ran(done.out), [])
    } finally {
      cleanup()
    }
  })

  test('--allow-failures updates the map past a failing test and still exits non-zero', () => {
    const fixture = prepared()
    try {
      assert.equal(invoke(fixture.root, 'build').code, EXIT.ok)
      const commit = swap(fixture)
      const refused = update(fixture, suites, '1', 'adds')
      assert.equal(refused.code, EXIT.error)
      assert.equal(existsSync(join(mapDir(fixture.root), commit)), false)

      const done = update(fixture, [...suites, '--allow-failures'], '1', 'adds')
      assert.equal(done.code, EXIT.error)
      assert.equal(existsSync(join(mapDir(fixture.root), commit)), true)
    } finally {
      fixture.cleanup()
    }
  })
})
