/**
 * 消息列表：任务首次触发、局域网 Webhook 与手动回复的统一台账。
 *
 * 记录表在「消息列表」。发送路由在侧栏「规则配置」，不再嵌在本页分段里。
 * 写操作只允许桌面端，手机端保留只读 API，但不把该入口放进手机导航。
 */
import { useCallback, useEffect } from 'react'
import clsx from 'clsx'
import { Button, PanelHeader } from '../ui/kit.tsx'
import { desktopAction, desktopActionProps } from '../ui/desktop-only.tsx'
import { MessageListRecords } from './message-list-records.tsx'
import { MessageListRules } from './message-list-rules.tsx'
import { MessageListWebhookCard } from './message-list-webhook-card.tsx'
import { RecordFormDialog, RuleBatchDialog, RuleFormDialog } from './message-list-dialogs.tsx'
import { useMessageListActions } from './use-message-list-actions.ts'
import { useMessageListData } from './use-message-list-data.ts'
import {
  findExactRuleForRecord,
  recordHasMatchingRule,
} from './message-list-view.ts'
import type { MessageListRecord } from '@deepseek-ai/dsh-wechat-data/types'
import css from './message-list.module.css'

/** 从消息记录跳到规则页时，带上要配置的那一条。规则页挂载后取走。 */
let queuedRuleRecord: MessageListRecord | null = null

function queueRuleDraft(record: MessageListRecord): void {
  queuedRuleRecord = record
}

function takeRuleDraft(): MessageListRecord | null {
  const record = queuedRuleRecord
  queuedRuleRecord = null
  return record
}

