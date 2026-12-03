/**
 * @vitest-environment node
 *
 * 人物风格只认对方原话。材料门槛、五段正文和本机存档都在这里钉住。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PersonalityMaterial } from '../src/query/portrait-personality.ts'
import {
  missingVoiceSections,
  voiceMaterialEnough,
  voiceSectionBody,
  voiceUserPrompt,
  VOICE_SECTIONS,
  VOICE_SYSTEM,
} from '../src/query/portrait-voice.ts'
import { portraitVoiceDir, readPortraitVoice, savePortraitVoice } from '../src/query/portrait-voice-store.ts'
import type { PortraitVoiceResult } from '../src/types.ts'

const roots: string[] = []

function material(partial: Partial<PersonalityMaterial>): PersonalityMaterial {
  return {
    peer: [],
    self: [],
    moments: [],
    images: 0,
    imageLocalIds: [],
    momentImageRefs: [],
    ...partial,
  }
}

function decrypted(): string {
  const root = mkdtempSync(join(tmpdir(), 'portrait-voice-'))
  roots.push(root)
  const dir = join(root, 'decrypted')
  mkdirSync(dir)
  return dir
}

const fullText = [
  '说话风格：对方句子短，常用问句把事情问清楚，很少一次说很长。',
  '回复技巧：先接住刚提到的那一件事，再用一个问句把时间或地点补上。',
  '经验与见识：材料里看不出可核对的经验。',
  '情感倾向：用词平稳，很少出现烦、累、生气这类说法。',
  '人物定位：你在和这个人聊天，替用户本人打字。对方说话短，爱把事情问清楚。先答他刚问的那一件事，句子跟着短，语气平稳，不要客套，也不要替他编经历。',
].join('\n')

const saved: PortraitVoiceResult = {
  ok: true,
  text: fullText,
  messages: 12,
  moments: 2,
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('voiceMaterialEnough', () => {
  it('对方原话够六句就可以判断，图片不能顶上', () => {
    expect(voiceMaterialEnough(material({ peer: ['1', '2', '3', '4', '5', '6'], images: 0 }))).toBe(true)
    expect(voiceMaterialEnough(material({ peer: ['1', '2', '3'], images: 20 }))).toBe(false)
  })

  it('原话只有四句时，要有朋友圈或足够的我方句子才够', () => {
    const peer = ['1', '2', '3', '4']
    expect(voiceMaterialEnough(material({ peer }))).toBe(false)
    expect(voiceMaterialEnough(material({ peer, moments: ['今天'] }))).toBe(true)
    expect(voiceMaterialEnough(material({ peer, self: ['好'] }))).toBe(false)
    expect(voiceMaterialEnough(material({ peer, self: ['好', '行'] }))).toBe(true)
  })
})

describe('voiceUserPrompt', () => {
  it('把对方和我分开，并禁止把我的风格写成对方的风格', () => {
    const prompt = voiceUserPrompt(material({
      peer: ['周末一起吃饭吗', '你定地方'],
      self: ['好啊'],
      moments: ['今天去海边'],
    }))
    expect(prompt).toContain('对方：周末一起吃饭吗')
    expect(prompt).toContain('我：好啊')
    expect(prompt).toContain('朋友圈：今天去海边')
    expect(prompt).toContain('不要把「我」的风格写成对方的风格')
    expect(VOICE_SYSTEM).toContain('不编造职业')
    expect(VOICE_SYSTEM).toContain('模型仍替用户本人打字')
    expect(VOICE_SECTIONS).toEqual(['说话风格', '回复技巧', '经验与见识', '情感倾向', '人物定位'])
  })
})

describe('missingVoiceSections', () => {
  it('五段都有正文才算写完，人物定位太短也算缺', () => {
    expect(missingVoiceSections(fullText)).toEqual([])
    expect(voiceSectionBody(fullText, '人物定位')).toContain('替用户本人打字')
    const short = fullText.replace(/人物定位：.+$/, '人物定位：太短。')
    expect(missingVoiceSections(short)).toEqual(['人物定位'])
    expect(missingVoiceSections('说话风格：只有一段，后面没有写完。')).toEqual([
      '回复技巧', '经验与见识', '情感倾向', '人物定位',
    ])
  })
})

describe('portrait voice store', () => {
  it('写全的分析落在数据根旁边，下次按同一个人读回来', () => {
    const dir = decrypted()
    expect(portraitVoiceDir(dir)).toBe(join(dirname(dir), 'portrait-voice'))
    const savedAt = savePortraitVoice(dir, 'wxid_a', saved)
    expect(savedAt).toEqual(expect.any(Number))
    const loaded = readPortraitVoice(dir, 'wxid_a')
    expect(loaded?.ok).toBe(true)
    expect(loaded?.cached).toBe(true)
    expect(loaded?.text).toBe(fullText)
    expect(loaded?.savedAt).toBe(savedAt)
    expect(readPortraitVoice(dir, 'wxid_b')).toBeUndefined()
  })

  it('没写完或失败的结果不落盘', () => {
    const dir = decrypted()
    expect(savePortraitVoice(dir, 'wxid_a', { ...saved, ok: false, error: 'empty' })).toBeUndefined()
    expect(savePortraitVoice(dir, 'wxid_a', { ...saved, text: '说话风格：只有一段，后面没有。' })).toBeUndefined()
    expect(readPortraitVoice(dir, 'wxid_a')).toBeUndefined()
  })
})
