/**
 * Mixing light and counted windows must not lose a call.
 *
 * Light (yes/no) coverage lets V8 optimize, and a function it inlines before being
 * asked to report it again would be missing from a later window. Generated functions
 * mark themselves when they run, which is the truth each window is checked against.
 * The loops are long enough for V8 to optimize them.
 */
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { test } from '@japa/runner'
import { inProcessSource } from '../src/source/in-process.js'

const LAYERS = 5
const WIDTH = 10
const COUNT = LAYERS * WIDTH
const URL = 'file:///cbd-light-fuzz/generated.js'

function random(seed: number): (below: number) => number {
  let state = (seed * 2654435761) >>> 0 || 1
  return (below) => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state % below
  }
}

/** Layers of calls in the shapes V8 treats differently; `P[k]` says when call `k` starts. */
function generate(rnd: (below: number) => number): { source: string; edges: number } {
  let edges = 0
  const parts: string[] = []
  for (let i = COUNT - 1; i >= 0; i -= 1) {
    const layer = Math.floor(i / WIDTH)
    const below = (): number => (layer + 1) * WIDTH + rnd(WIDTH)
    let body = `T[${i}] = 1; let a = (x + ${i}) | 0;`
    for (let e = 0; layer < LAYERS - 1 && e < 3; e += 1) {
      body += ` if (P[${edges}] !== 0 && R[0] >= P[${edges}]) a = (a + c${below()}(x)) | 0;`
      edges += 1
    }
    body += ' return a'
    // A loop optimized while it is on the stack, whose callee is first called late.
    let loop = ''
    if (layer < LAYERS - 1) {
      loop = `if (P[${edges}] !== 0) for (let q = 0; q < 4000; q++) { a = (a + q) | 0; if (q >= P[${edges}] * 6) a = (a + c${below()}(q & 7)) | 0; if (q === P[${edges}] * 6 + 3) break }`
      edges += 1
    }
    const c = `const c${i} = (x) =>`
    const shapes = [
      `function f_${i}(x) { ${body} }\n${c} f_${i}(x)`,
      `class K${i} { m_${i}(x) { ${body} } }\nconst o${i} = new K${i}(); ${c} o${i}.m_${i}(x)`,
      `const o${i} = { v: 0, get g_${i}() { const x = this.v; ${body} } }\n${c} { o${i}.v = x; return o${i}.g_${i} }`,
      `${c} [x].map(function f_${i}(x) { ${body} })[0]`,
      `function f_${i}(x) { ${body} }\nconst b${i} = f_${i}.bind(null); ${c} Reflect.apply(b${i}, null, [x])`,
      `function F_${i}(x) { T[${i}] = 1; this.v = (() => { ${body} })() }\n${c} new F_${i}(x).v`,
      `function* f_${i}(x) { ${body} }\n${c} f_${i}(x).next().value`,
      `const make${i} = () => function f_${i}(x) { ${body} }\n${c} make${i}()(x)`,
      `async function f_${i}(x) { ${body} }\n${c} { f_${i}(x); return 1 }`,
      `function f_${i}(x) { T[${i}] = 1; let a = (x + ${i}) | 0; ${loop} return a }\n${c} f_${i}(x)`,
    ]
    // The first of each layer is a plain function, so a driver always has a root.
    parts.push(shapes[i % WIDTH === 0 ? 0 : rnd(shapes.length)]!)
  }
  const roots = Array.from({ length: WIDTH }, (_, i) => `if (roots[${i}]) c${i}(r)`).join('; ')
  const source = `(function (T, P, R) {\n${parts.join('\n')}\nreturn (roots, reps) => { for (let r = 0; r < reps; r++) { R[0] = r + 1; ${roots} } }\n})`
  return { source, edges }
}

test('every call is reported when light and counted windows are mixed', async () => {
  const source = await inProcessSource()
  const missed: string[] = []
  let ran = 0
  try {
    for (const seed of [1, 2, 3]) {
      const rnd = random(seed)
      const generated = generate(rnd)
      const T = new Uint8Array(COUNT)
      const P = new Int32Array(generated.edges)
      const R = new Int32Array(1)
      const url = `${URL}?${String(seed)}`
      const build = vm.runInThisContext(generated.source, { filename: url }) as (
        ...state: [Uint8Array, Int32Array, Int32Array]
      ) => (roots: boolean[], reps: number) => void
      const run = build(T, P, R)
      source.takeSync(rnd(2) === 0)
      for (let window = 0; window < 60; window += 1) {
        const density = [0, 10, 40, 90][rnd(4)]!
        const reps = [1, 3, 60, 1200][rnd(4)]!
        for (let k = 0; k < P.length; k += 1) {
          const when = [1, 1, 2, Math.max(1, reps - 1), Math.max(1, reps >> 1)][rnd(5)]!
          P[k] = rnd(100) < density ? when : 0
        }
        const roots = Array.from({ length: WIDTH }, () => rnd(3) === 0)
        T.fill(0)
        run(roots, reps)
        // One take per window, as the recorder does: it closes this one and picks
        // the next one's mode, so light windows also follow each other.
        const reported = new Set<number>()
        for (const script of source.takeSync(rnd(2) === 0)) {
          if (script.url !== url) continue
          for (const fn of script.functions) {
            const named = /_(\d+)$/.exec(fn.functionName)
            if (named !== null && fn.ranges[0]!.count > 0) reported.add(Number(named[1]))
          }
        }
        for (let i = 0; i < COUNT; i += 1) {
          if (T[i] === 0) continue
          ran += 1
          if (!reported.has(i)) missed.push(`seed ${String(seed)} window ${String(window)} function ${String(i)}`)
        }
      }
    }
  } finally {
    source.close()
  }
  assert.ok(ran > 1000, `only ${String(ran)} calls were checked`)
  assert.deepEqual(missed.slice(0, 5), [], `${String(missed.length)} of ${String(ran)} calls missing`)
}).timeout(60_000)
