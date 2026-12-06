/**
 * Argument parsing for the commands that read a map.
 *
 * Hand-written rather than taken from a dependency: the grammar is four commands
 * and eight flags, and the one property that matters — an unknown flag is an error,
 * not a silently ignored word — is easier to guarantee here than to configure.
 *
 * The parser produces one shape whatever the command, and `run` reads only the
 * fields that command accepts. Rejecting a flag a command does not take happens
 * here, so `cbd stats --partial` fails as a usage error instead of quietly doing
 * nothing.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { WARNING_CODES } from '@spikedpunch/cbd'
import { realpath } from '@spikedpunch/cbd/adapter'

export type Command =
  | 'build'
  | 'select'
  | 'explain'
  | 'reaches'
  | 'stats'
  | 'flaky'
  | 'collect'
  | 'begin'
  | 'run'
  | 'finish'
  | 'update'
  | 'verify'
  | 'doctor'
  | 'gc'
  | 'version'
  | 'help'

export type Format = 'text' | 'json' | 'summary'

export interface ParsedArgs {
  command: Command
  format: Format
  /** Absolute. The repository whose map, shards and config are read. */
  root: string
  /** Absolute, when `--config` named one; otherwise `<root>/cbd.config.json`. */
  config?: string
  commit?: string
  since?: string
  partial: boolean
  /** Diff against the working tree (default) or against HEAD. */
  worktree: boolean
  /** Only when `--strict` or `--no-strict` was given; otherwise the config's `strict` decides. */
  strict?: boolean
  /** `verify`: exit with the command's status, not the verdict. */
  shadow: boolean
  /** `stats`: summarise the logged selections instead of the map. */
  selections: boolean
  /** `collect`: resolve a selection before running. Default true. */
  select: boolean
  /** `collect`: merge the shards into a map afterwards. Default true. */
  build: boolean
  /** `collect`: the shard to write. Defaults under the state directory. */
  shard?: string
  /**
   * `collect`: the process to attach to instead of an instrumented socket
   * directory — a `ws://` debugger URL, `host:port`, or a bare port.
   */
  target?: string
  /** `collect`: the target is not loopback, and attaching to it is intended. */
  allowRemote: boolean
  requireService: boolean
  /** `build`: report links that varied between recordings. */
  variance: boolean
  /** `collect`: run the command this many times and union the recordings. */
  repeat?: number
  /** `collect`/`finish`: fail when a selected test did not run. */
  requireSelected: boolean
  /** `collect`/`finish`: update the map although tests failed. */
  allowFailures: boolean
  /** `build`/`collect`: carry untouched tests forward from an earlier map. */
  incremental: boolean
  /** `build`: use these shards alone, even if the run looks incomplete. */
  full: boolean
  /** `select`: which share of the subset to answer with, from 1. */
  split?: { index: number; total: number }
  /** `select --split`: the key every job must come to. */
  splitKey?: string
  /** `select`: a second map commit to compare `--commit`'s choice with. */
  against?: string
  /** `select`: warning codes `--strict` accepts. */
  allow?: string[]
  /** `run`: names the command, so a rerun of it replaces the earlier one. */
  label?: string
  /** The map commit to carry from; defaults to the nearest map. */
  base?: string
  /** `reaches`: disambiguates a bare test title that occurs in more than one file. */
  file?: string
  /** `gc`: newest runs kept of each kind. */
  keep?: number
  /** `reaches`: a JSON file of batch rows, instead of one test and target. Absolute. */
  batch?: string
  /** `select`: write the v2 selection file here. Absolute. */
  emitSelection?: string
  /** `select`: write one v2 selection file per suite here. Absolute. */
  emitSelectionDir?: string
  /** `update`, and `select --emit-selection-dir`: each suite's name and file globs. */
  suites?: Array<{ name: string; globs: string[] }>
  /** `select`: answer for this diff file instead of the worktree. Absolute. */
  patch?: string
  /** `select`: answer for these changed lines, `path:start[-end]`. */
  change?: string
  /** `select`: order the subset so the most directly affected tests run first. */
  order?: 'impact'
  /** The directory the command was invoked from; relative paths resolve here. */
  cwd: string
  /** Everything after `--`: the test command `collect` spawns. */
  exec: string[]
  positional: string[]
}

