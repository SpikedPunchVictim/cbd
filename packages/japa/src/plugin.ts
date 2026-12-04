/**
 * The japa plugin — the whole integration point, and the reason there is no
 * `/auto` entry in this package.
 *
 * japa hands its plugins `{ config, cliArgs, runner, emitter }` directly (A0 F7),
 * so the adapter needs no patch and the consumer's test files need no edit. One
 * line in the `configure` call they already have:
 *
 * ```js
 * import { cbd } from '@spikedpunch/cbd-japa'
 * configure({ files: ['tests/**​/*.spec.js'], plugins: [cbd({ shard: process.env.CBD_SHARD })] })
 * ```
 *
 * **Where the mocha adapter ships an `/auto` entry and this one does not.** mocha
 * has a single funnel — `Mocha.prototype.run` — that a `--import` module can
 * patch, so `NODE_OPTIONS` alone is enough to record a run nobody edited.
 * `@japa/runner` exports only functions (`configure`, `run`, …) and no class to
 * reach; the plugin list is read out of a module-private config, and ESM exports
 * are read-only bindings, so there is nothing for an injected module to patch.
 * Recording a japa run therefore costs one explicit line, and pretending otherwise
 * with a loader hook that rewrote the consumer's own entry point would be a far
 * larger and more fragile thing than the line it saved.
 *
 * **What a `register` preload can still do** is start recording earlier. Code the
 * runner entry imports above `configure` runs before this plugin installs; the
 * `--import` entry in `register.ts` opens the session first, and this plugin adopts
 * it. The plugin line stays required: only it can reach the emitter.
 *
 * **One variable decides whether there is a service to record.** `CBD_SOCKET_DIR`
 * is the same variable the service's own environment sets to turn on the injected
 * instrument module (ADR-0005), inherited down the tree. So the plugin does not
 * need to be told about the service and does not invent a second way to say it: if
 * that variable is set, a service was instrumented and is expected to be reachable,
 * and if it is not set there is nothing out there to read. That is the whole rule,
 * and it costs the consumer nothing to obey because they already set the variable
 * for the server's benefit.
 *
 * **`CBD_INSPECT` names the same service the other way**, for a target whose
 * environment cannot be set: `cbd collect --target` writes it, and the service
 * recorder reads the target over CDP instead of reading sockets. Setting both is
 * refused — they are two answers to one question, and the run can only record one
 * of them.
 *
 * **A configured service that cannot be reached is an error, not a shrug.** This is
 * the case the epic exists for: a map of a suite driving a separately started server
 * is blind to every server-side file, and a change to one resolves to a file the map
 * has never seen, which escalates to every test. Skipping the service quietly
 * reproduces exactly that, so a run that was asked for server coverage and cannot
 * get it stops and says which directory it looked in.
 *
 * The plugin is `async` because japa awaits its plugins and because opening a
 * coverage source is the one genuinely asynchronous step. That await happens at
 * *install*, before the test files are imported, which is what lets the window
 * boundaries stay synchronous — the requirement japa imposes (A0 F1).
 */
import type { PluginFn } from '@japa/runner/types'
import {
  CORRELATION_ENV,
  CORRELATION_HEADER,
  CORRELATION_HEADER_ENV,
  Correlator,
  DeferredSink,
  FileSink,
  INSPECT_ALLOW_REMOTE_ENV,
  INSPECT_ENV,
  SOCKET_DIR_ENV,
  socketDirFromEnv,
  allowRemoteFromEnv,
  inProcessSource,
  inspectorSource,
  installProcessTracking,
  installReadTracking,
  parseInspectorTarget,
  namesFile,
  holdRunVariables,
  readSelectionPlan,
  runVariable,
  granularityFromEnv,
  rescanningSocketSource,
  scanFromEnv,
  type OwnerIndex,
  type Recorder,
  type ScanOptions,
} from '@spikedpunch/cbd/adapter'
import { titlesIn,
  applyTests,
  beginShard,
  installJapaAdapter,
  type JapaConfigLike,
  type JapaEmitter,
  type JapaRunnerLike,
} from './adapter.js'
import { guardNarrowed, narrowFiles } from './narrow.js'