export function MessageListPanel({ mode = 'records', onOpenRules }: {
  mode?: 'records' | 'rules'
  onOpenRules?: () => void
}): React.JSX.Element {
  const canWrite = !desktopAction()
  const data = useMessageListData(canWrite)
  const actions = useMessageListActions({
    refreshRecords: data.refreshRecords,
    refreshRules: data.refreshRules,
    refreshWebhookInfo: data.refreshWebhookInfo,
  })

  const refreshing = data.loadingRecords || data.loadingRules
  const refresh = (): void => { void data.refreshAll() }
  /**
   * 规则表读取成功前，不能断言「这条 AI 记录没有投递地址」：规则可能刚配好，
   * 而地址快照要等投递认领才写入。未知一律按「已有规则」处理，避免整段等待期
   * 都显示成「待配置」。
   */
  const hasRuleFor = useCallback(
    (record: MessageListRecord): boolean => (
      !data.rulesResolved || recordHasMatchingRule(record, data.rules)
    ),
    [data.rules, data.rulesResolved],
  )
  const configureRecordRule = (record: MessageListRecord): void => {
    if (onOpenRules) {
      queueRuleDraft(record)
      onOpenRules()
      return
    }
    actions.openRuleFormForRecord(record, findExactRuleForRecord(data.rules, record))
  }
  useEffect(() => {
    if (mode !== 'rules' || !data.rulesResolved) return
    const record = takeRuleDraft()
    if (record === null) return
    actions.openRuleFormForRecord(record, findExactRuleForRecord(data.rules, record))
  }, [mode, data.rulesResolved, data.rules, actions])
  const noticeClass = actions.notice === null
    ? ''
    : actions.notice.kind === 'ok'
      ? css.noticeOk
      : actions.notice.kind === 'warn'
        ? css.noticeWarn
        : css.noticeErr

  return (
    <section className={css.root}>
      <PanelHeader
        title={mode === 'rules' ? '发送规则' : '发送记录'}
        actions={(
          <div className={css.headActions}>
            <Button size="sm" variant="outline" onClick={refresh} disabled={refreshing}>
              {refreshing ? '刷新中…' : '刷新'}
            </Button>
            {mode === 'records' && (
              <Button
                size="sm"
                variant="primary"
                disabled={!canWrite}
                onClick={actions.openRecordForm}
                {...desktopActionProps()}
              >
                手动新增
              </Button>
            )}
          </div>
        )}
      />

      <p className={css.tinyHint}>
        {mode === 'records' ? '重发优先使用记录里的地址快照' : '精确匹配优先于通配规则'}
      </p>

      {actions.notice && (
        <div
          className={clsx(css.noticeToast, noticeClass)}
          role={actions.notice.kind === 'err' ? 'alert' : 'status'}
          aria-live={actions.notice.kind === 'err' ? 'assertive' : 'polite'}
          aria-atomic="true"
        >
          {actions.notice.text}
        </div>
      )}

      {mode === 'records' ? (
        <div data-guide="send-records">
        <MessageListRecords
          records={data.records}
          total={data.recordTotal}
          stats={data.stats}
          loading={data.loadingRecords}
          readError={data.readError}
          search={data.search}
          status={data.status}
          source={data.source}
          thumbs={data.thumbs}
          hasRuleFor={hasRuleFor}
          canWrite={canWrite}
          hasMore={data.hasMore}
          loadingMore={data.loadingMore}
          loadMoreError={data.loadMoreError}
          windowCapped={data.windowCapped}
          truncated={data.truncated}
          resendingId={actions.resendingId}
          batchBusy={actions.batchBusy}
          probeBusyId={actions.probeBusyId}
          jobBusyId={actions.jobBusyId}
          onSearchChange={data.setSearch}
          onStatusChange={data.setStatus}
          onSourceChange={data.setSource}
          onRefresh={refresh}
          onLoadMore={data.loadMore}
          onResend={(record) => { void actions.resend(record) }}
          onBatchResend={actions.batchResend}
          onBatchProbe={actions.batchProbe}
          onBatchDelete={actions.batchDelete}
          onProbe={(record) => { void actions.probeRecord(record) }}
          onQueryJob={(record) => { void actions.queryJob(record) }}
          onConfigureRule={() => { onOpenRules?.() }}
          onConfigureRecordRule={configureRecordRule}
          regeneratingId={actions.regeneratingId}
          deletingAiReplyId={actions.deletingAiReplyId}
          onRegenerateAiReply={(record) => { void actions.regenerateAiReply(record) }}
          onDeleteAiReplyRecord={(record) => { void actions.deleteAiReplyRecord(record) }}
          onCleanupAiReplyRecords={actions.cleanupAiReplyRecords}
        />
        </div>
      ) : (
        <MessageListRules
          rules={data.rules}
          total={data.rulesTotal}
          loading={data.loadingRules}
          readError={data.rulesReadError}
          canWrite={canWrite}
          busyId={actions.ruleBusyId}
          onRefresh={refresh}
          onAdd={() => { actions.openRuleForm() }}
          onEdit={actions.openRuleForm}
          onToggle={(rule) => { void actions.toggleRule(rule) }}
          onDelete={(rule) => { void actions.removeRule(rule) }}
          onBatch={actions.ruleBatch.open}
        />
      )}

      {canWrite && mode === 'rules' && (
        <MessageListWebhookCard
          info={data.webhookInfo}
          busy={actions.listeningBusy}
          onCopy={() => { void actions.copyWebhook(data.webhookInfo) }}
          onToggleListening={(enabled) => { void actions.toggleListening(enabled) }}
        />
      )}

      {mode === 'records' && (
        <RecordFormDialog
          form={actions.recordForm}
          saving={actions.saving}
          onChange={actions.setRecordForm}
          onChooseAttachments={() => { void actions.chooseAttachments() }}
          onRemoveAttachment={actions.removeStagedAttachment}
          onClose={() => { actions.setRecordForm(null) }}
          onSubmit={() => { void actions.submitRecord() }}
        />
      )}
      {mode === 'rules' && (
        <>
          <RuleFormDialog
            form={actions.ruleForm}
            saving={actions.saving}
            onChange={actions.setRuleForm}
            onClose={() => { actions.setRuleForm(null) }}
            onSubmit={() => { void actions.submitRule() }}
          />
          <RuleBatchDialog
            rules={actions.ruleBatch.rules}
            saving={actions.ruleBatch.saving}
            onClose={actions.ruleBatch.close}
            onSubmit={(patch) => { void actions.ruleBatch.submit(patch) }}
          />
        </>
      )}
    </section>
  )
}
