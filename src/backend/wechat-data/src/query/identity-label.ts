/** Recognize internal identifiers before choosing a contact label or formatting AI evidence. */
import { isMd5Loose } from '../md5.ts'

const INTERNAL_WECHAT_ID_PATTERN = /(?:[a-z0-9][a-z0-9_.-]*@(?:chatroom|openim|weclaw)|(?:wxid|gh)_[a-z0-9_.-]+)/
const INTERNAL_WECHAT_ID_RE = new RegExp(INTERNAL_WECHAT_ID_PATTERN.source, 'i')
const INTERNAL_WECHAT_ID_GLOBAL_RE = new RegExp(INTERNAL_WECHAT_ID_PATTERN.source, 'gi')
const GENERATED_GROUP_LABEL_RE = /^群聊\s+\d+$/i

export function isInternalWechatId(value: string): boolean {
  return INTERNAL_WECHAT_ID_RE.test(value.trim())
}

/** A bare account id or generated room title is not a nickname. */
export function readableIdentityLabel(value: string, raw = ''): string {
  const clean = value.trim()
  if (!clean || clean.toLowerCase() === raw.trim().toLowerCase() || isInternalWechatId(clean)
    || isMd5Loose(clean.replace(/^Msg_/i, '')) || GENERATED_GROUP_LABEL_RE.test(clean)) return ''
  return clean
}

/** Prefer a usable contact remark, then the nickname, never the WeChat handle itself. */
export function contactIdentityLabel(username: string, remark: string, nickname: string, alias: string): string {
  const handle = alias.trim().toLowerCase()
  for (const value of [remark, nickname]) {
    const label = readableIdentityLabel(value, username)
    if (label && label.toLowerCase() !== handle) return label
  }
  return ''
}

/** Resolve internal IDs in evidence text so synthesis does not copy them into the answer. */
export function replaceWechatIds(
  text: string,
  labelOf: (id: string) => string | undefined,
  fallbackOf: (id: string) => string,
): string {
  if (text === '') return ''
  return text.replace(INTERNAL_WECHAT_ID_GLOBAL_RE, raw => readableIdentityLabel(labelOf(raw) ?? '', raw) || fallbackOf(raw))
}
