/** 定时消息的「大模型随机生成」：只产出要发出的短句，不带会话上下文。 */
import { BlockAssembler, createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'

interface LlmLike {
  stream: (options: unknown) => AsyncIterable<unknown>
}

export async function generateScheduledText(
  llm: LlmLike,
  selection: { provider: string; model: string } | undefined,
  prompt: string,
): Promise<string> {
  if (selection === undefined || selection.provider === '' || selection.model === '') throw new Error('还没有可用的大模型')
  const assembler = new BlockAssembler()
  let text = ''
  for await (const chunk of llm.stream({
    provider: selection.provider,
    model: selection.model,
    system: '你在写一条即将发给微信联系人的短消息。只输出正文，一两句，不要解释，不要加引号。',
    maxTokens: 180,
    messages: [createUserMessage({ content: [{ type: 'text', text: prompt.slice(0, 400) }], source: { kind: 'user' } })],
  })) {
    assembler.push(chunk as StreamChunk)
    const part = chunk as { type?: string; text?: string }
    if (part.type === 'text-delta' && typeof part.text === 'string') text += part.text
  }
  const done = text.trim() || assembler.blocks().map((block) => block.type === 'text' ? block.text : '').join('').trim()
  if (done === '') throw new Error('模型没有写出内容')
  return done
}
