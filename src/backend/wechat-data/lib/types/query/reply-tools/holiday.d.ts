import type { ReplyToolContext, ReplyToolResult } from './types.ts';
/** 查某一天放不放假、农历和前后节日。只把日期交给接口。 */
export declare function replyHoliday(args: Record<string, unknown>, ctx: ReplyToolContext): Promise<ReplyToolResult>;
