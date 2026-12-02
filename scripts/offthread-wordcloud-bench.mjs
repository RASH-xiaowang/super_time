#!/usr/bin/env node
/**
 * Synthetic backend word-cloud A/B (no app, profile, account, or network access).
 *   node scripts/offthread-wordcloud-bench.mjs [--repeats 6]
 * Requires Node >=22.16 with node:sqlite and this checkout's installed esbuild.
 * JSON goes to stdout. The production query, pool and worker are temporarily
 * bundled from source; only throwaway files under the OS temp directory are used.
 */
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { arch, availableParallelism, cpus, platform, release, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const SCRIPT = fileURLToPath(import.meta.url)
const SOURCE = fileURLToPath(new URL('../src/backend/wechat-data/src/', import.meta.url))
const MODES = ['serial', 'worker-1', 'worker-2']
// All six permutations balance position and predecessor across complete blocks.
const ORDERS = [[0, 1, 2], [2, 1, 0], [1, 2, 0], [0, 2, 1], [2, 0, 1], [1, 0, 2]]
const MIB = 1024 * 1024
const ROWS = 8_400
const SHARDS = ['message_0.db', 'message_1.db']
const ROOTS = ['startup', 'isolated', 'responsive']
const PHASES = ['startupCold', 'isolatedCold', 'warmCache', 'changedShard', 'responsiveCold']
const PROBE_MS = 10
const CONTACTS = ['星屿小组', '松塔工坊', '云杉实验室', '微光社团']
const TOPICS = [
  '项目文档 设计评审 数据归档 地图标注', '星图观测 山脊徒步 草原露营 野外摄影',
  '城市规划 社区展览 公园读书 交通路线', '音乐节奏 话剧彩排 绘画材料 博物展厅',
  '海洋观测 气候记录 生态调研 样本整理', '瓷器工艺 木雕纹理 手作笔记 蜡染技巧',
  '竹林步道 水库巡查 山谷地图 昆虫图鉴', '无线电台 科学实验 电路维修 电池回收',
]
const TABLE = 'Msg_' + createHash('md5').update('synthetic-benchmark-table').digest('hex')
const BASE_TS = 1_700_000_000 // November 2023 in all time zones
const OPTIONS = { scope: 'global', limit: 400 }
const MARKER = '钨铼'
const APPENDED_ROWS = 64
const JOB = 'wordcloudShard'

function withSqlite(file, options, fn) {
  const db = new DatabaseSync(file, options)
  try { return fn(db) } finally { db.close() }
}

function insertRows(file, fn) {
  return withSqlite(file, {}, db => {
    db.exec('PRAGMA synchronous=OFF; BEGIN;')
    const result = fn(db.prepare(`INSERT INTO ${TABLE} VALUES (?, ?, ?)`))
    db.exec('COMMIT')
    return result
  })
}

function seedFixture(root) {
  mkdirSync(join(root, 'message'), { recursive: true })
  mkdirSync(join(root, 'contact'))
  withSqlite(join(root, 'contact', 'contact.db'), {}, db => {
    db.exec('CREATE TABLE contact (username TEXT PRIMARY KEY, nick_name TEXT)')
    const insert = db.prepare('INSERT INTO contact VALUES (?, ?)')
    for (const [i, name] of CONTACTS.entries()) insert.run(`fixture-contact-${i}`, name)
  })
  return SHARDS.map((shard, index) => {
    const file = join(root, 'message', shard)
    withSqlite(file, {}, db => db.exec(`CREATE TABLE ${TABLE} (create_time INTEGER, local_type INTEGER, message_content)`))
    const scanned = insertRows(file, insert => {
      let scanned = 0
      for (let row = 0; row < ROWS; row++) {
        const type = row % 31 === 0 ? 3 : row % 5 === 0 ? 4294967297 : 1
        const numericOnly = row % 37 === 0
        const topic = (row + 3 * index) % TOPICS.length
        const body = numericOnly ? '12345,678' : [
          `<msg>${CONTACTS[(row + index) % CONTACTS.length]}</msg>`,
          `${TOPICS[topic]} ${TOPICS[(2 * topic + index) % TOPICS.length]} `.repeat(6),
          `fixture ${index}:${row}`,
        ].join(' ')
        insert.run(BASE_TS + row, type, row % 11 === 0 ? Buffer.from(body) : body)
        if (type !== 3 && !numericOnly) scanned++
      }
      return scanned
    })
    const bytes = statSync(file).size
    assert(bytes >= 4 * MIB, `${shard} must exercise production's ≥4 MiB shard gate`)
    return { shard, bytes, rows: ROWS, scanned }
  })
}

function changeOneShard(root) {
  const file = join(root, 'message', SHARDS[0])
  const before = statSync(file)
  insertRows(file, insert => {
    for (let i = 0; i < APPENDED_ROWS; i++) insert.run(BASE_TS + ROWS + i, 1, MARKER)
  })
  // Make this deterministic even on filesystems with coarse timestamps.
  utimesSync(file, before.atime, (before.mtimeMs + 2_000) / 1_000)
}

const rounded = value => Math.round(value * 1_000) / 1_000
function summary(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const pick = p => sorted[Math.ceil(p * sorted.length) - 1]
  const middle = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
  return { n: values.length, p50: rounded(median), p95: rounded(pick(0.95)), max: rounded(sorted.at(-1)) }
}

function memorySnapshot() {
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}

/** Keep only one pending probe, but expose omitted deadlines rather than hiding timer stalls. */
function startProbe(statement, start, rss) {
  let deadline = start + PROBE_MS
  let timer, error
  let missedIntervals = 0
  let readsCompletedWhileScanning = 0
  let peakRss = rss
  const timerLateMs = [], sqliteReadMs = [], foregroundLatencyMs = []
  function tick(endOfScan) {
    const now = performance.now()
    timerLateMs.push(Math.max(0, now - deadline))
    const missed = Math.max(0, Math.floor(((endOfScan ?? now) - deadline) / PROBE_MS))
    missedIntervals += missed
    try {
      const row = statement.get('fixture-contact-0')
      const end = performance.now()
      assert.equal(row?.nick_name, CONTACTS[0], 'foreground read uses the seeded contact lookup')
      sqliteReadMs.push(end - now)
      foregroundLatencyMs.push(end - deadline)
      peakRss = Math.max(peakRss, process.memoryUsage.rss())
      if (endOfScan === undefined) readsCompletedWhileScanning++
    } catch (cause) { error = cause }
    deadline += (missed + 1) * PROBE_MS
    if (endOfScan === undefined && !error) arm()
  }
  function arm() {
    timer = setTimeout(tick, Math.max(1, Math.ceil(deadline - performance.now())))
  }
  arm()
  return {
    stop(end) {
      clearTimeout(timer)
      // Capture a timer that would have fired during a final blocking chunk.
      if (deadline <= end && !error) tick(end)
      if (error) throw error
      return { timerLateMs, sqliteReadMs, foregroundLatencyMs, missedIntervals, readsCompletedWhileScanning, peakRss }
    },
  }
}

async function runInChild({ backend, worker, size, fixture, checkCancellation }) {
  const { queryWordCloud, BoundedWorkerPool } = await import(pathToFileURL(backend).href)
  const expectedScanned = fixture.reduce((n, x) => n + x.scanned, 0)
  let trace
  const nativePrepare = DatabaseSync.prototype.prepare
  // Observe the real main-isolate message scan at statement preparation only (one
  // table per fixture shard). No production code or worker-isolate hooks are changed.
  DatabaseSync.prototype.prepare = function (sql) {
    if (trace && sql.startsWith('SELECT local_type, message_content FROM ')) {
      trace.inlineShards.push(basename(this.location() ?? ''))
      trace.onAdmitted?.()
    }
    return nativePrepare.call(this, sql)
  }
  const pool = size === 0 ? null : new BoundedWorkerPool({
    file: worker, size, maxQueued: 2, queueTimeoutMs: 30_000, runTimeoutMs: 30_000, idleTimeoutMs: 0,
    onSettled: timing => trace.workerTimings.push(timing),
  })

  function newTrace() {
    return { inlineShards: [], jobs: [], workerTimings: [], pending: [], flags: [] }
  }
  function scheduleShard(job) {
    const record = { shard: basename(job.path), status: 'pending' }
    trace.jobs.push(record)
    trace.flags.push(job.cancelFlag)
    // Same stale-job guard as the gateway's production scheduler, with the
    // pool size deliberately overridden to test real single-worker mode too.
    const valid = () => !job.cancelFlag || Atomics.load(new Int32Array(job.cancelFlag), 0) === 0
    const work = pool.run(JOB, job, valid).then(result => {
      record.status = result.status
      if (result.status === 'ok') record.scanned = result.scanned
      return result
    }, error => {
      record.status = 'rejected'
      record.error = error.message
      throw error
    })
    trace.pending.push(work)
    if (trace.jobs.length === SHARDS.length) trace.onAdmitted?.()
    return work
  }
  const execution = pool ? { scheduleShard } : undefined
  function checkWork(path, expectedInline, expectedWorker) {
    const where = `${MODES[size]} ${path}`
    assert.deepEqual([...trace.inlineShards].sort(), [...expectedInline].sort(), `${where}: real inline scans`)
    assert.deepEqual(trace.jobs.map(j => j.shard).sort(), [...expectedWorker].sort(), `${where}: worker submissions (no fallback)`)
    assert.equal(trace.workerTimings.length, expectedWorker.length, `${where}: actual worker replies`)
    const ids = [...new Set(trace.workerTimings.map(t => t.threadId))].sort((a, b) => a - b)
    assert.equal(ids.length, expectedWorker.length === 0 ? 0 : size, `${where}: distinct worker threads`)
    for (const t of trace.workerTimings) {
      assert(t.ok && t.name === JOB && Number.isInteger(t.threadId) && t.threadId > 0 &&
        [t.computeMs, t.queueMs, t.roundTripMs].every(x => Number.isFinite(x) && x >= 0), `${where}: ${JSON.stringify(t)}`)
    }
    for (const job of trace.jobs) {
      assert.equal(job.status, 'ok', `${where}: ${JSON.stringify(job)}`)
      assert.equal(job.scanned, fixture.find(x => x.shard === job.shard).scanned, `${where}: rows scanned in real worker`)
    }
    return ids
  }
  const root = name => join(process.cwd(), name)
  async function measure(phase, name, expectedInline, expectedWorker, statement) {
    trace = newTrace()
    const before = memorySnapshot()
    const cpuStart = process.cpuUsage()
    const start = performance.now()
    const probe = statement && startProbe(statement, start, before.rss)
    let value, end, foreground
    try { value = await queryWordCloud(root(name), OPTIONS, execution) }
    finally {
      end = performance.now()
      foreground = probe?.stop(end)
    }
    const cpu = process.cpuUsage(cpuStart)
    const after = memorySnapshot()
    const ids = checkWork(phase, expectedInline, expectedWorker)
    assert.equal(value.canceled, false, `${phase}: unexpected cancellation`)
    assert.equal(value.scanned, expectedScanned + (phase === 'changedShard' ? APPENDED_ROWS : 0), `${phase}: eligible rows`)
    assert(value.words.length > 0, `${phase}: fixture produced no words`)
    const rssPeak = foreground && Math.max(before.rss, foreground.peakRss, after.rss)
    const metrics = {
      elapsedMs: end - start,
      processCpuMs: (cpu.user + cpu.system) / 1_000,
      rssAfterMiB: after.rss / MIB,
      rssDeltaMiB: (after.rss - before.rss) / MIB,
      mainHeapDeltaMiB: (after.heapUsed - before.heapUsed) / MIB,
      inlineShards: [...trace.inlineShards],
      workerShards: trace.jobs.map(j => j.shard),
      workerThreadIds: ids,
      workerTimings: trace.workerTimings,
    }
    if (foreground) {
      const { peakRss: _rss, ...samples } = foreground
      metrics.sampledPeakRssMiB = rssPeak / MIB
      metrics.sampledPeakRssDeltaMiB = (rssPeak - before.rss) / MIB
      metrics.foreground = samples
    }
    trace = undefined
    return { value, metrics }
  }

  async function cancelAndRetry(reference) {
    const coldOptions = { ...OPTIONS, year: 2023 }
    const controller = new AbortController()
    trace = newTrace()
    const admitted = new Promise(resolve => { trace.onAdmitted = resolve })
    const query = queryWordCloud(root('responsive'), coldOptions, { ...execution, signal: controller.signal })
    // Synchronize on admission/first inline scan, not a sleep or a worker that
    // has already returned. Abort before the host handles completion messages.
    await Promise.race([admitted, query.then(() => assert.fail('cancel: query finished without starting a scan'))])
    if (size > 0) {
      assert.equal(trace.jobs.length, SHARDS.length, 'cancel: no pair admitted')
      assert(trace.flags.every(flag => flag instanceof SharedArrayBuffer && Atomics.load(new Int32Array(flag), 0) === 0), 'cancel: no live flag')
    } else {
      assert(trace.inlineShards.length > 0, 'cancel: inline scan never started')
    }
    const abortAt = performance.now()
    controller.abort()
    const canceled = await query
    const queryAfterAbortMs = performance.now() - abortAt
    assert.deepEqual(canceled, { canceled: true, scanned: 0, words: [] }, 'aborted caller must not receive a result')
    await Promise.allSettled(trace.pending)
    const workerDrainAfterAbortMs = pool ? performance.now() - abortAt : null
    const abortThreadIds = [...new Set(trace.workerTimings.map(t => t.threadId))]
    if (size > 0) {
      assert.deepEqual(trace.inlineShards, [], 'cancel must not rescan inline')
      assert(trace.flags.every(flag => Atomics.load(new Int32Array(flag), 0) === 1), 'workers did not receive cancellation flag')
      assert(trace.jobs.every(j => j.status === 'rejected'), 'canceled pool jobs should be discarded by the stale-job guard')
      assert.equal(abortThreadIds.length, size, 'expected active workers to drain')
      assert(trace.workerTimings.every(t => !t.ok && Number.isFinite(t.computeMs)), 'expected real replies, not worker timeouts')
    }
    const abortJobs = trace.jobs.map(({ shard, status }) => ({ shard, status }))
    trace = newTrace()
    const retry = await queryWordCloud(root('responsive'), coldOptions, execution)
    assert.deepEqual(retry, reference, 'same-key retry must recompute the complete result')
    const retryThreadIds = checkWork('cancel retry', size === 0 ? SHARDS : [], size > 0 ? SHARDS : [])
    trace = undefined
    return { queryAfterAbortMs, workerDrainAfterAbortMs, abortJobs, abortThreadIds, retryThreadIds }
  }

  let contactDb
  try {
    const inline = size === 0 ? SHARDS : []
    const offthread = size > 0 ? SHARDS : []
    const startup = await measure('startupCold', 'startup', inline, offthread)
    const cold = await measure('isolatedCold', 'isolated', inline, offthread)
    const warm = await measure('warmCache', 'isolated', [], [])
    changeOneShard(root('isolated'))
    const changed = await measure('changedShard', 'isolated', [SHARDS[0]], [])
    contactDb = new DatabaseSync(join(root('responsive'), 'contact', 'contact.db'), { readOnly: true })
    const lookup = contactDb.prepare('SELECT nick_name FROM contact WHERE username = ?')
    assert.equal(lookup.get('fixture-contact-0')?.nick_name, CONTACTS[0]) // warm the short read before timing
    const responsive = await measure('responsiveCold', 'responsive', inline, offthread, lookup)
    assert.deepEqual(startup.value, cold.value)
    assert.deepEqual(warm.value, cold.value)
    assert.deepEqual(responsive.value, cold.value)
    assert.equal(cold.value.words.some(w => w.text === MARKER), false)
    assert.equal(changed.value.words.find(w => w.text === MARKER)?.count, APPENDED_ROWS)
    if (pool) {
      assert.deepEqual(cold.metrics.workerThreadIds, startup.metrics.workerThreadIds, 'isolated cold must reuse warmed workers')
      assert.deepEqual(responsive.metrics.workerThreadIds, startup.metrics.workerThreadIds, 'responsiveness must reuse warmed workers')
    }
    const processPeakRssMiB = process.resourceUsage().maxRSS / 1024
    const cancellation = checkCancellation ? await cancelAndRetry(cold.value) : null
    return {
      results: { original: cold.value, changed: changed.value },
      phases: {
        startupCold: startup.metrics, isolatedCold: cold.metrics, warmCache: warm.metrics,
        changedShard: changed.metrics, responsiveCold: responsive.metrics,
      },
      processPeakRssMiB,
      cancellation,
    }
  } finally {
    try { contactDb?.close() } finally {
      try { await pool?.close() } finally { DatabaseSync.prototype.prepare = nativePrepare }
    }
  }
}

async function compile(temp) {
  const entry = join(SOURCE, 'offthread-compute-worker.ts')
  assert(existsSync(entry), 'Production offthread-compute-worker.ts not present; refusing to use a substitute')
  let build
  try { ({ build } = await import('esbuild')) } catch (cause) {
    throw new Error("This benchmark needs the checkout's installed esbuild; it never installs anything", { cause })
  }
  const lib = join(temp, 'lib')
  mkdirSync(lib)
  writeFileSync(join(lib, 'package.json'), '{"type":"module"}\n')
  const backend = join(lib, 'bench-backend.js')
  const worker = join(lib, 'offthread-compute-worker.js')
  const common = { absWorkingDir: SOURCE, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'silent' }
  await Promise.all([
    build({ ...common, outfile: backend, stdin: {
      resolveDir: SOURCE,
      contents: "export { queryWordCloud } from './query/wordcloud.ts'; export { BoundedWorkerPool } from './offthread-pool.ts'",
    } }),
    build({ ...common, outfile: worker, entryPoints: [entry] }),
  ])
  return { backend, worker }
}

function prewarm(dir, buffer) {
  for (const relative of [join('contact', 'contact.db'), ...SHARDS.map(s => join('message', s))]) {
    const fd = openSync(join(dir, relative), 'r')
    try { while (readSync(fd, buffer, 0, buffer.length, null) !== 0) { /* prewarm file pages */ } }
    finally { closeSync(fd) }
  }
}

function childSample(dir, options) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(SUPERTIME_CACHE_TRACE|DSH_WECHAT_SQLITE_.*)$/i.test(key)))
  return new Promise((resolve, reject) => {
    const child = fork(SCRIPT, ['--sample'], { cwd: dir, env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    let report, failure, timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill() }, 90_000)
    child.once('message', message => { report = message })
    child.on('error', error => { failure ??= error })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      const label = MODES[options.size]
      if (timedOut) reject(new Error(`${label} sample exceeded 90 seconds`))
      else if (failure) reject(failure)
      else if (code !== 0 || !report?.ok) reject(new Error(`${label} sample failed (${code ?? signal}): ${report?.error ?? 'no report'}`))
      else resolve(report.value)
    })
    child.send(options, error => { if (error) { failure ??= error; child.kill() } })
  })
}

