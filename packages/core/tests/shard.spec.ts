import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import {
  DeferredSink,
  FileSink,
  IncompleteShardError,
  parseShard,
  ShardVersionError,
  StringSink,
  summarizeShard,
  type ShardRecord,
} from '../src/shard.js'

const HEADER = '{"type":"shard","version":2,"commit":"abc","pid":1,"startedAt":"T0"}'
const SCRIPT =
  '{"type":"script","scriptId":"1","url":"file:///f.js","size":10,"mtimeMs":1}'
const FUNCTION =
  '{"type":"function","scriptId":"1","start":10,"end":20,"name":"add"}'
const TEST_A =
  '{"type":"test","title":"a","file":null,"status":"passed","durationMs":1,"touches":{"1":[[10,20]]}}'
const LOAD = '{"type":"load","touches":{"1":[[0,9]]}}'
const FOOTER = '{"type":"end","tests":1,"finishedAt":"T1"}'

const V1_HEADER = '{"type":"shard","version":1,"commit":"abc","pid":1,"startedAt":"T0"}'

test('a completed shard parses into its records', () => {
  const records = parseShard([HEADER, SCRIPT, FUNCTION, LOAD, TEST_A, FOOTER].join('\n'))
  assert.equal(records.length, 6)
  assert.equal(records[0]?.type, 'shard')
  assert.equal(records[5]?.type, 'end')
})

// A killed run is exactly where the final line is cut mid-record; `--partial` is the
// opt-in for it, so refusing it there defeats the flag.
test('a partial shard whose last line was truncated parses when incomplete is allowed', () => {
  const records = parseShard([HEADER, TEST_A, '{"type":"test","title":"b","fi'].join('\n'), 'shard-1.jsonl', {
    allowIncomplete: true,
  })
  assert.equal(records.length, 2)
})

test('a truncated line before the last is refused even when incomplete is allowed', () => {
  assert.throws(
    () => parseShard([HEADER, '{"type":"test","ti', TEST_A].join('\n'), 'shard-1.jsonl', { allowIncomplete: true }),
    IncompleteShardError,
  )
})

test('a truncated last line is refused when incomplete is not allowed', () => {
  assert.throws(
    () => parseShard([HEADER, TEST_A, '{"type":"test","ti'].join('\n'), 'shard-1.jsonl'),
    IncompleteShardError,
  )
})

// The requirement: a partial run's coverage is not merely incomplete, it is
// wrong — a test that aborted early executed less than it should have.
test('a shard with no end record is refused', () => {
  assert.throws(
    () => parseShard([HEADER, TEST_A].join('\n'), 'shard-1.jsonl'),
    (error: unknown) =>
      error instanceof IncompleteShardError && /interrupted/.test(error.message),
  )
})

// The v1 tuple and the v2 range are both arrays of numbers, so reading one as the
// other yields a well-formed empty map rather than an error. Refusing is the only
// safe answer.
test('a version 1 shard is refused loudly', () => {
  assert.throws(
    () => parseShard([V1_HEADER, TEST_A, FOOTER].join('\n'), 'old.ndjson'),
    (error: unknown) =>
      error instanceof ShardVersionError &&
      /version 1/.test(error.message) &&
      /Re-record/.test(error.message),
  )
})

test('a shard missing its header is refused', () => {
  assert.throws(() => parseShard([TEST_A, FOOTER].join('\n')), IncompleteShardError)
})

// v3 adds the group record; a v2 header cannot have produced one, so a shard
// claiming both is inconsistent. Reading it would silently drop those tests.
test('a version 2 shard carrying a group record is refused', () => {
  const group = '{"type":"group","touches":{},"tests":[]}'
  assert.throws(
    () => parseShard([HEADER, group, FOOTER].join('\n')),
    (error: unknown) =>
      error instanceof IncompleteShardError && /group record/.test(error.message),
  )
})

test('a version 2 shard without group records is still read', () => {
  const records = parseShard([HEADER, TEST_A, FOOTER].join('\n'))
  assert.equal(records.length, 3)
})

test('an empty shard is refused rather than treated as no tests', () => {
  assert.throws(() => parseShard(''), IncompleteShardError)
})

test('a line that is not JSON names the offending line', () => {
  assert.throws(
    () => parseShard([HEADER, '{oops', FOOTER].join('\n'), 'shard-7.jsonl'),
    (error: unknown) =>
      error instanceof IncompleteShardError && /shard-7\.jsonl:2/.test(error.message),
  )
})

test('blank lines between records are tolerated', () => {
  const records = parseShard(`${HEADER}\n\n${TEST_A}\n\n${FOOTER}\n`)
  assert.equal(records.length, 3)
})

test('StringSink round-trips through parseShard', () => {
  const sink = new StringSink()
  for (const line of [HEADER, SCRIPT, FUNCTION, LOAD, TEST_A, FOOTER]) sink.append(line)
  const records = parseShard(sink.text)
  assert.equal(records.length, 6)
})

test('summarizeShard separates tests, the buckets and the tables', () => {
  const records: ShardRecord[] = [
    { type: 'shard', version: 2, commit: 'abc', pid: 1, startedAt: 'T0' },
    { type: 'script', scriptId: '1', url: 'file:///f.js', size: 10, mtimeMs: 1 },
    { type: 'function', scriptId: '1', start: 0, end: 9, name: '' },
    { type: 'function', scriptId: '1', start: 10, end: 20, name: 'add' },
    { type: 'load', touches: { '1': [[0, 9]] } },
    { type: 'between', touches: { '1': [[3, 3]] } },
    { type: 'between', touches: { '1': [[2, 4]] } },
    { type: 'test', title: 'a', file: null, status: 'passed', durationMs: 1, touches: {} },
    { type: 'end', tests: 1, finishedAt: 'T1' },
  ]
  const summary = summarizeShard(records)
  assert.equal(summary.header.commit, 'abc')
  assert.equal(summary.tests.length, 1)
  assert.equal(summary.load.length, 1)
  assert.equal(summary.between.length, 2)
  assert.deepEqual(
    summary.scripts.map((script) => script.url),
    ['file:///f.js'],
  )
  assert.deepEqual(
    summary.functions.map((fn) => fn.start),
    [0, 10],
  )
})

