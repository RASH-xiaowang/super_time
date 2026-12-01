/**
 * `Overview.tsx` 的「总览面板本体（消费上述模块）」部分（M21 拆分）。
 *
 * 从原模块原样搬出，**行为逐字节不变**；原文件继续以 `export *` 转发
 * ⇒ 所有既有 import 一行都不用改。
 *
 * M22（2026-10-16）：四组卡片的 JSX 全部拆进 `overview-sections.tsx` 的具名区块组件，
 * 本文件只负责取数、状态与版式编排。
 *
 * Wave D3（2026-10-18）用户要求「和其他界面一致、用 Bootstrap 栅格」：
 * 删掉 NeonBackdrop 装饰层 + NeonHero 等距牌 + 自造 12 栅格，KPI 改 kit `StatCard`
 * （`row g-2` / `col-6 col-sm-3`），卡片区改 `row g-2` / `col-12 col-xl-*`。
 *
 * 微信化改版（2026-10-19）：页头「数据总览」+ 2 个动作（刷新 / 更多▾，导出收进菜单）；
 * KPI 8→4（会话/消息/好友/群聊），卡片 14→6（趋势/热度/关系/内容/存储/资金），
 * 其余分析进「更多分析」折叠区。取数/缓存/导出/归档/刷新/骨架屏逻辑一行未动。
 *
 * @module overview-panelx
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  apiExportAllSessions,
  apiGetLedger,
  apiGetOverview,
  apiGetOverviewInsights,
  apiGetStorageStats,
  apiGetAvatar,
} from '../api.ts'
import { useTransientNotice, useWechatDataUpdated } from './hooks.tsx'
import type { LedgerSnapshot, OverviewInsights, OverviewMomentsAuthor, OverviewSnapshot, StorageSnapshot } from '@deepseek-ai/dsh-wechat-data/types'
import { ErrorState, PanelHeader } from '../ui/kit.tsx'
import { desktopAction, desktopActionProps } from '../ui/desktop-only.tsx'
import kitCss from '../ui/kit.module.css'
import css from './overview.module.css'
import { fmtClockMs } from '../utils/format.ts'
import { exportElementImage } from './overview-export.ts'
import { ExportProgressStatus } from './ExportProgressStatus.tsx'
import { useExportTask, type ExportTask } from './export-task.ts'
import { useOverviewReportExport, type OverviewReportExport } from './use-overview-report-export.ts'
import { RegionBoard } from './RegionBoard.tsx'
import { CardCanvas } from './card-canvas.tsx'
import { CockpitSection } from './CockpitSection.tsx'
import { CACHE_BASE, CACHE_INSIGHTS, CACHE_LEDGER, CACHE_STOR, CACHE_TIME, SkeletonOverview, readCache, writeCache } from './overview-parts.tsx'
import {
  AssetsOverviewSection,
  ContentSection,
  HealthSection,
  HeatmapSection,
  InteractionSection,
  LedgerSection,
  MomentsAuthorsSection,
  RelationSection,
  TopChatsSection,
  RevokedSection,
  StorageCompositionSection,
  KpiSection,
  TrendSection,
  WordCloudSection,
  WorldMapSection,
} from './overview-sections.tsx'
import { useMenuDismiss } from './use-menu-dismiss.ts'
import { DATA_IDENTITY_CHANGED_EVENT } from '../cache.ts'
import { AiPendingSection, AiReplyOutcomeSection, AiReplyRuntimeSection, useOverviewOperations } from './overview-operations-cards.tsx'

/** 总览统计一次大约 1–2 秒。WAL 推送合并到 8 秒内补一次，避免 30 秒才看到新数字。 */
export const OVERVIEW_AUTO_REFRESH_MIN_MS = 8_000
/**
 * extras（资金 / 存储）那一拍的**兜底上限**，不再是「固定等待多久」。
 *
 * 2026-11-30（ST-6）：原先这里是 `setTimeout(…, OVERVIEW_EXTRAS_DELAY_MS)` —— 核心两查询
 * （`apiGetOverview` + `apiGetOverviewInsights`）回来之后**无条件**干等 400ms 才发
 * `apiGetLedger` / `apiGetStorageStats`。那 400ms 没有任何依据：它既不是「后端还在忙」
 * 的实测值，也不随机器快慢变化，只是把两张卡的空窗期一律拉长 400ms。
 *
 * 现在改成「首帧真的画完之后立刻发」（两次 `requestAnimationFrame`），正常路径根本走不到
 * 这个数字；它只在 rAF 被节流时兜底（窗口切到后台 / 最小化时浏览器会暂停 rAF，
 * 没有兜底的话 `load()` 会永久停在那个 await 上，资金卡再也不补数）。
 * 保留导出是因为既有 spec 与面板按名字引用它 —— 语义从「等多久」变成「最多等多久」。
 */