/** A mistake in how the command was written. Exit code 2, never a stack trace. */
export class UsageError extends Error {}

const COMMANDS = new Set<string>([
  'build',
  'select',
  'explain',
  'reaches',
  'stats',
  'flaky',
  'collect',
  'begin',
  'run',
  'finish',
  'update',
  'verify',
  'doctor',
  'gc',
  'help',
])

const VALUE_FLAGS = new Set([
  'root',
  'config',
  'format',
  'commit',
  'since',
  'shard',
  'repeat',
  'keep',
  'file',
  'patch',
  'change',
  'batch',
  'emit-selection',
  'emit-selection-dir',
  'suite',
  'base',
  'order',
  'target',
  'label',
  'allow',
  'against',
  'split',
  'split-key',
])

/** Flags that may be given more than once; each value is kept. */
const REPEATABLE = new Set(['suite', 'allow'])

const BOOLEAN_FLAGS = new Set([
  'help',
  'version',
  'partial',
  'worktree',
  'strict',
  'select',
  'selections',
  'shadow',
  'build',
  'incremental',
  'full',
  'allow-remote',
  'require-service',
  'require-selected',
  'allow-failures',
  'variance',
])

/** Global flags every command accepts; the rest are per command. */
const GLOBAL = new Set(['root', 'config', 'format', 'help', 'version'])

export const ALLOWED: Record<Command, readonly string[]> = {
  version: [],
  build: ['commit', 'partial', 'incremental', 'full', 'base', 'variance'],
  select: ['since', 'worktree', 'strict', 'commit', 'patch', 'change', 'emit-selection', 'emit-selection-dir', 'suite', 'order', 'allow', 'against', 'split', 'split-key'],
  explain: [],
  reaches: ['commit', 'file', 'batch'],
  stats: ['commit', 'selections'],
  flaky: [],
  collect: ['select', 'build', 'shard', 'incremental', 'base', 'target', 'allow-remote', 'require-service', 'require-selected', 'allow-failures', 'repeat'],
  begin: ['select'],
  run: ['label'],
  finish: ['build', 'require-selected', 'allow-failures'],
  update: ['suite', 'require-selected', 'allow-failures'],
  verify: ['since', 'shadow'],
  doctor: ['commit'],
  gc: ['keep'],
  help: [],
}

type FlagValue = string | boolean

/**
 * Walks argv, delegating each token that starts with `-` to `takeFlag`.
 *
 * The loop only decides "flag or positional"; everything about a flag's spelling,
 * whether it takes a value, and which name it sets lives in `takeFlag`, so the two
 * questions stay separate.
 */
function takeFlags(argv: string[]): {
  flags: Map<string, FlagValue>
  repeated: Map<string, string[]>
  positional: string[]
  exec: string[]
} {
  const flags = new Map<string, FlagValue>()
  const repeated = new Map<string, string[]>()
  const positional: string[] = []

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    // Everything after `--` is the test command, not this parser's business: a
    // runner's own flags look exactly like ours (`--filter`, `--reporter`), and
    // parsing them here would reject the command a user meant to run.
    if (arg === '--') return { flags, repeated, positional, exec: argv.slice(index + 1) }
    if (arg.startsWith('-')) index = takeFlag(argv, index, flags, repeated)
    else positional.push(arg)
  }

  return { flags, repeated, positional, exec: [] }
}

/**
 * Reads the flag at `index`, sets it, and answers the index of its last token.
 *
 * `--no-x` is how a default-true switch says "off"; `--x` itself stays accepted so
 * a script can spell the default. Both forms go through the same boolean check, so
 * a command cannot end up with one of them and not the other.
 */
