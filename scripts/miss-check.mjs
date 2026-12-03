/**
 * The miss oracle: mutate one line of the fixture, run its whole suite, and
 * require every test that stopped passing to be in `select`'s answer.
 *
 * Unlike the hand-written cases, nothing here knows which tests should be
 * selected. It runs on a throwaway copy of `fixture/`, removed on exit.
 *
 * Twice: against a full map, then against a map maintained by incremental updates
 * over recordings of one process per spec file. The second must also select
 * everything a full rebuild of the same commit selects, and widen nothing to
 * "all" that the rebuild narrows.
 *
 *   pnpm -r build && pnpm miss-check
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCbd, loadConfig } from '../packages/core/dist/src/index.js'

const FIXTURE = fileURLToPath(new URL('../fixture', import.meta.url))

const OPERATORS = [
  [/ \+ /g, ' - '],
  [/ - /g, ' + '],
  [/ \* /g, ' / '],
  [/===/g, '!=='],
  [/!==/g, '==='],
  [/ < /g, ' >= '],
  [/ > /g, ' <= '],
  [/\btrue\b/g, 'false'],
  [/\bfalse\b/g, 'true'],
  [/\b\d+\b/g, (n) => String(Number(n) + 1)],
  [/'[^'\n]*'/g, (s) => `${s.slice(0, -1)}x'`],
  [/\?\? /g, '&& '],
  [/\breturn .+$/g, 'return undefined as never'],
  // A statement on its own line: a call, a push, an assignment.
  [/^\s+(?!return\b|const\b|let\b)[\w.#]+(\(.*\)| [-+]?= .+)$/g, ''],
]

/** Every single-site mutant of one file. */
function mutantsOf(source) {
  const lines = source.split('\n')
  const out = []
  let comment = false
  lines.forEach((line, index) => {
    const text = line.trim()
    if (text.startsWith('/*')) comment = true
    if (comment) {
      if (text.includes('*/')) comment = false
      return
    }
    if (text.startsWith('//') || text.startsWith('import ') || text.startsWith('export * ')) return
    for (const [pattern, replacement] of OPERATORS) {
      for (const match of line.matchAll(pattern)) {
        const next =
          typeof replacement === 'function' ? replacement(match[0]) : replacement
        const mutated = line.slice(0, match.index) + next + line.slice(match.index + match[0].length)
        if (mutated === line) continue
        const copy = [...lines]
        copy[index] = mutated
        out.push({ line: index + 1, from: text, to: mutated.trim(), source: copy.join('\n') })
      }
    }
  })
  return out
}

const root = mkdtempSync(join(tmpdir(), 'cbd-miss-check-'))
process.once('exit', () => rmSync(root, { recursive: true, force: true }))
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(130))

cpSync(FIXTURE, root, {
  recursive: true,
  filter: (path) => !/^(node_modules|out-maps|out-nomaps|\.cbd)(\/|$)/.test(relative(FIXTURE, path)),
})
symlinkSync(join(FIXTURE, 'node_modules'), join(root, 'node_modules'), 'dir')
// No trailing slash on node_modules: here it is a symlink.
writeFileSync(join(root, '.gitignore'), 'node_modules\nout-maps/\n.cbd/\n')

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
git('init', '-q', '-b', 'main')
git('add', '-A')
git('-c', 'user.name=miss-check', '-c', 'user.email=miss-check@invalid', 'commit', '-q', '-m', 'base')
const commit = git('rev-parse', 'HEAD').trim()

const tsc = join(FIXTURE, 'node_modules', 'typescript', 'bin', 'tsc')
const build = () => spawnSync(process.execPath, [tsc, '-p', 'tsconfig.maps.json'], { cwd: root })

