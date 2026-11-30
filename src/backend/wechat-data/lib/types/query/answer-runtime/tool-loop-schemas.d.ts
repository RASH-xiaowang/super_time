/**
 * 工具 schema 的整形（原 `tool-loop.ts` 第 76–172 行）。
 *
 * @module answer-runtime/tool-loop-schemas
 */
import type { ContentBlock, ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm';
import { type AnswerProfile } from '../tools/profiles.ts';
import type { ToolLoopInput } from './types.ts';
export declare function buildToolLoopSchemas(input: Pick<ToolLoopInput, 'profile' | 'profileTools' | 'tools' | 'toolContext'>): ToolSchema[];
export declare function schemaForProfile(schema: ToolSchema, profile: AnswerProfile): ToolSchema;
/**
 * 会话已锁定时，模型不需要先查联系人再拿到 username。
 *
 * 执行守卫会注入锁定会话，因此把 schema 里的 username 从 required 移除；
 * 否则模型看到必填项后容易先调用 search_contacts/list_sessions，白白多一轮。
 */
export declare function schemaWithLockedUsername(schema: ToolSchema, lockedUsername: string): ToolSchema;
export declare function replayBlocks(blocks: readonly ContentBlock[]): ContentBlock[];
export declare function toolCallsOf(blocks: readonly ContentBlock[]): ToolCallBlock[];
