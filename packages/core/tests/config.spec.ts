/**
 * `cbd.config.json` — the one committed file (CBD.md §9.3).
 *
 * The loader is where a typo becomes a wrong selection, so the invalid cases matter
 * as much as the valid one: an unknown key is refused rather than ignored, and a
 * policy value outside the two the selector implements is refused too.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from '../src/paths.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import { configPath, envConfig, loadConfig, loadConfigFile, parseConfig } from '../src/config.js'

function tempRoot(): { root: string; cleanup: () => void } {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-config-')))
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test.group('cbd.config.json', () => {
  test('a full file becomes an absolute-glob select config', () => {
    const { root, cleanup } = tempRoot()
    try {
      const config = parseConfig(
        {
          $schema: './node_modules/@spikedpunch/cbd/cbd.config.schema.json',
          include: ['src/**'],
          exclude: ['**/*.d.ts'],
          alwaysAll: ['pnpm-lock.yaml', '**/package.json'],
          sharedState: ['src/clock.ts', 'src/state/**'],
          alwaysSelect: [
            {
              tests: ['tests/drain.spec.ts', 'tests/pipeline.spec.ts > no import outside the package'],
              when: ['edge/pipeline/src/**'],
            },
          ],
          unknownPolicy: 'all',
          unknownPolicyFor: [{ paths: ['tools/**'], policy: 'ignore' }],
          betweenPolicy: 'ignore',
          testFiles: ['**/*.spec.ts'],
          testFilePolicy: 'known',
          maxAgeCommits: 50,
          strict: true,
          stateDir: 'build/cbd',
          mapsDir: '../shared/maps',
        },
        root,
      )

      assert.equal(config.root, root)
      assert.equal(config.stateDir, 'build/cbd')
      assert.equal(config.mapsDir, '../shared/maps')
      const select = config.select!
      assert.equal(select.unknownPolicy, 'all')
      assert.deepEqual(select.unknownPolicyFor, [
        { paths: [join(root, 'tools/**')], policy: 'ignore' },
      ])
      assert.equal(select.betweenPolicy, 'ignore')
      assert.equal(select.testFilePolicy, 'known')
      assert.equal(select.maxAgeCommits, 50)
      assert.equal(select.strict, true)
      assert.deepEqual(select.alwaysAll, [join(root, 'pnpm-lock.yaml'), join(root, '**/package.json')])
      assert.deepEqual(select.sharedState, [join(root, 'src/clock.ts'), join(root, 'src/state/**')])
      assert.deepEqual(select.alwaysSelect, [
        {
          tests: [
            { file: join(root, 'tests/drain.spec.ts') },
            { file: join(root, 'tests/pipeline.spec.ts'), title: 'no import outside the package' },
          ],
          when: [join(root, 'edge/pipeline/src/**')],
        },
      ])

      // include and exclude are one predicate over the map's absolute keys.
      assert.equal(select.include!(join(root, 'src/a.ts')), true)
      assert.equal(select.include!(join(root, 'src/types.d.ts')), false)
      assert.equal(select.include!(join(root, 'docs/readme.md')), false)

      // A test file glob is absolute too, and matches at any depth.
      assert.equal(select.testFiles!.join(','), join(root, '**/*.spec.ts'))
    } finally {
      cleanup()
    }
  })

  test('globs are built against the canonical root', () => {
    // `tmpdir()` sits behind a symlink on macOS. Building include globs from the
    // raw spelling made every real change miss and select nothing.
    const raw = mkdtempSync(join(tmpdir(), 'cbd-config-link-'))
    try {
      const config = parseConfig({ include: ['src/**'] }, raw)
      const canonical = realpath(raw)
      assert.equal(config.root, canonical)
      assert.equal(config.select!.include!(join(canonical, 'src/a.ts')), true)
      assert.equal(config.select!.include!(join(canonical, 'docs/a.md')), false)
    } finally {
      rmSync(raw, { recursive: true, force: true })
    }
  })

  test('an empty file is the safe default', () => {
    const { root, cleanup } = tempRoot()
    try {
      const config = parseConfig({}, root)
      assert.deepEqual(config, { root })
    } finally {
      cleanup()
    }
  })

  test('emitCheck maps globs to a tsconfig and the compiler version it pins', () => {
    const { root, cleanup } = tempRoot()
    try {
      const config = parseConfig(
        {
          emitCheck: {
            'sdk/src/**': { tsconfig: 'sdk/tsconfig.test.json', typescript: '5.9.3' },
            'lib/**': { tsconfig: 'tsconfig.json', typescript: '5.8.3' },
          },
        },
        root,
      )
      assert.deepEqual(config.select?.emitCheck, [
        { glob: join(root, 'sdk/src/**'), tsconfig: join(root, 'sdk/tsconfig.test.json'), typescript: '5.9.3' },
        { glob: join(root, 'lib/**'), tsconfig: join(root, 'tsconfig.json'), typescript: '5.8.3' },
      ])
    } finally {
      cleanup()
    }
  })

  test('emitCheck requires the exact compiler version; the bare tsconfig string is refused', () => {
    const { root, cleanup } = tempRoot()
    try {
      assert.throws(() => parseConfig({ emitCheck: ['src/**'] }, root), /"emitCheck" must be an object/)
      assert.throws(
        () => parseConfig({ emitCheck: { 'src/**': 'tsconfig.json' } }, root),
        /pin the exact typescript version/,
      )
      assert.throws(
        () => parseConfig({ emitCheck: { 'src/**': { tsconfig: 'tsconfig.json' } } }, root),
        /pin the exact typescript version/,
      )
      assert.throws(
        () => parseConfig({ emitCheck: { 'src/**': { tsconfig: 'tsconfig.json', typescript: '^5.9.0' } } }, root),
        /exact typescript version/,
      )
      assert.throws(
        () => parseConfig({ emitCheck: { 'src/**': { tsconfig: '', typescript: '5.9.3' } } }, root),
        /"emitCheck"/,
      )
    } finally {
      cleanup()
    }
  })

  test('a validation error names the file that was loaded, not <root>/cbd.config.json', () => {
    const { root, cleanup } = tempRoot()
    try {
      const other = join(root, 'elsewhere.json')
      writeFileSync(other, JSON.stringify({ includ: ['src/**'] }))
      assert.throws(
        () => loadConfigFile(other, root),
        (error: Error) => error.message.includes(other) && !error.message.includes('cbd.config.json'),
      )
    } finally {
      cleanup()
    }
  })

  test('an unknown key is refused rather than ignored', () => {
    const { root, cleanup } = tempRoot()
    try {
      assert.throws(() => parseConfig({ includ: ['src/**'] }, root), /unknown key "includ"/)
    } finally {
      cleanup()
    }
  })

  test('policy and type mistakes are named', () => {
    const { root, cleanup } = tempRoot()
    try {
      assert.throws(() => parseConfig({ unknownPolicy: 'maybe' }, root), /"unknownPolicy" must be/)
      assert.throws(
        () => parseConfig({ testFilePolicy: 'every' }, root),
        /"testFilePolicy" must be "known", "file" or "all"/,
      )
      assert.throws(() => parseConfig({ include: 'src/**' }, root), /"include" must be an array/)
      assert.throws(() => parseConfig({ maxAgeCommits: -1 }, root), /non-negative integer/)
      assert.throws(() => parseConfig({ maxAgeCommits: 1.5 }, root), /non-negative integer/)
      assert.throws(() => parseConfig({ strict: 'yes' }, root), /"strict" must be a boolean/)
      assert.throws(() => parseConfig(null, root), /must contain a JSON object/)
    } finally {
      cleanup()
    }
  })

  test('mapsDir is a non-empty string when present', () => {
    const { root, cleanup } = tempRoot()
    try {
      assert.throws(() => parseConfig({ mapsDir: '' }, root), /"mapsDir" must be a non-empty string/)
      assert.throws(() => parseConfig({ mapsDir: 1 }, root), /"mapsDir" must be a non-empty string/)
    } finally {
      cleanup()
    }
  })

  test('alwaysSelect entries are validated, not dropped when malformed', () => {
    const { root, cleanup } = tempRoot()
    try {
      assert.throws(
        () => parseConfig({ alwaysSelect: 'tests/a.spec.ts' }, root),
        /"alwaysSelect" must be an array/,
      )
      assert.throws(
        () => parseConfig({ alwaysSelect: [{ when: ['src/**'] }] }, root),
        /alwaysSelect\[0\]\.tests must be a non-empty array/,
      )
      assert.throws(
        () => parseConfig({ alwaysSelect: [{ tests: [] }] }, root),
        /alwaysSelect\[0\]\.tests must be a non-empty array/,
      )
      assert.throws(
        () => parseConfig({ alwaysSelect: [{ tests: ['a.spec.ts'], when: [] }] }, root),
        /alwaysSelect\[0\]\.when must not be empty/,
      )
      assert.throws(
        () => parseConfig({ alwaysSelect: [{ tests: ['a.spec.ts'], extra: true }] }, root),
        /alwaysSelect\[0\] has an unknown key "extra"/,
      )
      assert.throws(
        () => parseConfig({ alwaysSelect: [{ tests: ['a.spec.ts > '] }] }, root),
        /empty test title/,
      )
    } finally {
      cleanup()
    }
  })

  test('unknownPolicyFor entries are validated', () => {
    const { root, cleanup } = tempRoot()
    try {
      assert.throws(
        () => parseConfig({ unknownPolicyFor: 'tools/**' }, root),
        /"unknownPolicyFor" must be an array/,
      )
      assert.throws(
        () => parseConfig({ unknownPolicyFor: [{ paths: [] }] }, root),
        /unknownPolicyFor\[0\]\.paths must be a non-empty array/,
      )
      assert.throws(
        () => parseConfig({ unknownPolicyFor: [{ paths: ['a/**'], policy: 'warn' }] }, root),
        /unknownPolicyFor\[0\]\.policy must be "all" or "ignore"/,
      )
      assert.throws(
        () => parseConfig({ unknownPolicyFor: [{ paths: ['a/**'], extra: 1 }] }, root),
        /unknownPolicyFor\[0\] has an unknown key "extra"/,
      )
    } finally {
      cleanup()
    }
  })

  test('granularity: test and group are accepted, anything else is refused', () => {
    const { root, cleanup } = tempRoot()
    try {
      assert.equal(parseConfig({ granularity: 'test' }, root).granularity, 'test')
      assert.equal(parseConfig({ granularity: 'group' }, root).granularity, 'group')
      assert.throws(() => parseConfig({ granularity: 'file' }, root), /must be "test" or "group"/)
    } finally {
      cleanup()
    }
  })

  test('a missing file means defaults; a malformed one is an error', () => {
    const { root, cleanup } = tempRoot()
    try {
      assert.equal(loadConfig(root), undefined)

      writeFileSync(configPath(root), '{ not json')
      assert.throws(() => loadConfig(root), /not valid JSON/)

      writeFileSync(configPath(root), JSON.stringify({ include: ['src/**'] }))
      const loaded = loadConfig(root)!
      assert.equal(loaded.path, configPath(root))
      assert.equal(loaded.config.configFile, realpath(configPath(root)))
      assert.equal(loaded.config.select!.include!(join(root, 'src/a.ts')), true)
    } finally {
      cleanup()
    }
  })

  test('an explicit path reads the same rules against the given root', () => {
    const { root, cleanup } = tempRoot()
    try {
      const path = join(root, 'elsewhere.json')
      writeFileSync(path, JSON.stringify({ exclude: ['**/*.d.ts'] }))

      const loaded = loadConfigFile(path, root)!
      assert.equal(loaded.path, path)
      assert.equal(loaded.config.root, root)
      assert.equal(loaded.config.select!.include!(join(root, 'src/types.d.ts')), false)
      assert.equal(loaded.config.select!.include!(join(root, 'src/a.ts')), true)

      assert.equal(loadConfigFile(join(root, 'absent.json'), root), undefined)
    } finally {
      cleanup()
    }
  })
})