export const OVERVIEW_EXTRAS_DELAY_MS = 400

/**
 * 等「首帧真的画完」再执行 `run`：两次 `requestAnimationFrame` + 一条兜底定时器。
 *
 * 为什么是 rAF 而不是固定延时：核心两查询回来时，React 刚把 standby 的骨架换成真数据，
 * 这一帧还没绘制。此时立刻发 extras 会和**同一帧**的渲染抢同一根线程（worker 也是单线程，
 * 面板这边抢的是主线程的提交与绘制），而下一帧之后主线程就空了。两次 rAF 正好落在
 * 「提交完成 → 已经绘制」之后，是 extras 真正不需要再让路的时刻。
 *
 * 为什么还要留一条 `setTimeout`：窗口不在前台时 Chromium 会暂停 rAF。只排 rAF 的话，
 * `load()` 会永久挂在那次 await 上 —— 切回窗口资金卡还是不补数，而且
 * `loadInFlightRef` 永远不会被清空（下一次刷新会复用一个死掉的任务）。
 * 所以 `OVERVIEW_EXTRAS_DELAY_MS` 从「固定等多久」降级成「最多等多久」的兜底上限。
 *
 * @param run - 到点后要执行的回调（唤醒 `load()` 里那次 await）。
 * @returns 撤销这一拍的函数：两个 rAF 与兜底定时器一起撤，且此后**不会**再执行 `run`。
 *
 * 导出是为了让 `overview-extras-first-paint.spec.ts` 能在受控的 rAF 队列上直接验
 * 「两次帧之后才发」「撤了就不再发」—— 那两条是本文件唯一没法靠读代码证明的行为。
 * 面板自身是它唯一的业务调用方。
 */
