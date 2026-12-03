/**
 * The miss oracle: mutate one line of the fixture, run its whole suite, and
 * require every test that stopped passing to be in `select`'s answer.
 *
 * Unlike the hand-written cases, nothing here knows which tests should be
 * selected. It runs on a throwaway copy of `fixture/`, removed on exit.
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

/** Run the whole suite and return the identities of the tests that passed. */
function run(shard) {
  rmSync(shard, { force: true })
  const env = { ...process.env, CBD_SHARD: shard, CBD_COMMIT: commit }
  delete env.CBD_SELECTION
  delete env.NODE_OPTIONS
  spawnSync(process.execPath, ['bin/test-maps.js'], { cwd: root, env, timeout: 30_000 })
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
mkdirSync(shards, { recursive: true })
build()
const baseline = run(join(shards, 'run.ndjson'))
if (baseline.size === 0) throw new Error('miss-check: no test passed on the unmutated fixture')
const cbd = () => createCbd(loadConfig(root).config)
cbd().build()

const targets = readdirSync(join(root, 'src'), { recursive: true })
  .filter((path) => path.endsWith('.ts'))
  .map((path) => join('src', path))
  .sort()
const mutants = targets.flatMap((file) =>
  mutantsOf(readFileSync(join(root, file), 'utf8')).map((mutant) => ({ file, ...mutant })),
)

const tally = { mutants: mutants.length, uncompilable: 0, survived: 0, killed: 0, all: 0, subset: 0 }
let subsetTests = 0
const misses = []
for (const mutant of mutants) {
  const path = join(root, mutant.file)
  const original = readFileSync(path, 'utf8')
  writeFileSync(path, mutant.source)
  try {
    // tsc emits despite type errors; only a mutant that does not parse is useless.
    const compiled = build()
    if (/error TS1\d{3}:/.test(String(compiled.stdout))) {
      tally.uncompilable += 1
      continue
    }
    const passed = run(join(root, '.cbd', 'mutant.ndjson'))
    const broken = [...baseline].filter((test) => !passed.has(test))
    const answer = cbd().select()
    const mode = answer.selection.mode
    tally[mode] += 1
    if (mode === 'subset') subsetTests += answer.selected.length
    if (broken.length === 0) {
      tally.survived += 1
      continue
    }
    tally.killed += 1
    if (mode === 'all') continue
    const selected = new Set(answer.selected.map(identity))
    const missed = broken.filter((test) => !selected.has(test))
    if (missed.length > 0) misses.push({ ...mutant, missed })
  } finally {
    writeFileSync(path, original)
  }
}

console.log(`baseline: ${String(baseline.size)} tests`)
console.log(Object.entries(tally).map(([key, value]) => `${key} ${String(value)}`).join(', '))
if (tally.subset > 0) console.log(`average subset: ${(subsetTests / tally.subset).toFixed(1)} tests`)
for (const miss of misses) {
  console.log(`MISS ${miss.file}:${String(miss.line)}  ${miss.from}  ->  ${miss.to}`)
  for (const test of miss.missed) console.log(`  not selected: ${test}`)
}
console.log(`misses: ${String(misses.length)}`)
// A check that never saw a failing test, or never narrowed, has proved nothing.
if (tally.killed === 0 || tally.subset === 0) throw new Error('miss-check: the run was vacuous')
process.exitCode = misses.length === 0 ? 0 : 1
