/**
 * 原始行 → 对外消息（原 `messages.ts` 第 591–703 行）。
 *
 * 发送者归因（`real_sender_id` → Name2Id → wxid，空行是否等于本人）的**判据**在
 * `message-attribution.ts`，这里只负责把它接到每一行上。
 *
 * @module query/messages-rows
 */
import type { MessageAtUser, MessageRich, WechatMessage } from '../types.ts'
import { RENDER_LABEL, classifyRender, parseAtUsernames, parseMessageContent, richPlaceholder } from './parse.ts'
import {
  createEnterpriseDisplayIndex,
  enterpriseNameFor,
  withChatlogEnterprise,
} from './enterprise-display.ts'
import { fillDirectChatSender } from './message-sender.ts'
import { knownSendersOf, senderFromContent, shardMarksSelfWithEmptyRow } from './message-attribution.ts'
import {
  decodeBlobText,
  msgText,
  msgTypeLabel,
  normalizeMsgType,
  resolveSysRefs,
  withRichEnterprise,
  needsAtUsers,
} from './messages-decode.ts'
import { displayNameForUsername } from './message-identity.ts'
import type { MsgShard, RawMsgRow } from './messages-shards.ts'

export function toWechatMessages(
  rows: RawMsgRow[], talker: string, isGroup: boolean,
  contactNames: Map<string, string>,
  enterpriseNames: ReadonlyMap<string, string> = new Map(),
  selfUsername?: string,
): WechatMessage[] {
  const enterpriseIndex = createEnterpriseDisplayIndex(contactNames, enterpriseNames)
  return rows.map((r) => {
    const normType = normalizeMsgType(r.localType)
    const content = decodeBlobText(r.content)
    const parsed = parseMessageContent(normType, content, isGroup)
    // sender identity: 分片 Name2Id 最可靠；解析不到时用内容里的
    // "wxid_xxx:\n" 前缀（群消息）兜底。注意【不能】拿 real_sender_id 去查
    // message_resource.db 的 SenderName2Id —— 那是另一套 id 空间（实测同 id
    // 100% 指向不同的人），会给出错误的人名。
    const prefixSender = senderFromContent(content, talker, r.knownSenders)
    const name2IdSender = r.senderUsername || ''
    // 内容前缀（真实 wxid）优先于 Name2Id；只有本分片没有显式「我」行时，
    // Name2Id 空行才是「自己」的占位（判据见 `shardMarksSelfWithEmptyRow`）。
    const sender = prefixSender || name2IdSender
    const self = selfUsername && selfUsername.length > 0 ? selfUsername.trim() : ''
    // isSelf 判定（WeChat 4.x Msg_ 表没有 is_sender 列，只能推导）：
    // 1. 已解析 sender 且已知 self → 精确比对；
    // 2. 内容前缀未给出 sender，且 Name2Id 为空行 → 登录账号自己
    //    （仅当本分片找不到显式「我」行 —— 否则那个空名行是别的群成员，
    //    认成「我」会把他/她整个人的消息画到右侧）；
    // 3. 私聊且 sender === talker → 对方（与自己对话的会话除外，那里所有消息都是自己的）；
    // 4. 私聊且 self 未知、sender 是别的 wxid → 按启发式视为自己；
    // 5. 其余（群聊未知 sender 等）→ 对方/未知，避免把别人的气泡画成自己。
    let isSelf = false
    if (sender.length > 0 && self.length > 0) {
      isSelf = sender === self
      // 私聊对端 talker 不可能是「自己」：selfUsername 被错配成对方 wxid 时
      // 若不拦，对方的消息会画到右侧（串成「我发的」）。例外是「和自己对话」
      // （talker 就是登录账号）：拦下来会把自己的消息全部画到左边。
      if (!isGroup && sender === talker && talker !== self) isSelf = false
    } else if (!prefixSender && r.name2IdEmptySelf === true) {
      isSelf = true
    } else if (!isGroup && sender.length > 0 && sender === talker) {
      isSelf = false
    } else if (!isGroup && sender.length > 0 && sender !== talker && self.length === 0) {
      isSelf = true
    }
    const msg: WechatMessage = {
      localId: r.localId,
      ...(r.serverId ? { serverId: r.serverId } : {}),
      sortSeq: r.sortSeq,
      type: normType,
      isSender: isSelf ? 1 : 0,
      createTime: r.createTime,
      msgContent: content,
      strContent: content,
      typeLabel: msgTypeLabel(r.localType),
    }
    // displayText 必须**永远是可读文本**：界面在它为空时会退回 strContent/msgContent
    // （原始 XML/二进制），那正是「表情/视频消息显示成一串属性」的根因。
    // 有 rich 描述时给出类型占位（[图片]/[表情]…），没有 rich 才退回文本抽取。
    const displayText = parsed.text || (parsed.rich ? richPlaceholder(parsed.rich) : msgText(content))
    if (displayText) msg.displayText = resolveSysRefs(displayText, contactNames)
    if (parsed.rich) msg.rich = withRichEnterprise(parsed.rich, enterpriseIndex)
    // 归一化呈现种类：界面只按它 switch，不再自己拼白名单。
    const render = classifyRender(normType, parsed.rich, parsed.sysKind)
    msg.renderType = render
    msg.renderLabel = RENDER_LABEL[render] ?? '未知消息'
    if (parsed.sysKind) msg.sysKind = parsed.sysKind
    // 群消息的 @提及：结构化列表在 source 列（<msgsource><atuserlist>），
    // 解析出 wxid 后配可展示昵称，界面才能只高亮真正的提及而不是所有 @。
    if (needsAtUsers(talker, normType, content) && r.source) {
      const names = parseAtUsernames(decodeBlobText(r.source))
      if (names.length > 0) {
        msg.atUsers = names.map((username): MessageAtUser => {
          const enterpriseName = enterpriseNameFor(enterpriseIndex, username)
          return {
            username,
            displayName: username === 'notify@all' ? '所有人' : displayNameForUsername(username, contactNames),
            ...(enterpriseName === undefined ? {} : { enterpriseName }),
          }
        })
      }
    }
    // group chats: per-message member identity (incl. own messages, so the
    // UI can show the right avatar side/letter when it wants to).
    // 自己发的（Name2Id 空行）sender 为空时，用 selfWxid 补上，避免界面落到「成员」。
    if (isGroup) {
      const member = sender || (isSelf && self.length > 0 ? self : '')
      if (member) {
        msg.sender = member
        const name = displayNameForUsername(member, contactNames)
        if (name !== member) msg.senderName = name
        const enterpriseName = enterpriseNames.get(member)?.trim()
        if (enterpriseName) msg.senderEnterpriseName = enterpriseName
      }
    } else if (!isSelf) {
      fillDirectChatSender(msg, talker, contactNames, enterpriseNames)
    }
    return msg
  })
}

/**
 * Incrementally fetch messages newer than a `(sort_seq, local_id)` watermark
 * (real-time polling). The composite cursor prevents duplicate `sort_seq`
 * values from skipping messages; omitting `afterLocalId` keeps the legacy
 * `sort_seq > after` behavior for old callers.
 * @param decryptedDir - decrypted data root.
 * @param talker - conversation username.
 * @param after - only rows at/after this sort_seq watermark are considered.
 * @param limit - max rows to return (default 200).
 * @param selfUsername - logged-in account wxid (see {@link queryMessages}).
 * @param afterLocalId - optional second cursor segment; when present, rows are
 *   fetched with `sort_seq > after OR (sort_seq = after AND local_id > afterLocalId)`.
 * @returns newer messages plus `hasMore` and the next `(cursor, cursorLocalId)`.
 */
