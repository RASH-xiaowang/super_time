// @vitest-environment jsdom
/**
 * FR-3 的行为判据：**已解码的图按批提交，不是每张一次**（2026-11-30）。
 *
 * ## 改前的白烧
 *
 * `drainSnsWorkPool` 的回调里，每张图完成就 `commitSnsImages({ [key]: entry })`。
 * 每次 `commitSnsImages` 都要：
 *
 *  · `root.querySelectorAll('[data-sns-key]')` —— 一次全容器 DOM 遍历；
 *  · 对**每一格** `isInViewport(el, root)` —— 每格 2 次 `getBoundingClientRect`。
 *
 * 一屏按 12 卡 × 9 格 ≈ **108 个占位**，一屏 30 张图 ⇒
 * **30 次 DOM 遍历 + ≈6,480 次 rect 读取**（rect 与图像解码交错 ⇒ 反复强制布局）。
 * 另外 `snsImageEntries` 每次换新对象 ⇒ 所有卡片 props 换身份 ⇒ 卡片重渲 ≈3,000 次/屏。
 *
 * ## 这里测的是**真模块**（`moments-media-commit-buffer.ts`）
 *
 * 缓冲已从 hook 里抽成独立模块（两个理由：hook 的 `useMomentsMedia` 有 250 行硬上限；
 * 缓冲语义与 React 无关，单独可测）。
 *
 * ## 四条必须保住的行为
 *
 *  1. 30 张图 ⇒ 提交次数 ⌈30/4⌉，不是 30（批量的收益）；
 *  2. **快的不能等慢的** —— 不足一批时微任务里必须放行（既有 spec
 *     `moments-media.spec.ts` 精确钉住过「不能等整批 Promise.all」）；
 *  3. **收尾必须 flush** —— 最后不足一批的图要上屏，否则表现是「最后两三张一直是占位图标」，
 *     且不报任何错；
 *  4. 微任务已排但先被同步 flush 掉时，不许再交空批（白付一次 DOM 遍历）。
 *
 * @module moments-media-batch-commit
 */
import { describe, expect, it, vi } from 'vitest'
import type { SnsImageEntry } from './moments-media-types.ts'
import { createCommitBuffer } from './moments-media-commit-buffer.ts'

const entry = (tag: string): SnsImageEntry => ({ url: 'data:' + tag, original: false })

/** 让排好的微任务跑完（与既有 spec 的 `tick()` 同口径）。 */
const tick = (): Promise<void> => Promise.resolve()

describe('FR-3 提交缓冲：批量', () => {
  it('30 张进缓冲、攒够 4 就交 ⇒ 7 次 + 收尾 1 次 = 8 次（不是 30 次）', () => {
    const batches: string[][] = []
    const buf = createCommitBuffer((b) => batches.push(Object.keys(b).sort()), 4)
    for (let i = 0; i < 30; i++) buf.stage('k' + String(i), entry(String(i)))
    buf.flush()
    expect(batches.length, '每张图各提交一次 ⇒ 30 次 DOM 遍历 + 6,480 次 rect').toBe(8)
    expect(batches.flat(), '30 张一张都不能丢').toHaveLength(30)
  })

  it('攒够一批立刻交付，不等微任务', () => {
    const batches: string[][] = []
    const buf = createCommitBuffer((b) => batches.push(Object.keys(b)), 4)
    for (let i = 0; i < 4; i++) buf.stage('k' + String(i), entry(String(i)))
    expect(batches, '攒够 4 张却要等微任务 ⇒ 白延迟一拍').toHaveLength(1)
    expect(buf.size()).toBe(0)
  })

  it('批量与逐张的**最终结果集**相同（批量不改变语义）', () => {
    const batched: string[] = []
    const single: string[] = []
    const b = createCommitBuffer((x) => batched.push(...Object.keys(x)), 4)
    const s = createCommitBuffer((x) => single.push(...Object.keys(x)), 1)
    for (let i = 0; i < 30; i++) {
      b.stage('k' + String(i), entry(String(i)))
      s.stage('k' + String(i), entry(String(i)))
    }
    b.flush(); s.flush()
    expect(batched.sort()).toEqual(single.sort())
  })
})