/** Run the suite, or one spec file, and return the identities of the tests that passed. */
function run(shard, ...args) {
  rmSync(shard, { force: true })
  const env = { ...process.env, CBD_SHARD: shard, CBD_COMMIT: commit }
  delete env.CBD_SELECTION
  delete env.NODE_OPTIONS
  spawnSync(process.execPath, ['bin/test-maps.js', ...args], { cwd: root, env, timeout: 30_000 })
  let text = ''
  try {
    text = readFileSync(shard, 'utf8')
  } catch {
    // The suite died before it recorded anything: nothing passed.
  }
  const passed = new Set()
  for (const line of text.split('\n')) {
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record.type === 'test' && record.status === 'passed') passed.add(identity(record))
  }
  return passed
}

/** The shard names the compiled spec, the map may name the source: compare stems. */
function identity({ title, file }) {
  const stem = (file ?? '').replace(/^.*?(?=tests[\\/])/, '').replace(/\.[cm]?[jt]s$/, '')
  return `${stem} > ${title}`
}

const shards = join(root, '.cbd', 'shards')
const cli = fileURLToPath(new URL('../packages/cli/bin/cbd.js', import.meta.url))
mkdirSync(shards, { recursive: true })
build()
const baseline = run(join(shards, 'run.ndjson'))
if (baseline.size === 0) throw new Error('miss-check: no test passed on the unmutated fixture')
const cbd = () => createCbd(loadConfig(root).config)
cbd().build()

/**
 * Break one line at a time; every test that stops passing must be selected.
 *
 * One broken import takes down every spec sharing a process. A map recorded one
 * process per spec file answers for that layout, so with `alone` a test counts as
 * broken only if it also fails with its spec file run by itself.
 */
function sweep(baseline, alone = false) {
  const mutants = readdirSync(join(root, 'src'), { recursive: true })
    .filter((path) => path.endsWith('.ts'))
    .map((path) => join('src', path))
    .sort()
    .flatMap((file) =>
      mutantsOf(readFileSync(join(root, file), 'utf8')).map((mutant) => ({ file, ...mutant })),
    )
  const tally = { mutants: mutants.length, uncompilable: 0, survived: 0, killed: 0, all: 0, subset: 0 }
  let subsetTests = 0
  const misses = []
  const answers = []
  for (const mutant of mutants) {
    withMutant(mutant, () => {
      // tsc emits despite type errors; only a mutant that does not parse is useless.
      const compiled = build()
      if (/error TS1\d{3}:/.test(String(compiled.stdout))) {
        tally.uncompilable += 1
        return
      }
      const passed = run(join(root, '.cbd', 'mutant.ndjson'))
      const broken = [...baseline].filter((test) => !passed.has(test))
      const answer = cbd().select()
      const mode = answer.selection.mode
      const selected = new Set(answer.selected.map(identity))
      answers.push({ mutant, mode, selected })
      tally[mode] += 1
      if (mode === 'subset') subsetTests += answer.selected.length
      if (broken.length === 0) {
        tally.survived += 1
        return
      }
      tally.killed += 1
      if (mode === 'all') return
      let missed = broken.filter((test) => !selected.has(test))
      if (alone) {
        const own = new Map()
        const passes = (test) => {
          const spec = test.slice(0, test.indexOf(' > '))
          if (!own.has(spec)) {
            own.set(spec, run(join(root, '.cbd', 'alone.ndjson'), `--files=out-maps/${spec}.js`))
          }
          return own.get(spec).has(test)
        }
        missed = missed.filter((test) => !passes(test))
      }
      if (missed.length > 0) misses.push({ ...mutant, missed })
    })
  }
  console.log(`baseline: ${String(baseline.size)} tests`)
  console.log(Object.entries(tally).map(([key, value]) => `${key} ${String(value)}`).join(', '))
  if (tally.subset > 0) console.log(`average subset: ${(subsetTests / tally.subset).toFixed(1)} tests`)
  report(misses)
  console.log(`misses: ${String(misses.length)}`)
  // A check that never saw a failing test, or never narrowed, has proved nothing.
  if (tally.killed === 0 || tally.subset === 0) throw new Error('miss-check: the run was vacuous')
  return { misses, answers }
}

