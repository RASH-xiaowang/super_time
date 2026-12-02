/** Real Node threads; the active job is controlled by a synthetic shared flag. */
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BoundedWorkerPool } from '../src/offthread-pool.ts'
import { captureReadScope } from '../src/offthread.ts'
import { executeRead, READ_LANES } from '../src/offthread-reads.ts'
import { bumpDataGeneration, invalidateWechatMeta } from '../src/query/meta.ts'
import { cancelScanOnPublish, capturePublishFence, waitForPublishFence } from '../src/query/snapshot-publish-lock.ts'
import { atomicReplace } from '../src/query/sync.ts'

const ENTRY = `
import { DatabaseSync } from 'node:sqlite';
import { parentPort, threadId } from 'node:worker_threads';
parentPort.on('message', ({id, name, args}) => {
  if (name === 'read-until-publish') {
    const db = new DatabaseSync(args.path, { readOnly: true });
    const flag = new Int32Array(args.cancel);
    let old;
    try {
      old = db.prepare('SELECT n FROM fixture').get().n;
      Atomics.store(new Int32Array(args.open), 0, 1);
      const deadline = Date.now() + 4000;
      while (!Atomics.load(flag, 0) && Date.now() < deadline) Atomics.wait(flag, 0, 0, 5);
    } finally { db.close(); }
    parentPort.postMessage({id, ok: true, value: { old, canceled: Atomics.load(flag, 0) !== 0 }});
    return;
  }
  if (name === 'exit') process.exit(13);
  if (name === 'hang') return;
  if (name === 'hold') {
    const flag = new Int32Array(args);
    Atomics.add(flag, 0, 1);
    while (!Atomics.load(flag, 1) && Atomics.wait(flag, 1, 0, 5_000) !== 'timed-out') {}
  }
  parentPort.postMessage({id: name === 'bad-id' ? id + 1 : id, ok: true, value: threadId, computeMs: 0});
});
`
let dir: string
let entry: string
let pools: BoundedWorkerPool[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'st-bounded-worker-'))
  entry = join(dir, 'worker.mjs')
  writeFileSync(entry, ENTRY)
  pools = []
})

afterEach(async () => {
  await Promise.all(pools.map(pool => pool.close()))
  rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
})

function pool(options: Partial<ConstructorParameters<typeof BoundedWorkerPool>[0]> = {}) {
  const value = new BoundedWorkerPool({ file: entry, size: 1, maxQueued: 1,
    queueTimeoutMs: 2_000, runTimeoutMs: 5_000, ...options })
  pools.push(value)
  return value
}

function barrier() {
  const buffer = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT)
  const flag = new Int32Array(buffer)
  return {
    buffer,
    reached: (n: number) => expect.poll(() => Atomics.load(flag, 0), { timeout: 3_000 }).toBe(n),
    release: () => { Atomics.store(flag, 1, 1); Atomics.notify(flag, 1) },
  }
}