export interface CbdOptions {
  /** Set `false` to make the plugin inert without removing it from the array. */
  enabled?: boolean
  /** Where to write shard records. Defaults to `CBD_SHARD`. */
  shard?: string
  /** Defaults to `CBD_COMMIT`, then `'unknown'`. */
  commit?: string
  /**
   * Defaults to `scanFromEnv()`. Only `prefilter`/`selfRoots`/`includeSelf` act
   * here: a v2 shard defers projection and relocation to `cbd build`, which reads
   * the same environment variables itself (ADR-0002).
   */
  scan?: ScanOptions
  /**
   * Restrict the run to these test titles — the select half.
   *
   * Titles, not indices, and *bare* titles: japa filters on the unqualified name
   * and a qualified one matches nothing (A0 F10). `titlesFor` turns a `Selection`
   * into this list. When this option is absent, `CBD_SELECTION` supplies the list —
   * the path `cbd collect` writes before spawning the run — so the common case
   * needs no plugin change at all. An explicit option wins over the environment.
   */
  only?: string[]
}

/** What japa passes a plugin, as far as this adapter is concerned. */
export interface JapaPluginApi {
  config: JapaConfigLike
  emitter: JapaEmitter
  runner?: JapaRunnerLike
}

/**
 * The runner's own plugin type, imported rather than restated (`cbd-amq`).
 *
 * The adapter used to declare `(japa: JapaPluginApi) => Promise<void>` with a
 * structural emitter whose `on(eventName: string, …)` was the minimum it uses.
 * That is not assignable to `PluginFn` on japa 5.0–5.3: their `on` is generic over
 * the event names, parameter checking is contravariant, and `string` is not
 * assignable to the union. The runtime never cared — the adapter only calls
 * `on(name, listener)` — but the consumer's `configure({ plugins: [cbd()] })`
 * failed to compile, on the one line they were told to write.
 *
 * `@japa/runner/types` is a published subpath of both 5.0 and 5.4, so importing it
 * makes our declaration use *the consumer's* installed version rather than ours.
 * The structural types above stay for the adapter internals and for tests that
 * drive the hooks with stubs.
 */
export type JapaPlugin = PluginFn

/** What both recorders of a run share. */
interface Wiring {
  commit: string
  scan?: ScanOptions
  /** Resolves a correlation id to the test that sent it. Absent without correlation. */
  owners?: OwnerIndex
}

/**
 * Where the service's shard goes.
 *
 * Derived from the test process's shard rather than configured separately, because
 * two variables for one run is one variable too many — and a second shard path that
 * had to be kept in step with the first by hand is a thing to get wrong. The suffix
 * goes before the extension so that `x.ndjson` and `x.service.ndjson` sort together
 * and a glob for shards still matches both.
 *
 * The last dot is only an extension if nothing after it is a path separator; in
 * `/tmp/a.b/c` the dot belongs to a directory name, and appending is the honest
 * answer.
 */
export function serviceShardPath(shard: string): string {
  const dot = shard.lastIndexOf('.')
  const slash = Math.max(shard.lastIndexOf('/'), shard.lastIndexOf('\\'))
  if (dot === -1 || dot < slash) return `${shard}.service`
  return `${shard.slice(0, dot)}.service${shard.slice(dot)}`
}

/**
 * An empty environment value is unset.
 *
 * The 0.0.1-era plugin opened `CBD_SHARD=""` as a path, and consumers had to
 * unset the variable rather than empty it. An empty value now means the same as
 * an absent one.
 */
const envValue = (value: string | undefined): string | undefined =>
  value === undefined || value === '' ? undefined : value

/**
 * The recorders a run needs, opened in the order their windows are taken.
 *
 * Returned as a list rather than installed here, so that the decision — is there a
 * service, and is it reachable — can be exercised without an emitter and without
 * japa.
 *
 * `primary` is a test-process recorder that already exists, which a preload session
 * supplies; the service is then opened around it instead of a new one.
 */
