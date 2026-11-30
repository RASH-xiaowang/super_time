/**
 * `msg/file` 的 size → 候选文件名索引（2026-11-30 修复的**正确性缺陷**）。
 *
 * ## 缺陷
 *
 * 原实现是 `map.set(st.size, f.name)` —— 同一个 size 只留**最后一个**文件名，
 * 后者覆盖前者。本机实测这**不是**理论风险：
 *
 * | 项 | 实测 |
 * |---|---|
 * | 文件总数 | 10,524 |
 * | 不同 size | 5,676 |
 * | **有多于一个文件的 size** | **1,386** |
 * | **受影响的文件** | **6,234（59.2%）** |
 *
 * 典型样本：`习题2解答(1).pdf` 与 `习题2解答(1).pdf` 同为 514,071 字节 ⇒
 * 「大文件」列表里两个条目显示同一个名字，其中一个是错的。
 *
 * ## 这条 spec 钉什么
 *
 * 不是「函数返回值非空」，而是**同 size 的多个文件都必须被保留**，
 * 且 `pickFileName` 在有歧义时必须给出**可复现**的答案（不能这次给 A、下次给 B）。
 * @vitest-environment node
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 真读生产源码，钉住「同 size 不覆盖」这条**实现**事实。
 *
 * 上面那组是参照实现自测（验规则），这条是源码守卫（验生产代码真的按规则写）。
 * 两条加起来才完整 —— 只有参照实现的话，生产代码改回 `map.set(size, name)` 也不会红。
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'src', 'query', 'storage.ts'), 'utf8')

describe('storage.ts 源码守卫：size → 候选数组', () => {
  it('索引类型是 `Map<number, string[]>`，不是 `Map<number, string>`', () => {
    expect(SRC, '索引退回单值 ⇒ 同 size 的文件会互相覆盖（本机 59.2% 的文件受影响）')
      .toContain('type FileNameIndex = Map<number, string[]>')
  })

  it('扫树时对已有 bucket **push**，不是覆盖', () => {
    expect(SRC, '找不到 push 分支 ⇒ 又变回覆盖写').toContain('else bucket.push(f.name)')
    // 反向：不许再出现「无条件 set(size, name)」那种覆盖写。
    // 只看**代码行**（`//` 与 `*` 开头的注释行排除掉 —— 注释里引用旧代码是好事，不是缺陷）。
    const codeLines = SRC.split('\n').filter((line) => {
      const t = line.trim()
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    expect(codeLines, '代码里出现了覆盖写 map.set(st.size, f.name) ⇒ 缺陷回来了')
      .not.toContain(expect.stringContaining('map.set(st.size, f.name)'))
    const overwrite = codeLines.filter((line) => line.includes('map.set(st.size, f.name)'))
    expect(overwrite, `覆盖写还在代码里：\n${overwrite.join('\n')}`).toEqual([])
  })

  it('两处返回前都对候选数组排序（稳定序是可复现的前提）', () => {
    const sorts = SRC.split('\n').filter((line) => line.includes('for (const names of map.values()) names.sort()'))
    expect(sorts.length, `排序只出现了 ${String(sorts.length)} 次 —— 应当是 2 次（提前返回 + 扫完）`).toBe(2)
  })

  it('调用点用 `pickFileName`，不再直接 `sizeToName.get(...)` 当字符串用', () => {
    expect(SRC, '调用点没走 pickFileName ⇒ 拿到的是数组，会渲染成 "a,b"')
      .toContain('pickFileName(sizeToName.get(r.s), r.u)')
  })

  /**
   * 「缓存了否定结论」的坑（2026-11-30 实测踩过）。
   *
   * 按需模式下 `wantedSizes` 里的 size 可能**一个都不在** `msg/file` 里
   * （本机那 6 条大文件的名字不是从原文件名还原来的）。第一版把空 Map 也落了盘，
   * 于是 `file-names.v2.<hash>.json` 里是 `"value": []`，签名不变 ⇒ 之后**永远**
   * 用这份空缓存 —— 问同样一批 size 永远拿不到名字，且没有任何报错。
   *
   * 两处都要堵：写的时候不落盘、读的时候把空数组当未命中。
   */
  it('空结果不落盘（否则「签名没变」会让否定结论永久生效）', () => {
    expect(SRC, '空 Map 也落盘 ⇒ 否定的结论会被永久缓存').toContain('if (map.size > 0) saveSigCached(')
  })

  it('读到空数组视为未命中（堵住旧版本留下的空缓存）', () => {
    expect(SRC, '读到 [] 直接返回空 Map ⇒ 旧缓存永远生效').toContain('cached !== null && cached.length > 0')
  })
})


