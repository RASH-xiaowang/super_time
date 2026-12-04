/**
 * 群聊 AI 回复：按成员批量开启消息列表规则。
 *
 * 投递按「会话名 + 触发对象」找地址。群里触发对象是 @ 我的那位成员，
 * 所以每个人要有自己的一条启用规则。这里把「新建任务」的多选折成一批写入，
 * 已启用且已有地址的人不重复改。
 */

export interface MemberRuleRef {
  id: number
  chatName: string
  targetName: string
  webhookUrl: string
  greetingText: string
  note: string
  enabled: boolean
  appInstanceId: string
}

export interface MemberRulePerson {
  username: string
  name: string
}

export interface MemberRuleAddress {
  useInstance: boolean
  instanceId: string
  webhookUrl: string
  appInstanceId: string
}

export type MemberRuleAction =
  | { kind: 'ready', username: string, name: string, ruleId: number }
  | {
    kind: 'enable'
    username: string
    name: string
    ruleId?: number
    greetingText: string
    note: string
    address: MemberRuleAddress
  }
  | {
    kind: 'disable'
    name: string
    targetName: string
    ruleId: number
    webhookUrl: string
    greetingText: string
    note: string
    appInstanceId: string
    useInstance: boolean
  }

export type MemberRulePlan =
  | { ok: false, error: string }
  | { ok: true, actions: MemberRuleAction[] }

const NEW_RULE_NOTE = '随群聊 AI 回复批量开启'