function takeFlag(
  argv: string[],
  index: number,
  flags: Map<string, FlagValue>,
  repeated: Map<string, string[]>,
): number {
  const arg = argv[index]!
  if (arg === '-h') {
    flags.set('help', true)
    return index
  }
  if (!arg.startsWith('--')) throw new UsageError(`unknown flag ${arg}`)

  const body = arg.slice(2)
  const equals = body.indexOf('=')
  const name = equals === -1 ? body : body.slice(0, equals)
  const inline = equals === -1 ? undefined : body.slice(equals + 1)

  const positive = name.startsWith('no-') ? name.slice(3) : name
  if (BOOLEAN_FLAGS.has(positive)) {
    if (inline !== undefined) throw new UsageError(`--${name} does not take a value`)
    flags.set(positive, positive === name)
    return index
  }

  if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown flag --${name}`)
  const value = inline ?? argv[index + 1]
  if (value === undefined || value === '') throw new UsageError(`--${name} needs a value`)
  // `--commit --partial` must not read the next flag as the commit; a value that
  // really starts with a dash is written inline (`--name=-value`). A negative
  // number is a value (and its own validator explains why it is refused).
  if (inline === undefined && value.startsWith('-') && !/^-\d/.test(value)) {
    throw new UsageError(`--${name} needs a value, not another flag ("${value}")`)
  }
  if (REPEATABLE.has(name)) {
    const list = repeated.get(name) ?? []
    list.push(value)
    repeated.set(name, list)
  }
  flags.set(name, value)
  return inline === undefined ? index + 1 : index
}

/** Whether `dir` is `ceiling` or below it. */
function atOrBelow(dir: string, ceiling: string): boolean {
  const rel = relative(ceiling, dir)
  return rel === '' || (!(rel === '..' || rel.startsWith(`..${sep}`)) && !isAbsolute(rel))
}

/**
 * The nearest ancestor of `cwd` holding `cbd.config.json`, if any.
 *
 * The walk stops at `ceiling` when given. That is the git top level: a config
 * above the repository belongs to a different project, and letting it win made a
 * nested repository answer for its parent's tree — or, with a submodule, run the
 * parent's suite (`cbd-73r.2` follow-up).
 */
function configRoot(cwd: string, ceiling?: string): string | undefined {
  // Canonical, because `git rev-parse --show-toplevel` answers a realpath while
  // `cwd` may be reached through a symlink (`/tmp` on macOS). Comparing the two
  // spellings would stop the walk before the config directory.
  let dir = canonical(cwd)
  for (;;) {
    if (existsSync(join(dir, 'cbd.config.json'))) return dir
    if (ceiling !== undefined && dir === ceiling) return undefined
    const parent = dirname(dir)
    if (parent === dir) return undefined
    if (ceiling !== undefined && !atOrBelow(parent, ceiling)) return undefined
    dir = parent
  }
}

function canonical(path: string): string {
  try {
    return realpath(resolve(path))
  } catch {
    return resolve(path)
  }
}

/** The git top level, when `cwd` is inside a repository. */
function gitRoot(cwd: string): string | undefined {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    // Strip the line ending, not whitespace: a repository path may legally end
    // in a space, and trimming it produced a path that does not exist.
    const root = out.replace(/\r?\n$/, '')
    // git spells paths with `/` on Windows; the walk compares them against native ones.
    return root === '' ? undefined : canonical(root)
  } catch {
    return undefined
  }
}

/**
 * Where the repository is, when `--root` does not say.
 *
 * The git top level is the outer boundary: a `cbd.config.json` only marks the
 * project root within it, so a config in a parent repository or a parent
 * directory cannot capture an unrelated checkout. Within the repository the
 * nearest config wins (a monorepo can put one in a package); without one the git
 * top level is the root. Outside git, an upward config search still works, and
 * `cwd` is the last resort. Rooting at `process.cwd()` made `cbd select` from a
 * subdirectory look for `<subdir>/.cbd` and fail (`cbd-73r.2`).
 */
export function defaultRoot(cwd: string): string {
  const git = gitRoot(cwd)
  if (git !== undefined) return configRoot(cwd, git) ?? git
  return configRoot(cwd) ?? canonical(cwd)
}

/**
 * The first token decides help before the version flag does: `cbd help
 * --version` should print help, not reject the pair.
 */
function commandOf(flags: Map<string, FlagValue>, positional: string[]): Command {
  if (flags.get('help') === true) return 'help'
  if (positional[0] === 'help') {
    positional.shift()
    return 'help'
  }
  if (flags.get('version') === true) return 'version'
  const command = positional.shift()
  if (command === undefined) throw new UsageError('missing command (try "cbd --help")')
  if (!COMMANDS.has(command)) throw new UsageError(`unknown command "${command}"`)
  return command as Command
}

function checkAllowed(command: Command, flags: Map<string, FlagValue>): void {
  for (const name of flags.keys()) {
    if (name === 'format' && (command === 'collect' || command === 'run')) {
      throw new UsageError(
        `"cbd ${command}" does not take --format: the test command shares stdout`,
      )
    }
    if (GLOBAL.has(name)) continue
    if (!ALLOWED[command].includes(name)) {
      const form = command === 'version' ? 'cbd --version' : `"cbd ${command}"`
      throw new UsageError(`${form} does not take --${name}`)
    }
  }
}

function checkUpdate(suites: Array<{ name: string }>, exec: string[]): void {
  if (suites.length === 0) throw new UsageError('update needs at least one --suite <name>=<glob,...>')
  if (new Set(suites.map((suite) => suiteLabel(suite.name))).size < suites.length) {
    throw new UsageError('two --suite names are the same once punctuation is written as dashes')
  }
  if (!exec.some((word) => word.includes('{suite}'))) {
    throw new UsageError('update needs a command after -- with {suite} where the suite name goes')
  }
}

function checkPositional(
  command: Command,
  positional: string[],
  exec: string[],
  batch: boolean,
): void {
  if (command === 'help') return
  if (command === 'version') {
    if (positional.length > 0 || exec.length > 0) {
      throw new UsageError('--version takes no arguments')
    }
    return
  }
  if (command === 'run' || command === 'verify' || command === 'update') {
    if (exec.length === 0) throw new UsageError(`${command} needs "-- <test command>"`)
    if (positional.length > 0) {
      throw new UsageError(`unexpected argument "${positional[0]}" (put the command after "--")`)
    }
    return
  }
  if (exec.length > 0 && command !== 'collect') {
    throw new UsageError(`unexpected argument "${exec[0]}" (only collect takes "-- <command>")`)
  }
  if (command === 'collect') {
    if (exec.length === 0) {
      throw new UsageError('collect needs a test command after -- (for example "cbd collect -- npm test")')
    }
    if (positional.length > 0) throw new UsageError(`unexpected argument "${positional[0]}"`)
    return
  }
  if (command === 'explain') {
    if (positional.length !== 1) throw new UsageError('explain needs one <file>[:<line>] argument')
    return
  }
  if (command === 'reaches') {
    if (batch) {
      if (positional.length > 0) {
        throw new UsageError('reaches --batch takes no positional arguments')
      }
      return
    }
    if (positional.length !== 2) {
      throw new UsageError('reaches needs a <test-title> and a <file>[:<line>] argument')
    }
    return
  }
  if (positional.length > 0) throw new UsageError(`unexpected argument "${positional[0]}"`)
}

function formatOf(flags: Map<string, FlagValue>, command: Command): Format {
  const value = flags.get('format') ?? 'text'
  if (value !== 'text' && value !== 'json' && value !== 'summary') {
    throw new UsageError(`--format must be "text", "json" or "summary", not "${String(value)}"`)
  }
  // The summary shape answers "how much of the suite is this?"; it is the select
  // answer condensed, not a second rendering every command has to make.
  if (value === 'summary' && command !== 'select') {
    throw new UsageError('--format summary is only for select')
  }
  return value
}

const stringOf = (flags: Map<string, FlagValue>, name: string): string | undefined => {
  const value = flags.get(name)
  return typeof value === 'string' ? value : undefined
}

/**
 * A `--suite` value: `name=glob[,glob...]`.
 *
 * The name becomes a file name in the output directory, so it is restricted to
 * what a path segment can safely carry. `_other` is reserved for selected tests no
 * suite claimed.
 */
/** The `run` label of a suite, which names its shard files. */
export const suiteLabel = (name: string): string => name.replace(/[^\w-]/g, '-')

/** `update` names no file after a suite, so a runner's own ids (`api:auth`) are accepted there. */
function suiteSpec(value: string, anyId: boolean): { name: string; globs: string[] } {
  const at = value.indexOf('=')
  if (at <= 0) throw new UsageError(`--suite wants <name>=<glob,...>, not "${value}"`)
  const name = value.slice(0, at)
  const allowed = anyId ? /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/ : /^[A-Za-z0-9][A-Za-z0-9._-]*$/
  if (!allowed.test(name) || name === '_other') {
    throw new UsageError(
      `--suite name "${name}" must be letters, digits, dot, dash or underscore (and not "_other")`,
    )
  }
  const globs = value
    .slice(at + 1)
    .split(',')
    .map((glob) => glob.trim())
    .filter((glob) => glob !== '')
  if (globs.length === 0) throw new UsageError(`--suite "${name}" needs at least one glob`)
  return { name, globs }
}

/**
 * A count that must be at least 1.
 *
 * Zero is refused rather than read as "remove everything": it is the one value a
 * typo produces that deletes the map the next `select` would have used.
 */
function positiveIntOf(flags: Map<string, FlagValue>, name: string): number | undefined {
  const value = stringOf(flags, name)
  if (value === undefined) return undefined
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new UsageError(`--${name} must be a positive integer, not "${value}"`)
  }
  return Number(value)
}

export function parseArgs(argv: string[], cwd: string): ParsedArgs {
  const { flags, repeated, positional, exec } = takeFlags(argv)
  const command = commandOf(flags, positional)
  checkAllowed(command, flags)
  const batch = stringOf(flags, 'batch')
  const emitSelection = stringOf(flags, 'emit-selection')
  const emitSelectionDir = stringOf(flags, 'emit-selection-dir')
  const update = command === 'update'
  const suites = (repeated.get('suite') ?? []).map((value) => suiteSpec(value, update))
  if (update) checkUpdate(suites, exec)
  if (!update && suites.length > 0 && emitSelectionDir === undefined) {
    throw new UsageError('--suite needs --emit-selection-dir <dir>')
  }
  if (emitSelectionDir !== undefined && suites.length === 0) {
    throw new UsageError('--emit-selection-dir needs at least one --suite <name>=<glob,...>')
  }
  const base = stringOf(flags, 'base')
  checkPositional(command, positional, exec, batch !== undefined)

  const config = stringOf(flags, 'config')
  const commit = stringOf(flags, 'commit')
  const since = stringOf(flags, 'since')
  const shard = stringOf(flags, 'shard')
  // `cbd build` finds shards by extension (`factory.shardFiles`), so a path without
  // it would be written and then never read: collect would report nothing recorded.
  if (shard !== undefined && !shard.endsWith('.ndjson')) {
    throw new UsageError(
      `--shard must name a .ndjson file: cbd build finds shards by that extension, so ` +
        `"${shard}" would be written and never read`,
    )
  }
  const target = stringOf(flags, 'target')
  const allowRemote = flags.get('allow-remote') === true
  // A flag that only relaxes a security rule on another flag means nothing alone,
  // and accepting it silently would let a script believe it had allowed a remote
  // attach when it had not.
  if (allowRemote && target === undefined) {
    throw new UsageError('--allow-remote needs --target: there is no remote to allow')
  }
  const file = stringOf(flags, 'file')
  const keep = positiveIntOf(flags, 'keep')
  const repeat = positiveIntOf(flags, 'repeat')
  const patch = stringOf(flags, 'patch')
  const change = stringOf(flags, 'change')
  const against = stringOf(flags, 'against')
  if (against !== undefined) {
    if (!flags.has('commit')) throw new UsageError('--against needs --commit <sha>')
    // Line numbers in a patch belong to one map; the two maps may differ.
    const refused = ['patch', 'change', 'emit-selection', 'emit-selection-dir', 'order', 'allow', 'split'].find(
      (name) => flags.has(name) || repeated.has(name),
    )
    if (refused !== undefined) throw new UsageError(`--against does not take --${refused}`)
  }
  const shares = stringOf(flags, 'split')
  const share = shares === undefined ? null : /^(\d+)\/(\d+)$/.exec(shares)
  const split =
    share === null ? undefined : { index: Number(share[1]), total: Number(share[2]) }
  if (shares !== undefined && (split === undefined || split.index < 1 || split.index > split.total)) {
    throw new UsageError(`--split takes <index>/<total> with 1 <= index <= total, not "${shares}"`)
  }
  const splitKey = stringOf(flags, 'split-key')
  if (splitKey !== undefined && split === undefined) {
    throw new UsageError('--split-key needs --split')
  }
  const label = stringOf(flags, 'label')
  // It becomes part of a shard's file name.
  if (label !== undefined && !/^[\w-]+$/.test(label)) {
    throw new UsageError('--label takes letters, digits, "_" and "-"')
  }
  const order = stringOf(flags, 'order')
  if (order !== undefined && order !== 'impact') {
    throw new UsageError('--order accepts only "impact"')
  }
  const explicitRoot = stringOf(flags, 'root')
  // Help and version do not read a map, so they must not spawn git or walk the
  // filesystem to choose a root: a diagnostic command cannot hang on a broken
  // git wrapper or a wedged network path.
  const root =
    command === 'help' || command === 'version'
      ? resolve(cwd)
      : explicitRoot === undefined
        ? defaultRoot(cwd)
        : canonical(resolve(cwd, explicitRoot))
  const allow = repeated.get('allow') ?? []
  const unknownCode = allow.find((code) => !(WARNING_CODES as readonly string[]).includes(code))
  if (unknownCode !== undefined) {
    throw new UsageError(
      `--allow takes a warning code (${WARNING_CODES.join(', ')}), not "${unknownCode}"`,
    )
  }
  const strict = flags.get('strict')
  return {
    command,
    format: formatOf(flags, command),
    root,
    ...(config === undefined ? {} : { config: resolve(cwd, config) }),
    ...(commit === undefined ? {} : { commit }),
    ...(since === undefined ? {} : { since }),
    ...(shard === undefined ? {} : { shard: resolve(cwd, shard) }),
    ...(target === undefined ? {} : { target }),
    allowRemote,
    requireService: flags.get('require-service') === true,
    requireSelected: flags.get('require-selected') === true,
    allowFailures: flags.get('allow-failures') === true,
    variance: flags.get('variance') === true,
    ...(file === undefined ? {} : { file }),
    ...(keep === undefined ? {} : { keep }),
    ...(repeat === undefined ? {} : { repeat }),
    ...(patch === undefined ? {} : { patch: resolve(cwd, patch) }),
    ...(change === undefined ? {} : { change }),
    ...(order === undefined ? {} : { order }),
    ...(label === undefined ? {} : { label }),
    ...(against === undefined ? {} : { against }),
    ...(split === undefined ? {} : { split }),
    ...(splitKey === undefined ? {} : { splitKey }),
    ...(batch === undefined ? {} : { batch: resolve(cwd, batch) }),
    ...(emitSelection === undefined ? {} : { emitSelection: resolve(cwd, emitSelection) }),
    ...(emitSelectionDir === undefined ? {} : { emitSelectionDir: resolve(cwd, emitSelectionDir) }),
    ...(suites.length === 0 ? {} : { suites }),
    ...(base === undefined ? {} : { base }),
    cwd: resolve(cwd),
    partial: flags.get('partial') === true,
    // The factory diffs the worktree by default; `--no-worktree` is the HEAD side.
    worktree: flags.get('worktree') !== false,
    ...(typeof strict === 'boolean' ? { strict } : {}),
    ...(allow.length === 0 ? {} : { allow }),
    // Both default on: an automatic run selects, and a collecting run builds.
    select: flags.get('select') !== false,
    selections: flags.get('selections') === true,
    shadow: flags.get('shadow') === true,
    build: flags.get('build') !== false,
    incremental: flags.get('incremental') === true,
    full: flags.get('full') === true,
    exec,
    positional,
  }
}
