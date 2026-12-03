/**
 * Chats 面板的「新消息轮询 + 就地改对账」（#19 第一刀，自 `chats-thread.tsx#useChatsThread` 拆出）。
 *
 * 为什么先切这一族：它是本面板**唯一会自己动**的东西 —— 定时器、可见性切换、宿主推送、
 * SWR 后台刷新四条入口都往同一份 `messages` 上写。四入口共用两个在途标志
 * （`inFlightRef` 管轮询、`reconcileRef` 管对账）和一套归属令牌（`sessionAlive`），
 * 写错的后果全是「看不见」那一类：上一个会话的消息画进当前会话、缓存被污染后重开还是错的、
 * 撤回的行永远留旧值。切出来之后这一族可以脱离整个 50 字段输入袋单独测。
 *
 * 钩子调用顺序**保持与拆前一致**：`useCallback(pollNew)` → `useRef(reconcileRef)` →
 * `useCallback(reconcileRecent)` → `useEffect(定时器)` → `useEffect(订阅)`，
 * 而本钩子在 `useChatsThread` 里正坐在原来那五个钩子的位置上（会话切换复位那个 effect 之前）。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { SNAPSHOT_REFRESHED_EVENT, apiGetDataRevision, apiGetMessages, apiGetNewMessages } from '../api.ts'
import { POLL_HIDDEN_MS, POLL_VISIBLE_MS } from './chats-support.tsx'
import { useKeepAliveActive } from './keep-alive.tsx'
import type { DataRevision, WechatMessage, WechatSession } from '@deepseek-ai/dsh-wechat-data/types'
import { canCacheChatId, canonicalChatId } from '../utils/chat-identity.ts'
import { CHAT_RENDER_CACHE_MAX_MESSAGES, writeChatRenderCache } from './chat-render-cache.ts'
import { compareMessageOrder, insertInMessageOrder, mergeLatestWindow, messageIdentity } from './message-identity.ts'
import type { ChatWindowMode } from './session-list.ts'

export { CHAT_RENDER_CACHE_MAX_MESSAGES }

/** 对账限频：`getMessages(50)` 冷跑要扫统计（实测百毫秒级），新消息显示不靠它。 */
const RECONCILE_MIN_GAP_MS = 2_000

/** 距底多少像素以内算「正在看最新消息」；超过就只出提示、不抢滚动。 */
export const NEAR_BOTTOM_PX = 80

/**
 * 滚动容器是否已接近底部 —— 决定新消息到达时「跟随滚到底」还是「只提示」。
 * 容器还没挂载时按「在底部」处理（首次打开应当看到最新消息）。
 * @param box - 消息区滚动容器。
 * @returns true 表示用户当前就在最新消息附近。
 */
export function isNearBottom(box: HTMLDivElement | null | undefined): boolean {
  if (!box) return true
  return box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM_PX
}

/**
 * 把消息区钉到底部。
 *
 * 为什么不是一次 `scrollTop = scrollHeight`：虚拟列表的行高是**逐帧回填**的，图片、长文本、
 * 群公告横幅都会在首帧之后继续把内容撑高（真机实测：打开群聊后最后一条消息被窗口裁掉一截）。
 * 多跑几帧、每帧重新取 scrollHeight，直到布局稳定。
 * @param box - 消息区滚动容器。
 * @param frames - 最多再跑几帧（默认 6，约 100ms）。
 */
export function pinScrollToBottom(box: HTMLDivElement | null | undefined, frames = 6): void {
  if (!box) return
  const generation = Symbol()
  scrollPinGenerations.set(box, generation)
  let left = frames
  const step = (): void => {
    // 后一次 pin 会让前一条 rAF 链失效，避免「贴底」在图片/测高回调里叠出几十条链。
    if (scrollPinGenerations.get(box) !== generation) return
    box.scrollTop = box.scrollHeight
    if (left-- > 0) requestAnimationFrame(step)
    else scrollPinGenerations.delete(box)
  }
  requestAnimationFrame(step)
}

const scrollPinGenerations = new WeakMap<HTMLDivElement, symbol>()