export function scheduleAfterFirstPaint(run: () => void): () => void {
  /** 已排上的 rAF id：第二个是在第一个的回调里补进来的，所以撤销时不能只撤一个。 */
  const frames: number[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  let settled = false
  const clear = (): boolean => {
    if (settled) return false
    settled = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    // 两个 id 都要撤：只撤外层的话，内层回调仍会在下一帧把 extras 发出去。
    for (const id of frames) cancelAnimationFrame(id)
    frames.length = 0
    return true
  }
  const fire = (): void => {
    if (!clear()) return
    run()
  }
  frames.push(requestAnimationFrame(() => {
    // 第一次 rAF 的回调里 `settled` 仍为 false；被撤销时这里不该再排第二个。
    if (settled) return
    frames.push(requestAnimationFrame(fire))
  }))
  timer = setTimeout(fire, OVERVIEW_EXTRAS_DELAY_MS)
  return clear
}

/** extras 那一拍的闸门（面板用 `useRef` 持一份，跨渲染保持同一对象）。 */
export interface ExtrasGate {
  cancel: (() => void) | null
  resolve: (() => void) | null
}

/**
 * 排下一拍，并返回「到点或被唤醒时会 resolve」的 Promise。
 *
 * 为什么抽成模块级：它有一处重新排期（重入）与两处撤销者（身份切换、卸载），
 * 三处必须做**同一件事**（撤 rAF + 撤兜底 + 唤醒 await）。分开写就是三份会各自漂移的
 * 实现 —— 这次改动最容易漏的恰好是「只撤了定时器、忘了 rAF」。
 *
 * 重入时先**关掉**旧的那一拍（撤 rAF + 撤兜底 + 唤醒它的等待者）。
 * 只撤不唤醒的话，上一次 `load()` 会永远停在那个 await 上 —— 它虽然会被 `current()`
 * 判成过期、不会再发请求，但那次 Promise 不返回，`runLoad` 的 `finally` 就不会清空
 * `loadInFlightRef`，之后每次刷新都会复用一个已经死掉的任务。
 * @param gate - 面板持有的闸门。
 * @returns 两次 rAF 之后（或闸门被关掉时）resolve。
 */
export function openExtrasGate(gate: ExtrasGate): Promise<void> {
  return new Promise<void>((resolve) => {
    closeExtrasGate(gate)
    gate.resolve = resolve
    gate.cancel = scheduleAfterFirstPaint(() => {
      gate.cancel = null
      gate.resolve = null
      resolve()
    })
  })
}

/**
 * 关掉当前这一拍：rAF 与兜底定时器都撤，并唤醒等待者。
 *
 * 为什么还要唤醒：`load()` 正停在那次 await 上。只撤不唤醒，那次 `load()` 会永不返回，
 * `loadInFlightRef` 也就永远不清空 —— 之后每次刷新都复用一个死任务
 * （这正是原实现里 `extrasResolveRef.current?.()` 存在的理由，语义原样保留）。
 * @param gate - 面板持有的闸门。
 */
export function closeExtrasGate(gate: ExtrasGate): void {
  gate.cancel?.()
  gate.cancel = null
  gate.resolve?.()
  gate.resolve = null
}

async function fetchOverviewExtras(
  alive: () => boolean,
  apply: (lg: LedgerSnapshot, st: StorageSnapshot) => void,
  fail: (message: string) => void,
): Promise<void> {
  try {
    const [lg, st] = await Promise.all([apiGetLedger(), apiGetStorageStats()])
    if (!alive()) return
    apply(lg, st)
  } catch (e) {
    if (!alive()) return
    fail(e instanceof Error ? e.message : String(e))
  }
}

async function archiveAllSessions(
  task: Pick<ExportTask, 'running' | 'run'>,
  flash: (message: string) => void,
  hold: (message: string) => void,
): Promise<void> {
  if (task.running) return
  const outcome = await task.run(async ({ jobId }) => apiExportAllSessions({ jobId }), {
    idPrefix: 'overview-archive',
    label: '归档全部会话',
    successMessage: (r) => '已归档 ' + String(r.count) + ' 条消息 → ' + r.path,
  })
  if (outcome.ok) flash(outcome.message)
  else if (!outcome.canceled) hold('归档失败: ' + outcome.error)
}

function overviewImageStamp(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`
}

async function exportOverviewImage(input: {
  format: 'md' | 'json' | 'png' | 'jpg'
  hasData: boolean
  root: HTMLDivElement | null
  closeMenu: () => void
  imageTask: ExportTask
  reportExport: OverviewReportExport
  hold: (message: string) => void
}): Promise<void> {
  const { format, hasData, root, closeMenu, imageTask, reportExport, hold } = input
  if (!hasData || imageTask.running || reportExport.running) return
  if (format === 'json' || format === 'md') {
    await reportExport.exportText(format)
    return
  }
  closeMenu()
  await new Promise((resolve) => { setTimeout(resolve, 40) })
  if (!root) {
    hold('图片导出失败：页面尚未就绪')
    return
  }
  const filename = `微信数据总览-${overviewImageStamp(new Date())}.${format}`
  const outcome = await imageTask.run(
    async () => exportElementImage(root, format, filename),
    {
      idPrefix: 'overview-image',
      label: '导出总览图片',
      progress: { phase: 'local', done: 0, total: 0 },
      cancelable: false,
      successMessage: () => `已导出 ${format.toUpperCase()}`,
    },
  )
  if (!outcome.ok) hold('图片导出失败: ' + outcome.error)
}

/** Hook-free render extraction; preserves the existing fragment and CardCanvas children. */
function renderOverviewContent({ data, ins, ledger, stor, operations, extras, largeFiles, warnCount, go, openChat, openMoments }: {
  data: OverviewSnapshot
  ins: OverviewInsights | null
  ledger: LedgerSnapshot | null
  stor: StorageSnapshot | null
  operations: ReturnType<typeof useOverviewOperations>
  extras: OverviewInsights['extras'] | undefined
  largeFiles: readonly unknown[]
  warnCount: number
  go: (tab: string) => void
  openChat: (username: string) => void
  openMoments: (username: string) => void
}): React.JSX.Element {
  return (
          <>
            {/* KPI 是「一眼看的四个数」，不参与拖拽排版；它本来就是横条形态。 */}
            <KpiSection data={data} ins={ins} onGo={go} />
            <CockpitSection onGo={go} />

            {/* 卡片区：**等宽瀑布流画布**（2026-11-19，与「年度报告」同一套）。
                改前是 Bootstrap 栅格 `row g-2` + `col-12 col-xl-*`：每行必须等高、
                列宽只能是 1/12 的整数倍，窄列里的指标格被挤成一团。
                现在所有卡同宽、按最短列落位、可拖动摆放，位置按作用域记住。
                `MoreAnalysis` 不再折叠 —— 展开后同样进画布（一整条瀑布流，
                不再出现"折叠区是另一个版面"的割裂）。 */}
            <div className={css.cardStack}>
              <CardCanvas year={0} scope="overview">
                <AiPendingSection ops={operations} onGo={go} />
                <AiReplyOutcomeSection ops={operations} onGo={go} />
                <AiReplyRuntimeSection ops={operations} />
                {extras && <TrendSection extras={extras} />}
                {extras && extras.heatmap.length > 0 && <HeatmapSection heatmap={extras.heatmap} />}
                {ins && <RelationSection ins={ins} />}
                <WorldMapSection />
                {ins && <TopChatsSection ins={ins} onOpenChat={openChat} />}
                {ins && <ContentSection ins={ins} />}
                {ins && <AssetsOverviewSection ins={ins} official={data.official} />}
                <StorageCompositionSection categories={data.storage.categories} stor={stor} largeFileCount={largeFiles.length} onGo={go} />
                <LedgerSection ledger={ledger} onGo={go} />
                {ins && <InteractionSection ins={ins} />}
                <MomentsAuthorsSection authors={data.moments_authors} onOpenMoments={openMoments} onGo={go} />
                <WordCloudSection />
                <RegionBoard />
                <RevokedSection revoked={data.revoked} warnCount={warnCount} onGo={go} />
                {ins && <HealthSection ins={ins} extras={extras} />}
              </CardCanvas>
            </div>
          </>
  )
}

/**
 * Render the WeChat data overview panel (space-capsule cockpit).
 * @param props - navigation, chat and moments deep-link callbacks.
 * @returns the overview element tree.
 */
export function OverviewPanel({ onNavigate, onOpenChat, onOpenMoments }: {
  onNavigate?: (tab: string) => void
  onOpenChat?: (username: string) => void
  onOpenMoments?: (username: string) => void
} = {}): React.JSX.Element {
  // 调试：URL 带 ?skeleton=1 时强制展示骨架屏（截图/视觉验收用）。
  const debugSkeleton = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('skeleton') === '1'
  const [data, setData] = useState<OverviewSnapshot | null>(() => readCache(CACHE_BASE) as OverviewSnapshot | null)
  const [ins, setIns] = useState<OverviewInsights | null>(() => readCache(CACHE_INSIGHTS) as OverviewInsights | null)
  const [ledger, setLedger] = useState<LedgerSnapshot | null>(() => readCache(CACHE_LEDGER) as LedgerSnapshot | null)
  const [stor, setStor] = useState<StorageSnapshot | null>(() => readCache(CACHE_STOR) as StorageSnapshot | null)
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const archiveTask = useExportTask()
  const imageTask = useExportTask()
  // 提示语自动消失（L20）：原手写的 `setTimeout(…, 6000 / 2500)` 已由 hook 统一管理。
  // 失败类提示改前不带定时器（一直留着），所以走 hold 而不是 flash。
  const { notice, flash, hold } = useTransientNotice(6000)
  const [lastUpdated, setLastUpdated] = useState<number | null>(() => readCache(CACHE_TIME) as number | null)
  const operations = useOverviewOperations(lastUpdated)
  const reportExport = useOverviewReportExport({ data, insights: ins, ledger, storage: stor, lastUpdated, flash, hold })
  const rootRef = useRef<HTMLDivElement | null>(null)
  // 「更多 ▾」菜单：导出报告/数据/图片 + 归档全部会话（页头动作 3→2 后收进来的）。
  const [moreOpen, setMoreOpen] = useState(false)
  const closeMore = useCallback((): void => { setMoreOpen(false) }, [])
  const { rootRef: moreRootRef, triggerRef: moreTriggerRef } = useMenuDismiss(moreOpen, closeMore)
  const aliveRef = useRef(true)
  const identityGenerationRef = useRef(0)
  /**
   * extras 那一拍的闸门（原来是 `extrasTimerRef` + `extrasResolveRef` 两个 ref）。
   *
   * 换成一个对象是因为它现在要撤两样东西（两个 `requestAnimationFrame` 与那条兜底定时器），
   * 而「撤」这件事有三位调用者（重入 / 身份切换 / 卸载）。语义没变：关掉之后那一拍不会再发。
   */
  const extrasGateRef = useRef<ExtrasGate>({ cancel: null, resolve: null })

  const load = async (): Promise<void> => {
    const generation = identityGenerationRef.current
    const current = (): boolean => aliveRef.current && generation === identityGenerationRef.current
    const hadData = data !== null
    if (hadData) setRefreshing(true)
    else setLoading(true)
    try {
      const [base, insw] = await Promise.all([
        apiGetOverview(),
        apiGetOverviewInsights(),
      ])
      if (!current()) return
      setData(base)
      setIns(insw)
      writeCache(CACHE_BASE, base)
      writeCache(CACHE_INSIGHTS, insw)
      setError(null)
      const now = Date.now()
      setLastUpdated(now)
      writeCache(CACHE_TIME, now)
    } catch (e) {
      if (!current()) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (current()) {
        setLoading(false)
        setRefreshing(false)
      }
    }
    // 资金/存储排在核心总览之后，并等**首帧画完**：worker 单线程，紧接着打这两路会堵住切页。
    await openExtrasGate(extrasGateRef.current)
    if (!current()) return
    await fetchOverviewExtras(current, (lg, st) => {
      setLedger(lg)
      setStor(st)
      if (lg.readError) hold('资金台账读取不完整：' + lg.readError)
      else writeCache(CACHE_LEDGER, lg)
      writeCache(CACHE_STOR, st)
    }, (message) => {
      hold('资金台账或存储统计失败，当前显示缓存数据：' + message)
    })
  }

  const loadRef = useRef(load)
  loadRef.current = load
  const loadInFlightRef = useRef<Promise<void> | null>(null)
  const autoRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastAutoRefreshAtRef = useRef(0)

  /** 所有入口共用同一在途任务；刷新期间再收到事件只复用它，不并发发起第二份重查询。 */
  const runLoad = (): Promise<void> => {
    if (loadInFlightRef.current !== null) return loadInFlightRef.current
    const task = loadRef.current().finally(() => {
      if (loadInFlightRef.current === task) loadInFlightRef.current = null
    })
    loadInFlightRef.current = task
    return task
  }

  const scheduleAutoRefresh = (): void => {
    const wait = Math.max(0, OVERVIEW_AUTO_REFRESH_MIN_MS - (Date.now() - lastAutoRefreshAtRef.current))
    if (wait === 0) {
      lastAutoRefreshAtRef.current = Date.now()
      void runLoad()
      return
    }
    if (autoRefreshTimerRef.current !== null) return
    autoRefreshTimerRef.current = setTimeout(() => {
      autoRefreshTimerRef.current = null
      lastAutoRefreshAtRef.current = Date.now()
      void runLoad()
    }, wait)
  }

  useEffect(() => {
    aliveRef.current = true
    lastAutoRefreshAtRef.current = Date.now()
    void runLoad()
    const identityChanged = (): void => {
      identityGenerationRef.current += 1
      setData(null)
      setIns(null)
      setLedger(null)
      setStor(null)
      setLastUpdated(null)
      setError(null)
      setLoading(true)
      setRefreshing(false)
      if (autoRefreshTimerRef.current !== null) clearTimeout(autoRefreshTimerRef.current)
      autoRefreshTimerRef.current = null
      // 撤掉这一拍（两个 rAF + 兜底定时器）再唤醒 await：让旧 load 走完并靠 generation 退出。
      closeExtrasGate(extrasGateRef.current)
      loadInFlightRef.current = null
      void runLoad()
    }
    window.addEventListener(DATA_IDENTITY_CHANGED_EVENT, identityChanged)
    return () => {
      aliveRef.current = false
      identityGenerationRef.current += 1
      window.removeEventListener(DATA_IDENTITY_CHANGED_EVENT, identityChanged)
      if (autoRefreshTimerRef.current !== null) clearTimeout(autoRefreshTimerRef.current)
      // 卸载：rAF 与兜底定时器都要撤（只撤定时器的话，下一帧仍会把 extras 发出去）。
      closeExtrasGate(extrasGateRef.current)
    }
  }, [])
  useWechatDataUpdated(scheduleAutoRefresh)
  // 朋友圈活跃作者头像改为逐行懒加载：作者卡片进入可视区附近时才请求头像。

  const go = (tab: string): void => { onNavigate?.(tab) }
  const openChat = (username: string): void => { onOpenChat?.(username) }
  const openMoments = (username: string): void => { onOpenMoments?.(username) }
  const topBase = Math.max(1, ...(ins?.relations.top ?? []).map(x => x.count))
  const extras = ins?.extras

  const exportAll = async (): Promise<void> => {
    await archiveAllSessions(archiveTask, flash, hold)
  }
  const doExport = async (format: 'md' | 'json' | 'png' | 'jpg'): Promise<void> => {
    await exportOverviewImage({
      format,
      hasData: data !== null,
      root: rootRef.current,
      closeMenu: () => { setMoreOpen(false) },
      imageTask,
      reportExport,
      hold,
    })
  }

  const largeFiles = stor?.large_files?.slice(0, 4) ?? []
  const warnCount = ledger?.warnings.length ?? 0

  return (
    <div ref={rootRef} className={kitCss.panelShell}>
      <PanelHeader
        title="数据总览"
        desc={lastUpdated ? `更新 ${fmtClockMs(lastUpdated)}` : undefined}
        actions={(
          <>
            {/* 页头只留两个动作（微信化层级）：刷新 + 更多。导出与归档收进「更多 ▾」。 */}
            <button type="button" className={css.refresh} onClick={() => { lastAutoRefreshAtRef.current = Date.now(); void runLoad() }} disabled={loading || refreshing} aria-label={refreshing ? '正在后台刷新数据总览' : '刷新数据总览'}>
              {loading && data === null ? '统计中…' : '刷新'}
            </button>
            <div className={css.exportWrap} ref={moreRootRef}>
              <button
                ref={moreTriggerRef}
                type="button"
                className={css.refresh}
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                onClick={() => { setMoreOpen(v => !v) }}
                disabled={!data}
                title={!data && !loading ? '数据加载完成后可导出' : undefined}
              >
                更多 ▾
              </button>
              {moreOpen && (
                <>
                  <div className={css.exportBackdrop} onClick={() => { setMoreOpen(false) }} />
                  <div className={css.exportMenu} role="menu" aria-label="更多操作">
                    <button type="button" className={css.exportItem} role="menuitem" onClick={() => { void doExport('md'); setMoreOpen(false) }} disabled={reportExport.running || imageTask.running}>{reportExport.running ? '报告导出中…' : '导出报告 · Markdown'}</button>
                    <button type="button" className={css.exportItem} role="menuitem" onClick={() => { void doExport('json'); setMoreOpen(false) }} disabled={reportExport.running || imageTask.running}>{reportExport.running ? '数据导出中…' : '导出数据 · JSON'}</button>
                    <button type="button" className={css.exportItem} role="menuitem" onClick={() => { void doExport('png'); setMoreOpen(false) }} disabled={reportExport.running || imageTask.running}>{imageTask.running ? '图片导出中…' : '导出图片 · PNG'}</button>
                    <button type="button" className={css.exportItem} role="menuitem" onClick={() => { void doExport('jpg'); setMoreOpen(false) }} disabled={reportExport.running || imageTask.running}>{imageTask.running ? '图片导出中…' : '导出图片 · JPG'}</button>
                    <button type="button" className={css.exportItem} role="menuitem" onClick={() => { void exportAll() }} disabled={archiveTask.running} {...desktopActionProps()}>
                      {archiveTask.finishing ? '完成中…' : archiveTask.running ? '归档中…' : desktopAction() ? '归档全部会话文本 ZIP（仅电脑）' : '归档全部会话文本 ZIP'}
                    </button>
                  </div>
                </>
              )}
            </div>
          </>
        )}
      />

      {/* 正文独立滚动：页头（含「更多」菜单）保持可见（见 kit.module.css 的 .panelBody） */}
      <div className={kitCss.panelBody}>
        {notice && <div className={kitCss.emptyInline}>{notice}</div>}
        <ExportProgressStatus state={archiveTask.state} onCancel={() => { void archiveTask.cancel() }} />
        <ExportProgressStatus state={imageTask.state} />
        <ExportProgressStatus state={reportExport.state} />
        {!debugSkeleton && error && <ErrorState message={data === null ? '数据读取失败，请重试刷新' : '后台刷新失败，正在展示上次成功数据（可能已过期）；成功时间见页头'} />}
        {data === null || debugSkeleton ? <SkeletonOverview /> : null}

        {!debugSkeleton && data !== null && (
          renderOverviewContent({ data, ins, ledger, stor, operations, extras, largeFiles, warnCount, go, openChat, openMoments })
        )}
      </div>
    </div>
  )
}
