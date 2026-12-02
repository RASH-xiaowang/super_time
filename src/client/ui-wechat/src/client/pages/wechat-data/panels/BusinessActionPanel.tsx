import { useState } from 'react'
import type { WechatMessage } from '@deepseek-ai/dsh-wechat-data/types'
import { apiAddTask } from '../api.ts'
import { useTransientNotice } from './hooks.tsx'
import css from './chat-right-panel.module.css'

type CaptureNotice = { localId: number; createTime: number; ok: boolean; text: string }

/** 回复助手底部：把当前消息转成待办日程里的商机任务。 */
export function BusinessActionPanel({ message }: { message: WechatMessage }): React.JSX.Element {
  const [loading, setLoading] = useState(false)
  const { notice, hold, clear } = useTransientNotice<CaptureNotice>()
  const { localId, createTime } = message
  const currentNotice = notice?.localId === localId && notice.createTime === createTime ? notice : null

  const handleCapture = async (): Promise<void> => {
    setLoading(true)
    clear()
    try {
      const snippet = message.displayText?.trim()
      const summary = snippet?.substring(0, 20) || `${message.typeLabel?.trim() || '微信消息'} #${localId}`
      const result = await apiAddTask({ title: `跟进：${summary}...` })
      if (result.ok) {
        hold({ localId, createTime, ok: true, text: '已添加到待办日程' })
      } else {
        hold({ localId, createTime, ok: false, text: captureError(result.error) })
      }
    } catch (error) {
      hold({ localId, createTime, ok: false, text: captureError(error instanceof Error ? error.message : undefined) })
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className={css.businessAction}>
      <button type="button" className={css.actionBtn} onClick={() => { void handleCapture() }} disabled={loading}>
        {loading ? '捕获中…' : '✦ 捕获为商机任务'}
      </button>
      <div className={css.actionFeedback} role="status">{currentNotice?.ok ? currentNotice.text : ''}</div>
      <div className={css.actionFeedback} role="alert">{currentNotice?.ok === false ? currentNotice.text : ''}</div>
    </div>
  )
}

function captureError(reason?: string): string {
  return reason ? `捕获失败：${reason}` : '捕获失败，请重试'
}