export interface ChatsPollingInputs {
  curSession: WechatSession | null
  /** 轮询闸门：一次只允许一个在途增量请求（四个入口都可能踩到它）。 */
  inFlightRef: React.MutableRefObject<boolean>
  /** 消息区滚动容器：新消息到达时判断用户是否在看最新消息（浮标/自动跟随共用）。 */
  msgScrollRef: React.MutableRefObject<HTMLDivElement | null>
  /** 已加载消息条数：变化时若用户贴底就把视口钉回最新（虚拟列表逐帧测高）。 */
  messagesLen: number
  messages?: readonly WechatMessage[]
  windowMode?: ChatWindowMode
  previewAhead?: boolean
  /** 虚拟消息列表节点：高度变化比滚动容器更直接，避免观察整棵子节点树。 */
  msgListRef?: React.MutableRefObject<HTMLDivElement | null>
  sessionAlive: (epoch: number, talker: string) => boolean
  sessionEpochRef: React.MutableRefObject<number>
  setMessages: React.Dispatch<React.SetStateAction<readonly WechatMessage[]>>
  setPollStatus: React.Dispatch<React.SetStateAction<string>>
  setWatermarkFrom: (list: readonly WechatMessage[]) => void
  watermarkRef: React.MutableRefObject<number>
  /** 与 `watermarkRef` 成对的 local_id；sort_seq 重复时靠它继续向后读。 */
  watermarkLocalIdRef: React.MutableRefObject<number>
}

/**
 * 从宿主事件里读结构化修订。
 *
 * 旧宿主/远程重连的合成事件可能没有 detail（或仍是数组），这时返回 null，
 * 调用方退回一次轻量 `getDataRevision` RPC，保持兼容。
 */
function revisionDetailOf(event: Event): DataRevision | null {
  const detail = (event as CustomEvent<unknown>).detail
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return null
  const record = detail as Record<string, unknown>
  const revision = record['revision']
  if (!Number.isSafeInteger(revision) || (revision as number) < 0) return null
  const shards = Array.isArray(record['shards'])
    ? record['shards'].filter((item): item is string => typeof item === 'string')
    : []
  return {
    revision: revision as number,
    updatedAt: typeof record['updatedAt'] === 'number' ? record['updatedAt'] : 0,
    shards,
    messageChanged: record['messageChanged'] === true,
  }
}

interface LiveDelta {
  count: number
  complete: boolean
  ok: boolean
}

const NO_DELTA: LiveDelta = { count: 0, complete: true, ok: true }
const RETRY_DELTA: LiveDelta = { count: 0, complete: false, ok: false }

/**
 * 起定时器、接宿主推送，并把两个取数函数交回去。
 * @returns pollNew（增量轮询一次）、reconcileRecent（最近 50 条就地改对账），
 *   以及「翻历史时收到的新消息」浮标数据（newMsgCount / jumpToLatest）。
 */