test('stateDir must name a directory under the root', () => {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-state-')))
  try {
    for (const stateDir of ['', '.', '..', '/tmp/elsewhere']) {
      assert.throws(
        () => parseConfig({ stateDir }, root),
        /"stateDir" must name a non-empty directory under the root/,
        stateDir,
      )
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mapsDir must not be the repository root or a parent of it', () => {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-maps-')))
  try {
    for (const mapsDir of ['.', '..', './', root, join(root, '..')]) {
      assert.throws(() => parseConfig({ mapsDir }, root), /"mapsDir" must be a directory of its own/, mapsDir)
    }
    for (const mapsDir of ['maps', '.cbd/maps', '../shared-maps', join(tmpdir(), 'cbd-shared-maps')]) {
      assert.doesNotThrow(() => parseConfig({ mapsDir }, root), mapsDir)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CBD_MAPS_DIR overrides the config file without mutating it', () => {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-maps-env-')))
  try {
    const config = parseConfig({ mapsDir: 'maps' }, root)
    const overridden = envConfig(config, { CBD_MAPS_DIR: '/shared/cbd-maps' })
    assert.equal(overridden.mapsDir, '/shared/cbd-maps')
    assert.equal(config.mapsDir, 'maps')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an absent or empty CBD_MAPS_DIR leaves mapsDir alone', () => {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-maps-env-')))
  try {
    const config = parseConfig({ mapsDir: 'maps' }, root)
    assert.equal(envConfig(config, {}).mapsDir, 'maps')
    assert.equal(envConfig(config, { CBD_MAPS_DIR: '' }).mapsDir, 'maps')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CBD_MAPS_DIR is held to the same root/parent rule as the config key', () => {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-maps-env-')))
  try {
    const config = parseConfig({}, root)
    for (const mapsDir of ['.', '..', root, join(root, '..')]) {
      assert.throws(
        () => envConfig(config, { CBD_MAPS_DIR: mapsDir }),
        /CBD_MAPS_DIR must be a directory of its own/,
        mapsDir,
      )
    }
    assert.equal(
      envConfig(config, { CBD_MAPS_DIR: '../shared-maps' }).mapsDir,
      '../shared-maps',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an empty include or exclude is refused instead of matching nothing', () => {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-include-')))
  try {
    assert.throws(() => parseConfig({ include: [] }, root), /"include" must not be empty/)
    assert.throws(() => parseConfig({ exclude: [] }, root), /"exclude" must not be empty/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('fastRecording is off unless named, and its globs are rooted', () => {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-config-light-')))
  try {
    assert.equal(parseConfig({}, root).fastRecording, undefined)
    assert.deepEqual(parseConfig({ fastRecording: {} }, root).fastRecording, { files: [], slowerThanMs: 1000 })
    assert.deepEqual(
      parseConfig({ fastRecording: { files: ['tests/rules*'], slowerThanMs: 250 } }, root).fastRecording,
      { files: [join(root, 'tests/rules*')], slowerThanMs: 250 },
    )
    for (const bad of [true, [], { file: [] }, { files: 'x' }, { slowerThanMs: -1 }, { slowerThanMs: '1' }]) {
      assert.throws(() => parseConfig({ fastRecording: bad }, root), /fastRecording/, JSON.stringify(bad))
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// An editor validates the file against the shipped schema, so a value the loader
// takes must not be flagged there.
test('the schema offers the granularities the loader accepts', () => {
  const schema = JSON.parse(readFileSync(new URL('../../cbd.config.schema.json', import.meta.url), 'utf8')) as {
    properties: { granularity: { enum: string[] } }
  }
  const { root, cleanup } = tempRoot()
  try {
    assert.deepEqual(schema.properties.granularity.enum, ['test', 'group'])
    for (const granularity of schema.properties.granularity.enum) {
      assert.equal(parseConfig({ granularity }, root).granularity, granularity)
    }
  } finally {
    cleanup()
  }
})
