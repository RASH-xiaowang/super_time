/**
 * 单聊的「推荐回复」区块：按当前会话上下文（+ 当前选中的知识库）生成候选回复。
 *
 * 2026-09-25 起它**不再是独立面板**：外壳（边框 / 头部 / 关闭按钮）交给 `ChatRightPanel`，
 * 本文件只渲染区块内容 —— 右栏在「推荐回复」与「消息分析」之间二选一。
 * 为什么要抽外壳：两边各带一份 `.panel` 拼在一起，会得到双层边框 + 两个头部。
 *
 * 与会话级 AI 面板（`SessionAsk.tsx`）仍是姊妹件：同一处视觉语言（共用
 * `session-ask.module.css` 的外壳与建议卡样式）、同一个原则 —— **读取范围恒为当前会话**，
 * 不跨会话取别处的聊天。
 *
 * 与问答的区别：这里是**一次生成、一次呈现**（不做多轮、不流式），产出物是「可以照着发
 * 的句子」。复制仍然可用；发送走当前会话已经配置好的消息列表地址，不另填一套。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MessageListRecordResult, ReplyTrace } from '@deepseek-ai/dsh-wechat-data/types'
import { apiSuggestReplies } from '../api.ts'
import { apiInsertMessageListRecord } from '../api-message-list.ts'
import { copyTextToClipboard } from '../utils/misc.ts'
import { ErrorState, Select } from '../ui/kit.tsx'
import { useKbScope } from './kb-scope.ts'
import { withEnterprise } from './enterprise-identity.ts'
import { IdentityName } from './identity.tsx'
import css from './session-ask.module.css'

/** 发送结果里需要告诉用户的那一句。成功返回 null。 */
function sendProblem(result: MessageListRecordResult): string | null {
  const missing = result.record?.webhookUrl.trim() === ''
    || /未匹配到 Webhook/.test(result.error ?? '')
  if (!result.ok) {
    return missing
      ? '已写入消息列表，但当前会话还没有发送地址'
      : (result.error ?? '发送失败')
  }
  const record = result.record
  if (record === undefined) return null
  if (missing) return '已写入消息列表，但当前会话还没有发送地址'
  if (record.status === 'failed' || record.status === 'sent_unconfirmed') {
    return record.error.trim() || '发送失败'
  }
  return null
}

/** 按当前会话身份写入消息列表，地址由已有规则匹配。 */
function sendSuggestedReply(input: {
  text: string
  displayName?: string
  username: string
}): Promise<MessageListRecordResult> {
  const name = input.displayName?.trim() || input.username
  return apiInsertMessageListRecord({
    chatName: name,
    chatUsername: input.username,
    targetName: name,
    targetUsername: input.username,
    text: input.text,
    note: '推荐回复',
  })
}

/** 面板所需的最小会话信息（与 `WechatSession` 的前缀兼容）。 */
export interface ReplyTarget {
  username: string
  displayName?: string
  enterpriseName?: string
}

/** `ReplySuggestProps` 的字段说明见各成员注释。 */
export interface ReplySuggestProps {
  /** 目标会话（读取范围就是它）。 */
  target: ReplyTarget
  /**
   * 每次取完候选后上报过程留痕（供右栏「详情」视图展示）。
   *
   * 为什么由这里上报而不是让组合层再取一次：留痕只在**这次调用**里存在，
   * 再取一次就是又花一次模型钱。`undefined` 表示这次没有可用留痕（例如请求失败）。
   */
  onTrace?: (trace: ReplyTrace | undefined) => void
  /**
   * 当前分析对象（消息 `localId`）。
   *
   * 传了就按「这条消息及其之前」截上下文：输入更小（模型更快）、提示词更准
   * （不必让模型自己猜「最后一条」是哪条）。不传仍按会话最新一页推荐。
   */
  targetLocalId?: number | null
}