describe('FR-3 提交缓冲：快的不能等慢的', () => {
  it('不足一批时，微任务里就放行（不等第 4 张）', async () => {
    const batches: string[][] = []
    const buf = createCommitBuffer((b) => batches.push(Object.keys(b)), 4)
    buf.stage('fast-1', entry('a'))
    buf.stage('fast-2', entry('b'))
    expect(batches, '同步阶段不该交（同一拍还要合并）').toHaveLength(0)
    await tick()
    expect(batches, '微任务没放行 ⇒ 慢的那张会把快的憋住').toHaveLength(1)
    expect(batches[0]).toEqual(['fast-1', 'fast-2'])
  })

  it('同一拍内多张只排一次微任务（不重复交空批）', async () => {
    const batches: string[][] = []
    const buf = createCommitBuffer((b) => batches.push(Object.keys(b)), 4)
    buf.stage('a', entry('a'))
    buf.stage('b', entry('b'))
    buf.stage('c', entry('c'))
    await tick()
    await tick()
    expect(batches, '排了多次微任务 ⇒ 会交出空批/重复批').toHaveLength(1)
  })

  it('微任务已排但先被同步 flush 掉 ⇒ 不再交空批', async () => {
    const batches: string[][] = []
    const buf = createCommitBuffer((b) => batches.push(Object.keys(b)), 4)
    buf.stage('a', entry('a'))
    buf.flush()
    await tick()
    expect(batches, '收尾之后再交了一次空批 ⇒ 白付一次 DOM 遍历').toHaveLength(1)
  })
})

describe('FR-3 提交缓冲：收尾', () => {
  it('收尾 flush 前，最后不足一批的还没交（证明它们真的靠收尾）', () => {
    const batches: string[][] = []
    const buf = createCommitBuffer((b) => batches.push(Object.keys(b)), 4)
    for (let i = 0; i < 30; i++) buf.stage('k' + String(i), entry(String(i)))
    // 7 整批 = 28 张（每 4 张同步交一次，第 29/30 张还在缓冲里）。
    expect(batches.flat()).toHaveLength(28)
    expect(buf.size()).toBe(2)
    buf.flush()
    expect(batches.flat()).toHaveLength(30)
  })

  it('空缓冲 flush 什么都不做', () => {
    const batches: string[][] = []
    const buf = createCommitBuffer((b) => batches.push(Object.keys(b)), 4)
    buf.flush()
    expect(batches).toHaveLength(0)
  })

  it('一张都没有时不排微任务、不交', async () => {
    const commit = vi.fn()
    const buf = createCommitBuffer(commit, 4)
    buf.flush()
    await tick()
    expect(commit).not.toHaveBeenCalled()
  })
})

describe('FR-3 源码守卫：hook 与 drain 模块真的在用这个缓冲', () => {
  /** 读一个同目录源文件（去掉 BOM，避免首行判据对不上）。 */
  async function readLocal(name: string): Promise<string> {
    const { readFileSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const raw = readFileSync(join(dirname(fileURLToPath(import.meta.url)), name), 'utf8')
    return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  }

  it('hook 把提交接到缓冲上（不再是逐张 commitSnsImages）', async () => {
    const hook = await readLocal('moments-media-hook.ts')
    // 缓冲现在建在 drain 模块里（`runDrainMedia` 内部），hook 只负责把 `commit`
    // 回调交给它 —— 所以这里查的是「hook 走 runDrainMedia」而不是「hook 里 new 缓冲」。
    expect(hook, 'hook 没接 drain 模块 ⇒ 又回到逐张提交').toContain('runDrainMedia(')
    // 反向：逐张提交那一行不许再出现在**代码**里（注释里引用旧代码是好事）。
    const codeLines = hook.split('\n').filter((line) => {
      const t = line.trim()
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    const perImage = codeLines.filter((line) => line.includes('commitSnsImages({ [it.key]: loaded.entry })'))
    expect(perImage, `逐张提交又回来了 ⇒ 6,480 次 rect 会回来：\n${perImage.join('\n')}`).toEqual([])
  })

  it('drain 模块里走 buffer.stage（批量入口就在这一层）', async () => {
    const drain = await readLocal('moments-media-drain.ts')
    expect(drain, 'drain 没 stage ⇒ 批量入口丢了').toContain('buffer.stage(item.key, loaded.entry)')
    expect(drain, '没建缓冲').toContain('createCommitBuffer(deps.commit, deps.batch)')
  })

  it('drain 的 finally 有收尾 flush，且 stale 时不提交', async () => {
    const drain = await readLocal('moments-media-drain.ts')
    expect(drain, '缺收尾 flush ⇒ 最后不足一批的图永远不上屏').toContain('if (!deps.stale()) buffer.flush()')
  })
})