/** 手填地址能直接写入规则；脱敏值和空串都不能当新地址。 */
export function usableMemberRuleWebhook(value: string): string {
  const text = value.trim()
  if (text === '' || text.includes('***')) return ''
  if (!/^https?:\/\//i.test(text)) return ''
  return text
}

function ruleNameOf(person: MemberRulePerson): string {
  const name = person.name.trim()
  return name !== '' ? name : person.username.trim()
}

function donorAddress(rules: readonly MemberRuleRef[], chatName: string): MemberRuleAddress | null {
  const mine = rules.filter((rule) => rule.chatName === chatName)
  const rank = (rule: MemberRuleRef): number => {
    const url = usableMemberRuleWebhook(rule.webhookUrl)
    const enabled = rule.enabled ? 0 : 2
    if (url !== '' && rule.targetName === chatName) return enabled
    if (url !== '' && rule.targetName === '') return enabled + 4
    if (url !== '') return enabled + 8
    if (rule.appInstanceId.trim() !== '') return enabled + 12
    return 99
  }
  const donor = [...mine].sort((a, b) => rank(a) - rank(b))[0]
  if (donor === undefined || rank(donor) === 99) return null
  const url = usableMemberRuleWebhook(donor.webhookUrl)
  if (url !== '') {
    return {
      useInstance: false,
      instanceId: '',
      webhookUrl: url,
      appInstanceId: donor.appInstanceId.trim(),
    }
  }
  return {
    useInstance: true,
    instanceId: donor.appInstanceId.trim(),
    webhookUrl: '',
    appInstanceId: donor.appInstanceId.trim(),
  }
}

function chosenAddress(
  rules: readonly MemberRuleRef[],
  chatName: string,
  webhookText: string,
  instanceId: string,
): MemberRuleAddress | null {
  const instance = instanceId.trim()
  if (instance !== '') {
    return { useInstance: true, instanceId: instance, webhookUrl: '', appInstanceId: instance }
  }
  const typed = usableMemberRuleWebhook(webhookText)
  if (typed !== '') {
    return { useInstance: false, instanceId: '', webhookUrl: typed, appInstanceId: '' }
  }
  return donorAddress(rules, chatName)
}

/**
 * 把已选成员收成要写的规则。
 *
 * 同名成员只留一条：规则匹配用的是显示名，不是微信号。
 * 已经启用且地址可用的人记为 ready，不再改写。
 */
export function planGroupMemberRuleEnables(input: {
  chatName: string
  people: readonly MemberRulePerson[]
  rules: readonly MemberRuleRef[]
  webhookText: string
  instanceId: string
}): MemberRulePlan {
  const chatName = input.chatName.trim()
  if (chatName === '') return { ok: false, error: '当前群没有可用的会话名，无法写入规则' }
  const seen = new Set<string>()
  const people: MemberRulePerson[] = []
  for (const person of input.people) {
    const name = ruleNameOf(person)
    const username = person.username.trim()
    if (name === '' || username === '' || seen.has(name)) continue
    seen.add(name)
    people.push({ username, name })
  }
  if (people.length === 0) return { ok: false, error: '请先选择要开启规则的群成员' }

  const address = chosenAddress(input.rules, chatName, input.webhookText, input.instanceId)
  const actions: MemberRuleAction[] = []
  let needsAddress = false
  for (const person of people) {
    const existing = input.rules.find((rule) =>
      rule.chatName === chatName && rule.targetName === person.name)
    if (existing !== undefined && existing.enabled && usableMemberRuleWebhook(existing.webhookUrl) !== '') {
      actions.push({ kind: 'ready', username: person.username, name: person.name, ruleId: existing.id })
      continue
    }
    if (existing !== undefined && usableMemberRuleWebhook(existing.webhookUrl) !== '') {
      actions.push({
        kind: 'enable',
        username: person.username,
        name: person.name,
        ruleId: existing.id,
        greetingText: existing.greetingText,
        note: existing.note,
        address: {
          useInstance: false,
          instanceId: '',
          webhookUrl: usableMemberRuleWebhook(existing.webhookUrl),
          appInstanceId: existing.appInstanceId.trim(),
        },
      })
      continue
    }
    needsAddress = true
    if (address === null) continue
    actions.push({
      kind: 'enable',
      username: person.username,
      name: person.name,
      ...(existing === undefined ? {} : { ruleId: existing.id }),
      greetingText: existing?.greetingText || '你好',
      note: existing?.note || NEW_RULE_NOTE,
      address,
    })
  }
  if (needsAddress && address === null) {
    return { ok: false, error: '请先在下方保存当前会话的默认 Webhook，或选择一个托管应用' }
  }
  return { ok: true, actions }
}

/**
 * 勾选的人开启回复，没勾选的人停掉。
 *
 * 本群的通配规则（对象为空或等于群名）也会停用，否则没勾选的人仍会命中它。
 * 还没有按成员写过规则时，调用方可以不传 `members`，行为与只开启选中的人相同。
 */
export function planGroupMemberReplyAllowlist(input: {
  chatName: string
  selected: readonly MemberRulePerson[]
  members: readonly MemberRulePerson[]
  rules: readonly MemberRuleRef[]
  webhookText: string
  instanceId: string
}): MemberRulePlan {
  const chatName = input.chatName.trim()
  const selectedNames = new Set(input.selected.map((person) => ruleNameOf(person)).filter((name) => name !== ''))
  const disables: MemberRuleAction[] = input.rules
    .filter((rule) => rule.chatName === chatName && rule.enabled)
    .filter((rule) => {
      const target = rule.targetName.trim()
      const catchAll = target === '' || target === chatName
      return catchAll || !selectedNames.has(target)
    })
    .map((rule) => ({
      kind: 'disable' as const,
      name: rule.targetName.trim() || chatName,
      targetName: rule.targetName,
      ruleId: rule.id,
      webhookUrl: rule.webhookUrl,
      greetingText: rule.greetingText,
      note: rule.note,
      appInstanceId: rule.appInstanceId.trim(),
      useInstance: rule.appInstanceId.trim() !== '' && usableMemberRuleWebhook(rule.webhookUrl) === '',
    }))
  if (input.selected.length === 0) return { ok: true, actions: disables }
  const enabled = planGroupMemberRuleEnables({
    chatName,
    people: input.selected,
    rules: input.rules,
    webhookText: input.webhookText,
    instanceId: input.instanceId,
  })
  if (!enabled.ok) return enabled
  return { ok: true, actions: [...enabled.actions, ...disables] }
}

export interface MemberRuleApplyResult {
  enabled: number
  already: number
  disabled: number
  failed: Array<{ name: string, error: string }>
}

/** 按计划写入。已就绪的不请求；失败按人留下，不中断后面的人。 */
export async function applyGroupMemberRulePlan(
  chatName: string,
  actions: readonly MemberRuleAction[],
  deps: {
    saveManual: (input: {
      id?: number
      chatName: string
      targetName: string
      webhookUrl: string
      greetingText: string
      note: string
      enabled: boolean
      appInstanceId: string
    }) => Promise<{ ok: boolean, error?: string }>
    saveInstance: (instanceId: string, rule: {
      id?: number
      chatName: string
      targetName: string
      greetingText: string
      note: string
      enabled: boolean
    }) => Promise<{ ok: boolean, error?: string }>
  },
): Promise<MemberRuleApplyResult> {
  const result: MemberRuleApplyResult = { enabled: 0, already: 0, disabled: 0, failed: [] }
  for (const action of actions) {
    if (action.kind === 'ready') {
      result.already += 1
      continue
    }
    if (action.kind === 'disable') {
      const saved = action.useInstance
        ? await deps.saveInstance(action.appInstanceId, {
          id: action.ruleId,
          chatName,
          targetName: action.targetName,
          greetingText: action.greetingText,
          note: action.note,
          enabled: false,
        })
        : await deps.saveManual({
          id: action.ruleId,
          chatName,
          targetName: action.targetName,
          webhookUrl: action.webhookUrl,
          greetingText: action.greetingText,
          note: action.note,
          enabled: false,
          appInstanceId: action.appInstanceId,
        })
      if (saved.ok) result.disabled += 1
      else result.failed.push({ name: action.name, error: saved.error?.trim() || '规则没有停用' })
      continue
    }
    const saved = action.address.useInstance
      ? await deps.saveInstance(action.address.instanceId, {
        ...(action.ruleId === undefined ? {} : { id: action.ruleId }),
        chatName,
        targetName: action.name,
        greetingText: action.greetingText,
        note: action.note,
        enabled: true,
      })
      : await deps.saveManual({
        ...(action.ruleId === undefined ? {} : { id: action.ruleId }),
        chatName,
        targetName: action.name,
        webhookUrl: action.address.webhookUrl,
        greetingText: action.greetingText,
        note: action.note,
        enabled: true,
        appInstanceId: action.address.appInstanceId,
      })
    if (saved.ok) result.enabled += 1
    else result.failed.push({ name: action.name, error: saved.error?.trim() || '规则没有写入' })
  }
  return result
}
