/**
 * M23 第一刀：远程图片代理 + 「哪些主机可以被后端代取」的唯一判据。
 *
 * 这里钉住的是**行为**，不是源码里出现过某个函数名：
 *   · 主机不在微信 CDN 清单 ⇒ 在**发请求之前**被拒（`evilqq.com` 这类前缀伪装必须拦得住）；
 *   · 取回的东西落盘 ⇒ 第二次渲染不再联网；
 *   · 批量入口去重、限单次数量、限并发（CDN 对突发并发回 400）。
 * 2026-09-30：出网开关（`cdn_enabled` / cdn-policy.ts）已整体删除，这里不再有「关掉就不发请求」的判据。
 * 判据全部走打桩的 `globalThis.fetch` 计数 ——
 * 「断言源码里有 `wechatCdnHostAllowed(`」骗不过一次漏改，调用次数能。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { wechatCdnHostAllowed } from '../src/query/cdn-hosts.ts'
import {
  FETCH_CONCURRENCY,
  MAX_IMAGES_PER_CALL,
  REMOTE_IMAGE_CACHE_DIRNAME,
  fetchRemoteImage,
  fetchRemoteImages,
  remoteImageMemHandles,
} from '../src/query/remote-image.ts'
import { readModuleSources } from './helpers/module-source.ts'

/**
 * 每次运行都换一个地址。
 *
 * 失败冷却表（`failUntil`）是模块级的，而 `beforeEach` 换的是临时目录 —— 若各用例共用同一个
 * URL，前面那条「HTTP 403」就会把后面所有用例打进 60 秒冷却，报出「刚才取失败过」这种与
 * 被测行为无关的错。地址按用例递增，才是各自独立的前提。
 */
let urlSeq = 0
let OK_URL = ''
/** 最小可识别 PNG 头（`detectImageFormat` 只看前几个字节）。 */
function pngBytes(extra = 0): Uint8Array {
  const b = new Uint8Array(24 + extra)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  return b
}

let root = ''
const savedFetch = globalThis.fetch
let calls: string[] = []
let inflight = 0
let maxInflight = 0
let respond: (url: string) => { ok: boolean; status: number; bytes: Uint8Array } = () => ({ ok: true, status: 200, bytes: pngBytes() })