function summarizeMode(samples) {
  const phases = {}
  for (const phase of PHASES) {
    const rows = samples.map(sample => sample.phases[phase])
    const fields = ['elapsedMs', 'processCpuMs', 'rssAfterMiB', 'rssDeltaMiB', 'mainHeapDeltaMiB',
      'sampledPeakRssMiB', 'sampledPeakRssDeltaMiB']
    phases[phase] = Object.fromEntries(fields.filter(field => field in rows[0]).map(field => [field, summary(rows.map(row => row[field]))]))
    const jobs = rows.flatMap(row => row.workerTimings)
    if (jobs.length > 0) phases[phase].workerJobMs = Object.fromEntries(['queueMs', 'computeMs', 'roundTripMs'].map(field =>
      [field, summary(jobs.map(w => w[field]))]))
  }
  const probes = samples.map(sample => sample.phases.responsiveCold.foreground)
  return {
    phases,
    processPeakRssMiB: summary(samples.map(sample => sample.processPeakRssMiB)),
    foreground: {
      // Overall p95/max across actual probe reads; also show typical per-run p95
      // so longer runs are not the sole influence on the latency comparison.
      ...Object.fromEntries(['timerLateMs', 'sqliteReadMs', 'foregroundLatencyMs'].map(field => {
        const p95s = probes.map(probe => summary(probe[field])?.p95).filter(x => x !== undefined)
        return [field, { pooled: summary(probes.flatMap(p => p[field])), perRunP95: summary(p95s) }]
      })),
      missedIntervals: probes.reduce((n, p) => n + p.missedIntervals, 0),
      readsCompletedWhileScanning: probes.reduce((n, p) => n + p.readsCompletedWhileScanning, 0),
    },
  }
}

