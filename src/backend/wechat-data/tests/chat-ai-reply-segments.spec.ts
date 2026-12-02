// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  chatAiReplySegmentSourceRef,
  parseChatAiReplySourceRef,
  splitChatAiReplyText,
  CHAT_AI_REPLY_SEGMENT_MAX_UTF16,
} from '../src/query/ai-reply/segments.ts'
import {
  completeAiReplyMessageListRecordSegments,
  failAiReplyMessageListSegmentsAfter,
  listAiReplyMessageListSegments,
  listMessageListRecords,
  pendingMessageListRecordIds,
  reserveAiReplyMessageListRecord,
} from '../src/query/message-list-store.ts'
import { withWritableDb } from '../src/query/db-open.ts'
import { taskDbPath } from '../src/query/task-db.ts'

let root = ''
let decrypted = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-ai-reply-segments-'))
  decrypted = join(root, 'data', 'decrypted')
  mkdirSync(decrypted, { recursive: true })
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('AI 回复语义分段', () => {
  it('不到一句的长度保持一条，超过大约 20 字就在句末分开', () => {
    expect(CHAT_AI_REPLY_SEGMENT_MAX_UTF16).toBe(20)
    expect(splitChatAiReplyText('收到，我马上处理。')).toEqual(['收到，我马上处理'])
    expect(splitChatAiReplyText('明天下午可以。我到了给你发消息。')).toEqual([
      '明天下午可以。我到了给你发消息',
    ])
    expect(splitChatAiReplyText('累了就歇会儿吧，别硬撑。\n\n要不要眯一会儿，或者就发呆会儿都行')).toEqual([
      '累了就歇会儿吧，别硬撑',
      '要不要眯一会儿，或者就发呆会儿都行',
    ])
    expect(splitChatAiReplyText('回来有段时间了，家里有点事就回来了\n打算先在家待一阵')).toEqual([
      '回来有段时间了，家里有点事就回来了',
      '打算先在家待一阵',
    ])
  })

  it('只有超过显式上限才按句切开，硬切不拆开 emoji 代理对', () => {
    const text = [
      '第一段先回应对方的问题。',
      '第二段补充具体时间和处理方式。',
      '第三段说明如果还有问题可以继续联系。',
    ].join('\n\n')
    const segments = splitChatAiReplyText(text, 34)
    expect(segments.length).toBeGreaterThan(1)
    expect(segments.every((segment) => segment.length <= 34)).toBe(true)
    const emojiSegments = splitChatAiReplyText('😀'.repeat(120), 25)
    expect(emojiSegments.length).toBeGreaterThan(1)
    expect(emojiSegments.every((segment) => segment.length <= 25)).toBe(true)
    expect(emojiSegments.every((segment) =>
      !/[\uD800-\uDBFF]$/.test(segment) && !/^[\uDC00-\uDFFF]/.test(segment))).toBe(true)
  })

  it('超过显式上限时按句切开，段尾只保留问号和感叹号', () => {
    const segments = splitChatAiReplyText(
      '第一段说明时间，第二段说明路线。第三段询问安排？第四段表达期待！',
      20,
    )
    expect(segments.length).toBeGreaterThan(1)
    expect(segments.every((segment) => segment.length <= 20)).toBe(true)
    expect(segments.join('')).toContain('询问安排？')
    expect(segments[segments.length - 1]).toMatch(/！$/)
    expect(segments.every((segment) => !/[。，、；：,.…;:]$/.test(segment))).toBe(true)
  })

  it('分段 sourceRef 可稳定解析回同一基础幂等键', () => {
    const base = 'ai-reply:wxid_self:wxid_peer:1700000000:42'
    expect(chatAiReplySegmentSourceRef(base, 1)).toBe(base)
    expect(chatAiReplySegmentSourceRef(base, 3)).toBe(base + ':segment:3')
    expect(parseChatAiReplySourceRef(base)).toMatchObject({
      segmentIndex: 1,
      baseSourceRef: base,
    })
    expect(parseChatAiReplySourceRef(base + ':segment:3')).toMatchObject({
      segmentIndex: 3,
      baseSourceRef: base,
    })
  })
})

describe('AI 回复分段消息列表台账', () => {
  function reserve(): number {
    const result = reserveAiReplyMessageListRecord(decrypted, {
      targetName: '小王',
      targetUsername: 'wxid_peer',
      chatName: '小王',
      chatUsername: 'wxid_peer',
      triggeredAt: 1_000,
      sourceRef: 'ai-reply:wxid_self:wxid_peer:1000:1',
    })
    expect(result.ok).toBe(true)
    return result.id ?? 0
  }

  it('一次事务写入多段，重复补全保持幂等', () => {
    const id = reserve()
    const first = completeAiReplyMessageListRecordSegments(decrypted, id, {
      segments: ['第一段', '第二段', '第三段'],
    })
    expect(first.ok).toBe(true)
    expect(first.segments).toHaveLength(3)
    const snapshot = listMessageListRecords(decrypted)
    expect(snapshot.total).toBe(3)
    const ordered = [...snapshot.items].sort((a, b) =>
      (a.segmentIndex ?? 0) - (b.segmentIndex ?? 0))
    expect(ordered.map((record) => record.text)).toEqual(['第一段', '第二段', '第三段'])
    expect(ordered.map((record) => record.segmentIndex)).toEqual([1, 2, 3])
    expect(ordered.every((record) => record.segmentCount === 3)).toBe(true)
    expect(ordered.every((record) => record.segmentGroupRef
      === 'ai-reply:wxid_self:wxid_peer:1000:1')).toBe(true)
    expect(ordered[1]?.sourceRef)
      .toBe('ai-reply:wxid_self:wxid_peer:1000:1:segment:2')

    const repeated = completeAiReplyMessageListRecordSegments(decrypted, id, {
      segments: ['第一段', '第二段', '第三段'],
    })
    expect(repeated.ok).toBe(true)
    expect(listMessageListRecords(decrypted).total).toBe(3)
    expect(listAiReplyMessageListSegments(
      decrypted,
      'ai-reply:wxid_self:wxid_peer:1000:1',
    )).toHaveLength(3)
  })

  it('正文冲突时拒绝覆盖，后续分段失败收口且不进入通用批次', () => {
    const id = reserve()
    expect(completeAiReplyMessageListRecordSegments(decrypted, id, {
      segments: ['第一段', '第二段', '第三段'],
    }).ok).toBe(true)
    expect(completeAiReplyMessageListRecordSegments(decrypted, id, {
      segments: ['被篡改的首段', '第二段', '第三段'],
    })).toMatchObject({ ok: false })
    expect(listMessageListRecords(decrypted).items.find((record) => record.segmentIndex === 1)?.text)
      .toBe('第一段')

    expect(failAiReplyMessageListSegmentsAfter(
      decrypted,
      'ai-reply:wxid_self:wxid_peer:1000:1',
      1,
      '首段发送失败',
    ).ok).toBe(true)
    const ordered = [...listMessageListRecords(decrypted).items].sort((a, b) =>
      (a.segmentIndex ?? 0) - (b.segmentIndex ?? 0))
    expect(ordered.map((record) => record.status)).toEqual(['pending', 'failed', 'failed'])

    withWritableDb(taskDbPath(decrypted), (db) => {
      db.prepare("UPDATE message_list_records SET webhook_url = 'https://example.test/ai'")
        .run()
    })
    expect(pendingMessageListRecordIds(decrypted, 100)).toEqual([])
  })
})