export async function recordersFor(
  env: NodeJS.ProcessEnv,
  shard: string,
  wiring: Wiring,
  primary?: Recorder,
): Promise<Recorder[]> {
  const dir = envValue(socketDirFromEnv(env))
  const inspect = envValue(env[INSPECT_ENV])

  // Two names for one service. Picking one would decide which process the service
  // shard describes, and the two candidates differ by the whole run.
  if (dir !== undefined && inspect !== undefined) {
    throw new Error(
      `${SOCKET_DIR_ENV} and ${INSPECT_ENV} are both set. They name the same service two ` +
        `ways — an instrumented directory and an --inspect target — so a run can record ` +
        `only one. Unset ${INSPECT_ENV} to read the directory, or ${SOCKET_DIR_ENV} to attach.`,
    )
  }

  // Reached before either shard is opened, so that a service which cannot be
  // reached leaves nothing behind. Opening the test process's shard first would
  // drop a header-only file on disk, and a header with no footer is exactly the
  // "interrupted run" shape a later reader has to stop and reason about.
  //
  // Deliberately not wrapped in a try/catch that would fall back to the test
  // process alone. That fallback is the failure this whole task exists to remove,
  // and it would be invisible: the shard would be well-formed and the map would
  // simply have no server-side functions in it.
  //
  // `rescanningSocketSource`, not `socketSource`, and the difference only shows up
  // later: a suite that starts services of its own gets them read too, from the
  // window that starts them onward (ADR-0007). The install-time contract is
  // unchanged — a directory with nothing in it is still an error rather than a
  // silent empty map.
  //
  // `INSPECT_ENV` is the fallback for a service that cannot be restarted with an
  // environment change: the same recorder, reading a target over CDP instead of
  // reading sockets. There is no correlation in that mode — the tags are echoed by
  // the injected instrument, which an attached process does not have — so the
  // window is closed by the runner and attribution is by time, as it is for any
  // service CBD did not start.
  const service =
    inspect !== undefined
      ? await inspectorSource(
          parseInspectorTarget(inspect, allowRemoteFromEnv(env[INSPECT_ALLOW_REMOTE_ENV])),
        )
      : dir === undefined
        ? null
        : await rescanningSocketSource({
            dir,
            // Correlation is turned on by the collector, not by the service's own
            // environment: `recordersFor` is the collector's side of the seam, and a
            // source it opens is a process it is about to read.
            ...(wiring.owners === undefined ? {} : { correlationHeader: CORRELATION_HEADER }),
          })

  const recorders = [
    primary ??
      beginShard({
        ...wiring,
        source: await inProcessSource(),
        sink: new FileSink(shard),
      }),
  ]

  if (service !== null) {
    recorders.push(
      beginShard({
        ...wiring,
        source: service,
        sink: new FileSink(serviceShardPath(shard)),
        // The service's execution is the service's. Both shards are merged later by
        // `buildMap`, which unions the touch sets of a test recorded twice.
        pid: service.pid,
        // A window opens for every test on this recorder too; only the tests that
        // actually touched the service can observe its module state.
        role: 'service',
      }),
    )
  }

  return recorders
}

/**
 * A recording that has started and not yet been handed an emitter.
 *
 * It exists as a value because two entry points start recording and one of them
 * runs long before japa does: the `register` preload opens it while Node is still
 * resolving `--import`, and the plugin adopts it once japa hands over its emitter.
 */
export interface RecordingSession {
  recorders: Recorder[]
  correlator: Correlator | undefined
  stopReads: () => void
  stopProcesses: () => void
}

/**
 * What the preload leaves behind: the in-process half of a recording, held in memory.
 *
 * The preload cannot know whether it is in the process that runs japa — a launcher
 * (`pnpm test`, `npm run`) loads it first through `NODE_OPTIONS` — so it starts only
 * what must start before the entry's imports, and touches neither the shard nor the
 * environment. `adopt` is called by the plugin, the one place that knows this is the
 * runner.
 */
export interface PreloadedSession {
  adopt(): Promise<RecordingSession>
}

/** Where the preload leaves its session. Keyed globally so two copies of this module agree. */
const SESSION_SLOT = Symbol.for('@spikedpunch/cbd-japa/session')
type SessionHolder = { [SESSION_SLOT]?: PreloadedSession | null }

