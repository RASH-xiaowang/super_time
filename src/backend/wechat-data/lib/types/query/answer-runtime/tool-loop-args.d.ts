/**
 * 工具参数的修复与范围锁定（原 `tool-loop.ts` 第 481–617 行）。
 *
 * 顺序不可换：先 `repairToolArguments` 把形状救回来，再套强制范围（它会**覆盖**模型给的
 * username），最后补运行时默认值。任何一步提前，都会让「服务端锁定的范围」被模型的输入顶掉。
 *
 * @module answer-runtime/tool-loop-args
 */
import { type ToolArgumentRepair } from './arguments.ts';
import type { ToolLoopInput } from './types.ts';
export declare function repairArguments(name: string, raw: unknown, loop: ToolLoopInput): ToolArgumentRepair;
/**
 * 只在模型没给 username 时注入锁定会话。
 *
 * 显式填写了**别的**会话时必须保留原值，让执行守卫返回 `scope_violation`；
 * 静默改成当前会话会让用户以为查了目标会话，实际上查的是另一个。
 */
export declare function forcedScopeForArguments(raw: unknown, loop: ToolLoopInput): {
    forcedScope?: {
        username?: string;
    };
};
/**
 * 会话内问答的锁定范围要在 schema 必填校验之前注入。
 *
 * 否则模型漏填 `get_session_messages.username` 时会先报「缺少必填参数」，
 * 根本走不到 `enforceProfileScope` 的自动补齐逻辑。
 */
export declare function forcedScopeOf(loop: ToolLoopInput): {
    forcedScope?: {
        username?: string;
    };
};
/**
 * 缓存键使用「范围归一后」的参数。
 *
 * 固定会话与固定日期都必须先收敛再算键：模型围绕同一个锁定范围写出不同
 * 日期参数时，实际执行的是同一次查询，不能因为原始参数不同而重复跑工具。
 * 真正的越权参数不会被这里静默改写；`enforceProfileScope` 失败时保留原参数，
 * 继续交给执行守卫返回明确错误。
 */
export declare function scopeNormalizedArgs(name: string, args: Record<string, unknown>, loop: ToolLoopInput): Record<string, unknown>;
/** 把问题里的确定性排序语义落到工具参数，不依赖模型是否记得传 order。 */
export declare function withRuntimeArgumentDefaults(name: string, args: Record<string, unknown>, loop: ToolLoopInput): Record<string, unknown>;