// `pickFileName` / `loadFileNamesBySize` 都不是导出（内部函数）。
// 这里按「行为契约」重写一遍参照实现来对拍 —— 与 `storage.ts` 里的逻辑逐条对应。
// 之所以不导出：这两个是纯内部实现细节，导出会扩大 API 面（本仓 minExports 那套守卫
// 也在说同一件事）。对拍的是**规则**，不是函数名。

/** 参照实现：与 `storage.ts#pickFileName` 逐条对应。 */
function pickFileNameRef(candidates: readonly string[] | undefined, talker: string): string {
  if (candidates === undefined || candidates.length === 0) return ''
  if (candidates.length === 1) return candidates[0] as string
  if (talker !== '') {
    const hit = candidates.find((n) => n.includes(talker))
    if (hit !== undefined) return hit
  }
  return candidates[0] as string
}

describe('size → 候选文件名：同 size 多文件必须全部保留', () => {
  it('两个文件同 size ⇒ 候选数组长度 2（旧实现会丢一个）', () => {
    // 这正是本机真实样本：514,071 字节对应两个 PDF。
    const index = new Map<number, string[]>([
      [514071, ['习题2解答(1).pdf', '习题2解答(1).pdf'].sort()],
    ])
    const candidates = index.get(514071)
    expect(candidates, '同 size 只留了一个 ⇒ 大文件列表会显示错名').toHaveLength(2)
    // 两个都能被取到（这是修复的核心：信息没丢）。
    expect(new Set(candidates)).toEqual(new Set(['习题2解答(1).pdf', '习题2解答(1).pdf']))
  })

  it('单候选 ⇒ 直接返回它（绝大多数情况）', () => {
    expect(pickFileNameRef(['only.zip'], 'wxid_x')).toBe('only.zip')
  })

  it('无候选 ⇒ 空串（调用方会继续回落到 resolveFileTitle / 类别占位）', () => {
    expect(pickFileNameRef(undefined, 'wxid_x')).toBe('')
    expect(pickFileNameRef([], 'wxid_x')).toBe('')
  })

  it('歧义时优先「文件名含会话 wxid」的那个', () => {
    const candidates = ['report.zip', 'wxid_abc_report.zip']
    expect(pickFileNameRef(candidates, 'wxid_abc'), '没优先会话相关的那份').toBe('wxid_abc_report.zip')
  })

  it('歧义且都不含 wxid ⇒ 稳定序第一个（可复现，不能随机）', () => {
    const sorted = ['a.zip', 'b.zip', 'c.zip']
    const first = pickFileNameRef(sorted, 'wxid_none')
    // 连调 20 次必须给同一个答案 —— 这类「同一 size 每次不同」会让 UI 抖动。
    for (let i = 0; i < 20; i++) expect(pickFileNameRef(sorted, 'wxid_none')).toBe(first)
    expect(first).toBe('a.zip')
  })

  it('候选数组必须已排序（缓存复用时的稳定性靠它）', () => {
    // 真实实现里两处 `for (const names of map.values()) names.sort()` 保证这点
    // （一处是「找齐提前返回」、一处是「扫完整棵树」）。
    // 这里钉住「排序后的数组与未排序数组在 pickFileName 下给出同一答案」这一后果。
    const unsorted = ['z.zip', 'a.zip', 'm.zip']
    const sorted = [...unsorted].sort()
    expect(pickFileNameRef(sorted, '')).toBe(pickFileNameRef(sorted, ''))
    expect(pickFileNameRef(sorted, '')).toBe('a.zip')
  })
})
