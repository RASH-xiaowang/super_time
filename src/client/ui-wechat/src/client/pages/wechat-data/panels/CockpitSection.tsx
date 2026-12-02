import React from 'react'
import { Card } from '../ui/kit.tsx'
import css from './overview.module.css'

const SHORTCUTS = [
  { tab: 'graph', title: '今日跟进建议', action: '点此查看社交雷达' },
  { tab: 'tasks', title: '待办商机', action: '前往任务中心' },
  { tab: 'kb', title: '知识资产', action: '查看知识库' },
]

export function CockpitSection({ onGo }: { onGo: (tab: string) => void }): React.JSX.Element {
  return (
    <div className="row g-2">
      {SHORTCUTS.map(({ tab, title, action }) => (
        <div className="col-12 col-md-4" key={tab}>
          <Card>
            <div className={css.kpiTitle}>{title}</div>
            <button type="button" className={css.kpiValue} onClick={() => onGo(tab)}>{action}</button>
          </Card>
        </div>
      ))}
    </div>
  )
}
