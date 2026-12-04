/**
 * 群聊 AI 回复设置里的成员多选。
 *
 * 交互对齐「新建任务」：搜索、多选、已选不随搜索词丢失。
 * 点一次「开启规则」，为每个显示名写入或启用一条消息列表规则。
 */
import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import type { GroupMember } from '@deepseek-ai/dsh-wechat-data/types'
import { apiAppsSaveRule } from '../api-apps.ts'
import { apiListMessageListRules, apiSaveMessageListRule } from '../api-message-list.ts'
import { apiGetGroupInfo } from '../api-search.ts'
import { notifyMessageListUpdated } from '../message-list-events.ts'
import { Button } from '../ui/kit.tsx'
import { Avatar } from './chats-support.tsx'
import { withEnterprise } from './enterprise-identity.ts'
import { pickMembers } from './task-create.ts'
import {
  applyGroupMemberRulePlan,
  planGroupMemberReplyAllowlist,
  usableMemberRuleWebhook,
  type MemberRulePerson,
  type MemberRuleRef,
} from './chat-ai-reply-member-rules.ts'
import css from './chat-ai-reply-settings.module.css'

function peopleOf(members: readonly GroupMember[]): GroupMember[] {
  return members.filter((member) => member.isSelf !== true && member.username.trim() !== '')
}

