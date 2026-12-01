import { useState } from 'react'
import css from './chat-right-panel.module.css'
import { apiAddTask } from '../api.ts' // 修正引入路径

/**
 * 商机与执行操作面板：注入 ChatRightPanel 底部，用于将当前对话转化为系统任务。
 */
export function BusinessActionPanel({
  message,
}: {
  message: any // WechatMessage
}): React.JSX.Element {
  const [loading, setLoading] = useState(false)

  const handleCapture = async () => {
    setLoading(true)
    try {
      await apiAddTask({
        title: `跟进：${message.displayText.substring(0, 20)}...`,
      })
      // 成功通知
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className={css.section} style={{ borderTop: '1px solid var(--border-color)', marginTop: '10px', paddingTop: '10px' }}>
      <button 
        type="button" 
        className={css.actionBtn} 
        onClick={handleCapture}
        disabled={loading}
      >
        {loading ? '捕获中...' : '✦ 捕获为商机任务'}
      </button>
    </div>
  )
}
