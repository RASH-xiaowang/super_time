/**
 * 定时任务：到点写一条消息进消息列表，或触发一条已有的任务信息。
 * 消息本身仍由消息列表里配好的下游发出，这里不直接改微信。
 * 右栏固定三步：安排（名称/时间/重复）→ 发给谁（会话 | 接收人）→ 说什么。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AppsWebhookTarget } from '../../../electron-api.ts'
import type { ScheduleContentSource, ScheduleKind, ScheduleRepeat, ScheduledJob, ScheduledJobInput, TaskInfo } from '@deepseek-ai/dsh-wechat-data/types'
import { apiDeleteScheduledJob, apiListScheduledJobs, apiRunScheduledJobNow, apiSaveScheduledJob } from '../api-schedule.ts'
import { apiListMessageListRules, apiSaveMessageListRule } from '../api-message-list.ts'
import { apiAppsSaveRule, apiAppsWebhookTargets } from '../api-apps.ts'
import { MESSAGE_LIST_UPDATED_EVENT, notifyMessageListUpdated } from '../message-list-events.ts'
import { apiGetGroupInfo, apiGetSessions, apiListTaskInfos } from '../api.ts'
import { Button, LoadingState, PanelHeader } from '../ui/kit.tsx'
import { desktopActionProps } from '../ui/desktop-only.tsx'
import { useFreshData } from './use-fresh-data.ts'
import { useTransientNotice } from './hooks.tsx'
import css from './schedule.module.css'
import kitCss from '../ui/kit.module.css'

const WEEK = ['一', '二', '三', '四', '五', '六', '日']
const KINDS: { value: ScheduleKind; label: string }[] = [
  { value: 'message', label: '发消息' },
  { value: 'task', label: '触发任务' },
]
const REPEATS: { value: ScheduleRepeat; label: string }[] = [
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'once', label: '只一次' },
]
const SOURCES: { value: ScheduleContentSource; label: string }[] = [
  { value: 'custom', label: '自己写' },
  { value: 'llm', label: '大模型' },
  { value: 'api', label: '接口' },
  { value: 'todos', label: '待办' },
]
const EMPTY: ScheduledJobInput = {
  name: '', enabled: true, kind: 'message', repeat: 'daily', timeHm: '09:00', onceDate: '', weekdays: [1, 2, 3, 4, 5],
  chatUsername: '', chatName: '', targetUsername: '', targetName: '', contentSource: 'custom', body: '', apiUrl: '', webhookUrl: '', appInstanceId: '', taskId: 0,
}

interface SessionPick { username: string; displayName: string; type: string }
interface MemberPick { username: string; name: string }
interface ReadyTask { id: number; name: string }

function fromJob(job: ScheduledJob): ScheduledJobInput {
  return { ...job }
}

function toggleDay(days: number[] | undefined, day: number): number[] {
  const next = new Set(days ?? [])
  if (next.has(day)) next.delete(day)
  else next.add(day)
  return [...next].sort((a, b) => a - b)
}

function weekdayLabel(days: number[] | undefined): string {
  const picked = WEEK.filter((_, index) => (days ?? []).includes(index + 1))
  return picked.length === 0 ? '未选星期' : `周${picked.join('')}`
}

function whenLine(draft: ScheduledJobInput): string {
  const time = draft.timeHm || '09:00'
  if (draft.repeat === 'once') return `${draft.onceDate || '选定日期'} ${time} 只一次`
  if (draft.repeat === 'weekly') return `${weekdayLabel(draft.weekdays)} ${time}`
  return `每天 ${time}`
}

function recipientLine(draft: ScheduledJobInput): string {
  const group = (draft.chatUsername ?? '').includes('@chatroom')
  if (!draft.chatUsername) return '还没选对象'
  if (!group) return draft.targetName || draft.chatName || '该好友'
  if (!draft.targetName) return `${draft.chatName || '该群'}，还没选成员`
  return `${draft.chatName || '群'}的${draft.targetName}`
}

function planLine(draft: ScheduledJobInput): string {
  if (draft.kind === 'task') return `${whenLine(draft)} · 触发已有任务`
  return `${whenLine(draft)} · 发给 ${recipientLine(draft)}`
}

function jobWhen(job: ScheduledJob): string {
  if (job.repeat === 'once') return job.onceDate || '只一次'
  if (job.repeat === 'weekly') return weekdayLabel(job.weekdays)
  return '每天'
}

function jobWho(job: ScheduledJob): string {
  if (job.kind === 'task') return '触发任务'
  if (job.chatUsername.includes('@chatroom')) {
    if (!job.targetName) return job.chatName || '未选成员'
    return `${job.chatName} · ${job.targetName}`
  }
  return job.targetName || job.chatName || '未选对象'
}

function jobStatus(job: ScheduledJob): string {
  const run = job.lastStatus === 'fail' ? (job.lastError || '上次失败') : job.lastStatus === 'ok' ? '上次成功' : '还没跑过'
  return job.enabled ? run : `已停用 · ${run}`
}

function isGroupSession(item: { username: string; type: string }): boolean {
  return item.type === 'group' || item.username.includes('@chatroom')
}

function Seg<T extends string>({ label, value, options, onChange }: {
  label: string
  value: T
  options: { value: T; label: string }[]
  onChange: (value: T) => void
}): React.JSX.Element {
  return (
    <div className={css.field}>
      <span className={css.label}>{label}</span>
      <div className={css.seg} role="group" aria-label={label}>
        {options.map((option) => (
          <button key={option.value} type="button" data-on={String(value === option.value)} aria-pressed={value === option.value} onClick={() => { onChange(option.value) }}>{option.label}</button>
        ))}
      </div>
    </div>
  )
}

function JobList({ items, loading, selectedId, onSelect }: {
  items: ScheduledJob[]
  loading: boolean
  selectedId: number | undefined
  onSelect: (job: ScheduledJob) => void
}): React.JSX.Element {
  return (
    <aside className={css.listPane}>
      <div className={css.listHd}>
        <span className={css.listTitle}>已安排</span>
        <span className={css.count}>{items.length}</span>
      </div>
      <div className={css.list}>
        {loading && items.length === 0 ? <LoadingState label="正在读取" /> : null}
        {!loading && items.length === 0 ? <div className={css.empty}>还没有定时执行。右边按三步填写：安排、发给谁、说什么。</div> : null}
        {items.map((job) => (
          <button key={job.id} type="button" className={css.row} data-on={String(job.enabled)} data-selected={String(selectedId === job.id)} onClick={() => { onSelect(job) }}>
            <span className={css.rowTime}>{job.timeHm}</span>
            <span className={css.rowMain}>
              <span className={css.name}>{job.name}</span>
              <span className={css.meta}>{jobWhen(job)} · {jobWho(job)}</span>
              <span className={css.status} data-fail={String(job.lastStatus === 'fail')}>{jobStatus(job)}</span>
            </span>
          </button>
        ))}
      </div>
    </aside>
  )
}

function BasicsFields({ draft, onChange }: {
  draft: ScheduledJobInput
  onChange: (patch: Partial<ScheduledJobInput>) => void
}): React.JSX.Element {
  return (
    <section className={css.block}>
      <h3 className={css.blockTitle}><span className={css.step}>1</span>安排</h3>
      <div className={css.pairTime}>
        <label className={css.field}>
          <span className={css.label}>名称</span>
          <input className={css.input} value={draft.name ?? ''} placeholder="例如 早间问候" onChange={(e) => { onChange({ name: e.target.value }) }} />
        </label>
        <label className={css.field}>
          <span className={css.label}>时间</span>
          <input className={css.input} type="time" value={draft.timeHm ?? '09:00'} onChange={(e) => { onChange({ timeHm: e.target.value }) }} />
        </label>
      </div>
      <div className={css.pair}>
        <Seg label="做什么" value={draft.kind ?? 'message'} options={KINDS} onChange={(kind) => { onChange({ kind }) }} />
        <Seg label="重复" value={draft.repeat ?? 'daily'} options={REPEATS} onChange={(repeat) => { onChange({ repeat }) }} />
      </div>
      {draft.repeat === 'once' && (
        <label className={css.field}>
          <span className={css.label}>日期</span>
          <input className={`${css.input} ${css.date}`} type="date" value={draft.onceDate ?? ''} onChange={(e) => { onChange({ onceDate: e.target.value }) }} />
        </label>
      )}
      {draft.repeat === 'weekly' && (
        <div className={css.field}>
          <span className={css.label}>星期</span>
          <div className={css.days}>
            {WEEK.map((label, index) => {
              const day = index + 1
              const on = (draft.weekdays ?? []).includes(day)
              return <button key={label} type="button" className={css.day} data-on={String(on)} aria-pressed={on} onClick={() => { onChange({ weekdays: toggleDay(draft.weekdays, day) }) }}>周{label}</button>
            })}
          </div>
        </div>
      )}
    </section>
  )
}

function RecipientPicker({ value, onChange }: {
  value: ScheduledJobInput
  onChange: (patch: Partial<ScheduledJobInput>) => void
}): React.JSX.Element {
  const group = (value.chatUsername ?? '').includes('@chatroom')
  const [query, setQuery] = useState('')
  const [memberQuery, setMemberQuery] = useState('')
  const [sessions, setSessions] = useState<SessionPick[]>([])
  const [members, setMembers] = useState<MemberPick[]>([])
  const [sessionBusy, setSessionBusy] = useState(false)
  const [memberBusy, setMemberBusy] = useState(false)

  useEffect(() => {
    let alive = true
    const timer = window.setTimeout(() => {
      setSessionBusy(true)
      void apiGetSessions({ keyword: query.trim(), limit: 12, fresh: true })
        .then((snap) => {
          if (!alive) return
          setSessions(snap.sessions.map((item) => ({ username: item.username, displayName: item.displayName || item.username, type: item.type })))
        })
        .catch(() => { if (alive) setSessions([]) })
        .finally(() => { if (alive) setSessionBusy(false) })
    }, query.trim() === '' ? 0 : 250)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [query])

  useEffect(() => { setMemberQuery('') }, [value.chatUsername])

  useEffect(() => {
    if (!group || !value.chatUsername) { setMembers([]); setMemberBusy(false); return }
    let alive = true
    setMemberBusy(true)
    void apiGetGroupInfo(value.chatUsername)
      .then((snap) => {
        if (!alive) return
        setMembers((snap.group?.members ?? []).filter((item) => item.username !== '' && item.isSelf !== true).map((item) => ({ username: item.username, name: item.name || item.username })))
      })
      .catch(() => { if (alive) setMembers([]) })
      .finally(() => { if (alive) setMemberBusy(false) })
    return () => { alive = false }
  }, [group, value.chatUsername])

  const shownSessions = useMemo(() => {
    const list = sessions.slice()
    const username = value.chatUsername ?? ''
    if (username !== '' && !list.some((item) => item.username === username)) {
      list.unshift({ username, displayName: value.chatName || username, type: group ? 'group' : 'friend' })
    }
    return list
  }, [sessions, value.chatUsername, value.chatName, group])

  const shownMembers = useMemo(() => {
    const q = memberQuery.trim().toLowerCase()
    return members.filter((item) => q === '' || item.name.toLowerCase().includes(q) || item.username.toLowerCase().includes(q)).slice(0, 40)
  }, [members, memberQuery])

  const pickSession = (item: SessionPick): void => {
    if (item.username === value.chatUsername) return
    const isGroup = isGroupSession(item)
    onChange({
      chatUsername: item.username,
      chatName: item.displayName,
      targetUsername: isGroup ? '' : item.username,
      targetName: isGroup ? '' : item.displayName,
    })
  }

  return (
    <div className={css.who}>
      <div className={css.whoCol}>
        <div className={css.whoHd}>
          <span>会话</span>
          <span className={css.whoMeta}>{value.chatName || '最近会话'}</span>
        </div>
        <input className={css.input} value={query} placeholder="搜好友或群" aria-label="搜索会话" autoComplete="off" onChange={(e) => { setQuery(e.target.value) }} />
        <div className={css.picks} role="listbox" aria-label="会话">
          {sessionBusy && shownSessions.length === 0 ? <div className={css.pickEmpty}>正在查找会话</div> : null}
          {!sessionBusy && shownSessions.length === 0 ? <div className={css.pickEmpty}>没有匹配的会话</div> : null}
          {shownSessions.map((item) => {
            const on = item.username === value.chatUsername
            return (
              <button key={item.username} type="button" className={css.pick} data-on={String(on)} aria-pressed={on} onClick={() => { pickSession(item) }}>
                <span className={css.pickName}>{item.displayName}</span>
                <span className={css.tag}>{on ? '已选' : isGroupSession(item) ? '群' : '好友'}</span>
              </button>
            )
          })}
        </div>
      </div>
      <div className={css.whoCol}>
        <div className={css.whoHd}>
          <span>{group ? '群成员' : '接收人'}</span>
          <span className={css.whoMeta}>{value.targetName || (group ? '还要选一位' : '随会话确定')}</span>
        </div>
        {!value.chatUsername && <div className={css.whoWait}>先在左边点一个会话。好友会直接定为接收人；群还要在这里再选一位成员。</div>}
        {value.chatUsername && !group && (
          <div className={css.chosen}>
            <div className={css.chosenKicker}>好友</div>
            <div className={css.chosenName}>{value.targetName || value.chatName}</div>
            <p className={css.hint}>到点写入与此人的会话。要换人，在左边重选。</p>
          </div>
        )}
        {group && (
          <>
            <input className={css.input} value={memberQuery} placeholder={memberBusy ? '正在读取群成员' : `在 ${String(members.length)} 位成员里筛选`} aria-label="筛选群成员" autoComplete="off" onChange={(e) => { setMemberQuery(e.target.value) }} />
            <div className={css.picks} role="listbox" aria-label="群成员">
              {shownMembers.length === 0 ? <div className={css.pickEmpty}>{memberBusy ? '正在读取群成员' : members.length === 0 ? '这个群里没有其他成员' : '没有匹配的成员'}</div> : null}
              {shownMembers.map((item) => {
                const on = item.username === value.targetUsername
                return (
                  <button key={item.username} type="button" className={css.pick} data-on={String(on)} aria-pressed={on} onClick={() => { onChange({ targetUsername: item.username, targetName: item.name }) }}>
                    <span className={css.pickName}>{item.name}</span>
                    <span className={css.tag}>{on ? '已选' : '成员'}</span>
                  </button>
                )
              })}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function ContentFields({ draft, onChange }: {
  draft: ScheduledJobInput
  onChange: (patch: Partial<ScheduledJobInput>) => void
}): React.JSX.Element {
  const source = draft.contentSource ?? 'custom'
  return (
    <section className={css.block}>
      <h3 className={css.blockTitle}><span className={css.step}>3</span>说什么</h3>
      <p className={css.blockDesc}>到点生成这一段文字，再写入消息列表，由下游发出。</p>
      <Seg label="内容来源" value={source} options={SOURCES} onChange={(contentSource) => { onChange({ contentSource }) }} />
      {source === 'api'
        ? <label className={css.field}><span className={css.label}>接口地址</span><input className={css.input} value={draft.apiUrl ?? ''} placeholder="https://，JSON 里取 text、message 或 content" onChange={(e) => { onChange({ apiUrl: e.target.value }) }} /></label>
        : source === 'todos'
          ? <p className={css.hint}>到点把未完成待办收成一条消息。</p>
          : <label className={css.field}><span className={css.label}>{source === 'llm' ? '生成要求' : '消息内容'}</span><textarea className={css.area} rows={4} value={draft.body ?? ''} onChange={(e) => { onChange({ body: e.target.value }) }} /></label>}
    </section>
  )
}

function DeliveryFields({ step, draft, onChange }: {
  step: string
  draft: ScheduledJobInput
  onChange: (patch: Partial<ScheduledJobInput>) => void
}): React.JSX.Element {
  const [targets, setTargets] = useState<AppsWebhookTarget[]>([])
  useEffect(() => {
    let alive = true
    void apiAppsWebhookTargets().then((result) => {
      if (!alive) return
      setTargets(Array.isArray(result.targets) ? result.targets : [])
    })
    return () => { alive = false }
  }, [])
  const instanceId = draft.appInstanceId ?? ''
  const selected = instanceId === '' ? undefined : targets.find((item) => item.id === instanceId)
  return (
    <section className={css.block}>
      <h3 className={css.blockTitle}><span className={css.step}>{step}</span>从哪发出</h3>
      <p className={css.blockDesc}>必须选一个发送地址或托管应用。保存后会在侧栏「发送规则」里出现同一条规则。</p>
      <label className={css.field}>
        <span className={css.label}>托管应用</span>
        <select
          className={css.input}
          value={instanceId}
          onChange={(e) => {
            const id = e.target.value
            if (id === '') {
              onChange({ appInstanceId: '', webhookUrl: '' })
              return
            }
            const hit = targets.find((item) => item.id === id)
            onChange({ appInstanceId: id, webhookUrl: hit?.maskedUrl ?? '' })
          }}
        >
          <option value="">不使用，改为手填地址</option>
          {instanceId !== '' && selected === undefined && (
            <option value={instanceId}>实例已删除，请另选或手填</option>
          )}
          {targets.map((item) => (
            <option key={item.id} value={item.id} disabled={!item.usable}>
              {'席位 ' + String(item.seat) + ' · ' + item.name + (item.maskedUrl === '' ? '（未启动）' : ' — ' + item.maskedUrl)}
            </option>
          ))}
        </select>
      </label>
      <label className={css.field}>
        <span className={css.label}>发送地址</span>
        <input
          className={css.input}
          value={selected?.maskedUrl ?? draft.webhookUrl ?? ''}
          placeholder="http://127.0.0.1:57315/webhook/…"
          readOnly={instanceId !== ''}
          onChange={(e) => { onChange({ webhookUrl: e.target.value, appInstanceId: '' }) }}
        />
      </label>
    </section>
  )
}

function placeOf(draft: ScheduledJobInput, tasks: readonly TaskInfo[]): { chatName: string, targetName: string } | undefined {
  if (draft.kind === 'task') {
    const task = tasks.find((item) => item.id === draft.taskId)
    if (task === undefined || task.chatName === '' || task.targetName === '') return undefined
    return { chatName: task.chatName, targetName: task.targetName }
  }
  if ((draft.chatName ?? '') === '' || (draft.targetName ?? '') === '') return undefined
  return { chatName: draft.chatName ?? '', targetName: draft.targetName ?? '' }
}

async function syncScheduleRule(
  draft: ScheduledJobInput,
  tasks: readonly TaskInfo[],
): Promise<{ ok: boolean, error?: string }> {
  const place = placeOf(draft, tasks)
  if (place === undefined) return { ok: false, error: '请先选好发给谁，才能写入规则' }
  const listed = await apiListMessageListRules()
  const existing = listed.items.find((rule) => rule.chatName === place.chatName && rule.targetName === place.targetName)
  const note = '定时执行「' + (draft.name ?? '').trim() + '」'
  const shared = {
    ...(existing === undefined ? {} : { id: existing.id }),
    chatName: place.chatName,
    targetName: place.targetName,
    greetingText: '你好',
    note,
    enabled: true,
  }
  const saved = (draft.appInstanceId ?? '') !== ''
    ? await apiAppsSaveRule(draft.appInstanceId ?? '', shared)
    : await apiSaveMessageListRule({ ...shared, webhookUrl: draft.webhookUrl ?? '', appInstanceId: '' })
  if (!saved.ok) return { ok: false, error: saved.error ?? '规则没有写入消息列表' }
  notifyMessageListUpdated()
  return { ok: true }
}

function TaskPick({ taskId, tasks, onChange }: {
  taskId: number
  tasks: ReadyTask[]
  onChange: (taskId: number) => void
}): React.JSX.Element {
  return (
    <section className={css.block}>
      <h3 className={css.blockTitle}><span className={css.step}>2</span>触发哪条任务</h3>
      <p className={css.blockDesc}>到点按这条已完善的任务执行，不另写消息。</p>
      <label className={css.field}>
        <span className={css.label}>任务</span>
        <select className={css.input} value={String(taskId)} onChange={(e) => { onChange(Number(e.target.value)) }}>
          <option value="0">{tasks.length === 0 ? '还没有已完善的任务' : '选择一条已完善的任务'}</option>
          {tasks.map((task) => <option key={task.id} value={task.id}>{task.name}</option>)}
        </select>
      </label>
    </section>
  )
}

export function SchedulePanel(): React.JSX.Element {
  const load = useCallback(() => apiListScheduledJobs(), [])
  const { data, reload, reloadSilent, loading } = useFreshData('schedule-jobs', load, { shouldCache: (d) => !d.readError })
  const tasks = useFreshData('schedule-taskinfos', useCallback(() => apiListTaskInfos(), []), { shouldCache: (d) => !d.readError })
  const [draft, setDraft] = useState<ScheduledJobInput>(EMPTY)
  const [error, setError] = useState('')
  // 成功提示走统一原语（`transient-notice.wiring.spec.ts` 要求在册）：自动消失、
  // 卸载时不写 state、连出两条不互相截断 —— 自己写 setTimeout 这三件事都要重做一遍。
  const { notice, flash, clear: clearNotice } = useTransientNotice(4000)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const refresh = (): void => { void reloadSilent() }
    window.addEventListener(MESSAGE_LIST_UPDATED_EVENT, refresh)
    let timer: ReturnType<typeof setInterval> | null = null
    const start = (): void => {
      if (timer !== null) clearInterval(timer)
      if (document.visibilityState === 'hidden') { timer = null; return }
      timer = setInterval(refresh, 10_000)
    }
    start()
    const onVis = (): void => { refresh(); start() }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener(MESSAGE_LIST_UPDATED_EVENT, refresh)
      document.removeEventListener('visibilitychange', onVis)
      if (timer !== null) clearInterval(timer)
    }
  }, [reloadSilent])
  const items = data?.items ?? []
  const taskItems = tasks.data?.items ?? []
  const readyTasks = taskItems.filter((task) => task.status === 'ready')
  const patchDraft = (patch: Partial<ScheduledJobInput>): void => { setDraft((prev) => ({ ...prev, ...patch })) }

  const save = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const rule = await syncScheduleRule(draft, taskItems)
      if (!rule.ok) { clearNotice(); setError(rule.error ?? '规则没有写入消息列表'); return }
      const result = await apiSaveScheduledJob(draft)
      if (!result.ok) { clearNotice(); setError(result.error ?? '保存失败'); return }
    if (result.id) flash('已保存');
      setDraft(EMPTY)
      await reload()
    } catch (e) {
      clearNotice();
    setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={css.panel}>
      <PanelHeader title="定时执行" desc="到点写入发送记录。创建时必须选定发送地址或托管应用，并同步成一条发送规则。" />
      {data?.readError && <div className={kitCss.error} role="alert">{data.readError}</div>}
      <div className={css.board}>
        <JobList items={items} loading={loading} selectedId={draft.id} onSelect={(job) => { setDraft(fromJob(job)); clearNotice(); setError('') }} />
        <form className={css.editor} data-guide="schedule-editor" onSubmit={(e) => { e.preventDefault(); void save() }}>
          <div className={css.editorHd}>
            <span className={css.kicker}>{draft.id ? '编辑' : '新建'}</span>
            <span className={css.plan}>{planLine(draft)}</span>
          </div>
          <div className={css.editorFixed}>
            <BasicsFields draft={draft} onChange={patchDraft} />
          </div>
          <div className={css.editorBody}>
            {draft.kind === 'message' ? (
              <>
                <section className={css.block}>
                  <h3 className={css.blockTitle}><span className={css.step}>2</span>发给谁</h3>
                  <p className={css.blockDesc}>左边选会话，右边确认接收人。选群之后必须再点一位成员。</p>
                  <RecipientPicker key={String(draft.id ?? 'new')} value={draft} onChange={patchDraft} />
                </section>
                <ContentFields draft={draft} onChange={patchDraft} />
                <DeliveryFields step="4" draft={draft} onChange={patchDraft} />
              </>
            ) : (
              <>
                <TaskPick taskId={draft.taskId ?? 0} tasks={readyTasks} onChange={(taskId) => { patchDraft({ taskId }) }} />
                <DeliveryFields step="3" draft={draft} onChange={patchDraft} />
              </>
            )}
          </div>
          {error !== '' && <div className={`${kitCss.error} ${css.banner}`} role="alert">{error}</div>}
          {notice && <div className={css.notice}>{notice}</div>}
          <div className={css.editorFt}>
            <Button type="button" size="sm" data-guide="schedule-new" onClick={() => { setDraft(EMPTY); clearNotice(); setError('') }}>新建</Button>
            {draft.id ? <Button type="button" size="sm" {...desktopActionProps()} onClick={() => { void apiRunScheduledJobNow(draft.id ?? 0).then((r) => { if (r.ok) flash('已提交运行'); setError(r.ok ? '' : (r.error ?? '运行失败')); void reload() }) }}>立即运行</Button> : null}
            {draft.id ? (
              <Button
                type="button"
                size="sm"
                variant="danger"
                {...desktopActionProps()}
                onClick={() => {
                  const id = draft.id ?? 0
                  void apiDeleteScheduledJob(id).then((r) => {
                    // 成功与失败都要在界面上说出来：只清 error 的话「删掉了」和「没删掉」
                    // 看起来一模一样（`panel-feedback-matrix.spec.ts` 盯的就是这条）。
                    if (r.ok) flash('已删除这条定时执行')
                    setError(r.ok ? '' : (r.error ?? '删除失败'))
                    setDraft(EMPTY)
                    void reload()
                  })
                }}
              >
                删除
              </Button>
            ) : null}
            <Button type="submit" size="sm" variant="primary" data-guide="schedule-save" disabled={busy} {...desktopActionProps()}>{busy ? '保存中…' : '保存'}</Button>
          </div>
        </form>
      </div>
    </section>
  )
}
