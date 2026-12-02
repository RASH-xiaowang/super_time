/**
 * 朋友圈媒体层的上界常量与运行环境探针（原 `moments-media.ts` 第 50–385 行里的常量块）。
 *
 * 单独成文件是因为**每一个**拆分出来的子模块都要读它们：常量留在入口会让子模块反过来
 * 引入口，形成值 import 环（`module-cycle-guard` 会红）。
 *
 * @module moments-media-limits
 */

/**
 * 取图失败的重试状态（2026-09-29 修「有的图片加载不出来」）。
 *
 * 依据（真机自检）：**解码缓存 154 张 / 43.5MB**，而媒体资源 **175,963 项 / 16.8GB**
 * ⇒ 绝大多数朋友圈图不在缓存里，必须走"按需 `.dat` 解密 + hardlink 定位"这条慢路径
 * （`backend-rpc.spec.ts` 记录：缓存未命中时实测 12–21s）。缓存与解密的**首次失败往往是暂时性的**
 * （文件正在被写、hardlink 还没建好、这一次超时），而原实现把 catch 分支留成空注释
 * 、直接吞掉：不重试、不记录、不告诉用户。
 *
 * 这里做两件事：① 失败的键**自动重试**（最多 2 次，间隔 1.5s，不忙等）；
 * ② 超过重试上限才 `console.warn` 出**具体原因**（后端 `resolveSnsImageDataUrl` 会给出
 * 「缺少图片标识」「未配置微信原始目录，无法离线解码」这类文本，原实现直接丢掉了）。
 */
export const MEDIA_RETRY_MAX = 2
export const MEDIA_RETRY_DELAY_MS = 1500

/**
 * 媒体键元数据上限。长列表「加载全部」或持续滚动时，卡片会在 render 中登记每个见过的
 * 媒体键；只靠 data URL 的 200 条 LRU 并不能限制这些只有字符串/对象的键表。
 */
export const MOMENTS_MEDIA_KEY_CACHE_MAX = 4000
/** 待解密队列与媒体键表同界；超出的远端项撤回去重标记，等再次进入视口再排。 */
export const MOMENTS_MEDIA_QUEUE_MAX = MOMENTS_MEDIA_KEY_CACHE_MAX
/**
 * 视口下方提前取图的动态条数。
 *
 * 虚拟列表只挂视口附近几行，IntersectionObserver 看不见还没挂上的卡片。
 * 用户一划，新卡片才开始取图，于是停在「正在取原图」。这里按数据把窗口后面
 * 这些条的图片先放进同一条队列（排在视口内图片后面），滚到时多半已经在缓存里。
 */
export const MOMENTS_PREFETCH_AHEAD = 16
/** 公众号链接只重试 3 次；持久失败链接的尝试表同样必须有界。 */
export const MOMENTS_COVER_ATTEMPT_MAX = 500
/** 失败原因记录跟随图片缓存上界，不能比实际可见资源保留更久。 */
export const SNS_ERR_CACHE_MAX = 200

/**
 * 一批出队解码的条数。
 *
 * ⚠️ **必须 ≤ 后端重活队列容量**（`src/backend/http-queue.js` 的 `HEAVY_QUEUE_MAX = 4`）。
 * `getSnsImageDataUrl` / `getSnsVideoCoverDataUrl` 都在 `remote-policy.js` 的
 * `HEAVY_CALL_LEDGER` 里（缓存未命中时退化成 12–21s 的读+解密+哈希），因此每个请求都占
 * 一个**重活**名额；后端重活车道是「1 个在跑 + 4 个排队」，超出的立刻回 `REMOTE_BUSY`。
 *
 * 2026-10-16 真机实测：原值 8 时，朋友圈首屏一批 8 个请求里有 3–4 个被拒
 * （日志刷屏 `重任务排队已满（已有 1 个在跑、4 个在排队）`），重试机制虽救回大部分，
 * 但仍有零星图片永久失败（`[moments-media] 取图失败（已重试 2 次，放弃）`）。
 * 降到 4 后每批都能进队列，不再触发 `REMOTE_BUSY`。
 *
 * 别再往上调：批越大越容易撞队列上限，而**吞吐并不由这里决定** —— 后端重活并发恒为 1，
 * 前端发再多也只是排队或被拒。
 */
export const MEDIA_BATCH = 4

/**
 * 进面板时一次从 IndexedDB 批量恢复的上限。
 *
 * 不能把 `moments` 里的全部键（真实数据 1000+）一次恢复：`snsImgs` 只有 200 条上限，
 * `capRecord` 超限会淘汰**最早插入**的键。真机实测一次 `getMany` 返回 555 条，结果
 * 首屏最先入表的几张被挤出内存，界面一直显示「正在取原图」——而滚动到后面的图正常。
 * 只恢复开头 80 个够覆盖首屏；后面的图懒加载时按单张 `snsMediaCacheGet` 命中。
 */
export const SNS_IMG_RESTORE_MAX = 80

/**
 * 一批发出的封面请求条数（A2，2026-09-28 性能修复）。
 *
 * 改前是「`todo` 里有多少就一次全发」—— 一屏 30 篇 = 30 个并发 RPC 打向后端
 * （日志里 `getArticleCover` 1221 次 / 均 1.9s 就是这么来的）。分批是为了不形成尖峰。
 *
 * ⚠️ 别再"把这里提到后端并发上限（16）"当成优化：2026-09-29 试过，真机逐接口时间线里
 * `getArticleCovers` 的**调用次数没有变化**（仍是 3 次）—— 说明**约束在"每趟待办有多少条"**
 * （`pendingCovers` 的返回），不是这里的批大小。要再动它，先量出每趟到底带了几条
 * （后端日志不记入参，得先补一条带着条数的打点）。
 */
export const COVER_BATCH = 8

export function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false
}