/**
 * Render the per-session「推荐回复」block (no outer panel shell of its own).
 * @param props - see `ReplySuggestProps`.
 * @returns block element tree.
 */
export function ReplySuggest(props: ReplySuggestProps): React.JSX.Element {
  const { target } = props
  const targetLocalId = props.targetLocalId ?? undefined
  const { kbId: scopeKbId, kbs, readError: kbListError, loading: kbListLoading } = useKbScope()
  /**
   * 知识库选择：默认**跟随应用当前选中的库**，用户在本面板里改过之后就以本地选择为准。
   *
   * 为什么要有这个下拉：推荐回复的依据是「这段对话 + 某个库」，而库的切换器在知识库面板那边 ——
   * 在聊天页里没法换库，用户就只能吃默认那个。`0` = 不用知识库（只按对话给候选）。
   */
  const [kbOverride, setKbOverride] = useState<number | null>(null)
  const kbId = kbOverride ?? scopeKbId
  // 挂载即发一次请求（见下面的 useEffect），所以首帧就是「在取」——初值给 false 的话
  // 首帧会落到「这个会话还没有可用的对话内容」那一支，那是一句假话（SSR 冒烟钉住这条）。
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [replies, setReplies] = useState<string[]>([])
  const [basis, setBasis] = useState<{ messages: number; kb: number; degraded?: string } | null>(null)
  const [toolInfo, setToolInfo] = useState<Pick<ReplyTrace, 'toolCalls' | 'toolSources' | 'toolDegraded'>>({})
  const [copied, setCopied] = useState<number | null>(null)
  const [copyFailed, setCopyFailed] = useState(false)
  const [sending, setSending] = useState<number | null>(null)
  const [sent, setSent] = useState<number | null>(null)
  const [sendError, setSendError] = useState<string | null>(null)

  const kbName = kbs.find(k => k.id === kbId)?.name ?? ''
  const kbOptions = [
    { value: '0', label: '不用知识库' },
    ...kbs.map(k => ({ value: String(k.id), label: k.name })),
  ]
  /**
   * 下拉触发器在「没有名字可显示」时该说什么。
   *
   * Radix Select 的选项挂在 Portal 里、收起时不挂载，所以触发器只能显示 `Select.Value`
   * 的 placeholder。共享组件给的默认值是「请选择…」，在这里是句含糊话：库列表还在路上、
   * 列表读失败、以及用户确实选了「不用知识库」是三种不同的状态，界面上却长得一样，
   * 而其中「读失败」用户是该做点什么的。分开说（并给出仍然可用的退路）。
   */
  const kbPlaceholder = kbId === 0
    ? '不用知识库'
    : kbListError !== null
      ? '知识库读取失败（可只用这段对话）'
      : kbListLoading ? '读取知识库…' : '请选择知识库'
  /**
   * 触发器实际显示什么，取决于 Radix 能不能拿到「选中项」的文字：选项挂在 Portal 里、
   * 收起时不挂载，所以选中值若不在已挂载的选项里，实测连 placeholder 都不显示，
   * 整个触发器就是一块空白（看不出是没库、在读、还是读失败了）。
   * 因此这里只在「列表里确实有这个库」时才把真值交上去，其余情况一律传空串走 placeholder。
   */
  const kbValue = kbs.some(k => k.id === kbId) ? String(kbId) : ''

  /** 请求世代：切会话/换库/「换一批」都会作废在途请求（过期响应不许写进当前面板）。 */
  const seqRef = useRef(0)

  /**
   * 回调存进 ref 而不是放进 `load` 的依赖。
   *
   * 组合层传下来的 `onTrace` 通常是内联箭头函数，每次渲染都是新引用；
   * 把它放进 deps 会让「取一批」在每次父组件重渲染时重新触发 —— 每次都是
   * 一次真实计费的模型调用。用 ref 保存最新值即可，取数时机只由会话与库决定。
   */
  const onTraceRef = useRef(props.onTrace)
  onTraceRef.current = props.onTrace

  /**
   * 取一批候选。
   *
   * `force` 来自「换一批」：跳过后端缓存、明确要新结果。其余场景（挂载、
   * 切会话、换库、切换分析对象）都允许命中缓存 —— 键里带着上下文指纹，
   * 对话没变化时秒开且不再花模型钱。
   */
  const load = useCallback((force = false): void => {
    const seq = ++seqRef.current
    setLoading(true)
    setError(null)
    setCopied(null)
    setCopyFailed(false)
    setSending(null)
    setSent(null)
    setSendError(null)
    setToolInfo({})
    void apiSuggestReplies({
      username: target.username,
      kbId,
      ...(targetLocalId === undefined ? {} : { targetLocalId }),
      ...(force ? { force: true } : {}),
    })
      .then((r) => {
        if (seq !== seqRef.current) return
        // 留痕随每次结果上报：详情视图要能解释「这批候选怎么来的」。
        onTraceRef.current?.(r.trace)
        setToolInfo({ toolCalls: r.trace?.toolCalls, toolSources: r.trace?.toolSources, toolDegraded: r.trace?.toolDegraded })
        if (!r.ok) {
          setReplies([])
          setBasis(null)
          setError(r.error ?? '生成失败')
          return
        }
        setReplies(r.replies ?? [])
        setBasis({
          messages: r.messageCount ?? 0,
          kb: r.kbSnippetCount ?? 0,
          ...(r.degraded ? { degraded: r.degraded } : {}),
        })
      })
      .catch((e: unknown) => { if (seq === seqRef.current) setError((e as Error).message) })
      .finally(() => { if (seq === seqRef.current) setLoading(false) })
  }, [target.username, kbId, targetLocalId])

  useEffect(() => { load() }, [load])
  /**
   * 复制某条候选 —— 等真实结果再改口径。
   *
   * 原先这里是 `void navigator.clipboard.writeText(text)` 后立刻 `setCopied(index)`：
   * `writeText` 是 Promise，被拒时（窗口失焦、权限被挡）界面上仍然显示「已复制」，
   * 而那条 reject 没人接 —— 渲染进程里就多一条未处理的 promise rejection。
   * 共享助手 `copyTextToClipboard` 已经把两条路径（异步 API 与 `execCommand` 兜底）的
   * 失败都收敛成 `false`，所以这里只需要按布尔值说真话。
   */
  const copy = (text: string, index: number): void => {    const seq = seqRef.current
    setCopyFailed(false)
    void copyTextToClipboard(text).then((ok) => {
      // 期间换过会话或库：这一批候选已经不是当前这批，别把标记打到新的行上
      if (seq !== seqRef.current) return
      if (ok) setCopied(index)
      else setCopyFailed(true)
    })
  }

  const send = (text: string, index: number): void => {
    const seq = seqRef.current
    setSendError(null)
    setSending(index)
    void sendSuggestedReply({
      text,
      displayName: target.displayName,
      username: target.username,
    }).then((result) => {
      if (seq !== seqRef.current) return
      const problem = sendProblem(result)
      if (problem !== null) setSendError(problem)
      else setSent(index)
    }).catch((e: unknown) => {
      if (seq === seqRef.current) setSendError((e as Error).message)
    }).finally(() => {
      if (seq === seqRef.current) setSending(null)
    })
  }

  return (
    <>
      {/* 依据（只读）：说清这次到底看了什么 —— 别笼统写「已参考」 */}
      <div className={css.scopeRow}>
        <span className={css.scopeLabel}>依据</span>
        <IdentityName
          className={css.scopeName}
          name={target.displayName || target.username}
          username={target.username}
          size={20}
          title={target.username}
        >
          {withEnterprise(target.displayName || target.username, target.enterpriseName)}{basis ? ` · ${String(basis.messages)} 条对话` : ''}
          {basis && basis.kb > 0 ? ` · 知识库「${kbName}」${String(basis.kb)} 段` : ''}
        </IdentityName>
        {/* 「换一批」放在这一行尾部：它是内容级动作（重取候选），而头部已归组合层
            `ChatRightPanel`（那里只留面板级的「关闭」），两类动作不该混在一处。 */}
        <button type="button" className={css.iconBtn} title="换一批" aria-label="换一批"
          disabled={loading} onClick={() => { load(true) }}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 12a9 9 0 1 1-3-6.7" /><path d="M21 4v5h-5" />
          </svg>
        </button>
      </div>

      {/* 知识库选择（本面板内生效，不动应用全局作用域） */}
      <div className={css.scopeRow}>
        <span className={css.scopeLabel}>知识库</span>
        <Select
          value={kbValue}
          onChange={(v) => { setKbOverride(Number(v)) }}
          options={kbOptions}
          placeholder={kbPlaceholder}
          ariaLabel="选择知识库（本面板内生效）"
        />
      </div>

      <div className={css.body}>
        {loading && <div className={css.introSub}>正在按这段对话生成候选…</div>}
        {!loading && error !== null && (
          // R4：改用 kit 的 ErrorState。原先手写 `css.error` 指向 `session-ask.module.css`，
          // 而 R4 收编时删掉了那份 `.error` 定义 ⇒ 这里会变成悬空类名（样式静默失效）。
          // `u14-empty-state.wiring.spec.ts` 的悬空类名守卫当场抓到，才有了这次修正。
          <ErrorState
            message={error}
            detail="模型不可用或密钥未配置时，去「数据配置 → AI 大模型」检查"
          />
        )}
        {!loading && error === null && replies.length > 0 && (
          <>
            <div className={css.sugList}>
              {replies.map((r, i) => (
                <div key={`${String(i)}:${r.slice(0, 12)}`} className={css.sugCard}>
                  <span className={css.sugText}>{r}</span>
                  <span className={css.sugActions}>
                    <button type="button" className={css.iconBtn} title="复制这条回复"
                      aria-label={`复制第 ${String(i + 1)} 条回复`} onClick={() => { copy(r, i) }}>
                      {copied === i ? '已复制' : '复制'}
                    </button>
                    <button type="button" className={css.iconBtn} title="用当前会话已配置的地址发送"
                      aria-label={`发送第 ${String(i + 1)} 条回复`}
                      disabled={sending !== null}
                      onClick={() => { send(r, i) }}>
                      {sending === i ? '发送中…' : sent === i ? '已发送' : '发送'}
                    </button>
                  </span>
                </div>
              ))}
            </div>
            {copyFailed && (
              <ErrorState message="复制失败：剪贴板没有被写入，请手动选中文字后复制" />
            )}
            {(toolInfo.toolCalls?.length ?? 0) > 0 && <div className={css.introSub} aria-label="回复工具状态">
              {toolInfo.toolCalls?.map((t, i) => <div key={i}>{t.name} · {t.ok ? '成功' : t.code ?? '不可用'}</div>)}
            </div>}
            {toolInfo.toolDegraded && <div className={css.introSub}>工具不可用：{toolInfo.toolDegraded}</div>}
            {toolInfo.toolSources?.slice(0, 3).map((s, i) => <div key={i} className={css.introSub} aria-label="回复公开来源">
              {s.title} · {s.date ?? ''} {s.timezone ?? ''} · {s.url} · {s.fetchedAt}
            </div>)}
            {sendError !== null && <ErrorState message={sendError} />}
            <div className={css.introSub}>
              {basis?.degraded ? `${basis.degraded}。` : ''}
              发送使用当前会话已经配置的地址。没有地址时会留在消息列表，复制后仍可到微信里粘贴。
            </div>
          </>
        )}
        {!loading && error === null && replies.length === 0 && (
          <div className={css.introSub}>这个会话还没有可用的对话内容。</div>
        )}
      </div>
    </>
  )
}
