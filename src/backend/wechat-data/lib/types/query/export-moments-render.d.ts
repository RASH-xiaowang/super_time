/**
 * `exportMoments` 的分块渲染器（四条格式各一个）。
 *
 * ## 为什么必须分块（实测，不是估算）
 *
 * 真实库 3,511 条动态、7,971 张图。跑一次四条路径的实测：
 *
 * | 格式 | 成品 | 拼串耗时 | 分块有无收益 |
 * |---|---|---|---|
 * | txt  | 0.83 MB | 1.8 ms  | 无 |
 * | csv  | 0.84 MB | 3.8 ms  | 无 |
 * | json | 8.72 MB | 17.2 ms | 有（峰值内存） |
 * | html（不内嵌图） | 1.57 MB | 1.2 ms | 无 |
 * | html + 内嵌图片 | **GB 级** | 分钟级 | **必须** |
 *
 * 而 `decoded_images/` 本地已归档 **103,820 个文件 / 15.72 GB**。HTML 又是界面上的
 * **默认格式**、内嵌图片也是**默认开启**（`moments-export.ts:23` 的
 * `DEFAULT_EMBED_HTML_IMAGES = true`）。
 *
 * 原实现把每张原图 `toString('base64')` 后 push 进 `parts` 数组，最后 `parts.join('')`：
 * 峰值 = 全部 base64 串 + 整份 HTML，且整个过程**一次不让出**（同步 for 循环里只有 await
 * 解锁图片，但 base64 与 join 都是纯 CPU）。默认路径下这不是「慢」，是必然 OOM。
 *
 * ## 逐字节等价是硬约束
 *
 * 四个生成器拼起来必须与改造前 `lines.join(NL)` / `JSON.stringify` / `parts.join('')`
 * **完全相同**。`export-moments-stream-equal.spec.ts` 用 `toBe` 严格比对字节。
 * 所以这里的字符串拼接顺序、`📍` 后面有没有空格、`<img>` 是否自闭合、`loading="lazy"`
 * 前后的空格，全部按原样抄，一个字符都不要"顺手整理"。
 *
 * @module export-moments-render
 */
import type { SnsMediaContext } from './export-sns-media.ts';
import type { MomentItem } from '../types.ts';
/** 朋友圈 CSV 的表头（不带 BOM —— 改造前就没有，不许"顺手"加上）。 */
export declare const MOMENTS_CSV_HEADER = "\u65F6\u95F4,\u4F5C\u8005,\u5185\u5BB9,\u56FE\u7247\u6570,\u89C6\u9891\u6570,\u4F4D\u7F6E,\u94FE\u63A5\u6807\u9898,\u94FE\u63A5URL";
/**
 * CSV 分块。
 *
 * 逐字节要点：首块只放表头（无换行），此后**每块前面**补一个 `NL`。
 * 拼起来就是 `[header, row1, row2, ...].join(NL)` —— 末行不带换行。
 *
 * @param items - 已筛选的动态。
 */
export declare function momentsCsvChunks(items: readonly MomentItem[]): Generator<string>;
/**
 * TXT 分块。
 *
 * 逐字节要点：每条动态先拼成 `Lines.join(NL)` 当作**一个**块，块与块之间补 `NL`。
 * 一条动态内部的行序（时间作者 / 正文 / 标签行 / `---`）就是原实现的 push 顺序。
 *
 * @param items - 已筛选的动态。
 */
export declare function momentsTxtChunks(items: readonly MomentItem[]): Generator<string>;
/**
 * JSON 分块，与 `JSON.stringify(items, null, 2)` 逐字节相同。
 *
 * 逐字节要点：`JSON.stringify` 对数组元素的做法是「元素各自缩进 2 空格、元素间 `,\n`」，
 * 所以把第一条的缩进补齐、后续元素前面补 `,\n`，再把内部换行统一加两个空格，
 * 结果与整份 stringify 一个字节都不差。空数组仍是 `[]`（没有内层换行）。
 *
 * 为什么这条最值得分块：实测整份 8.72 MB / 17.2 ms —— 单块 `JSON.stringify` 的
 * 峰值是「对象图 + 整份字符串」两份同时存在。
 *
 * @param items - 已筛选的动态。
 */
export declare function momentsJsonChunks(items: readonly MomentItem[]): Generator<string>;
/**
 * HTML 渲染需要的两样东西：原图解锁用的密钥上下文，以及解码图片根。
 *
 * `media` 刻意用 `Omit<SnsMediaContext, 'decodedDir'>`：`exportMediaCtx()` 只回
 * `base/aesKey/xorKey` 三样，而 `decodedDir` 由调用方按 `dirname(decryptedDir)` 拼出。
 * 让它必填 `decodedDir` 会逼调用方在这里多传一个可能拼错的路径。
 */
export interface MomentsHtmlEnv {
    /** 原图解锁上下文；**为空表示不内嵌图片**（与原实现的 `mediaCtx` 判断同义）。 */
    media?: Omit<SnsMediaContext, 'decodedDir'>;
    /** `decoded_images` 目录（原图归档与缓存所在）。 */
    decodedDir: string;
}
/**
 * HTML 分块 —— 这是本模块存在的**唯一原因**。
 *
 * 改造前：`parts` 数组先攒齐所有 `data:image/...;base64,...`，最后 `join('')`。
 * 实测 `decoded_images/` 有 **15.72 GB**，而 HTML 是默认格式、内嵌图片默认开启
 * ⇒ 默认导出路径会在 `join('')` 那一刻同时持有「所有 base64 串」+「整份 HTML」。
 *
 * 改造后：每渲染完一条动态就 yield 一块，峰值只与**一条动态的图**相关。
 *
 * 逐字节要点（原实现有 5 处容易被"顺手指正"的细节，全部照抄）：
 *  ① `<img ... loading="lazy" />` 是**自闭合带空格**，且没有 `alt`；
 *  ② `📍` 后面**没有空格**（TXT 里也没有，但 HTML 里更容易被误加）；
 *  ③ 链接是 `<a href target rel>🔗标题</a>` 一整块，不是"标题 + 单独一行 URL"；
 *  ④ 视频有独立的提示块（`视频×N（视频文件请用 ZIP 含媒体导出）`）；
 *  ⑤ 不内嵌图片时是 `图片×N（未内嵌，重新导出时请勾选“HTML 内嵌离线图片”）`
 *     —— 注意全角引号，那是界面文案的一部分。
 *
 * @param items - 已筛选的动态。
 * @param env - 原图解锁上下文与解码目录。
 */
export declare function momentsHtmlChunks(items: readonly MomentItem[], env: MomentsHtmlEnv): AsyncGenerator<string>;
