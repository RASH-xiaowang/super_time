/**
 * 客户画像里的人物风格。
 *
 * 打开时只读本机存档。用户点「根据聊天生成」才把聊天送给模型。
 * 标题必须与 `portrait-voice.ts` 的 `VOICE_SECTIONS` 逐字相同。
 */
import { useEffect, useRef, useState } from 'react'
import { apiAnalyzePortraitVoice, apiReadPortraitVoice, peekPortraitVoice, type PortraitVoiceResult } from '../api.ts'
import { ErrorState, LoadingState } from '../ui/kit.tsx'
import { OvSection } from './overview-parts.tsx'
import { copyTextToClipboard } from '../utils/misc.ts'
import { fmtDateTimeSec } from '../utils/format.ts'
import css from './portraits.module.css'

const VOICE_SECTION_TITLES = ['说话风格', '回复技巧', '经验与见识', '情感倾向', '人物定位'] as const

function voiceBlocks(text: string): Array<{ title: string; body: string }> | null {
  const found = VOICE_SECTION_TITLES
    .map((title) => ({ title, at: text.indexOf(title) }))
    .filter((item) => item.at >= 0)
    .sort((a, b) => a.at - b.at)
  if (found.length < 2) return null
  return found.flatMap((item, index) => {
    const start = item.at + item.title.length
    const next = found[index + 1]
    const end = next !== undefined ? next.at : text.length
    const body = text.slice(start, end).replace(/^[\s:：\-—.、]+/, '').trim()
    return body === '' ? [] : [{ title: item.title, body }]
  })
}

function VoiceBlocks({
  blocks,
  copiedKey,
  onCopy,
}: {
  blocks: Array<{ title: string; body: string }>
  copiedKey: string | null
  onCopy: (key: string, text: string) => void
}): React.JSX.Element {
  return (
    <div className={css.personaList}>
      {blocks.map((block) => (
        <section key={block.title} className={css.personaItem}>
          <div className={css.voiceHead}>
            <h4>{block.title}</h4>
            <button
              type="button"
              className={css.copyBtn}
              aria-label={`复制${block.title}`}
              onClick={() => { onCopy(block.title, block.body) }}
            >
              {copiedKey === block.title ? '已复制' : '复制'}
            </button>
          </div>
          <p>{block.body}</p>
        </section>
      ))}
    </div>
  )
}

/** 一位好友的人物风格：五段观察，每段和全文都可以直接复制。 */
export function PortraitVoiceSection({ username }: { username: string }): React.JSX.Element {
  const [voice, setVoice] = useState<PortraitVoiceResult | null>(() => peekPortraitVoice(username) ?? null)
  const [loading, setLoading] = useState(() => peekPortraitVoice(username) === undefined)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [copyFailed, setCopyFailed] = useState(false)
  const genRef = useRef(0)
  const copySeq = useRef(0)

  useEffect(() => {
    const gen = genRef.current + 1
    genRef.current = gen
    setCopiedKey(null)
    setCopyFailed(false)
    setError(null)
    const remembered = peekPortraitVoice(username)
    if (remembered !== undefined) {
      setVoice(remembered)
      setLoading(false)
      return
    }
    setVoice(null)
    setLoading(true)
    setRefreshing(false)
    void apiReadPortraitVoice(username)
      .then((result) => {
        if (genRef.current !== gen) return
        if (result.error === 'miss' || result.text.trim() === '') {
          setVoice(null)
          return
        }
        if (!result.ok) {
          setError(result.text || '人物风格没有读取')
          return
        }
        setVoice(result)
      })
      .catch((reason: unknown) => {
        if (genRef.current === gen) setError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => {
        if (genRef.current === gen) setLoading(false)
      })
  }, [username])

  const generate = (): void => {
    const gen = genRef.current + 1
    genRef.current = gen
    setLoading(true)
    setRefreshing(true)
    setError(null)
    setCopiedKey(null)
    setCopyFailed(false)
    void apiAnalyzePortraitVoice(username)
      .then((result) => {
        if (genRef.current !== gen) return
        if (!result.ok) {
          setError(result.text || '人物风格没有生成')
          return
        }
        setVoice(result)
      })
      .catch((reason: unknown) => {
        if (genRef.current === gen) setError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => {
        if (genRef.current === gen) setLoading(false)
      })
  }

  const copy = (key: string, text: string): void => {
    const seq = copySeq.current + 1
    copySeq.current = seq
    setCopyFailed(false)
    void copyTextToClipboard(text).then((ok) => {
      if (copySeq.current !== seq) return
      if (ok) setCopiedKey(key)
      else {
        setCopiedKey(null)
        setCopyFailed(true)
      }
    })
  }

  const blocks = voice ? voiceBlocks(voice.text) : null
  const regenerate = <button type="button" className={css.moreBtn} onClick={generate}>重新生成</button>

  return (
    <OvSection
      canvasId="portrait-voice"
      zone="分析"
      icon="insight"
      title="人物风格"
      action={!loading && voice ? (
        <span className={css.voiceActions}>
          <button type="button" className={css.moreBtn} onClick={() => { copy('all', voice.text) }}>
            {copiedKey === 'all' ? '已复制' : '复制全部'}
          </button>
          {regenerate}
        </span>
      ) : !loading && error ? regenerate : (
        <span>用于大模型人物定位</span>
      )}
    >
      {loading && (
        <LoadingState label={refreshing ? '正在根据聊天整理人物风格…' : '正在读取已保存的人物风格…'} />
      )}
      {!loading && error && (
        <ErrorState message="人物风格没有生成" detail={error} onRetry={generate} />
      )}
      {!loading && voice && (
        <>
          {blocks === null ? <p className={css.personalityText}>{voice.text}</p> : (
            <VoiceBlocks blocks={blocks} copiedKey={copiedKey} onCopy={copy} />
          )}
          {copyFailed && <p className={css.feedEmpty}>没有复制成功，请再点一次，或选中文字手动复制。</p>}
          <p className={css.feedEmpty}>
            {voice.savedAt ? `已保存在本机（${fmtDateTimeSec(voice.savedAt)}）。` : ''}
            复制后可粘贴到该会话的 AI 人格。模型仍替你说话，这段只把回复对准这个人的风格。只根据反复出现的原话，不编造经历。
          </p>
        </>
      )}
      {!loading && !error && !voice && (
        <>
          <p className={css.feedEmpty}>还没有这个人的人物风格。生成后会整理说话风格、回复技巧、能核对的经验和情感，并写出一段可粘贴的人物定位。</p>
          <button type="button" className={css.moreBtn} onClick={generate}>根据聊天生成</button>
        </>
      )}
    </OvSection>
  )
}