export function useChatsPolling(inputs: ChatsPollingInputs): { pollNew: () => Promise<number>; reconcileRecent: () => Promise<void>; newMsgCount: number; jumpToLatest: () => void } {
  const { curSession, inFlightRef, messagesLen, msgListRef, msgScrollRef, sessionAlive, sessionEpochRef, setMessages, setPollStatus, setWatermarkFrom, watermarkRef, watermarkLocalIdRef } = inputs
  const talker = curSession?.username ?? ''
  const windowMode = inputs.windowMode ?? 'latest'
  const currentMessages = useRef(inputs.messages)
  currentMessages.current = inputs.messages
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  /** 用户正在翻历史时收到、还没看的新消息条数（0 = 不显示浮标）。 */
  const [newMsgCount, setNewMsgCount] = useState(0)
  /** 是否贴着底部（用户滚进历史即 false）：布局继续长高时只有贴底才继续钉。 */
  const stickRef = useRef(true)
  /**
   * 上一次真正写进状态栏的文案。
   *
   * 为什么要有它：定时器是 1s 一拍，而绝大多数拍子 `fresh.length === 0` —— 文案里的
   * 时间戳却每拍都不同。只要「先写状态栏再判空」，聊天面板就会**每秒 commit 一次**，
   * 而全仓客户端一个 `React.memo` 都没有：`renderMsgItem` 是普通函数，消息行在 map 里
   * 现造，于是常驻的几十行子树每秒跟着重建一遍（纯白烧）。文案没变就不写，
   * 0 条新消息的那一拍就彻底不碰 React 状态。
   */
  const lastPollStatusRef = useRef('')

  // 换会话 = 从最新消息重新开始；上一个会话的浮标不能带过来。
  useEffect(() => {
    stickRef.current = true
    // 状态栏由外层在切会话时清空，去重用的 ref 必须跟着归零 —— 否则「新会话第一拍
    // 恰好与上一会话最后一条文案一字不差」时会被判成重复，状态栏一直空着。
    lastPollStatusRef.current = ''
    setNewMsgCount(0)
  }, [curSession?.username])

  // 用户滚动：贴底恢复跟随并清掉浮标；滚进历史后不再抢滚动。
  useEffect(() => {
    const box = msgScrollRef.current
    if (!box) return
    const onScroll = (): void => {
      stickRef.current = isNearBottom(box)
      if (stickRef.current) setNewMsgCount(0)
    }
    box.addEventListener('scroll', onScroll, { passive: true })
    return () => { box.removeEventListener('scroll', onScroll) }
  }, [curSession?.username, msgScrollRef])

  // 消息条数变化时，只有用户确实贴底才把视口钉回最新。
  useLayoutEffect(() => {
    if (!stickRef.current) return
    pinScrollToBottom(msgScrollRef.current, 3)
  }, [messagesLen, msgScrollRef])

  // 布局继续长高（虚拟列表逐帧测高 / 图片异步载入）时继续贴底。
  // 这是「打开会话后最后一条被窗口裁掉」的真正根因：单次 scrollTop 只跑 ~100ms，
  // 而图片可能在 1s 后才把行撑高；ResizeObserver 监听虚拟容器高度变化，贴底才跟随。
  useEffect(() => {
    const box = msgScrollRef.current
    if (!box || typeof ResizeObserver === 'undefined') return
    let frame: number | null = null
    const schedulePin = (): void => {
      if (!stickRef.current || frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        if (stickRef.current) pinScrollToBottom(box, 1)
      })
    }
    const ro = new ResizeObserver(schedulePin)
    ro.observe(box)
    const list = msgListRef?.current
    if (list && list !== box) ro.observe(list)
    return () => {
      ro.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [curSession?.username, messagesLen, msgListRef, msgScrollRef])

  /** 点「N 条新消息」浮标：跳回最新并清空提示。 */
  const jumpToLatest = useCallback((): void => {
    stickRef.current = true
    setNewMsgCount(0)
    pinScrollToBottom(msgScrollRef.current, 8)
  }, [msgScrollRef])

  // Count only genuine arrivals, including the first message found by reconciliation.
  // A delta and its following head read can complete before React has rendered either.
  const notifiedRef = useRef<{ epoch: number; message: WechatMessage } | null>(null)
  const announce = useCallback((rows: readonly WechatMessage[], epoch: number, catchup: boolean): number => {
    const visible = currentMessages.current
    const seen = new Set(visible?.map(messageIdentity))
    const last = notifiedRef.current
    const floor = last?.epoch === epoch ? last.message : catchup ? visible?.at(-1) : undefined
    const fresh = rows.filter(row => !seen.has(messageIdentity(row)) && (!floor || compareMessageOrder(row, floor) > 0))
    if (fresh.length === 0) return 0
    if (visible !== undefined) notifiedRef.current = { epoch, message: fresh[fresh.length - 1]! }
    const box = msgScrollRef.current
    if (windowMode === 'located' || (box && !isNearBottom(box))) {
      stickRef.current = false
      setNewMsgCount(previous => previous + fresh.length)
    } else {
      stickRef.current = true
      pinScrollToBottom(box)
    }
    return fresh.length
  }, [msgScrollRef, windowMode])

  /** Drain bounded delta pages before reconciling so the head cannot skip a gap. */
  const pollDelta = useCallback(async (): Promise<LiveDelta> => {
    if (!talker || windowMode === 'opening') return NO_DELTA
    if (inFlightRef.current) return RETRY_DELTA
    const epoch = sessionEpochRef.current
    const after = watermarkRef.current
    if (!after) return NO_DELTA
    const alive = (): boolean => mounted.current && sessionAlive(epoch, talker)
    inFlightRef.current = true
    try {
      let cursorAfter = after
      let cursorLocalId = watermarkLocalIdRef.current > 0 ? watermarkLocalIdRef.current : undefined
      const fresh: WechatMessage[] = []
      let complete = false
      for (let page = 0; page < 20; page += 1) {
        const env = await apiGetNewMessages({
          talker, after: cursorAfter,
          ...(cursorLocalId === undefined ? {} : { afterLocalId: cursorLocalId }), limit: 200,
        })
        if (!alive()) return NO_DELTA
        if (canonicalChatId(talker, env.canonicalUsername) !== talker) return RETRY_DELTA
        fresh.push(...env.messages)
        if (env.hasMore !== true) { complete = true; break }
        const nextAfter = env.cursor
        const nextLocalId = env.cursorLocalId
        if (nextAfter === undefined || nextLocalId === undefined || nextAfter < cursorAfter
          || (nextAfter === cursorAfter && nextLocalId <= (cursorLocalId ?? 0))) break
        cursorAfter = nextAfter
        cursorLocalId = nextLocalId
      }
      if (!alive() || fresh.length === 0) return { count: 0, complete, ok: complete }
      const count = announce(fresh, epoch, false)
      if (count > 0) {
        const nextStatus = `✓ ${new Date().toLocaleTimeString()} · ${count} 条新消息`
        if (lastPollStatusRef.current !== nextStatus) {
          lastPollStatusRef.current = nextStatus
          setPollStatus(nextStatus)
        }
      }
      setMessages((prev) => {
        if (!alive()) return prev
        const seen = new Set(prev.map(messageIdentity))
        const add = fresh.filter(message => {
          const key = messageIdentity(message)
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        if (add.length === 0) return prev
        // Keep the composite cursor and the rendered window in step, even on old hosts.
        for (const message of add) {
          const seq = message.sortSeq ?? 0
          if (seq > watermarkRef.current) {
            watermarkRef.current = seq
            watermarkLocalIdRef.current = message.localId
          } else if (seq === watermarkRef.current) {
            watermarkLocalIdRef.current = Math.max(watermarkLocalIdRef.current, message.localId)
          }
        }
        setWatermarkFrom(add)
        const merged = insertInMessageOrder(prev, add)
        if (canCacheChatId(talker)) writeChatRenderCache(talker, merged)
        return merged
      })
      return { count, complete, ok: true }
    } catch (error) {
      if (alive()) {
        const nextStatus = '✗ ' + ((error as Error).message || '轮询失败').slice(0, 60)
        if (lastPollStatusRef.current !== nextStatus) setPollStatus(nextStatus)
        lastPollStatusRef.current = nextStatus
      }
      return RETRY_DELTA
    } finally {
      // A's late response must not clear B's in-flight gate after a switch.
      if (sessionAlive(epoch, talker)) inFlightRef.current = false
    }
  }, [talker, windowMode, announce, inFlightRef, sessionAlive, sessionEpochRef, setMessages, setPollStatus, setWatermarkFrom, watermarkRef, watermarkLocalIdRef])

  const reconcileRef = useRef<number | null>(null)
  const refreshHead = useCallback(async (): Promise<boolean> => {
    if (!talker || windowMode === 'opening') return true
    const epoch = sessionEpochRef.current
    if (reconcileRef.current === epoch) return false
    const alive = (): boolean => mounted.current && sessionAlive(epoch, talker)
    reconcileRef.current = epoch
    try {
      const env = await apiGetMessages({ talker, limit: 50, fresh: true })
      if (!alive()) return true
      if (canonicalChatId(talker, env.canonicalUsername) !== talker) return false
      if (env.messages.length === 0) return true
      announce(env.messages, epoch, true)
      setMessages(prev => {
        if (!alive()) return prev
        const merge = mergeLatestWindow(prev, env.messages)
        if (merge.next === prev) return prev
        if (merge.added.length > 0) setWatermarkFrom(merge.added)
        if (canCacheChatId(talker)) writeChatRenderCache(talker, merge.next)
        return merge.next
      })
      return true
    } catch {
      return false
    } finally {
      if (reconcileRef.current === epoch) reconcileRef.current = null
    }
  }, [talker, windowMode, announce, sessionAlive, sessionEpochRef, setMessages, setWatermarkFrom])

  useChatsLiveRefresh({
    talker, epoch: sessionEpochRef.current, sessionAlive, pollDelta, refreshHead, windowMode,
    previewAhead: inputs.previewAhead === true, catchUpOnReady: inputs.windowMode !== undefined,
  })

  return {
    jumpToLatest, newMsgCount,
    pollNew: async () => (await pollDelta()).count,
    reconcileRecent: async () => { await refreshHead() },
  }
}

interface ChatsLiveOptions {
  talker: string
  epoch: number
  sessionAlive: ChatsPollingInputs['sessionAlive']
  pollDelta: () => Promise<LiveDelta>
  refreshHead: () => Promise<boolean>
  windowMode: ChatWindowMode
  previewAhead: boolean
  catchUpOnReady: boolean
}

interface LiveWakeup { detail?: DataRevision; force?: boolean; head?: boolean }

/** Keep the newest push, but do not discard an earlier message tick behind a session-only tick. */
function queueLiveWakeup(previous: LiveWakeup | null, next: LiveWakeup): LiveWakeup {
  const detail = next.detail ?? previous?.detail
  return {
    ...(detail ? { detail } : {}),
    force: previous?.force || next.force || previous?.detail?.messageChanged === true,
    head: previous?.head || next.head || false,
  }
}

const LIVE_RETRY_LIMIT = 3

/** One serialized consumer per selected conversation; switches dispose the old queue. */
function useChatsLiveRefresh(options: ChatsLiveOptions): void {
  const { talker, epoch, windowMode, previewAhead, catchUpOnReady } = options
  const active = useKeepAliveActive()
  const latest = useRef({ ...options, active })
  latest.current = { ...options, active }
  const scheduleRef = useRef<((wake: LiveWakeup) => void) | null>(null)
  const wasActive = useRef(active)

  useEffect(() => {
    const resumed = active && !wasActive.current
    wasActive.current = active
    if (!active || !talker || windowMode === 'opening') return
    let disposed = false
    let busy = false
    let pending: LiveWakeup | null = null
    let previous: DataRevision | undefined
    let lastHeadAt = -Infinity
    let retry = 0
    let retryHead = false
    const alive = (): boolean => !disposed && latest.current.active && latest.current.sessionAlive(epoch, talker)

    const run = async (wake: LiveWakeup = {}): Promise<void> => {
      if (!alive()) return
      if (busy) { pending = queueLiveWakeup(pending, wake); return }
      busy = true
      try {
        const revision = wake.detail ?? (wake.head ? undefined : await apiGetDataRevision().catch(() => undefined))
        if (!alive()) return
        const changed = revision !== undefined && (revision.revision !== (previous?.revision ?? 0)
          || revision.updatedAt !== (previous?.updatedAt ?? 0))
        const gap = changed && previous !== undefined && revision !== undefined
          && (revision.revision !== previous.revision + 1)
        if (changed) previous = revision
        const needed = wake.force || wake.head || (changed && (revision?.messageChanged || gap))
        if (needed) { retry = LIVE_RETRY_LIMIT; retryHead = retryHead || wake.head === true }
        if (!needed && retry <= 0) return
        const delta = await latest.current.pollDelta()
        if (!alive()) return
        const at = Date.now()
        const shouldReadHead = delta.complete && (retryHead || delta.count === 0 || at - lastHeadAt >= RECONCILE_MIN_GAP_MS)
        if (shouldReadHead) lastHeadAt = at
        const headOk = !shouldReadHead || await latest.current.refreshHead()
        if (!alive()) return
        retryHead = !headOk
        // An unavailable shard may return an empty window, not an error. Retry a
        // bounded number of times if its session metadata is still ahead.
        if (delta.ok && delta.complete && headOk && (!latest.current.previewAhead || delta.count > 0)) retry = 0
        else if (delta.ok && !delta.complete && delta.count > 0) retry = LIVE_RETRY_LIMIT
        else retry = Math.max(0, retry - 1)
      } finally {
        busy = false
        if (pending && alive()) {
          const next = pending
          pending = null
          queueMicrotask(() => { void run(next) })
        }
      }
    }

    const schedule = (wake: LiveWakeup): void => { void run(wake) }
    scheduleRef.current = schedule
    let timer: ReturnType<typeof setInterval>
    const start = (): void => {
      clearInterval(timer)
      const ms = document.visibilityState === 'visible' ? POLL_VISIBLE_MS : POLL_HIDDEN_MS
      timer = setInterval(() => { void run() }, ms)
    }
    const onVis = (): void => { void run(); start() }
    const onUpdated = (event: Event): void => {
      const detail = revisionDetailOf(event)
      void run(detail ? { detail } : {})
    }
    const onSnapshot = (): void => { void run({ head: true }) }
    start()
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('dsh-wechat-data-updated', onUpdated)
    window.addEventListener(`${SNAPSHOT_REFRESHED_EVENT}:messages`, onSnapshot)
    if (resumed || catchUpOnReady) void run()
    return () => {
      disposed = true
      scheduleRef.current = null
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('dsh-wechat-data-updated', onUpdated)
      window.removeEventListener(`${SNAPSHOT_REFRESHED_EVENT}:messages`, onSnapshot)
    }
  }, [active, talker, epoch, windowMode, catchUpOnReady])

  useEffect(() => {
    if (previewAhead) scheduleRef.current?.({ head: true })
  }, [active, talker, epoch, previewAhead])
}