function withMutant(mutant, body) {
  const path = join(root, mutant.file)
  const original = readFileSync(path, 'utf8')
  writeFileSync(path, mutant.source)
  try {
    body()
  } finally {
    writeFileSync(path, original)
  }
}

function report(misses) {
  for (const miss of misses) {
    console.log(`MISS ${miss.file}:${String(miss.line)}  ${miss.from}  ->  ${miss.to}`)
    for (const test of miss.missed) console.log(`  not selected: ${test}`)
  }
}

console.log('--- full map')
const full = sweep(baseline)

console.log('--- incrementally updated map')

const write = (file, text) => {
  mkdirSync(join(root, file, '..'), { recursive: true })
  writeFileSync(join(root, file), text)
}
const change = (file, from, to) => {
  const text = readFileSync(join(root, file), 'utf8')
  if (!text.includes(from)) throw new Error(`miss-check: ${file} no longer holds ${from}`)
  write(file, text.replace(from, to))
}
const save = (message) => {
  git('add', '-A')
  git('-c', 'user.name=miss-check', '-c', 'user.email=miss-check@invalid', 'commit', '-q', '--allow-empty', '-m', message)
  build()
}
const cbdCli = (...args) => {
  const done = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 60_000 })
  if (done.status !== 0) throw new Error(`miss-check: cbd ${args.join(' ')}\n${done.stdout}${done.stderr}`)
  return done.stdout
}
const specs = () =>
  readdirSync(join(root, 'out-maps', 'tests'), { recursive: true })
    .filter((path) => path.endsWith('.spec.js'))
    .sort()
/** The spec path without extension, which the map and the compiled file share. */
const stemOf = (file) => file.replace(/^.*?tests[\\/]/, '').replace(/\.[cm]?[jt]s$/, '')

/** One process per spec file that holds a selected test, as a split suite runs. */
function record(begin = [], extra = () => []) {
  cbdCli('begin', ...begin)
  const { selected } = JSON.parse(readFileSync(join(root, '.cbd', 'session', 'session.json'), 'utf8'))
  const wanted =
    selected &&
    new Set([...selected.tests.map((test) => test.file), ...selected.files].map(stemOf))
  const ran = specs().filter((spec) => !wanted || wanted.has(stemOf(spec)))
  for (const spec of ran) {
    cbdCli('run', '--label', stemOf(spec).replace(/\W/g, '-'), '--',
      process.execPath, 'bin/test-maps.js', `--files=out-maps/tests/${spec}`, ...extra(stemOf(spec)))
  }
  console.log(`  recorded ${String(ran.length)} of ${String(specs().length)} spec files`)
  return ran.length
}

// `init` runs while one spec's modules load and inside another spec's test.
write('src/boot.ts', 'export function init(): number {\n  return 40 + 2\n}\n\nexport function plain(n: number): number {\n  return n * 2\n}\n')
write('src/boot-user.ts', "import { init } from './boot.js'\n\nexport const ready = init()\n")
write('tests/boot-load.spec.ts', "import assert from 'node:assert/strict'\nimport { test } from '@japa/runner'\nimport { ready } from '../src/boot-user.js'\n\ntest('boot is ready once loaded', () => {\n  assert.equal(ready, 42)\n})\n")
write('tests/boot-call.spec.ts', "import assert from 'node:assert/strict'\nimport { test } from '@japa/runner'\nimport { init, plain } from '../src/boot.js'\n\ntest('init answers', () => {\n  assert.equal(init(), 42)\n})\n\ntest('plain doubles', () => {\n  assert.equal(plain(2), 4)\n})\n")
save('add boot')
rmSync(join(root, '.cbd'), { recursive: true, force: true })
record(['--no-select'])
cbdCli('finish')
// A filter that matched nothing would leave an empty map and answers of "all".
const mapped = cbd().select().map.tests
if (mapped < baseline.size) throw new Error(`miss-check: the first map holds ${String(mapped)} tests`)

