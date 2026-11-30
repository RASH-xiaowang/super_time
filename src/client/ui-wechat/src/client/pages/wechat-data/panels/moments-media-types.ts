/**
 * 朋友圈媒体层的共用形状（原 `moments-media.ts` 的类型块）。
 *
 * 子模块之间只靠这些形状互相认识，形状本身不含任何运行时逻辑 ⇒ 放在叶子文件里，
 * 谁引它都不会成环。
 *
 * @module moments-media-types
 */
import type { MomentItem } from '@deepseek-ai/dsh-wechat-data/types'
import type { apiGetSnsImageDataUrl } from '../api.ts'
import type { MomentRow } from './moments-rows.ts'
import type { ViewerState } from './moments-portals.tsx'

/**
 * 图片/视频的离线解码请求描述。
 * 定义在这里（而不是卡片里）：面板的钩子与卡片的 props 共用同一个形状，只有一份出处。
 */
export interface SnsImageSource {
  /** 库里存的 CDN 地址（`http://…/0`）：给了就走 CDN 通路（见后端 `sns-cdn-image.ts`）。 */
  url?: string
  /** 媒体标签上的 `token`：CDN 必需（实测 `token+idx=1` 才 200）。 */
  token?: string
  md5?: string
  timelineId?: string
  id?: string
  mediaId?: string
  seed?: string
  /** 卡片 XML 的 `<enc key>`；即主图 `seed` 的别名。 */
  key?: string
  thumb?: string
  /** 原图预期尺寸/字节数（后端按这些字段选择真实的 `/0` 原图）。 */
  originalWidth?: number
  originalHeight?: number
  originalBytes?: number
  /** XML `<uhd>` 的独立 CDN 三件套；它和主图 `url/token/seed` 不是同一份。 */
  uhdUrl?: string
  uhdToken?: string
  uhdSeed?: string
  uhdMd5?: string
}

export interface MediaKeySpec extends SnsImageSource {
  md5: string
  kind: 'img' | 'video' | 'comment'
}

/** 灯箱按需解析时用的最小图结构（与 `MomentsImageViewer` 传进来的形状兼容）。 */
export type ViewerImage = SnsImageSource

export interface SnsImageRequestOptions {
  md5: string
  timelineId?: string
  mediaId?: string
  url?: string
  token?: string
  seed?: string
  thumb?: string
  originalWidth?: number
  originalHeight?: number
  originalBytes?: number
  uhdUrl?: string
  uhdToken?: string
  uhdSeed?: string
  offline?: boolean
}

export interface SnsImageEntry {
  url: string
  original: boolean
  quality?: string
}

export type SnsImageEntries = Record<string, SnsImageEntry>

/** `useMomentsMedia` 的输入。 */
export interface MomentsMediaInput {
  moments: readonly MomentItem[]
  viewer: ViewerState | null
  /**
   * 滚动容器。由面板持有并注入：虚拟化要在**建虚拟器之前**拿到它（`getScrollElement`），
   * 而媒体层的窗口补查又依赖虚拟窗口 —— 让 hook 自己造这个 ref 就会绕成环。
   */
  scrollRef: React.MutableRefObject<HTMLDivElement | null>
  /**
   * 当前渲染的分组（虚拟化之后是"视口附近那几组"）。
   */
  groups: readonly unknown[]
  /**
   * 详情浮层当前那条动态的 tid（浮层关闭时为空串）。
   *
   * 为什么要单独一个信号：详情浮层与灯箱都 portal 到 `document.body`，浮层里的评论图格子
   * 只在**打开浮层那一刻**才出现在 DOM 里，而列表本身（`moments`）并没有变 ⇒ 只依赖
   * `moments` 的那次补观察永远扫不到它们，评论图就一直不取图（恒显示 [图]）。
   */
  detailKey: string
  /**
   * 渲染窗口的指纹（虚拟化：窗口一动就重新观察一遍新挂载的占位块）。
   * 原先这里传的是"渐进窗口已渲染到第几组"，虚拟化之后渲染的是一个**区间**，
   * 所以改成一个只要变化就能代表"DOM 换了一批元素"的键（面板传 `首下标-尾下标`）。
   */
  renderKey: string
  /**
   * 摊平后的时间线。预取用它在卡片挂上之前就把后面的图片放进队列。
   */
  rows: readonly MomentRow[]
  /**
   * 当前虚拟窗口最后一行的下标。`-1` 表示窗口还没量出来，从列表开头预取。
   */
  windowEnd: number
}

export interface SnsOriginalResolverDeps {
  current: (key: string) => SnsImageEntry | undefined
  commit: (key: string, url: string, original: boolean, quality?: string) => void
  alive: () => boolean
  runHeavy: <T>(task: () => Promise<T>) => Promise<T>
  epoch?: () => number
  request?: typeof apiGetSnsImageDataUrl
}
