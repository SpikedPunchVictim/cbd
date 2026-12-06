/**
 * The read tracker: which public `fs` calls it sees, and that it puts the module
 * back.
 *
 * A named ESM import is the case worth pinning: it is a live binding to the
 * builtin's exports, so without `syncBuiltinESMExports()` the wrapper would only
 * catch `fs.readFileSync(...)` calls, not `import { readFileSync }` — and a spec
 * that imports the function is the common shape.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  open,
  openSync,
  readFileSync as esmReadFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { realpath } from '../src/paths.js'
import { copyFile, cp, open as openHandle, readdir, readFile, readlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import { installReadTracking, withoutReadTracking } from '../src/read-tracker.js'

function makeTree(): {
  root: string
  file: string
  missing: string
  cleanup: () => void
} {
  const root = realpath(mkdtempSync(join(tmpdir(), 'cbd-reads-')))
  const file = join(root, 'data.txt')
  writeFileSync(file, 'one\n')
  mkdirSync(join(root, 'sub'))
  return {
    root,
    file,
    missing: join(root, 'absent.txt'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test('tracks sync, ESM-named, promise and directory reads', async () => {
  const tree = makeTree()
  try {
    const reads: string[] = []
    const dirs: string[] = []
    const stop = installReadTracking({
      noteRead: (path) => reads.push(path),
      noteReadDir: (path) => dirs.push(path),
    })
    try {
      esmReadFileSync(tree.file, 'utf8')
      await readFile(tree.file, 'utf8')
      await readdir(tree.root)
      assert.equal(existsSync(tree.missing), false)

      assert.ok(reads.includes(tree.file), `sync/ESM/promise read missing: ${reads.join(', ')}`)
      assert.ok(reads.includes(tree.missing), 'an existence check is a dependency too')
      assert.ok(dirs.includes(tree.root), `directory read missing: ${dirs.join(', ')}`)
    } finally {
      stop()
    }

    const before = reads.length
    esmReadFileSync(tree.file, 'utf8')
    assert.equal(reads.length, before, 'uninstall restores the original functions')
  } finally {
    tree.cleanup()
  }
})

test('the newest installed sink is the active one', async () => {
  const tree = makeTree()
  try {
    const first: string[] = []
    const second: string[] = []
    const stopFirst = installReadTracking({
      noteRead: (path) => first.push(path),
      noteReadDir: () => {},
    })
    const stopSecond = installReadTracking({
      noteRead: (path) => second.push(path),
      noteReadDir: () => {},
    })
    try {
      esmReadFileSync(tree.file, 'utf8')
      assert.deepEqual(first, [], 'the older file must not receive the newer file’s reads')
      assert.deepEqual(second, [tree.file])
    } finally {
      stopSecond()
    }
    esmReadFileSync(tree.file, 'utf8')
    assert.deepEqual(first, [tree.file], 'removing the top sink falls back to the previous one')
    stopFirst()
  } finally {
    tree.cleanup()
  }
})

function trackReads(): { reads: string[]; dirs: string[]; stop: () => void } {
  const reads: string[] = []
  const dirs: string[] = []
  const stop = installReadTracking({
    noteRead: (path) => reads.push(path),
    noteReadDir: (path) => dirs.push(path),
  })
  return { reads, dirs, stop }
}

test('a file opened for reading is a read, however the flags spell it', async () => {
  const tree = makeTree()
  try {
    const { reads, stop } = trackReads()
    try {
      for (const flags of [
        'r',
        'r+',
        'rs+',
        'a+',
        'w+',
        fsConstants.O_RDONLY,
        fsConstants.O_RDWR,
      ]) {
        reads.length = 0
        closeSync(openSync(tree.file, flags))
        assert.ok(reads.includes(tree.file), `openSync(${String(flags)}) not tracked`)
      }
      reads.length = 0
      closeSync(openSync(tree.file, undefined as never))
      assert.ok(reads.includes(tree.file), 'default flags read')

      reads.length = 0
      await new Promise<void>((done, fail) =>
        open(tree.file, 'r', (error, fd) => (error ? fail(error) : (closeSync(fd), done()))),
      )
      assert.ok(reads.includes(tree.file), 'callback open not tracked')

      reads.length = 0
      const handle = await openHandle(tree.file)
      await handle.readFile('utf8')
      await handle.close()
      assert.ok(reads.includes(tree.file), 'FileHandle read not tracked')
    } finally {
      stop()
    }
  } finally {
    tree.cleanup()
  }
})

test('a file opened only for writing is not a read', async () => {
  const tree = makeTree()
  try {
    const { reads, stop } = trackReads()
    try {
      const writeOnly = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC
      for (const flags of ['w', 'wx', 'a', 'ax', writeOnly]) {
        const target = join(tree.root, `out-${String(flags)}.txt`)
        closeSync(openSync(target, flags))
        await (await openHandle(target, typeof flags === 'string' ? 'a' : 'w')).close()
      }
      assert.deepEqual(reads, [])
    } finally {
      stop()
    }
  } finally {
    tree.cleanup()
  }
})

test('copyFile and readlink record the file they read', async () => {
  const tree = makeTree()
  try {
    const link = join(tree.root, 'link')
    symlinkSync('data.txt', link)
    const { reads, dirs, stop } = trackReads()
    try {
      const expectRead = (path: string, what: string): void => {
        assert.ok(reads.includes(path), `${what} not tracked: ${reads.join(', ')}`)
        reads.length = 0
      }
      copyFileSync(tree.file, join(tree.root, 'c1'))
      expectRead(tree.file, 'copyFileSync source')
      await copyFile(tree.file, join(tree.root, 'c2'))
      expectRead(tree.file, 'promises.copyFile source')
      cpSync(tree.file, join(tree.root, 'c3'))
      expectRead(tree.file, 'cpSync source')
      await cp(tree.file, join(tree.root, 'c4'))
      expectRead(tree.file, 'promises.cp source')
      mkdirSync(join(tree.root, 'tree'))
      cpSync(join(tree.root, 'tree'), join(tree.root, 'tree2'), { recursive: true })
      assert.ok(dirs.includes(join(tree.root, 'tree')), 'recursive cp reads the directory tree')
      reads.length = 0
      readlinkSync(link)
      expectRead(link, 'readlinkSync')
      await readlink(link)
      expectRead(link, 'promises.readlink')
    } finally {
      stop()
    }
  } finally {
    tree.cleanup()
  }
})

test('withoutReadTracking suppresses tool reads and restores after a throw', () => {
  const tree = makeTree()
  try {
    const reads: string[] = []
    const stop = installReadTracking({
      noteRead: (path) => reads.push(path),
      noteReadDir: () => {},
    })
    try {
      esmReadFileSync(tree.file)
      const before = reads.length
      withoutReadTracking(() => {
        esmReadFileSync(tree.file)
        existsSync(tree.missing)
        try {
          withoutReadTracking(() => {
            throw new Error('nested')
          })
        } catch {
          // the throw must not leave tracking suppressed
        }
      })
      assert.equal(reads.length, before, 'tool work adds no read')
      esmReadFileSync(tree.file)
      assert.ok(reads.length > before, 'tracking is restored after the callback')
    } finally {
      stop()
    }
  } finally {
    tree.cleanup()
  }
})

test('the module loader reading code is not a dependency; imported data is', async () => {
  const tree = makeTree()
  try {
    const esm = join(tree.root, 'esm.mjs')
    const cjs = join(tree.root, 'cjs.cjs')
    const data = join(tree.root, 'cases.json')
    const text = join(tree.root, 'oracle.js')
    writeFileSync(esm, 'export const one = 1\n')
    writeFileSync(cjs, 'module.exports = 1\n')
    writeFileSync(data, '[1]\n')
    writeFileSync(text, 'export const two = 2\n')
    const reads: string[] = []
    const stop = installReadTracking({ noteRead: (path) => reads.push(path), noteReadDir: () => {} })
    try {
      await import(pathToFileURL(esm).href)
      createRequire(import.meta.url)(cjs)
      await import(pathToFileURL(data).href, { with: { type: 'json' } })
      // A test reading source as text is still a read.
      esmReadFileSync(text, 'utf8')
    } finally {
      stop()
    }
    assert.ok(!reads.includes(esm), 'an imported ES module was recorded as read')
    assert.ok(!reads.includes(cjs), 'a required module was recorded as read')
    assert.ok(reads.includes(data), `imported JSON missing: ${reads.join(', ')}`)
    assert.ok(reads.includes(text), 'a text read of code must stay')
  } finally {
    tree.cleanup()
  }
})

test('fingerprints a file each time it holds other bytes than at the last read', () => {
  const tree = makeTree()
  try {
    const stamps: Array<[string, string | undefined]> = []
    const stop = installReadTracking({
      noteRead: () => {},
      noteReadDir: () => {},
      noteStamp: (path, sha1) => stamps.push([path, sha1]),
    })
    try {
      esmReadFileSync(tree.file)
      esmReadFileSync(tree.file)
      // Another process, which the tracker cannot see: an outside edit.
      execFileSync(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(tree.file)}, 'two\\n')`])
      esmReadFileSync(tree.file)
    } finally {
      stop()
    }
    // An unchanged file is hashed once; an edit between reads is a second answer.
    const sha = (text: string): string => createHash('sha1').update(text).digest('hex')
    assert.deepEqual(stamps, [
      [tree.file, sha('one\n')],
      [tree.file, sha('two\n')],
    ])
  } finally {
    tree.cleanup()
  }
})

const WRITERS: Array<[string, (file: string, text: string, spare: string) => void | Promise<void>]> = [
  ['writeFileSync', (file, text) => writeFileSync(file, text)],
  ['promises.writeFile', (file, text) => writeFile(file, text)],
  ['appendFileSync after truncating', (file, text) => {
    writeFileSync(file, '')
    appendFileSync(file, text)
  }],
  ['openSync for writing', (file, text) => {
    const fd = openSync(file, 'w')
    writeSync(fd, text)
    closeSync(fd)
  }],
  ['copyFileSync onto it', (file, text, spare) => {
    writeFileSync(spare, text)
    copyFileSync(spare, file)
  }],
  ['renameSync onto it', (file, text, spare) => {
    writeFileSync(spare, text)
    renameSync(spare, file)
  }],
]

for (const [name, write] of WRITERS) {
  test(`a file this process rewrites with ${name} keeps only the version it began with`, async () => {
    // A test that swaps a fixture, runs code against it and puts it back is its own edit,
    // not one made behind its back: the versions after its first write are not fingerprinted.
    const tree = makeTree()
    try {
      const stamps: Array<[string, string | undefined]> = []
      const stop = installReadTracking({
        noteRead: () => {},
        noteReadDir: () => {},
        noteStamp: (path, sha1) => stamps.push([path, sha1]),
      })
      try {
        esmReadFileSync(tree.file)
        await write(tree.file, 'two\n', join(tree.root, 'spare.txt'))
        esmReadFileSync(tree.file)
        await write(tree.file, 'one\n', join(tree.root, 'spare.txt'))
        esmReadFileSync(tree.file)
      } finally {
        stop()
      }
      const real = stamps.flatMap(([, sha1]) => (sha1 === undefined ? [] : [sha1]))
      assert.deepEqual(real, [createHash('sha1').update('one\n').digest('hex')])
      // The path still counts as read.
      assert.ok(stamps.some(([path, sha1]) => path === tree.file && sha1 === undefined))
    } finally {
      tree.cleanup()
    }
  })
}

test('a file that does not exist, and a directory, are not fingerprinted', () => {
  const tree = makeTree()
  try {
    const stamps: string[] = []
    const stop = installReadTracking({
      noteRead: () => {},
      noteReadDir: () => {},
      noteStamp: (path) => stamps.push(path),
    })
    try {
      existsSync(tree.missing)
      existsSync(join(tree.root, 'sub'))
    } finally {
      stop()
    }
    assert.deepEqual(stamps, [])
  } finally {
    tree.cleanup()
  }
})
