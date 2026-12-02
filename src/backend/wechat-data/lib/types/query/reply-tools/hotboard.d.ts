import type { ReplyToolContext, ReplyToolResult } from './types.ts';
export declare const HOTBOARD_TYPES: readonly ["weibo", "zhihu", "douyin", "bilibili", "baidu", "toutiao", "kuaishou", "tieba", "thepaper", "sspai", "ithome", "juejin", "36kr", "netease-music", "weread", "earthquake", "weatheralarm"];
/** 查实时热榜。请求里只有平台代号；消息里没提热搜或热榜就不查。 */
export declare function replyHotboard(args: Record<string, unknown>, ctx: ReplyToolContext): Promise<ReplyToolResult>;