function pairedRatios(byMode) {
  return Object.fromEntries(MODES.slice(1).map(mode => [mode, Object.fromEntries(PHASES.map(phase => [phase,
    summary(byMode[mode].map((row, i) => byMode.serial[i].phases[phase].elapsedMs / row.phases[phase].elapsedMs)),
  ]))]))
}

async function main(args) {
  const { values } = parseArgs({ args, options: { repeats: { type: 'string', default: '6' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('Usage: node scripts/offthread-wordcloud-bench.mjs [--repeats N] (default 6; one full cycle of mode orders)')
    return
  }
  const repeats = Number(values.repeats)
  assert(Number.isInteger(repeats) && repeats >= 1, '--repeats must be a positive integer')
  assert(typeof DatabaseSync.prototype.location === 'function', 'This benchmark needs Node >=22.16 for SQLite scan evidence')
  const start = performance.now()
  const temp = mkdtempSync(join(tmpdir(), 'offthread-wordcloud-bench-'))
  const clean = path => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 })
  try {
    const bundles = await compile(temp)
    const template = join(temp, 'template')
    const fixture = seedFixture(template)
    const buffer = Buffer.allocUnsafe(MIB)
    const byMode = Object.fromEntries(MODES.map(mode => [mode, []]))
    const orders = []
    let reference
    for (let i = 0; i < repeats; i++) {
      const order = ORDERS[i % ORDERS.length]
      orders.push(order.map(size => MODES[size]))
      for (const size of order) {
        const dir = mkdtempSync(join(temp, 'sample-'))
        try {
          for (const root of ROOTS) {
            const folder = join(dir, root)
            cpSync(template, folder, { recursive: true })
            prewarm(folder, buffer)
          }
          const { results, ...sample } = await childSample(dir, { ...bundles, size, fixture, checkCancellation: i === repeats - 1 })
          reference ??= results
          assert.deepEqual(results, reference, `${MODES[size]} trial ${i + 1}: word order, counts, and scanned rows must match`)
          byMode[MODES[size]].push(sample)
        } finally { clean(dir) }
      }
    }
    const output = {
      machine: { node: process.version, sqlite: process.versions.sqlite ?? null, os: `${platform()} ${release()}`,
        arch: arch(), cpu: cpus()[0]?.model, availableParallelism: availableParallelism() },
      fixture: { shards: fixture, appendedRows: APPENDED_ROWS, probeIntervalMs: PROBE_MS, limit: OPTIONS.limit },
      repeats,
      orders,
      equalResults: Object.fromEntries(Object.entries(reference).map(([name, result]) => [name, {
        scanned: result.scanned, uniqueWordsReturned: result.words.length,
        sha256: createHash('sha256').update(JSON.stringify(result)).digest('hex'),
      }])),
      summary: Object.fromEntries(MODES.map(mode => [mode, summarizeMode(byMode[mode])])),
      pairedSpeedupVsSerial: pairedRatios(byMode),
      samples: byMode,
      totalRuntimeMs: rounded(performance.now() - start),
      notes: [
        'Synthetic backend only: Node + production query/pool/worker sources, not Electron UI or device/profile throughput.',
        'Fresh process per mode/sample, fixed phase order, OS file pages pre-read. Cold refers to word-cloud caches, not a disk-cold run.',
        'startupCold includes first worker use; isolatedCold and responsiveCold use untouched fixture copies with warmed runtime/pool.',
        'warmCache scans no shards. changedShard appends to one file; its single cache miss runs inline by design in all modes.',
        'Only responsiveCold runs 10 ms foreground probes: indexed SQLite reads in the main isolate, not remote calls. Latency includes timer delay; missed intervals are coalesced, not reported as reads.',
        'Process CPU sums user and system across threads; RSS includes workers, main heap does not. Sampled phase peaks may miss short spikes; process max RSS is a lifetime high-water mark before the optional cancellation check.',
        'Worker counts come from successful real job replies and main-isolate scans are checked separately. Cancellation is verified once per mode after admission, then retried against the same key.',
        'Paired speedup is serial elapsed / worker elapsed (>1 favors workers). p95 uses nearest rank; six runs are exploratory, not pass/fail performance thresholds.',
      ],
    }
    console.log(JSON.stringify(output, null, 2))
  } finally { clean(temp) }
}

if (process.send && process.argv[2] === '--sample') {
  const options = await new Promise(resolve => process.once('message', resolve))
  let report
  try { report = { ok: true, value: await runInChild(options) } }
  catch (error) { report = { ok: false, error: error.stack ?? String(error) }; process.exitCode = 1 }
  await new Promise(resolve => process.send(report, resolve))
  process.disconnect()
} else {
  try { await main(process.argv.slice(2)) }
  catch (error) { console.error(error); process.exitCode = 1 }
}
