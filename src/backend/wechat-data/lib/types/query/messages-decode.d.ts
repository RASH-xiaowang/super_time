import type { MessageRich } from '../types.ts';
import { richPlaceholder } from './parse.ts';
import { type EnterpriseDisplayIndex } from './enterprise-display.ts';
/**
 * Normalize a wechat local_type.
 *
 * `local_type` 的高 32 位是 **appmsg 子类型 / 属性标志**，低 32 位才是类型。
 * 归一化必须取低 32 位：`25769803825 = 0x6_00000031`（文件）、
 * `8589934592049 = 0x7d0_00000031`（转账）、`244813135921 = 0x39_00000031`
 * （引用）都靠这一步落回 49。
 *
 * 旧实现写的是 `localType > 0x100000000 ? localType % 0x100000000 : localType`，
 * 对负值/恰好等于边界的值语义不明确；这里统一成 `& 0xFFFFFFFF` 语义，
 * 与 SQL 侧的 `(local_type & 4294967295)` 完全一致（此前两处口径不同）。
 * @param localType - raw local_type value from the DB.
 * @returns the normalized (low 32 bit) type value.
 */
export declare function normalizeMsgType(localType: number): number;
/**
 * Human label for a normalized message type (mirror st_control).
 *
 * 标签取值依据本机 138,604 条消息的 local_type 低 32 位普查：
 *   1×92865 文本 / 3×25987 图片 / 49×8740 应用消息 / 43×6646 视频 /
 *   10000×1955 系统消息 / 47×1466 表情 / 34×696 语音 / 50×135 通话 /
 *   48×92 位置 / 11000×13 无内容 / 42×5 名片 / 66×4 企业微信名片
 *
 * 两处经实测纠正、容易想当然的地方：
 *  - 49 不是"链接"：它只是 appmsg 容器。8,740 条里真正的链接只有约 506 条，
 *    其余是文件(6)/引用(57)/小程序(33)/接龙(53)/转账(2000)/合并转发(19)等，
 *    具体种类由 XML 的 <appmsg><type> 决定（见 parseAppmsg）。故通用标签用
 *    "应用消息"，精确种类由 rich 解析给出。
 *  - 10000 不是"撤回消息"：1,955 条中 revokemsg 仅 31 条，
 *    sysmsgtemplate 1,172 条、无 type 属性的纯文本系统消息 752 条。
 *    故通用标签保持"系统消息"，撤回只是其子类型。
 *
 * @param localType - raw local_type value from the DB.
 * @returns the Chinese display label for the type.
 */
export declare function msgTypeLabel(localType: number): string;
/**
 * Decode a DB cell (TEXT or BLOB) to UTF-8 text, handling zstd + GBK.
 *
 * 2026-09-29 导出：撤回原文归档（`revoke-retain.ts`）也要用它 —— 微信的 `message_content`
 * 对**文本**也可能存成 zstd 压缩块（magic `28 B5 2F FD`），不先解码就会存进一堆乱码字节。
 */
export declare function decodeBlobText(v: unknown): string;
/** Read a TEXT-or-BLOB column as raw bytes (rusqlite get_bytes equivalent). */
export declare function cellBytes(v: unknown): Buffer;
/**
 * Resolve wechat system-message placeholders: `$wxid_xxx$` to the contact’s
 * display name. System messages (type 10000) reference a sender by id and
 * must render as the contact name (e.g. the red-packet notice).
 * @param text - raw display text.
 * @param contactNames - username -> display-name map.
 * @returns text with resolved names (unknown ids stay as-is).
 */
export declare function resolveSysRefs(text: string, contactNames: Map<string, string>): string;
/**
 * Strip XML/二进制噪声，得到一句可读的正文预览。
 *
 * 旧实现是「删掉所有 `<...>` 再截断」，这在**标签未闭合或属性特别多**时会翻车：
 * 正则匹配不到 `>`，于是整串属性被当成正文 —— 实测 207 条表情、5,604 条视频消息
 * 由此渲染出 `fromusername = "wxid_..." md5 = "626ac..." …` 这样的属性汤。
 * 现在对 XML 只取**文本节点与 CDATA**（属性一律丢弃）；非 XML（含 base64 头）走原样。
 * @param content - raw message content.
 * @returns a plain-text preview (max 200 chars).
 */
export declare function msgText(content: string): string;
/**
 * rich 描述 → 一句可读占位。
 *
 * 实现已迁到 `parse.ts`（`richPlaceholder`）以便与 `renderType` 分类同源；
 * 这里保留同名导出，避免其它模块的 import 断掉。
 */
export { richPlaceholder };
/**
 * 消息内容里是否可能带 @ 提及。
 *
 * 结构化 @ 列表在 `source` 列（`<msgsource><atuserlist>`），只有群消息才有；
 * 私聊/系统消息直接跳过，省掉每条的 XML 正则开销。
 */
export declare function needsAtUsers(talker: string, type: number, content: string): boolean;
/** Attach WeCom display metadata to a parsed rich card without changing storage. */
export declare function withRichEnterprise(rich: MessageRich, index: EnterpriseDisplayIndex): MessageRich;