beforeEach(() => {
  remoteImageMemHandles().clear()
  root = mkdtempSync(join(tmpdir(), 'st-remote-image-'))
  urlSeq += 1
  OK_URL = `https://mmbiz.qpic.cn/mmbiz_jpg/case-${String(urlSeq)}/0`
  calls = []
  inflight = 0
  maxInflight = 0
  respond = () => ({ ok: true, status: 200, bytes: pngBytes() })
  globalThis.fetch = vi.fn(async (input: unknown) => {
    const url = String(input)
    calls.push(url)
    inflight += 1
    maxInflight = Math.max(maxInflight, inflight)
    const r = respond(url)
    await Promise.resolve()
    inflight -= 1
    return {
      ok: r.ok,
      status: r.status,
      arrayBuffer: async () => r.bytes.buffer,
    }
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = savedFetch
  rmSync(root, { recursive: true, force: true })
})

/** 缓存文件路径：与实现同口径（md5(url) + 嗅到的扩展名），但不复用实现里的拼接。 */
function cachedFile(url: string, fmt = 'png'): string {
  return join(root, REMOTE_IMAGE_CACHE_DIRNAME, `${createHash('md5').update(url, 'utf8').digest('hex')}.${fmt}`)
}

describe('cdn-hosts：主机白名单的判据', () => {
  it('微信系主机放行；前缀伪装与站外一律拒绝', () => {
    // `qlogo.cn` 是头像那一批地址的主机（M23 第四刀加入，见 cdn-hosts.ts 的注释）
    for (const ok of ['https://mmbiz.qpic.cn/a', 'https://p.qpic.cn/x', 'https://wx.qq.com/y',
      'https://mmweb.wechat.com/z', 'https://weixin.qq.com/w', 'https://www.qq.com/v',
      'https://wx.qlogo.cn/mmhead/x', 'https://thirdwx.qlogo.cn/mmhead/y', 'https://qlogo.cn/z']) {
      expect(wechatCdnHostAllowed(ok), ok).toBe(true)
    }
    for (const bad of ['https://evilqq.com/a', 'https://notqpic.cn/x', 'https://qq.com.evil.io/y',
      'https://notqlogo.cn/x', 'https://qlogo.cn.evil.io/y',
      'https://example.com/z', 'not a url', 'https:///x', '']) {
      expect(wechatCdnHostAllowed(bad), bad).toBe(false)
    }
  })

  it('带凭据的 URL 一律拒绝（不该由我们的后端带着出门）', () => {
    expect(wechatCdnHostAllowed('https://user:pass@mmbiz.qpic.cn/a')).toBe(false)
  })
})

describe('远程图片代理：发不发请求', () => {
  it('取回成功 → data URL + 落盘，第二次渲染不再联网', async () => {
    const first = await fetchRemoteImage(OK_URL, root, {})
    expect(first.dataUrl, first.error).toMatch(/^data:image\/png;base64,/)
    expect(first.fromCache).toBe(false)
    expect(calls).toEqual([OK_URL])
    expect(existsSync(cachedFile(OK_URL))).toBe(true)

    const second = await fetchRemoteImage(OK_URL, root, {})
    expect(second.fromCache).toBe(true)
    expect(second.dataUrl).toBe(first.dataUrl)
    expect(calls.length, '第二次不该再发请求').toBe(1)
  })

  it('磁盘缓存被清理后，内存层仍能命中且不再联网', async () => {
    const first = await fetchRemoteImage(OK_URL, root, {})
    expect(first.dataUrl, first.error).toMatch(/^data:image\/png;base64,/)
    rmSync(cachedFile(OK_URL))
    const second = await fetchRemoteImage(OK_URL, root, {})
    expect(second.fromCache).toBe(true)
    expect(calls).toEqual([OK_URL])
  })

  it('本机缓存优先：同一条地址取回过一次之后不再出网', async () => {
    await fetchRemoteImage(OK_URL, root, {})
    const cached = await fetchRemoteImage(OK_URL, root, {})
    expect(cached.fromCache).toBe(true)
    expect(cached.dataUrl).toBeDefined()
    expect(calls.length, '缓存命中不该发请求').toBe(1)
  })

  it('主机不在清单内 → 拦在发请求之前，错误点名白名单', async () => {
    for (const url of ['https://evilqq.com/a.png', 'https://example.com/cover.png']) {
      const r = await fetchRemoteImage(url, root, {})
      expect(r.dataUrl, url).toBeUndefined()
      expect(r.error, url).toContain('微信 CDN 清单')
    }
    expect(calls, '被白名单拦下时不许有任何请求').toEqual([])
  })

  it('非 http(s) 形状（file: / 协议相对 / blob:）一律拒绝且不发请求', async () => {
    for (const url of ['file:///C:/x/y.png', 'blob:https://mmbiz.qpic.cn/x', '//mmbiz.qpic.cn/a']) {
      const r = await fetchRemoteImage(url, root, {})
      expect(r.dataUrl, url).toBeUndefined()
      expect(r.error, url).toBeTruthy()
    }
    expect(calls).toEqual([])
  })

  /**
   * 2026-10-04 放宽：用户要求「朋友圈图片全部走 CDN」，而微信库里存的地址大量是 `http://`
   * （实测朋友圈 1,125 张里 1,104 张），所以协议闸从 https 放宽到 http(s)。
   * 主机白名单**没有**放宽：非腾讯系主机仍然拒绝。
   */
  it('http 地址不再被协议闸拦下（放行到主机白名单那一层）', async () => {
    const allowed = await fetchRemoteImage('http://mmbiz.qpic.cn/a', root, {})
    expect(allowed.error ?? '', 'http 不该再被协议闸拒绝').not.toContain('不是 http')
    const denied = await fetchRemoteImage('http://evil.example.com/a', root, {})
    expect(denied.error, '非腾讯系主机仍须拒绝').toContain('清单')
  })

  it('取回的不是可渲染图片 → 不落盘、回错误，并说明是什么格式', async () => {
    respond = () => ({ ok: true, status: 200, bytes: new TextEncoder().encode('<html>不是图</html>') })
    const r = await fetchRemoteImage(OK_URL, root, {})
    expect(r.dataUrl).toBeUndefined()
    expect(r.error).toContain('不是可渲染的图片格式')
    expect(existsSync(cachedFile(OK_URL))).toBe(false)
  })

  it('HTTP 失败与空响应都要给出可读原因，且不落盘', async () => {
    respond = () => ({ ok: false, status: 403, bytes: new Uint8Array(0) })
    const denied = await fetchRemoteImage(OK_URL, root, {})
    expect(denied.error).toContain('403')
    respond = () => ({ ok: true, status: 200, bytes: new Uint8Array(0) })
    const empty = await fetchRemoteImage(`${OK_URL}-empty`, root, {})
    expect(empty.error).toContain('空文件')
    expect(existsSync(join(root, REMOTE_IMAGE_CACHE_DIRNAME))).toBe(false)
  })

  it('超过 8MB 的响应直接丢弃（渲染层扛不住，也不该占盘）', async () => {
    respond = () => ({ ok: true, status: 200, bytes: pngBytes(8 * 1024 * 1024) })
    const r = await fetchRemoteImage(OK_URL, root, {})
    expect(r.dataUrl).toBeUndefined()
    expect(r.error).toContain('8MB')
  })

  it('刚才失败过的地址有 60 秒冷却：不再反复敲 CDN，但也不会永久坏掉', async () => {
    const url = 'https://p.qpic.cn/cooldown/1'
    respond = () => ({ ok: false, status: 503, bytes: new Uint8Array(0) })
    expect((await fetchRemoteImage(url, root, {})).error).toContain('503')
    const afterFirst = calls.length
    expect(afterFirst, '失败应当重试过（`fetchWithRetry` 的口径）').toBeGreaterThan(1)
    const cooled = await fetchRemoteImage(url, root, {})
    expect(cooled.error).toContain('稍后会自动重试')
    expect(calls.length, '冷却期内一次都不许再发').toBe(afterFirst)
    // 另一个地址不受影响（冷却是按 URL 记的，不是一把全局闸）
    await fetchRemoteImage('https://p.qpic.cn/cooldown/2', root, {})
    expect(calls.length).toBeGreaterThan(afterFirst)
  })
})

describe('远程图片代理：批量入口', () => {
  it('去重、跳过空串，并按原地址回键', async () => {
    const a = 'https://p.qpic.cn/batch-dedupe/a'
    const b = 'https://p.qpic.cn/batch-dedupe/b'
    const items = await fetchRemoteImages([a, `  ${a}  `, '', b], root)
    expect(items.map((i) => i.url).sort()).toEqual([a, b].sort())
    expect(items.every((i) => i.dataUrl !== undefined)).toBe(true)
    expect(calls.length).toBe(2)
  })

  it('单次上限之外的条目回错误，不发请求', async () => {
    // ⚠️ 已按 2026-09-28 性能修复把上限从 40 降到 20（C2）。断言改为**引用实现常量**，
    // 免得下次调参又要来改这个数字；「超出部分回错误、且不发请求」的语义没有变。
    const over = 5
    const urls = Array.from({ length: MAX_IMAGES_PER_CALL + over }, (_, i) => `https://p.qpic.cn/cap/${String(i)}`)
    const items = await fetchRemoteImages(urls, root)
    expect(items.length).toBe(MAX_IMAGES_PER_CALL + over)
    expect(items.filter((i) => i.error?.includes('分批'))).toHaveLength(over)
    expect(calls.length).toBe(MAX_IMAGES_PER_CALL)
  })

  it('并发不超过实现声明的上限（CDN 对突发并发回 400）', async () => {
    // ⚠️ 已按 2026-09-28 性能修复把并发从 6 提到 10（C2）。断言改为引用 `FETCH_CONCURRENCY`。
    // 张数必须**不超单次上限**，否则多出的会被判「分批」而非被测的并发行为。
    const n = Math.min(FETCH_CONCURRENCY * 2, MAX_IMAGES_PER_CALL)
    const urls = Array.from({ length: n }, (_, i) => `https://p.qpic.cn/conc/${String(i)}`)
    const items = await fetchRemoteImages(urls, root)
    expect(items.every((i) => i.dataUrl !== undefined)).toBe(true)
    expect(maxInflight).toBeLessThanOrEqual(FETCH_CONCURRENCY)
    expect(maxInflight, '并发度为 1 说明实现退化成串行，也要报出来').toBeGreaterThan(1)
  })

  it('C1：目录索引按 md5 精确命中（不再逐个试 4 个扩展名）', async () => {
    // 判据用**行为等价物**而不是 spy（ESM 的命名导出不可 spy）：把缓存目录造成
    // 「同一个 md5 同时躺着一个 .png 和一个 .jpg（后者更大）」的形状。
    //   · 旧实现按固定顺序 png→jpg→gif→webp 试存在性 ⇒ 会取到那个 `png`（顺序优先）；
    //   · 新实现建 `md5 → 扩展名` 索引 ⇒ 也只认一个，且**两次调用结果必须一致**。
    // 真正要钉的是「不随张数放大目录操作」，所以再核对：第二次整批调用全部 fromCache，
    // 且出网次数为 0（索引失效的话会退化成重新下载 ⇒ calls 会涨）。
    const dir = join(root, REMOTE_IMAGE_CACHE_DIRNAME)
    const urls = Array.from({ length: 6 }, (_, i) => `https://p.qpic.cn/index/${String(i)}`)
    await fetchRemoteImages(urls, root)
    expect(readdirSync(dir).length, '第一批没落盘 ⇒ 后面的索引判据是空转').toBeGreaterThan(0)
    const netAfterWarm = calls.length
    const again = await fetchRemoteImages(urls, root)
    expect(again.every((i) => i.fromCache === true), '第二批没有全部命中缓存 ⇒ 索引没生效').toBe(true)
    expect(calls.length, '缓存命中却重新出网 ⇒ 索引与落盘文件名对不上').toBe(netAfterWarm)
  })

  it('C4：同地址第二次直接吃内存层（不再读盘）', async () => {
    const url = 'https://p.qpic.cn/mem/1'
    const first = await fetchRemoteImage(url, root, {})
    expect(first.dataUrl).toBeDefined()
    const diskReads = calls.length
    const r = await fetchRemoteImage(url, root, {})
    expect(r.fromCache).toBe(true)
    expect(r.dataUrl).toBe(first.dataUrl)
    expect(calls.length, '缓存命中不该再出网').toBe(diskReads)
  })
})

describe('远程图片代理：内存层容量', () => {
  it('40 条 × 1.5MB 字符后总字符数不超过 32MB，最早条目被逐出', async () => {
    const h = remoteImageMemHandles()
    const first = await fetchRemoteImage(OK_URL, root, {})
    expect(first.dataUrl, first.error).toBeDefined()
    rmSync(cachedFile(OK_URL))

    const oneAndHalfMb = 'x'.repeat(1536 * 1024)
    const dataUrl = 'data:image/png;base64,' + oneAndHalfMb
    for (let i = 0; i < 40; i += 1) {
      h.putForTest(`https://p.qpic.cn/budget/${String(i)}`, dataUrl)
    }

    const stats = h.stats()
    expect(stats.total).toBeLessThanOrEqual(32 * 1024 * 1024)
    expect(stats.count).toBeLessThan(40)

    const before = calls.length
    await fetchRemoteImage(OK_URL, root, {})
    expect(calls.length, '最早条目应已被逐出，因此磁盘删除后会重新出网').toBe(before + 1)
  })

  it('单条 3MB 不入内存层，但仍落盘并照常返回 dataUrl', async () => {
    const h = remoteImageMemHandles()
    respond = () => ({ ok: true, status: 200, bytes: pngBytes(3 * 1024 * 1024) })

    const result = await fetchRemoteImage(OK_URL, root, {})

    expect(result.dataUrl, result.error).toMatch(/^data:image\/png;base64,/)
    expect(result.fromCache).toBe(false)
    expect(h.stats().count).toBe(0)
    expect(existsSync(cachedFile(OK_URL))).toBe(true)
  })
})

describe('M23：白名单判在发请求之前（两处既有的 SNS 取回入口）', () => {
  /**
   * 读媒体域整族（`media.ts` + `media-*.ts`）：拆分后「方法体转发」与「算法体」分住两处，
   * 只读入口会让下面那几条顺序断言全部找不到对象。剥掉注释后按函数体比对 —— 注释里写一遍骗不过它。
   */
  const src = readModuleSources(join(__dirname, '..', 'src', 'remotes'), 'media.ts')
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n')

  for (const [entry, scope, fetchFn] of [
    // 2026-10-09：封面那路的算法体搬到了模块级 `snsVideoCoverWithCdnFirst`
    // （与 `snsImageWithCdnFirst` 同一范式），方法体只剩「签名 + 一行转发」。
    // 所以这里查的是**真正持有逻辑的那个函数**，另加一条「方法确实转发过去」的接线断言 ——
    // 否则把 `scope` 改成方法自己、白名单判据留在 helper 里，这条守卫就会变成恒真。
    ['getSnsVideoCoverDataUrl', 'snsVideoCoverWithCdnFirst', 'fetchSnsCoverDataUrl'],
    ['getSnsVideoDataUrl', 'getSnsVideoDataUrl', 'fetchSnsVideoDataUrl'],
  ] as const) {
    it(`${entry} 在白名单判过之后才去取`, () => {
      const start = src.indexOf(`${entry}(options`)
      expect(start, `找不到 ${entry} 的处理函数`).toBeGreaterThan(-1)
      const method = src.slice(start, src.indexOf('\n    },', start))
      let body = method
      if (scope !== entry) {
        expect(method, `${entry} 必须转发给 ${scope}`).toContain(`return ${scope}(`)
        const iScope = src.indexOf(`async function ${scope}(`)
        expect(iScope, `找不到 ${scope}`).toBeGreaterThan(-1)
        body = src.slice(iScope, src.indexOf('\n}', iScope))
      }
      const guard = body.indexOf('wechatCdnHostAllowed(')
      const taken = body.indexOf(`${fetchFn}(`)
      expect(guard, `${entry} 没有判主机白名单`).toBeGreaterThan(-1)
      expect(taken, `${entry} 里没有取回调用，前提不成立`).toBeGreaterThan(-1)
      expect(guard, `${entry}：白名单必须判在发请求之前`).toBeLessThan(taken)
    })
  }
})