/** The correlator a run needs, if it has a service to correlate with. */
function correlatorFor(): Correlator | undefined {
  // A service is what correlation is for. With none, an id on every request
  // would buy nothing, and patching the process's HTTP client for nothing is
  // exactly the kind of side effect this module exists not to have.
  const dir = socketDirFromEnv()
  return dir === undefined || dir === '' || process.env[CORRELATION_ENV] === 'off'
    ? undefined
    : new Correlator()
}

function wiringFor(
  options: Pick<CbdOptions, 'commit' | 'scan'>,
  correlator: Correlator | undefined,
): Wiring {
  const scan = options.scan ?? scanFromEnv()
  return {
    commit: envValue(options.commit) ?? envValue(process.env.CBD_COMMIT) ?? 'unknown',
    ...(scan === undefined ? {} : { scan }),
    ...(granularityFromEnv() === undefined ? {} : { granularity: 'group' as const }),
    ...(correlator === undefined ? {} : { owners: correlator }),
  }
}

/**
 * Before the test files are imported, so a service a test spawns inherits this and
 * is correlating from its first line. The collector cannot rely on winning the race
 * between "the child started" and "the re-scan attached": measured, that gap is most
 * of a fast test, and a request in it would be attributed by time.
 */
function exportCorrelation(correlator: Correlator | undefined): void {
  if (correlator !== undefined) process.env[CORRELATION_HEADER_ENV] = CORRELATION_HEADER
}

/**
 * Opens the recorders and the trackers for one run, and enters the load phase.
 *
 * Everything that must happen before the first test file is imported happens
 * here, in the order it always did when this was the plugin's body. Nothing in it
 * needs japa.
 */
export async function startRecording(
  shard: string,
  options: Pick<CbdOptions, 'commit' | 'scan'> = {},
): Promise<RecordingSession> {
  const correlator = correlatorFor()
  exportCorrelation(correlator)
  const recorders = await recordersFor(process.env, shard, wiringFor(options, correlator))
  return trackersFor(recorders, correlator)
}

/**
 * Installed after the sources are open, so a service that cannot be reached
 * leaves no patched HTTP client behind.
 */
function trackersFor(recorders: Recorder[], correlator: Correlator | undefined): RecordingSession {
  correlator?.install()
  // The test process reads; the service's reads happen in its own process and
  // are not observable here. Only the first recorder is the in-process one.
  const stopReads = installReadTracking(recorders[0]!)
  // The spec files are about to import; reads made there belong to their tests.
  recorders[0]!.specStart(null)
  const stopProcesses = installProcessTracking(recorders[0]!)
  return { recorders, correlator, stopReads, stopProcesses }
}

/**
 * The preload's half of `startRecording`: coverage and read tracking, in memory.
 *
 * Coverage and the read hooks are what have to be running before the entry's
 * imports. The shard, the service sources, the correlation environment and the HTTP
 * patch are not, and a launcher that only passes through must not take any of them.
 * They wait for `adopt`, which also removes `CBD_SHARD` so a child a test spawns does
 * not reopen the shard.
 */
export async function preloadRecording(shard: string): Promise<PreloadedSession> {
  const correlator = correlatorFor()
  const wiring = wiringFor({}, correlator)
  const sink = new DeferredSink()
  const primary = beginShard({ ...wiring, source: await inProcessSource(), sink })
  const stopReads = installReadTracking(primary)
  primary.specStart(null)
  const stopProcesses = installProcessTracking(primary)
  return {
    async adopt() {
      // Opening the service first keeps the rule that one which cannot be reached
      // leaves nothing on disk: no file is created until it is open.
      exportCorrelation(correlator)
      const recorders = await recordersFor(process.env, shard, wiring, primary)
      correlator?.install()
      delete process.env.CBD_SHARD
      sink.open(shard)
      return { recorders, correlator, stopReads, stopProcesses }
    },
  }
}

