/**
 * 朋友圈媒体层：本地缓存优先、懒解密、公众号封面兜底、灯箱按需解析。
 *
 * ## 为什么单独成模块（第三批 #18 第二步）
 *
 * 这一族原先散在 `moments-panel.tsx` 的五个位置（state 一处、观察器一处、封面兜底一处、
 * 重挂载观察一处、IDB 恢复一处、灯箱一处），加起来约 140 行，是那个 900 多行组件里最大的一块。
 * 它们共享同一份状态（`snsImgs` / `snsFetched` / `mediaKeySpec`），拆开后互相能看见 ——
 * 于是收成一个钩子：状态、去重集合、队列与观察器都由本模块持有，外面只拿返回值。
 *
 * ## 一条不能被「顺手优化」掉的约定
 *
 * 「哪一格该去本机解码」是 IntersectionObserver 按 DOM 上的 `data-sns-key` 认的，
 * 而那张 `mediaKeySpec` 表**由卡片在 render 里登记**（`moments-card.tsx` 的三处 `.set`）。
 * 面板只读它。所以这个 ref 必须在 render 期间就能被卡片写到 —— 把它挪进 `useEffect`
 * 会让观察器永远查不到 spec，表现是「滚动到图片也不解密」。
 *
 * ## 取图口径：**本地优先、CDN 兜底**（2026-10-19 用户口径变更）
 *
 * 进面板先批量从 IndexedDB 恢复**原图**（`wantOriginal` 把缩略图当未命中），本地有就
 * 直接显示、不再出网；单格同样先查 IndexedDB 原图，命中就跳过 RPC。只有本地没有原图时
 * 才走 `getSnsImageDataUrl`，而后端也按「长期归档 → 解码缓存 → 本机目录 → CDN」的顺序。
 *
 * 这与旧口径（有网先 CDN、只有无网才看 IndexedDB）相反 —— 旧口径下每次进入都会重新
 * 出网，本地已经落盘的高清图被跳过；用户明确要求「先用本地显示，然后再使用 CDN」。
 * md5 是内容寻址，本地那份只要是原图就与 CDN 同一张，先看本地不会看到旧图。
 *
 * 网络状态取自 `navigator.onLine`（与 `remote-img.tsx` 的离线短路同一个信号），由
 * {@link isOffline} 在**取图那一刻**读一次并随 RPC 传给后端。不做成 state：它变了不必
 * 重排已显示的图，而做成 state 会在断网瞬间把整屏图片重置成「正在取」。
 *
 * @module moments-media
 *
 * ## 2026-11-29：拆成子模块（M21 单文件 ≤1000 行）
 *
 * 本文件从此只做两件事：保留上面这份模块说明，以及**逐条**转发下面 29 个导出名。
 * 拆分按「读者关心什么」切：形状 → `moments-media-types`、常量 → `moments-media-limits`、
 * 请求构造 → `moments-media-spec`、入队 → `moments-media-queue`、落表 → `moments-media-entries`、
 * 灯箱回源 → `moments-media-resolver`、React 钩子 → `moments-media-hook`。
 * 既有 import 点一行都不用改。
 *
 * @module moments-media
 */

export type {
  MediaKeySpec,
  MomentsMediaInput,
  SnsImageEntries,
  SnsImageEntry,
  SnsImageRequestOptions,
  SnsImageSource,
} from './moments-media-types.ts'
export {
  MOMENTS_COVER_ATTEMPT_MAX,
  MOMENTS_MEDIA_KEY_CACHE_MAX,
  MOMENTS_MEDIA_QUEUE_MAX,
  MOMENTS_PREFETCH_AHEAD,
} from './moments-media-limits.ts'
export { BoundedMediaSet } from './moments-media-sets.ts'
export {
  buildSnsImageRequestOptions,
  collectMediaKeys,
  momentGridImages,
  momentImageSpec,
  momentLinkCardView,
  pendingCovers,
  snsImageMetadata,
  snsImageQuality,
  videoCoverKey,
} from './moments-media-spec.ts'
export {
  createCancellableHeavyRpcLane,
  enqueueIntersecting,
  enqueueMomentsAhead,
  needsHeavyRpcLane,
  requeueAfterDelay,
} from './moments-media-queue.ts'
export { SNS_RESIDENT_ESTIMATED_BYTES, mergeSnsImageEntries } from './moments-media-entries.ts'
export { createSnsOriginalResolver } from './moments-media-resolver.ts'
export { useMomentsMedia } from './moments-media-hook.ts'
