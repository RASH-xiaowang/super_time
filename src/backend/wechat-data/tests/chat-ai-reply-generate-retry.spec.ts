/**
 * 生成失败的自动重试：空正文再试，配置类错误不试。
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest'
import { generateReplyWithRetry } from '../src/query/ai-reply/runner-generate-retry.ts'
import type { ChatAiReplyGenerationResult } from '../src/query/ai-reply/types.ts'

const input = { system: 's', prompt: 'p', accountKey: 'a', chatUsername: 'c' }

describe('AI 回复生成重试', () => {
  it('空正文会再试，第二次有正文就用第二次', async () => {
    const seen: string[] = []
    const sleeps: number[] = []
    const result = await generateReplyWithRetry(async () => {
      seen.push('call')
      if (seen.length === 1) return { ok: false, text: '', error: '模型没有返回可用文本' }
      return { ok: true, text: '可办理' }
    }, input, { sleep: async (ms) => { sleeps.push(ms) } })
    expect(result).toMatchObject({ ok: true, text: '可办理' })
    expect(seen).toHaveLength(2)
    expect(sleeps).toEqual([500])
  })

  it('三次都是空正文时带上重试次数', async () => {
    let calls = 0
    const result = await generateReplyWithRetry(async () => {
      calls += 1
      return { ok: false, text: '  ', error: '模型没有返回可用文本' }
    }, input, { sleep: async () => undefined })
    expect(calls).toBe(3)
    expect(result.ok).toBe(false)
    expect(result.error).toBe('模型没有返回可用文本（已自动重试 2 次）')
  })

  it('不是临时故障时只调用一次并抛出', async () => {
    let calls = 0
    await expect(generateReplyWithRetry(async () => {
      calls += 1
      throw new Error('当前会话没有可用文本')
    }, input, { sleep: async () => undefined })).rejects.toThrow('当前会话没有可用文本')
    expect(calls).toBe(1)
  })

  it('等待期间被取消就不再打模型', async () => {
    const controller = new AbortController()
    let calls = 0
    const result = await generateReplyWithRetry(async (): Promise<ChatAiReplyGenerationResult> => {
      calls += 1
      return { ok: false, text: '', error: '模型没有返回可用文本' }
    }, { ...input, signal: controller.signal }, {
      sleep: async () => { controller.abort() },
    })
    expect(calls).toBe(1)
    expect(result.canceled).toBe(true)
  })
})