// Every spec file runs, one of them in part, merged by a plain build as split jobs
// merge their shards. A later update could repair what this drops, so check now.
save('nothing changed')
/** Every test the nearest map still answers for: recorded, or owed. */
const answeredFor = () => {
  const { commit: at } = cbd().select().map
  const map = JSON.parse(readFileSync(join(root, '.cbd', 'maps', at, 'map.json'), 'utf8'))
  return new Set([...map.tests, ...(map.nonGreen ?? [])].map(identity))
}
const held = answeredFor()
record(['--no-select'], (stem) => (stem === 'math.spec' ? ['--tests=add sums two numbers'] : []))
{
  const session = join(root, '.cbd', 'session')
  rmSync(shards, { recursive: true, force: true })
  mkdirSync(shards, { recursive: true })
  for (const name of readdirSync(session, { recursive: true }).filter((n) => n.endsWith('.ndjson'))) {
    cpSync(join(session, name), join(shards, name.replace(/^.*[\\/]/, '')))
  }
  cbdCli('build')
  rmSync(session, { recursive: true, force: true })
}
const kept = answeredFor()
const forgotten = [...held].filter((test) => !kept.has(test))
if (forgotten.length > 0) throw new Error(`miss-check: a plain build forgot ${forgotten.join('; ')}`)

// One update, last so that nothing later hides what it loses: it touches a file
// without running what that file does at load, adds a test the selection cannot
// name, and renames one, which must leave nothing in doubt.
change('src/boot.ts', 'return n * 2', 'return n + n')
change('tests/boot-call.spec.ts', "test('plain doubles'", "test('plain doubles a number'")
change('tests/math.spec.ts', 'import { add, clamp, multiply }', 'import { add, clamp, factorial, multiply }')
write('tests/math.spec.ts', `${readFileSync(join(root, 'tests/math.spec.ts'), 'utf8')}\ntest('factorial multiplies down', () => {\n  assert.equal(factorial(4), 24)\n})\n`)
save('edit plain, add a test, rename one')
// Through `cbd update`, one suite per spec. The glob is on the file the map names.
const stems = specs().map(stemOf)
const printed = cbdCli(
  'update',
  ...stems.flatMap((stem) => ['--suite', `${stem}=**/${stem}.*`]),
  '--',
  process.execPath, 'bin/test-maps.js', '--files=out-maps/tests/{suite}.js',
)
const suitesRun = printed.match(/^\S+: recorded/gm)?.length ?? 0
console.log(`  update ran ${String(suitesRun)} of ${String(stems.length)} suites`)
// An update that ran every spec would repair whatever it lost.
if (suitesRun === 0 || suitesRun === stems.length) throw new Error('miss-check: the update did not narrow')

const updated = sweep(run(join(root, '.cbd', 'baseline.ndjson')), true)

// The same commit recorded whole is what the updated map should have answered.
build()
record(['--no-select'])
rmSync(join(root, '.cbd', 'maps'), { recursive: true, force: true })
cbdCli('finish')
const short = []
const widened = []
for (const { mutant, mode, selected } of updated.answers) {
  withMutant(mutant, () => {
    const answer = cbd().select()
    if (answer.selection.mode === 'all') return
    if (mode === 'all') {
      widened.push(mutant)
      return
    }
    const missed = answer.selected.map(identity).filter((test) => !selected.has(test))
    if (missed.length > 0) short.push({ ...mutant, missed })
  })
}
report(short)
console.log(`selected by a full rebuild only: ${String(short.length)} mutants`)
for (const mutant of widened) console.log(`WIDENED ${mutant.file}:${String(mutant.line)}`)
console.log(`widened to all: ${String(widened.length)} mutants`)

const failures = full.misses.length + updated.misses.length + short.length + widened.length
process.exitCode = failures === 0 ? 0 : 1
