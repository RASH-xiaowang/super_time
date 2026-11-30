/**
 * 媒体域里「一次操作 + 一条操作记录」的几条代理（原 `remotes/media.ts` 第 82–96、635–741、
 * 896–904 行）。
 *
 * 共同点：算法体都在 query/ 下，这里只负责**调用 + 写 $rc.op()**。操作记录只在真的发过
 * 请求时写一条（缓存命中不刷屏），这条约定写在本文件的三个函数里。
 *
 * @module media-ops
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolveImageKeyPair } from '../query/image-key.ts'
import { fetchQuota, type WxcdnQuota } from '../query/wxcdn-original.ts'
import { getOriginalHarvestStatus, harvestHdDats, setHarvestProgress, startOriginalHarvester, type HarvestResult } from '../query/original-harvester.ts'
import { fetchRemoteImages, type RemoteImageResult } from '../query/remote-image.ts'
import { fetchMapGeoJson } from '../query/map-geo.ts'
import type { MapGeoJsonResult } from '../types.ts'
import type { MediaRemoteCtx } from './media-context.ts'

/**
 * 批量取表情时的**出网并发上限**（E1，2026-09-28）。
 *
 * 为什么是 8：与封面的 `COVER_CONCURRENCY`（`article-cover.ts`）取同一个数 ——
 * 两条链的出网特性一样（都是向 CDN 取一张小图、失败可忽略），同一个数便于统一调参。
 * 表情图比封面小得多，理论上可以更高，但**不为了跑分调高**：并发上去了对端更容易限流，
 * 而这条链失败一次的代价是用户看到占位芯片。
 */
/**
 * 远程图片代理一次最多收多少个地址。
 *
 * 真正的取回上限（40 张）在 `query/remote-image.ts` 里；这一道只是**RPC 载荷护栏** ——
 * 传进来一万个地址时，宁可在这里截断，也不要把几 MB 的字符串数组搬过进程边界。
 */
const REMOTE_URLS_RPC_MAX = 200

/**
 * 远程图片代理（M23）：渲染层要看一张只存在于微信 CDN 上的图时，改由后端取回 + 落盘缓存。
 *
 * 为什么这一条值得单独存在：卡片缩略图 / 朋友圈远程图 / 视频号封面这些地址今天**由渲染层
 * 直接向消息 XML 里的 https 地址发请求** —— 不进操作记录、没有缓存（同一次滚动反复要同一张）。
 * 把它收到后端之后那两件事才成立，而 CSP `img-src` 里的 `https:` 通配也才可能拿掉。
 *
 * 只代取**腾讯系主机**（判据与原因见 `query/cdn-hosts.ts`）：站外图床会被拒，界面上表现为
 * 没有封面而不是破图。这条口径同时写进隐私声明，别让它成为只在代码里的隐藏规则。
 * @param rc - 媒体域上下文。
 * @param urls - 一批图片地址（去重后最多 40 张，超出的条目回错误让调用方分批）。
 * @returns `{items}`：每条带原请求的 `url`、可画的 `dataUrl`（或 `error`）、以及这次是否
 *   来自本机缓存。
 */
export async function remoteImagesWithOp(
  rc: MediaRemoteCtx,
  urls: string[],
): Promise<{ items: RemoteImageResult[] }> {
  const capped = urls.slice(0, REMOTE_URLS_RPC_MAX)
  if (capped.length === 0) return { items: [] }
  const items = await fetchRemoteImages(capped, rc.dirs().decoded)
  const net = items.filter((it) => !it.fromCache)
  const failed = net.filter((it) => !it.dataUrl)
  // 只在这次真的发过请求时记一条（缓存命中不该刷满操作记录）
  if (net.length > 0) {
    rc.op(
      'task', 'remote_image_fetch', failed.length === 0 ? 'ok' : 'fail',
      `${String(net.length)} 张`,
      failed.length === 0
        ? `从微信 CDN 取回并缓存 ${String(net.length)} 张（其余为本机缓存命中）`
        : `取回 ${String(net.length - failed.length)} 张，失败 ${String(failed.length)} 张：${String(failed[0]?.error ?? failed[0]?.url ?? '')}`,
    )
  }
  return { items }
}

