import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import { readReplyPublicHttps } from './reply-tools/public-http.ts';
import type { ReplyToolResult } from './reply-tools/types.ts';
import type { CustomToolRecord } from './tool-config-store.ts';
import type { LocalToolHttpParam, LocalToolInput } from '../types-local-tools.ts';
export interface HttpLookupSpec {
    params: LocalToolHttpParam[];
    resultPath: string;
    resultLabels: Record<string, string>;
}
export interface HttpLookupTool {
    name: string;
    title: string;
    description: string;
    url: string;
    spec: HttpLookupSpec;
}
/** 湖南高速 ETC 的调用名。种子只安装一次，删掉后不会自动加回来。 */
export declare const HUNAN_ETC_NAME = "hunan_etc";
/** 把公开查询说明收成可存进 `answer` 列的 JSON。 */
export declare function serializeHttpSpec(spec: HttpLookupSpec): string;
/** 从 `answer` 列还原公开查询。坏 JSON 返回 null，调用时跳过而不是当成固定回答。 */
export declare function parseHttpSpec(raw: string): HttpLookupSpec | null;
/** 校验界面提交的公开查询，成功时给出可落库的地址和说明。 */
export declare function validateHttpLookup(input: LocalToolInput): {
    ok: true;
    url: string;
    spec: HttpLookupSpec;
} | {
    ok: false;
    error: string;
};
/** 启用中的公开查询（会先确保湖南高速 ETC 已安装一次）。 */
export declare function loadEnabledHttpLookups(decryptedDir: string): HttpLookupTool[];
/** 第一次见到这个数据根时写入湖南高速 ETC。已经装过或用户删掉后不再写回。 */
export declare function ensureHttpLookupSeeds(decryptedDir: string): void;
/** 模型看到的工具定义。参数名与接口查询串一致。 */
export declare function httpLookupSchema(tool: HttpLookupTool): ToolSchema;
/**
 * 执行一次公开查询。
 * @param read - 测试注入的读取函数；缺省走公网 HTTPS。
 */
export declare function executeHttpLookup(tool: HttpLookupTool, args: unknown, signal: AbortSignal, read?: typeof readReplyPublicHttps): Promise<ReplyToolResult>;
/** 记录 → 可执行的公开查询。说明坏了就返回 null。 */
export declare function httpLookupFromRecord(record: CustomToolRecord): HttpLookupTool | null;
