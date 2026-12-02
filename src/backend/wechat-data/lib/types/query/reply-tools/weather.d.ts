import type { ReplyToolContext, ReplyToolResult } from './types.ts';
/**
 * 查目标消息里点名的城市。只把城市名交给 UAPI，日期在本机算。
 * 已保存的 Open-Meteo 选项在读配置时改写成 `uapis`，这里只认新值。
 */
export declare function replyWeather(args: Record<string, unknown>, ctx: ReplyToolContext): Promise<ReplyToolResult>;