test('a shard with a second header is refused', () => {
  const one = [HEADER, TEST_A, FOOTER].join('\n')
  assert.throws(() => parseShard(`${one}\n${one}`), /second shard header/)
})

test('a shard with a record after its end record is refused', () => {
  assert.throws(
    () => parseShard([HEADER, TEST_A, FOOTER, TEST_A].join('\n')),
    /record after its end record/,
  )
})

test('a shard with two end records is refused', () => {
  assert.throws(() => parseShard([HEADER, TEST_A, FOOTER, FOOTER].join('\n')), /after its end record/)
})

test('a record after the end is refused even for a partial shard', () => {
  assert.throws(
    () => parseShard([HEADER, TEST_A, FOOTER, TEST_A].join('\n'), 's', { allowIncomplete: true }),
    /record after its end record/,
  )
})

test('a shard that records the same test identity twice is refused', () => {
  assert.throws(
    () => parseShard([HEADER, TEST_A, TEST_A, FOOTER].join('\n')),
    /same test identity twice/,
  )
})

test('a repeated title with distinct ordinals still parses', () => {
  const second = TEST_A.replace('"title":"a"', '"title":"a","ordinal":1')
  const records = parseShard([HEADER, TEST_A, second, FOOTER].join('\n'))
  assert.equal(records.filter((record) => record.type === 'test').length, 2)
})

test('a repeated attributed identity still parses', () => {
  const attributed = TEST_A.replace('"status"', '"attributed":true,"status"')
  const records = parseShard([HEADER, attributed, attributed, FOOTER].join('\n'))
  assert.equal(records.filter((record) => record.type === 'test').length, 2)
})

test('both file sinks create a missing folder for the shard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-sink-'))
  try {
    new FileSink(join(dir, 'a', 'b', 'run.ndjson')).reset()
    new DeferredSink().open(join(dir, 'c', 'run.ndjson'))
    assert.ok(existsSync(join(dir, 'a', 'b', 'run.ndjson')))
    assert.ok(existsSync(join(dir, 'c', 'run.ndjson')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FileSink.reset starts a new run at the same path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-sink-'))
  const path = join(dir, 'run.ndjson')
  try {
    writeFileSync(path, 'old-run\n')
    const sink = new FileSink(path)
    sink.reset()
    sink.append('{"type":"shard"}')
    assert.equal(readFileSync(path, 'utf8'), '{"type":"shard"}\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeferredSink creates no file until it is opened', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-sink-'))
  const path = join(dir, 'run.ndjson')
  try {
    const sink = new DeferredSink()
    sink.reset()
    sink.append('{"type":"shard"}')
    assert.equal(existsSync(path), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeferredSink.open writes what was held, then appends directly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-sink-'))
  const path = join(dir, 'run.ndjson')
  try {
    writeFileSync(path, 'old-run\n')
    const sink = new DeferredSink()
    sink.append('stale')
    sink.reset()
    sink.append('first')
    sink.open(path)
    sink.append('second')
    assert.equal(readFileSync(path, 'utf8'), 'first\nsecond\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a second recording of a commit is written beside the first, not over it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-sink-'))
  const header = (commit: string, pid: number): string =>
    JSON.stringify({ type: 'shard', version: 3, commit, pid })
  const record = (name: string, commit: string, pid: number): void => {
    const sink = new FileSink(join(dir, name))
    sink.reset()
    sink.append(header(commit, pid))
  }
  const opened = (name: string, commit: string, pid: number): void => {
    const sink = new DeferredSink()
    sink.append(header(commit, pid))
    sink.open(join(dir, name))
  }
  try {
    record('run.ndjson', 'aaa', 1)
    record('run.ndjson', 'aaa', 2)
    opened('run.ndjson', 'aaa', 3)
    record('run.service.ndjson', 'aaa', 4)
    record('run.service.ndjson', 'aaa', 5)
    const pid = String(process.pid)
    assert.deepEqual(readdirSync(dir).sort(), [
      `run.${pid}-2.ndjson`,
      `run.${pid}.ndjson`,
      `run.${pid}.service.ndjson`,
      'run.ndjson',
      'run.service.ndjson',
    ])
    assert.equal(readFileSync(join(dir, 'run.ndjson'), 'utf8'), `${header('aaa', 1)}\n`)

    // Another commit's recording is no use to a build of this one.
    record('run.ndjson', 'bbb', 6)
    assert.equal(readFileSync(join(dir, 'run.ndjson'), 'utf8'), `${header('bbb', 6)}\n`)

    // The same sink starting again replaces only what it wrote.
    const again = new FileSink(join(dir, 'run.ndjson'))
    again.reset()
    again.append(header('bbb', 7))
    again.reset()
    again.append(header('bbb', 8))
    // The sibling left by the older commit is free to reuse.
    assert.equal(readFileSync(join(dir, `run.${pid}.ndjson`), 'utf8'), `${header('bbb', 8)}\n`)
    assert.equal(readFileSync(join(dir, 'run.ndjson'), 'utf8'), `${header('bbb', 6)}\n`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