/** Leaves a started session for the plugin to adopt. A second one is refused. */
export function parkSession(session: PreloadedSession): void {
  const holder = globalThis as SessionHolder
  if (holder[SESSION_SLOT] != null) {
    throw new Error('cbd: a japa recording session is already parked in this process')
  }
  holder[SESSION_SLOT] = session
}

/** Takes the parked session. Once taken it is gone, so a second plugin call records nothing. */
function takeParkedSession(): PreloadedSession | undefined {
  const holder = globalThis as SessionHolder
  const session = holder[SESSION_SLOT] ?? undefined
  holder[SESSION_SLOT] = null
  return session
}

export function cbd(options: CbdOptions = {}): JapaPlugin {
  return async function cbdPlugin(japa): Promise<void> {
    // The parameter is japa's own PluginFn shape; the cast is the two fields this
    // adapter reads. It is confined to this boundary on purpose: everything below
    // works against the structural types, and the public signature is the runner's.
    const { config, emitter, runner } = japa as unknown as JapaPluginApi
    if (options.enabled === false) return

    // A preload that already started recording wins over the shard named here: the
    // execution before this line is in its session, and a second session would
    // write the same shard from a later start. The preload took its settings from
    // the environment, so `shard`, `commit` and `scan` given here do not apply to it.
    const shard = envValue(options.shard) ?? runVariable('CBD_SHARD')
    const parked = takeParkedSession()
    const session =
      parked !== undefined
        ? await parked.adopt()
        : shard === undefined
          ? undefined
          : await startRecording(shard, options)
    if (session !== undefined) {
      emitter.on('runner:end', session.stopReads)
      emitter.on('runner:end', session.stopProcesses)
      installJapaAdapter(
        emitter,
        session.recorders,
        {
          ...(runner === undefined ? {} : { runner }),
          ...(session.correlator === undefined ? {} : { correlation: session.correlator }),
        },
      )
    }

    // Selecting and recording are independent: a run can be narrowed without
    // being recorded, and recorded without being narrowed.
    //
    // `cbd collect` resolves the selection before it spawns the runner and passes
    // it as a file, because it is the only process holding both the map and the
    // diff. Reading it here is what makes the automatic case automatic; a
    // consumer that never runs `cbd collect` never sets the variable, and one that
    // passes `only` explicitly is not overridden.
    const selection = options.only === undefined ? readSelectionPlan(process.env) : undefined
    // Both are read. A runner that a test starts must not inherit them.
    holdRunVariables()
    const only = options.only ?? selection?.titles
    // The caller's own `--tests`: japa has already put it in the config.
    const asked = config.filters.tests ?? []
    const allowed = (title: string): boolean => asked.length === 0 || asked.includes(title)
    if (only !== undefined) {
      const both = only.filter(allowed)
      const wholeFiles = (selection?.files.length ?? 0) > 0
      if (both.length === 0 && only.length > 0 && !wholeFiles) {
        throw new Error(
          'cbd: --tests and the selection have no test in common, and an empty filter would ' +
            'run everything',
        )
      }
      // With whole files still to be read, a title no test has keeps the filter on.
      applyTests(config, both.length === 0 && wholeFiles ? ['\u0000cbd'] : both)
    }
    // japa filters by title alone, and a whole file's titles are only known once it
    // has been imported: add them when the run starts, before anything is filtered.
    if (selection !== undefined && selection.files.length > 0) {
      const refiner = config.refiner
      if (refiner === undefined || runner === undefined) {
        throw new Error('cbd: this japa version does not let a plugin run a whole test file')
      }
      emitter.on('runner:start', () => {
        refiner.add('tests', titlesIn(runner.suites, selection.files).filter(allowed))
      })
    }
    // The titles filter runs after japa has imported every spec file. When the
    // selection came from the environment it also names each test's file, so the
    // files nothing was selected from are never imported. An explicit `only` has
    // titles and no files, and is left to the titles alone.
    if (selection !== undefined) {
      const wholeOnes = selection.files.map((file) => ({ id: file, file, title: file }))
      if (narrowFiles(config, selection.tests && [...selection.tests, ...wholeOnes])) {
        guardNarrowed(emitter, config.filters.files!)
      }
    }
  }
}