describe('bounded worker lanes', () => {
  it('actually starts two threads and measures replies and queue time', async () => {
    const lane = pool({ size: 2 })
    const gate = barrier()
    const pair = Promise.all([lane.run<number>('hold', gate.buffer), lane.run<number>('hold', gate.buffer)])
    void pair.catch(() => {})
    try { await gate.reached(2) } finally { gate.release() }
    const [first, second] = await pair
    expect(first).toBeGreaterThan(0)
    expect(second).toBeGreaterThan(0)
    expect(first).not.toBe(second)
    expect(lane.stats()).toMatchObject({ active: 0, queued: 0, threads: 2, completed: 2, failed: 0, last: { ok: true, computeMs: 0 } })
    expect(lane.stats().last?.roundTripMs).toBeGreaterThan(0)
  })

  it('reserves foreground capacity while analysis is busy, and bounds the busy queue', async () => {
    const analysis = pool({ queueTimeoutMs: 500 })
    const interactive = pool()
    const gate = barrier()
    const active = analysis.run<number>('hold', gate.buffer)
    void active.catch(() => {})
    try {
      await gate.reached(1)
      const queued = expect(analysis.run('echo')).rejects.toThrow('排队超时')
      await expect(analysis.run('echo')).rejects.toThrow('队列已满')
      expect(await interactive.run<number>('echo')).toBeGreaterThan(0)
      expect(analysis.stats().active).toBe(1)
      await queued
    } finally { gate.release() }
    await active
    expect(await analysis.run<number>('echo')).toBeGreaterThan(0)
    expect(analysis.stats().queued).toBe(0)
  })

  it('rejects expired work both in the queue and when the old response arrives', async () => {
    const lane = pool()
    const gate = barrier()
    let valid = true
    const active = expect(lane.run('hold', gate.buffer, () => valid)).rejects.toThrow('数据在读取期间已更新')
    const queued = expect(lane.run('echo', undefined, () => valid)).rejects.toThrow('数据在读取期间已更新')
    try { await gate.reached(1); valid = false } finally { gate.release() }
    await Promise.all([active, queued])
    expect(lane.stats().completed).toBe(0)
    expect(lane.stats().last?.ok).toBe(false)
    expect(await lane.run<number>('echo')).toBeGreaterThan(0)
  })

  it('replaces failed workers without replaying the accepted job', async () => {
    const lane = pool({ runTimeoutMs: 1_500 })
    const first = await lane.run<number>('echo')
    await expect(lane.run('hang')).rejects.toThrow('执行超时')
    const second = await lane.run<number>('echo')
    expect(second).not.toBe(first)
    await expect(lane.run('bad-id')).rejects.toThrow('无效的任务编号')
    await expect(lane.run('echo', () => {})).rejects.toThrow('无法发送')
    await expect(lane.run('exit')).rejects.toThrow('已退出')
    expect(await lane.run<number>('echo')).toBeGreaterThan(0)
    expect(lane.stats()).toMatchObject({ completed: 3, failed: 4, queued: 0 })
  })

  it('rejects pending work on shutdown and leaves no thread or queue', async () => {
    const lane = pool()
    const active = expect(lane.run('hang')).rejects.toThrow('线程池已关闭')
    const queued = expect(lane.run('echo')).rejects.toThrow('线程池已关闭')
    await lane.close()
    await Promise.all([active, queued])
    expect(lane.stats()).toMatchObject({ active: 0, queued: 0, threads: 0 })
    await expect(lane.run('echo')).rejects.toThrow('线程池已关闭')
  })

  it('invalidates on snapshot change or same-root account switch, not on identical reads', () => {
    const root = join(dir, 'decrypted')
    mkdirSync(root)
    const cfg = join(dir, 'config.json')
    writeFileSync(cfg, '{"db_dir":"fixture_a"}')
    const one = captureReadScope(root)
    expect(one.isCurrent()).toBe(true)
    bumpDataGeneration()
    expect(one.isCurrent()).toBe(false)
    expect(captureReadScope(root).key).toBe(one.key)
    const two = captureReadScope(root)
    const next = join(dir, 'config.next')
    writeFileSync(next, '{"db_dir":"fixture_b"}')
    renameSync(next, cfg)
    expect(two.isCurrent()).toBe(false)
    const three = captureReadScope(root)
    expect(three.key).not.toBe(two.key)
    invalidateWechatMeta()
    expect(three.isCurrent()).toBe(false)
    expect(captureReadScope(root).key).not.toBe(three.key)
  })

  it('stops a real SQLite reader before replacing its target and invalidates the old reply', async () => {
    const target = join(dir, 'snapshot.db')
    const temp = join(dir, 'replacement.db')
    for (const [file, value] of [[target, 1], [temp, 2]] as const) {
      const db = new DatabaseSync(file)
      try {
        db.exec('CREATE TABLE fixture(n INTEGER)')
        db.prepare('INSERT INTO fixture(n) VALUES (?)').run(value)
      } finally { db.close() }
    }
    const flag = new Int32Array(new SharedArrayBuffer(4))
    const unrelated = new Int32Array(new SharedArrayBuffer(4))
    const open = new Int32Array(new SharedArrayBuffer(4))
    const unregister = cancelScanOnPublish(target, flag)
    const unregisterOther = cancelScanOnPublish(join(dir, 'another.db'), unrelated)
    const lane = pool()
    const current = capturePublishFence()
    const read = lane.run<{old: number; canceled: boolean}>('read-until-publish', {path: target, cancel: flag.buffer, open: open.buffer})
    void read.catch(() => {})
    try {
      await expect.poll(() => Atomics.load(open, 0), { timeout: 3_000 }).toBe(1)
      expect(current()).toBe(true)
      await atomicReplace(temp, target)
      expect(await read).toEqual({ old: 1, canceled: true })
      expect(Atomics.load(unrelated, 0)).toBe(0)
      expect(current()).toBe(false)
      expect(await waitForPublishFence()).toBe(true)
      const db = new DatabaseSync(target, { readOnly: true })
      try { expect(db.prepare('SELECT n FROM fixture').get()?.n).toBe(2) } finally { db.close() }
    } finally { unregister(); unregisterOther() }
  })

  it('never registers the archive and FTS writers in read lanes', () => {
    expect(READ_LANES.getMessages).toBe('interactive')
    expect(READ_LANES.getNewMessages).toBe('interactive')
    expect(READ_LANES.getGroupInsights).toBe('analysis')
    for (const name of ['getMoments', 'getMomentsAuthors', 'getRevoked', 'searchMembers']) {
      expect(READ_LANES).not.toHaveProperty(name)
      expect(() => executeRead(name, { decrypted: dir })).toThrow('未知只读任务')
    }
  })
})
