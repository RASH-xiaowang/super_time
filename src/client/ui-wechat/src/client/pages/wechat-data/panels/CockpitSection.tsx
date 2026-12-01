import React from 'react'
import { Card } from '../ui/kit.tsx'
import css from './overview.module.css'

export function CockpitSection({ onGo }: { onGo: (tab: string) => void }): React.JSX.Element {
  return (
    <div className="row g-2">
      <div className="col-12 col-md-4">
        <Card>
          <div className={css.kpiTitle}>今日跟进建议</div>
          <div className={css.kpiValue} onClick={() => onGo('graph')}>点此查看社交雷达</div>
        </Card>
      </div>
      <div className="col-12 col-md-4">
        <Card>
          <div className={css.kpiTitle}>待办商机</div>
          <div className={css.kpiValue} onClick={() => onGo('tasks')}>前往任务中心</div>
        </Card>
      </div>
      <div className="col-12 col-md-4">
        <Card>
          <div className={css.kpiTitle}>知识资产</div>
          <div className={css.kpiValue} onClick={() => onGo('kb')}>查看知识库</div>
        </Card>
      </div>
    </div>
  )
}
