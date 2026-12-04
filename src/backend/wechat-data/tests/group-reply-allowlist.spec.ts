import { describe, expect, it } from 'vitest'
import { groupSenderMayReply } from '../src/query/ai-reply/group-reply-allowlist.ts'

describe('群成员回复白名单', () => {
  const chat = '项目群'

  it('还没有成员规则时，@ 我的人都可以回复', () => {
    expect(groupSenderMayReply(chat, '张三', [
      { chatName: chat, targetName: chat, enabled: true },
    ])).toBe(true)
  })

  it('写过成员规则后，只回复仍启用的人', () => {
    const rules = [
      { chatName: chat, targetName: chat, enabled: true },
      { chatName: chat, targetName: '张三', enabled: true },
      { chatName: chat, targetName: '李四', enabled: false },
    ]
    expect(groupSenderMayReply(chat, '张三', rules)).toBe(true)
    expect(groupSenderMayReply(chat, '李四', rules)).toBe(false)
    expect(groupSenderMayReply(chat, '王国宁', rules)).toBe(false)
  })
})
