import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import { selectionPattern } from '../src/config.js'

function withSelection<T>(content: string, body: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-config-'))
  const path = join(dir, 'selection.json')
  writeFileSync(path, content)
  try {
    return body(path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('reads the v2 selection the writers emit', () => {
  withSelection(
    JSON.stringify({ version: 2, tests: [{ id: 'a::b', file: 'a', title: 'b' }] }),
    (path) => assert.equal(selectionPattern(path), '^(?:b)$'),
  )
})

test('still reads a v1 titles file', () => {
  withSelection(JSON.stringify({ titles: ['b'] }), (path) =>
    assert.equal(selectionPattern(path), '^(?:b)$'),
  )
})

test('an empty v2 selection is refused', () => {
  withSelection(JSON.stringify({ version: 2, tests: [] }), (path) =>
    assert.throws(() => selectionPattern(path), /selection is empty/),
  )
})

test('a malformed v2 test is refused', () => {
  withSelection(JSON.stringify({ version: 2, tests: [{ file: 'a' }] }), (path) =>
    assert.throws(() => selectionPattern(path), /v2 selection needs/),
  )
})

// A stored title does not say which ` > ` occurrences were separators. Admitting
// every reading can over-select; guessing one skipped the selected test silently.
test('a title containing " > " admits every reading', () => {
  withSelection(JSON.stringify({ titles: ['outer > a > b'] }), (path) =>
    assert.equal(
      selectionPattern(path),
      '^(?:outer > a > b|outer\\s+a > b|outer > a\\s+b|outer\\s+a\\s+b)$',
    ),
  )
})

test('whole files keep the pattern only when this environment is sure to run them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbd-jest-docblock-'))
  const other = join(dir, 'dom.test.js')
  writeFileSync(other, '/** @jest-environment jsdom */\n')
  const own = { testEnvironment: '@spikedpunch/cbd-jest/environment' }
  const pattern = (files: string[], config: Record<string, unknown>): string | undefined => {
    let found: string | undefined
    withSelection(JSON.stringify({ version: 3, selected: [], files }), (path) => {
      found = selectionPattern(path, config)
    })
    return found
  }
  try {
    const plain = join(dir, 'plain.test.js')
    writeFileSync(plain, '')
    assert.equal(pattern([plain], own), '(?!)')
    assert.equal(pattern([other], own), undefined)
    assert.equal(pattern([plain], {}), undefined)
    assert.equal(pattern([plain], { testEnvironment: 'node' }), undefined)
    assert.equal(pattern([plain], { ...own, projects: [] }), undefined)
    assert.equal(pattern([plain], { ...own, testRunner: 'jest-jasmine2' }), undefined)
    assert.equal(pattern([join(dir, 'gone.test.js')], own), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a selection naming whole files applies no pattern, so nothing in them is skipped', () => {
  withSelection(
    JSON.stringify({ version: 3, selected: [{ id: 'a::b', file: 'a', title: 'b' }], files: ['a'] }),
    (path) => assert.equal(selectionPattern(path), undefined),
  )
})
