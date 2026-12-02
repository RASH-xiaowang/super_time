/** Build a disposable graph fixture and run it beside the real backend bundles in a hardened Windows ASAR. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const panels = join(repo, 'src/client/ui-wechat/src/client/pages/wechat-data/panels')

const renderer = `
import { createLayoutRunner } from '@smoke-panels/graph-layout.ts'
import { DEFAULT_GRAPH_SETTINGS as settings } from '@smoke-panels/graph-model.ts'

const report = document.getElementById('report')
const csp = []
window.addEventListener('securitypolicyviolation', e => csp.push(e.violatedDirective))

async function sample(fn) {
  let frames = 0, frame = 0
  const tick = () => { frames++; frame = requestAnimationFrame(tick) }
  frame = requestAnimationFrame(tick)
  const start = performance.now()
  try {
    const result = await fn()
    return [result, Math.round(performance.now() - start), frames]
  } finally { cancelAnimationFrame(frame) }
}

function makeGraph(n) {
  const nodes = Array.from({ length: n }, (_, i) => ({
    id: 'fixture:' + i, label: 'Fixture ' + i, kind: 'note', weight: 1, radius: 8, community: 0,
    x: 0, y: 0, vx: 0, vy: 0, fx: null, fy: null,
  }))
  const edges = nodes.flatMap((node, i) => [1, 2, 3, 4].map(d => ({
    source: node.id, target: nodes[(i + d) % n].id, weight: d, dist: 100, kind: 'reference',
  })))
  return { nodes, edges, communityCount: 1, kindCounts: { note: n } }
}

const runner = createLayoutRunner()
const nativeWorker = window.Worker
let workerCount = 0
try {
  window.Worker = class extends nativeWorker { constructor(...args) { super(...args); workerCount++ } }
  const small = await runner.run({ graph: makeGraph(199), settings })
  const input = { graph: makeGraph(800), settings, fresh: true }
  const [worker, workerMs, workerFrames] = await sample(() => runner.run(input))
  const [warm, warmMs, warmFrames] = await sample(() => runner.run(input))
  const cache = await runner.run({ ...input, fresh: false })
  runner.dispose()

  // Simulate an unavailable browser capability only in this fixture's JS.
  const wrappedWorker = window.Worker
  window.Worker = undefined
  const [main, mainMs, mainFrames] = await sample(() => runner.run(input))
  window.Worker = wrappedWorker
  const stale = runner.run(input)
  runner.dispose()
  const canceled = await stale
  const retry = await runner.run(input)
  const same = (a, b) => a.positions.size === b.positions.size && [...a.positions].every(([id, p]) =>
    p.x === b.positions.get(id)?.x && p.y === b.positions.get(id)?.y)
  report.textContent = JSON.stringify({
    protocol: location.protocol, small: small.engine, worker: worker.engine, warm: warm.engine,
    cache: cache.engine, main: main.engine, cancelled: canceled.engine, retry: retry.engine,
    count: worker.positions.size, parity: same(worker, main) && same(worker, warm), csp, workerCount,
    workerMs, workerFrames, warmMs, warmFrames, mainMs, mainFrames, rendererNode: typeof require,
  })
} catch (e) { report.textContent = JSON.stringify({ error: e.message, stack: e.stack }) }
finally { window.Worker = nativeWorker; runner.dispose() }
`

assert.equal(process.platform, 'win32', 'This fixture uses the local Windows Electron distribution')
const fixture = await mkdtemp(join(tmpdir(), 'offthread-graph-'))
try {
  const html = await readFile(join(repo, 'src/client/ui-app/index.html'), 'utf8')
  const csp = html.match(/<meta http-equiv="Content-Security-Policy"\s+content="[^"]+"\s*\/>/)?.[0]
  assert.ok(csp, 'Production CSP must be present and copied exactly')
  await writeFile(join(fixture, 'index.html'), `<!doctype html><html><head><meta charset="utf-8">${csp}
<title>Graph worker fixture</title></head><body><output id="report"></output>
<script type="module" src="./renderer.ts"></script></body></html>`)
  await writeFile(join(fixture, 'renderer.ts'), renderer)
  const dist = join(fixture, 'dist')
  await build({ configFile: join(repo, 'vite.config.mjs'), root: fixture, publicDir: false,
    cacheDir: join(fixture, 'vite-cache'), logLevel: 'warn',
    resolve: { alias: { '@smoke-panels': panels } }, build: { outDir: dist } })
  const result = spawnSync(process.execPath, [join(repo, 'scripts/offthread-electron-smoke.cjs'), '--gateway', '--graph', dist],
    { cwd: repo, stdio: 'inherit', timeout: 90_000 })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally { await rm(fixture, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }) }
