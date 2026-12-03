/**
 * 人物风格：把一位好友的聊天和朋友圈文字送到当前模型，写出五段定位。
 *
 * 不附图片。说话方式和回复技巧都在原话里，画面不能代替对方怎么接话。
 * 打开画像只读存档；用户点生成时才调用模型。
 */
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { PortraitVoiceResult } from '../types.ts'
import { loadPersonalityMaterial, mergePortraitText, type PersonalityMaterial } from '../query/portrait-personality.ts'
import {
  missingVoiceSections,
  voiceMaterialEnough,
  voiceUserPrompt,
  VOICE_SECTIONS,
  VOICE_SYSTEM,
} from '../query/portrait-voice.ts'
import { readPortraitVoice, savePortraitVoice } from '../query/portrait-voice-store.ts'

const OUTPUT_BUDGET = 4096
const FOLLOWUP_BUDGET = 2048

const REWRITE_SYSTEM = [
  '把已经形成的判断整理成中文正文。不要输出思考过程，不要寒暄。',
  '下面这些标题都必须出现，每段都要有正文：',
  VOICE_SECTIONS.join('\n'),
  '没有依据的「经验与见识」写「材料里看不出可核对的经验」。',
  '「人物定位」用「你」称呼模型，说明和这个人说话时怎么接话。',
].join('\n')

export interface PortraitVoiceDeps {
  decryptedDir: string
  selfUsername: string
  ctx: Context
  privacyGate: (feature: string, stats: { sessions: number; messages: number }, texts: string[]) => string[]
  op: (category: 'task', action: string, status: 'ok' | 'fail', target: string, detail: string) => void
}

interface LlmBridge {
  stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>
}

interface ModelSelection {
  provider: string
  model: string
}

interface Draft {
  text: string
  reasoning: string
  finish: string
}

function unavailable(text: string, messages: number, moments: number, error?: string): PortraitVoiceResult {
  return { ok: false, text, messages, moments, ...(error ? { error } : {}) }
}

function hostOf(ctx: Context): { llm?: LlmBridge; agentDefaultModel?: { currentSelection(): ModelSelection | undefined } } {
  return ctx as Context & {
    llm?: LlmBridge
    agentDefaultModel?: { currentSelection(): ModelSelection | undefined }
  }
}

async function streamText(
  llm: LlmBridge,
  selected: ModelSelection,
  privacyGate: PortraitVoiceDeps['privacyGate'],
  stats: { sessions: number; messages: number },
  system: string,
  user: string,
  maxTokens: number,
): Promise<Draft> {
  const [gated] = privacyGate('portrait_voice', stats, [user])
  const outbound = gated !== undefined && gated.trim() !== '' ? gated : user
  const assembler = new BlockAssembler()
  const content: ContentBlock[] = [{ type: 'text', text: outbound }]
  const options: GenerateOptions = {
    provider: selected.provider,
    model: selected.model,
    messages: [createUserMessage({
      content,
      source: { kind: 'plugin', plugin: 'dsh-wechat-data' },
    })],
    system,
    maxTokens,
  }
  for await (const chunk of llm.stream(options)) assembler.push(chunk)
  const finish = assembler.finish
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    throw new Error(finish.failure.message || '模型调用失败')
  }
  const blocks = assembler.blocks()
  const text = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('').trim()
  const reasoning = blocks.map((block) => (block.type === 'reasoning' ? block.text : '')).join('').trim()
  return { text, reasoning, finish: finish.kind }
}

function continueUser(text: string, reasoning: string, missing: readonly string[]): string {
  return [
    `还缺这些段落：${missing.join('、')}。请只补这些段落，标题原样出现。`,
    text === '' ? '' : `已有正文：\n${text}`,
    reasoning === '' ? '' : `已有判断，可用来补缺失段落：\n${reasoning.slice(0, 4000)}`,
  ].filter((part) => part !== '').join('\n\n')
}

