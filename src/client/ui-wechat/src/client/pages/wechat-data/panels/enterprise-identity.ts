/** Shared display formatting for identities that may belong to WeCom. */
import { isLegacyChatId } from '../utils/chat-identity.ts'

const INTERNAL_WECHAT_ID = /(?:\b(?:wxid|gh)_[a-z0-9_.-]*|[a-z0-9_.-]+@(?:chatroom|openim|weclaw)\b)/i

/** Display labels are never raw WeChat identifiers, even in old citations. */
export function readableIdentityName(value?: string, username?: string): string {
  const name = value?.trim() ?? ''
  if (!name || name.toLowerCase() === username?.trim().toLowerCase()
    || INTERNAL_WECHAT_ID.test(name) || isLegacyChatId(name)) return ''
  return name
}

export interface EnterpriseIdentity {
  name: string
  username?: string
  enterpriseName?: string
  sender?: string
  senderEnterpriseName?: string
}

export interface SessionEnterpriseIdentity {
  username: string
  displayName?: string
  enterpriseName?: string
}

/** Enterprise-WeChat contact/user account, excluding kefu/service accounts. */
export function isEnterpriseWechatUser(username: string): boolean {
  const value = (username || '').trim().toLowerCase()
  return value.endsWith('@openim') && !value.endsWith('@kefu.openim')
}

/** Resolve a direct-chat enterprise name from already-loaded messages. */
export function directChatEnterpriseName(
  username: string,
  messages: ReadonlyArray<{ senderEnterpriseName?: string }>,
): string | undefined {
  if (!isEnterpriseWechatUser(username)) return undefined
  for (const message of messages) {
    const enterpriseName = message.senderEnterpriseName?.trim() ?? ''
    if (enterpriseName !== '') return enterpriseName
  }
  return undefined
}

/** Append an enterprise name without replacing the person's display name. */
export function withEnterprise(name: string, enterpriseName?: string): string {
  const display = name.trim()
  const enterprise = enterpriseName?.trim() ?? ''
  if (enterprise === '' || enterprise === display) return display
  const existing = /（企业：([^）]*)）$/.exec(display)
  if (existing?.[1]?.trim() === enterprise) return display
  if (existing) return display.slice(0, existing.index).trimEnd() + `（企业：${enterprise}）`
  return `${display}（企业：${enterprise}）`
}

/** Session scope label used by ask history without changing its persisted username. */
export function sessionDisplayNameWithEnterprise(
  sessions: ReadonlyArray<SessionEnterpriseIdentity>,
  username?: string,
): string {
  const value = username?.trim() ?? ''
  if (value === '') return ''
  const session = sessions.find(item => item.username === value)
  return withEnterprise(session?.displayName || value, session?.enterpriseName)
}

/** The conversation title is a display name; its ID stays in the citation locator. */
export function citationDisplayName(identity: Pick<EnterpriseIdentity, 'name' | 'username'>): string {
  return readableIdentityName(identity.name, identity.username)
    || (identity.username?.trim().toLowerCase().endsWith('@chatroom') ? '群聊' : '未命名来源')
}

/** Format a citation as `会话（企业：X） · 发送者（企业：Y）` without displaying IDs. */
export function identityLabel(identity: EnterpriseIdentity): string {
  const session = withEnterprise(citationDisplayName(identity), identity.enterpriseName)
  const sender = readableIdentityName(identity.sender, identity.username)
  if (sender === '') return session
  return `${session} · ${withEnterprise(sender, identity.senderEnterpriseName)}`
}