export function GroupAiReplyMemberRules(props: {
  chatUsername: string
  chatName: string
  webhookText: string
  instanceId: string
  disabled: boolean
}): React.JSX.Element {
  const [members, setMembers] = useState<GroupMember[]>([])
  const [rules, setRules] = useState<MemberRuleRef[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<MemberRulePerson[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [messageError, setMessageError] = useState(false)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setLoadError('')
    setQuery('')
    setSelected([])
    setMessage('')
    void Promise.all([
      apiGetGroupInfo(props.chatUsername),
      apiListMessageListRules(),
    ]).then(([group, listed]) => {
      if (!alive) return
      setMembers(group.group?.members ?? [])
      setRules(listed.items.map((rule) => ({
        id: rule.id,
        chatName: rule.chatName,
        targetName: rule.targetName,
        webhookUrl: rule.webhookUrl,
        greetingText: rule.greetingText,
        note: rule.note,
        enabled: rule.enabled,
        appInstanceId: rule.appInstanceId,
      })))
    }).catch((error: unknown) => {
      if (!alive) return
      setMembers([])
      setRules([])
      setLoadError(error instanceof Error ? error.message : '群成员或规则读取失败')
    }).finally(() => {
      if (alive) setLoading(false)
    })
    return () => { alive = false }
  }, [props.chatUsername])

  const people = useMemo(() => peopleOf(members), [members])
  const deferredQuery = useDeferredValue(query)
  const picked = useMemo(() => pickMembers(people, deferredQuery), [people, deferredQuery])
  const selectedNames = new Set(selected.map((person) => person.name.trim() || person.username))
  const enabledNames = new Set(
    rules
      .filter((rule) => rule.chatName === props.chatName.trim()
        && rule.enabled
        && usableMemberRuleWebhook(rule.webhookUrl) !== '')
      .map((rule) => rule.targetName),
  )

  const toggle = (person: MemberRulePerson): void => {
    setSelected((current) => {
      const key = person.name.trim() || person.username
      return current.some((item) => (item.name.trim() || item.username) === key)
        ? current.filter((item) => (item.name.trim() || item.username) !== key)
        : [...current, person]
    })
    setMessage('')
  }

  const selectVisible = (): void => {
    setSelected((current) => {
      const next = [...current]
      const keys = new Set(next.map((item) => item.name.trim() || item.username))
      for (const member of picked.items) {
        const key = member.name.trim() || member.username
        if (keys.has(key)) continue
        keys.add(key)
        next.push({ username: member.username, name: member.name })
      }
      return next
    })
  }

  const enable = async (): Promise<void> => {
    const plan = planGroupMemberReplyAllowlist({
      chatName: props.chatName,
      selected,
      members: people.map((member) => ({ username: member.username, name: member.name })),
      rules,
      webhookText: props.webhookText,
      instanceId: props.instanceId,
    })
    if (!plan.ok) {
      setMessageError(true)
      setMessage(plan.error)
      return
    }
    setBusy(true)
    setMessage('')
    try {
      const applied = await applyGroupMemberRulePlan(props.chatName.trim(), plan.actions, {
        saveManual: async (input) => {
          try {
            return await apiSaveMessageListRule(input)
          } catch (error: unknown) {
            return { ok: false, error: error instanceof Error ? error.message : '规则没有写入' }
          }
        },
        saveInstance: async (instanceId, rule) => {
          try {
            return await apiAppsSaveRule(instanceId, rule)
          } catch (error: unknown) {
            return { ok: false, error: error instanceof Error ? error.message : '规则没有写入' }
          }
        },
      })
      if (applied.enabled > 0 || applied.disabled > 0) notifyMessageListUpdated()
      const failed = applied.failed.map((item) => item.name + '：' + item.error).join('；')
      setMessageError(applied.failed.length > 0)
      setMessage(
        '已开启 ' + String(applied.enabled) + ' 人'
        + (applied.already > 0 ? '，' + String(applied.already) + ' 人本来就已启用' : '')
        + (applied.disabled > 0 ? '，已停用 ' + String(applied.disabled) + ' 条' : '')
        + (failed === '' ? '' : '。失败：' + failed),
      )
      if (applied.enabled > 0 || applied.disabled > 0) {
        const listed = await apiListMessageListRules()
        setRules(listed.items.map((rule) => ({
          id: rule.id,
          chatName: rule.chatName,
          targetName: rule.targetName,
          webhookUrl: rule.webhookUrl,
          greetingText: rule.greetingText,
          note: rule.note,
          enabled: rule.enabled,
          appInstanceId: rule.appInstanceId,
        })))
      }
    } catch (error: unknown) {
      setMessageError(true)
      setMessage(error instanceof Error ? error.message : '批量开启规则失败')
    } finally {
      setBusy(false)
    }
  }

  const locked = props.disabled || busy || loading
  return (
    <section className={css.webhookSection} aria-label="批量开启发送规则">
      <span className={css.sectionTitle}>批量开启发送规则</span>
      <p className={css.hint}>
        勾选要自动回复的群成员。每人会启用一条「本群 + 该成员」的发送规则，不必再到发送规则里逐个填写。
      </p>
      {loading && <p className={css.hint}>正在读取群成员…</p>}
      {loadError !== '' && <p className={css.hint} role="alert">{loadError}</p>}
      {!loading && loadError === '' && (
        <>
          <input
            className={css.input}
            value={query}
            disabled={locked}
            placeholder="搜索昵称、微信号或企业名称"
            aria-label="搜索群成员"
            onChange={(event) => { setQuery(event.target.value) }}
          />
          {picked.items.length === 0 ? (
            <p className={css.hint}>
              {query.trim() === '' ? '这个群读不到其他成员' : '没有匹配的成员'}
            </p>
          ) : (
            <div className={css.memberList} role="listbox" aria-label="选择群成员" aria-multiselectable="true">
              {picked.items.map((member) => {
                const key = member.name.trim() || member.username
                const checked = selectedNames.has(key)
                return (
                  <button
                    key={member.username}
                    type="button"
                    role="option"
                    aria-selected={checked}
                    className={css.memberRow}
                    data-active={checked || undefined}
                    disabled={locked}
                    onClick={() => { toggle({ username: member.username, name: member.name }) }}
                  >
                    <span className={css.memberCheck} data-checked={checked || undefined} aria-hidden="true">
                      {checked ? '✓' : ''}
                    </span>
                    <Avatar name={member.name} username={member.username} avatarUrl={member.head} size={26} />
                    <span className={css.memberName}>{withEnterprise(member.name, member.enterpriseName)}</span>
                    {enabledNames.has(key) && <span className={css.memberTag}>已开启</span>}
                    <span className={css.memberUser}>{member.username}</span>
                  </button>
                )
              })}
            </div>
          )}
          {picked.needQuery && <p className={css.hint}>成员较多，输入昵称、微信号或企业名称再选</p>}
          {picked.hidden > 0 && <p className={css.hint}>还有 {picked.hidden} 人未显示，继续搜索可缩小范围</p>}
          <div className={css.memberActions}>
            <Button size="sm" variant="outline" disabled={locked || picked.items.length === 0} onClick={selectVisible}>
              全选当前
            </Button>
            <Button size="sm" variant="ghost" disabled={locked || selected.length === 0} onClick={() => { setSelected([]) }}>
              清空
            </Button>
            <Button size="sm" variant="primary" disabled={locked || selected.length === 0} onClick={() => { void enable() }}>
              {busy ? '开启中…' : '为所选 ' + String(selected.length) + ' 人开启规则'}
            </Button>
          </div>
        </>
      )}
      {message !== '' && (
        <p className={css.hint} role={messageError ? 'alert' : 'status'}>{message}</p>
      )}
    </section>
  )
}
