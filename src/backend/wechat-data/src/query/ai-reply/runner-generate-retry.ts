/**
 * AI 回复的生成重试。
 *
 * 模型偶发返回空正文或网络抖动时，同一条回复再试两次，避免客户连续看到沉默。
 * 取消、以及明显不是临时故障的错误，不重复扣费。
 */
import type { ChatAiReplyGenerateFn } from './generator.ts'
import type { ChatAiReplyGenerationResult } from './types.ts'

/** 含第一次在内最多调用几次。 */
export const CHAT_AI_REPLY_GENERATE_ATTEMPTS = 3

/** 第 2、3 次调用前的等待（毫秒）。 */
export const CHAT_AI_REPLY_RETRY_DELAYS_MS = [500, 1200] as const

/**
 * 这次失败再试一次有没有意义。
 *
 * 空正文和网络/超时/工具中断可以再试。配置错误、上下文为空这类再试也还是失败。
 */
export function generationFailureIsRetryable(error: string): boolean {
  const text = error.trim()
  if (text === '' || /没有返回可用/.test(text)) return true
  return /timeout|超时|timed out|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|429|502|503|504|tool_timeout|tool_network|回复工具|socket hang up/i.test(text)
}

/** 可被取消的等待。信号已中止时立刻返回。 */
export function delayGenerationRetry(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>
    const finish = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

/**
 * 调用生成器，空正文和可重试错误会再试。
 *
 * 成功或取消立即返回。用尽次数后返回最后一次失败，并在错误里写上重试次数。
 */
export async function generateReplyWithRetry(
  generate: ChatAiReplyGenerateFn,
  input: Parameters<ChatAiReplyGenerateFn>[0],
  options: {
    attempts?: number
    delays?: readonly number[]
    sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
    onRetry?: (attempt: number, error: string) => void
  } = {},
): Promise<ChatAiReplyGenerationResult> {
  const attempts = Math.min(CHAT_AI_REPLY_GENERATE_ATTEMPTS, Math.max(1, options.attempts ?? CHAT_AI_REPLY_GENERATE_ATTEMPTS))
  const delays = options.delays ?? CHAT_AI_REPLY_RETRY_DELAYS_MS
  const sleep = options.sleep ?? delayGenerationRetry
  let last: ChatAiReplyGenerationResult = { ok: false, text: '', error: '模型没有返回可用回复' }
  let used = 0
  for (let index = 0; index < attempts; index += 1) {
    if (input.signal?.aborted === true) {
      return { ok: false, text: last.text, canceled: true, error: '已取消' }
    }
    used += 1
    try {
      const result = await generate(input)
      if (result.canceled === true) return result
      if (result.ok && result.text.trim() !== '') return result
      last = { ...result, ok: false, error: result.error ?? '模型没有返回可用回复' }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      last = { ok: false, text: '', error: message }
      if (!generationFailureIsRetryable(message)) throw e
    }
    if (index + 1 >= attempts || !generationFailureIsRetryable(last.error ?? '')) break
    options.onRetry?.(index + 1, last.error ?? '')
    await sleep(delays[index] ?? delays[delays.length - 1] ?? 500, input.signal)
  }
  if (input.signal?.aborted === true) {
    return { ok: false, text: last.text, canceled: true, error: '已取消' }
  }
  const base = last.error ?? '模型没有返回可用回复'
  const error = used > 1 ? base + '（已自动重试 ' + String(used - 1) + ' 次）' : base
  return { ...last, ok: false, error }
}