async function writeVoice(
  deps: PortraitVoiceDeps,
  llm: LlmBridge,
  selected: ModelSelection,
  material: PersonalityMaterial,
): Promise<Draft> {
  const stats = { sessions: 1, messages: material.peer.length + material.self.length }
  const prompt = voiceUserPrompt(material)
  let draft = await streamText(llm, selected, deps.privacyGate, stats, VOICE_SYSTEM, prompt, OUTPUT_BUDGET)
  if (draft.text === '' && draft.reasoning !== '') {
    const rewritten = await streamText(
      llm, selected, deps.privacyGate, stats, REWRITE_SYSTEM,
      `下面是已经形成的判断。请整理成五段正文。\n\n${draft.reasoning.slice(0, 6000)}`,
      FOLLOWUP_BUDGET,
    )
    draft = { text: rewritten.text, reasoning: draft.reasoning || rewritten.reasoning, finish: rewritten.finish }
  }
  const missing = missingVoiceSections(draft.text)
  if (missing.length > 0 && (draft.text !== '' || draft.reasoning !== '')) {
    const continued = await streamText(
      llm, selected, deps.privacyGate, stats, REWRITE_SYSTEM,
      continueUser(draft.text, draft.reasoning, missing),
      FOLLOWUP_BUDGET,
    )
    draft = {
      text: mergePortraitText(draft.text, continued.text),
      reasoning: draft.reasoning,
      finish: continued.finish,
    }
  }
  return draft
}

/** 生成一位好友的人物风格。未要求重跑时先返回本机存档。材料不足或没配模型时不调用模型。 */
export async function analyzePortraitVoice(
  deps: PortraitVoiceDeps,
  username: string,
  refresh = false,
  cacheOnly = false,
): Promise<PortraitVoiceResult> {
  const talker = username.trim()
  if (talker === '') return unavailable('没有指定要分析的人。', 0, 0, 'empty-username')
  if (!refresh) {
    const cached = readPortraitVoice(deps.decryptedDir, talker)
    if (cached !== undefined) {
      deps.op('task', 'portrait_voice', 'ok', talker, '读取已保存')
      return cached
    }
    if (cacheOnly) return { ok: false, text: '', messages: 0, moments: 0, error: 'miss' }
  }
  const material = loadPersonalityMaterial(deps.decryptedDir, talker, deps.selfUsername)
  const messages = material.peer.length + material.self.length
  const moments = material.moments.length
  if (!voiceMaterialEnough(material)) {
    deps.op('task', 'portrait_voice', 'fail', talker, '材料不足')
    return unavailable('对方的原话还太少，看不出说话风格、回复方式和情感。', messages, moments, 'thin')
  }
  const host = hostOf(deps.ctx)
  const selected = host.agentDefaultModel?.currentSelection()
  if (!host.llm || !selected?.provider || !selected.model) {
    deps.op('task', 'portrait_voice', 'fail', talker, '未配置默认模型')
    return unavailable('还没配置默认模型，暂时不能生成人物风格。', messages, moments, 'no-model')
  }
  let draft: Draft
  try {
    draft = await writeVoice(deps, host.llm, selected, material)
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    deps.op('task', 'portrait_voice', 'fail', talker, message.slice(0, 120))
    return unavailable('人物风格没有生成：' + message, messages, moments, 'llm')
  }
  const missing = missingVoiceSections(draft.text)
  if (draft.text === '') {
    deps.op('task', 'portrait_voice', 'fail', talker, `模型没有返回文字（${draft.finish}）`)
    return unavailable('人物风格没有写出正文。可以再生成一次。', messages, moments, 'empty')
  }
  if (missing.length > 0) {
    deps.op('task', 'portrait_voice', 'fail', talker, `缺段 ${missing.join('、')}`)
    return unavailable(`${draft.text}\n\n这次没有写完：${missing.join('、')}。`, messages, moments, 'incomplete')
  }
  deps.op('task', 'portrait_voice', 'ok', talker, `原话 ${String(messages)} 条，朋友圈 ${String(moments)} 条`)
  const savedAt = savePortraitVoice(deps.decryptedDir, talker, { ok: true, text: draft.text, messages, moments })
  return { ok: true, text: draft.text, messages, moments, ...(savedAt === undefined ? {} : { savedAt }), cached: false }
}