/**
 * 公共地图 GeoJSON 代理：渲染层不再直接出网，改由这里固定白名单取回。
 *
 * `urls` 只是候选顺序；真正能发出请求的地址由 `query/map-geo.ts` 再次校验。
 * 只含公开行政区划数据，不含任何用户消息、联系人或账号信息。
 * @param rc - 媒体域上下文（用于把取回结果写进操作记录）。
 * @param urls - 候选 GeoJSON 地址。
 * @returns 第一份可用的 GeoJSON，或首条可展示的失败原因。
 */
export async function mapGeoJsonWithOp(rc: MediaRemoteCtx, urls: string[]): Promise<MapGeoJsonResult> {
  const result = await fetchMapGeoJson(urls)
  rc.op(
    'task',
    'map_geo_fetch',
    result.ok ? 'ok' : 'fail',
    result.ok ? '公开行政区划 GeoJSON' : '',
    result.ok ? '' : result.error,
  )
  return result
}

/**
 * 原图自动收割的算法体（`start` 挂监控 / `now` 手动扫一遍）。
 *
 * 两个动作合成一个函数是为了守住 `createMediaRemotes` 的行数棘轮（250 行上限）。
 *
 * 这是**拿到高清原图唯一不越界的通路**（2026-10-17 实测：`tpurl` 全 403、
 * 内存里的 `tpauthkey` 拼进 URL 也全 403、内存里的 JPEG 与数据库 md5 交集为 0）。
 * 微信负责下载，我们负责收割：不联网、不碰凭据、不注入进程。
 * @param rc - 媒体域上下文。
 * @param action - `start` 只挂监控（毫秒级返回）/ `now` 扫一遍 `msg/attach` 下所有 `_h.dat`。
 * @returns 收割结果（`start` 恒为空结果）。
 */
export async function harvestWithOp(rc: MediaRemoteCtx, action: 'start' | 'now'): Promise<HarvestResult> {
  const decrypted = rc.dirs().decrypted
  const rawRoot = rc.rawWechatBase(decrypted)
  if (!rawRoot) return { harvested: 0, failed: 0, errors: [] }
  const { aesKey, xorKey } = resolveImageKeyPair(decrypted)
  if (action === 'start') {
    const r = await startOriginalHarvester(rawRoot, rc.dirs().decoded, aesKey, xorKey)
    rc.op('task', 'image_original_harvest', 'ok', '自动收割', '已挂上监控')
    return r
  }
  const files: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 10) return
    let entries: Array<{ name: string; isDir: boolean }>
    try {
      entries = readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, isDir: e.isDirectory() }))
    } catch { return }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDir) { walk(p, depth + 1); continue }
      if (/_h\.dat$/i.test(e.name)) files.push(p)
    }
  }
  walk(join(rawRoot, 'msg', 'attach'), 0)
  setHarvestProgress({ done: 0, total: files.length, harvested: 0, failed: 0 })
  let r: HarvestResult
  try {
    r = await harvestHdDats(files, rc.dirs().decoded, aesKey, xorKey, (done, total, harvested, failed) => {
      setHarvestProgress({ done, total, harvested, failed })
    })
  } finally {
    setHarvestProgress(null)
  }
  rc.op('task', 'image_original_harvest', r.failed === 0 ? 'ok' : 'fail', '手动收割',
    `收割 ${r.harvested} 张，失败 ${r.failed}`)
  return r
}

/**
 * 读第三方原图服务的额度（模块级算法体）。
 * @param rc - 媒体域上下文。
 * @returns 套餐名、总量、已用、剩余、重置时间；失败时 `{ error }`。
 */
export async function wxcdnQuotaWithOp(rc: MediaRemoteCtx): Promise<{ quota?: WxcdnQuota; error?: string }> {
  const rawRoot = rc.rawWechatBase(rc.dirs().decrypted)
  return rawRoot ? fetchQuota(rawRoot) : { error: '未配置数据库目录，无法定位微信原始数据' }
}
