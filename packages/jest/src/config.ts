/**
 * Selection for Jest, from `CBD_SELECTION`, at config load time.
 *
 * Jest's own `testNamePattern` is the only filter that sees a fully expanded test
 * name — including `test.each`/`describe.each` rows — and the config is loaded
 * before the run, which is early enough to read the selection file. A setup-file
 * wrapper cannot do the same job: `.each` rows bypass it, so a selected row would
 * be skipped silently. `withCbd` therefore translates the selection into one
 * escaped alternation and lets Jest filter.
 *
 * Titles are CBD's `describe > name`; Jest's full name joins the same parts with
 * spaces, so each part is escaped and the separator becomes `\\s+`.
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { titlePartReadings } from '@spikedpunch/cbd/adapter'

const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g

const escapePart = (part: string): string => part.replace(REGEX_SPECIALS, '\\$&')

const OWN_ENVIRONMENT = '@spikedpunch/cbd-jest/environment'

/** Command-line flags that put something else in the environment's or runner's place. */
const OVERRIDES = /^--(env|testEnvironment|testRunner|projects)(=|$)/

/**
 * Whether the CBD environment is certain to run each of these files, so that it can
 * lift the name pattern inside them. A file run by anything else would have its
 * unlisted tests filtered out, so any doubt is a no.
 */
function environmentRuns(config: Record<string, unknown>, files: readonly unknown[]): boolean {
  const { testEnvironment, testRunner, projects, rootDir } = config
  if (projects !== undefined) return false
  if (testRunner !== undefined && !String(testRunner).includes('circus')) return false
  if (process.argv.some((arg) => OVERRIDES.test(arg))) return false
  if (typeof testEnvironment !== 'string') return false
  if (testEnvironment !== OWN_ENVIRONMENT) {
    const base = typeof rootDir === 'string' ? rootDir : process.cwd()
    const named = resolve(base, testEnvironment.replace('<rootDir>', base))
    // Jest loads this as CommonJS; only there is the sibling environment known.
    if (typeof __dirname !== 'string' || named !== join(__dirname, 'environment.cjs')) return false
  }
  return files.every((file) => {
    try {
      // A docblock picks another environment for one file.
      return typeof file === 'string' && !readFileSync(file, 'utf8').includes('@jest-environment')
    } catch {
      return false
    }
  })
}

/** The `testNamePattern` for `CBD_SELECTION`, or `undefined` when no selection is set. */
export function selectionPattern(
  path: string | undefined = process.env.CBD_SELECTION,
  config: Record<string, unknown> = {},
): string | undefined {
  if (path === undefined || path === '') return undefined
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
    version?: unknown
    titles?: unknown
    tests?: unknown
    selected?: unknown
    files?: unknown
  }
  // Version 3 also names whole test files, and `testNamePattern` sees names, not
  // files. The environment lifts it inside those files; without it, everything runs.
  if (parsed.version === 3) {
    if (!Array.isArray(parsed.files) || !environmentRuns(config, parsed.files)) {
      process.stderr.write(
        'cbd: the selection names whole test files, which Jest can only run whole under ' +
          `testEnvironment "${OWN_ENVIRONMENT}"; running every test.\n`,
      )
      return undefined
    }
    parsed.tests = parsed.selected
  }
  // The CLI's `--emit-selection` and `cbd collect` write v2; the older reader
  // accepted only v1, so every subset bridge into Jest aborted.
  let titles: string[]
  if (Array.isArray(parsed.tests)) {
    const entries = parsed.tests as Array<{ title?: unknown } | null>
    if (entries.some((entry) => entry === null || typeof entry !== 'object' || typeof entry.title !== 'string')) {
      throw new Error('cbd: the v2 selection needs { "tests": [{ "file", "title" }] }')
    }
    titles = entries.map((entry) => (entry as { title: string }).title)
  } else if (Array.isArray(parsed.titles) && parsed.titles.every((title) => typeof title === 'string')) {
    titles = parsed.titles as string[]
  } else {
    throw new Error(
      'cbd: the selection must contain { "titles": string[] } or { "version": 2, "tests": [...] }',
    )
  }
  if (titles.length === 0) {
    // Only whole files: no name is selected anywhere else.
    if (parsed.version === 3) return '(?!)'
    throw new Error('cbd: the selection is empty; run without CBD_SELECTION rather than nothing')
  }
  // Anchored: Jest's pattern is unanchored, and `Should throw an error` would
  // otherwise also match `Should throw an error 2`. Every reading of a title is
  // admitted, because a title may itself contain ` > ` and the stored string does
  // not say which occurrences were separators; the extra readings can only
  // over-select.
  const alternatives: string[] = []
  for (const title of titles) {
    for (const parts of titlePartReadings(title)) {
      alternatives.push(parts.map(escapePart).join('\\s+'))
    }
  }
  return `^(?:${alternatives.join('|')})$`
}

/**
 * The project's Jest config with the selection applied.
 *
 * ```js
 * const {withCbd} = require('@spikedpunch/cbd-jest/config');
 * module.exports = withCbd({testEnvironment: '@spikedpunch/cbd-jest/environment', ...});
 * ```
 *
 * A recording or narrowed run also gets cbd's reporter; otherwise the config is
 * returned unchanged.
 */
export function withCbd<T extends Record<string, unknown>>(
  config: T,
): T & { testNamePattern?: string; reporters?: unknown[] } {
  const pattern = selectionPattern(process.env.CBD_SELECTION, config)
  // Only the variable itself: a runner that a test starts holds it and records nothing.
  const shard = process.env.CBD_SHARD || undefined
  if (pattern === undefined && shard === undefined) return config
  if (process.argv.some((arg) => /^--reporters(=|$)/.test(arg))) {
    throw new Error(
      'cbd: --reporters on the command line replaces the reporters in the config, and cbd\'s own ' +
        'with them, which checks the run. List your reporters in the Jest config instead.',
    )
  }
  // The project's own reporters stay.
  const reporters = Array.isArray(config.reporters) ? config.reporters : ['default']
  const options = { guard: pattern !== undefined, ...(shard === undefined ? {} : { shard }) }
  return {
    ...config,
    ...(pattern === undefined ? {} : { testNamePattern: pattern }),
    reporters: [...reporters, [require.resolve('./reporter.cjs'), options]],
  }
}
