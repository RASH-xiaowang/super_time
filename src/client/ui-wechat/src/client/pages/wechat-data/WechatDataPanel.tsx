/**
 * 微信数据面板 — 主容器。分组导航见 `nav-config.ts` 的 `NAV_GROUPS`：
 * **6 组**（概览 / 消息 / 联系人 / 资产 / 任务 / 系统），
 * 侧栏可见 **20** 项 + 底栏独立渲染的 `settings` 与「Bug 反馈」入口，可路由页签共 **44**（其余 23 项 `hidden`，
 * 靠「详情 →」或合并组段条进入）。
 *
 * ⚠️ 本段历史上写成「8 组 / 32 页签」，漏了「报告与总结」与「资金」两组。
 * 分组名**只认 `nav-config.ts`** —— 改导航后请回来核对本注释，别再手写清单。
 * 数据经 DSH 后端 Remote（node:sqlite 读自有解密库），顶部显示连接状态与数据库状态弹窗。
 *
 * ── 侧栏默认展开（2026-09-30 用户要求）──────────────────────────────────────
 * `navOpen` 的初值是 **true**（176px 展开态），此前是 false（58px 窄轨）。
 * 理由：首次进来的人只看得到一排图标，要点一次才知道有哪些入口 —— 这是个默认值问题，
 * 不是功能问题。**刻意不做持久化**：没有记忆就不会出现「上次收起了，这次打开还是收起」。
 * 窗口很窄时仍可点「收起导航」让出宽度；该状态机在下面 `WechatDataPanel` 里，
 * 真机几何由 `scripts/nav-shell-e2e.mjs` 按「默认展开 → 点一下收起 → 再展开」的顺序验收。
 */
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { apiGetAvatar, apiGetSelfUsername, apiGetWechatConfig, checkApiHealth, getApiStatus, runtimeCapabilities, subscribeApiStatus, type ApiStatus } from './api.ts'
import type { ChatTarget, ChatView } from './panels/Chats.tsx'

// 内容面板按页签懒加载；常驻外壳（提醒、引导、全局搜索、余额）保持静态导入。
import {
  AnnualPanel,
  AskPanel,
  AssetInsightsPanel,
  CallsPanel,
  ChatsPanel,
  ContactsPanel,
  EmoticonsPanel,
  FavoritesPanel,
  FilesPanel,
  FundsView,
  GraphPanel,
  GroupInsightsPanel,
  KbShell,
  LocalToolsPanel,
  AppsHostPanel,
  MediaAssetsPanel,
  MessageListPanel,
  MomentsInsightsPanel,
  MomentsPanel,
  MonitorPanel,
  OfficialAssetsPanel,
  OperationLogPanel,
  OverviewPanel,
  PortraitsPanel,
  RevokedPanel,
  SchedulePanel,
  SettingsPanelGate,
  StoragePanel,
  SummaryWorkbench,
  TaskCenterPanel,
  TasksPanel,
} from './panel-loaders.tsx'
import { NoticeBanner } from './panels/NoticeBanner.tsx'
import { BugReportDialog } from './panels/BugReportDialog.tsx'
import { SetupGuide } from './panels/SetupGuide.tsx'
import { MergedSections } from './panels/MergedSections.tsx'
import { setActiveKb } from './panels/kb-scope.ts'
import { useKeepAlivePanel } from './panels/keep-alive.tsx'
import css from './wechat-data.module.css'
/* Wave D1（docs/UI-DENSITY.md §3 A 层）：全局「紧凑 chrome」覆盖层。
 * 本文件只有「标签 + 属性子串」选择器（不依赖加载顺序），在 shell 挂载时就位，
 * 覆盖 144 个面板视图里的页头/卡片/统计卡/表格/空态。
 * ⚠️ 必须用「具名导入 + 根节点挂标记类」而不是裸副作用导入：Vite 会把没有导出引用的
 * CSS Modules 当成无副作用导入摇掉（实测 0 条规则进产物）。见该文件头部说明。 */
import compactCss from './ui/compact-chrome.module.css'
import './scifi-theme.css'
import './light-theme.css'
import { NAV_GROUPS, hashKey, isWechatTab, ownValue, tabFromHash, tabLabelOf, type WechatTab } from './nav-config.ts'
import { Dialog } from './ui/kit.tsx'
import { ConfirmProvider } from './ui/confirm.tsx'
import { ErrorBoundary } from './ui/error-boundary.tsx'
import { MobileNavHost } from './ui/mobile-nav.tsx'
import { useReleaseImagesOnTab } from './use-release-images-on-tab.ts'
import { DATA_IDENTITY_CHANGED_EVENT, setDataDirIdentity } from './cache.ts'
import { BrandTitle } from './panels/brand-title.tsx'
import { GlobalSearch } from './panels/global-search.tsx'
import { GlobalSearchResults, type GlobalSearchResultsState } from './panels/global-search-results.tsx'
import { useGlobalSearchState } from './use-global-search.ts'
import { FeatureGuideHost, requestFeatureGuides } from './panels/feature-guide.tsx'

/** 顶部品牌图标：微信风格双气泡。 */
function IconApp(): React.JSX.Element {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M9.5 3.5C4.8 3.5 1 6.8 1 10.9c0 2.3 1.2 4.4 3.2 5.8L3 20l3.7-1.6c.9.3 1.8.4 2.8.4 4.7 0 8.5-3.3 8.5-7.9S14.2 3.5 9.5 3.5Z" fill="currentColor" opacity=".18" />
      <path d="M9.5 3.5C4.8 3.5 1 6.8 1 10.9c0 2.3 1.2 4.4 3.2 5.8L3 20l3.7-1.6c.9.3 1.8.4 2.8.4 4.7 0 8.5-3.3 8.5-7.9S14.2 3.5 9.5 3.5Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <circle cx="6.2" cy="10.8" r="1" fill="currentColor" />
      <circle cx="9.7" cy="10.8" r="1" fill="currentColor" />
      <circle cx="13.2" cy="10.8" r="1" fill="currentColor" />
      <path d="M16.6 11.2c.4-2 2.1-3.5 4.2-3.6-1-.8-2.3-1.3-3.7-1.3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" opacity=".55" />
    </svg>
  )
}

/**
 * 当前账号头像的会话级缓存（username -> data/远程 URL，null 表示取不到）。
 *
 * 顶栏品牌位是常驻元素，面板内的搜索、切页签都会让它重渲染；缓存一层避免
 * 每次都往 Remote 打一次 getSelfUsername + getAvatar。
 */
let selfAvatarCache: { username: string; src: string | null } | null = null

/**
 * 顶栏品牌位图标。
 *
 * 已配置微信账号（后端 online 且能取到 self username 与头像）时，展示该账号的
 * 真实头像；未配置、未解密、或头像不可用时，回退到内置的微信双气泡图标 IconApp。
 * @param online - 后端 Remote 网关是否可用（= 微信账号是否已配置完成）。
 * @returns 头像 img 或回退图标。
 */
function BrandAvatar({ online }: { online: boolean }): React.JSX.Element {
  const [src, setSrc] = useState<string | null>(null)
  /** 数据目录/密钥保存后递增：强制重取头像，避免顶栏继续显示上一个账号。 */
  const [identityNonce, setIdentityNonce] = useState(0)

  // 保存新账号/目录后，模块级缓存属于旧身份，必须丢掉并重取。
  useEffect(() => {
    const resetAvatar = (): void => { selfAvatarCache = null; setSrc(null); setIdentityNonce(n => n + 1) }
    window.addEventListener(DATA_IDENTITY_CHANGED_EVENT, resetAvatar)
    return () => { window.removeEventListener(DATA_IDENTITY_CHANGED_EVENT, resetAvatar) }
  }, [])

  useEffect(() => {
    if (!online) {
      setSrc(null)
      return
    }
    let cancelled = false
    void (async (): Promise<void> => {
      try {
        const username = await apiGetSelfUsername()
        if (!username) {
          if (!cancelled) setSrc(null)
          return
        }
        if (selfAvatarCache?.username === username) {
          if (!cancelled) setSrc(selfAvatarCache.src)
          return
        }
        const r = await apiGetAvatar({ username })
        const value = r.kind === 'data' ? (r.data ?? null) : null
        selfAvatarCache = { username, src: value }
        if (!cancelled) setSrc(value)
      } catch {
        // 未配置 / 未解密 / Remote 失败：保持默认图标，不影响顶栏其他部分渲染。
        if (!cancelled) setSrc(null)
      }
    })()
    return () => { cancelled = true }
  }, [online, identityNonce])

  if (!src) return <IconApp />
  return (
    <img
      className={css.appLogoImg}
      src={src}
      alt="当前微信账号头像"
      width={38}
      height={38}
      referrerPolicy="no-referrer"
      draggable={false}
      onError={() => { selfAvatarCache = null; setSrc(null) }}
    />
  )
}

/**
 * 导航折叠开关图标：折叠态提示「向右展开」，展开态提示「向左收起」。
 * @param props.open - 导航当前是否展开。
 * @returns the chevrons svg element.
 */
function IconNavToggle({ open }: { open: boolean }): React.JSX.Element {
  return (
    <svg className={css.navIcon} viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {open ? (
        <>
          <path d="M11 17l-5-5 5-5" />
          <path d="M18 17l-5-5 5-5" />
        </>
      ) : (
        <>
          <path d="M13 17l5-5-5-5" />
          <path d="M6 17l5-5-5-5" />
        </>
      )}
    </svg>
  )
}

/** 搜索图标。 */
function IconSearch(): React.JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  )
}

/**
 * 全局搜索的命中落到某个页签时，把关键词一起带过去。
 *
 * 此前「联系人 / 收藏 / 文件 / 记录」四组命中只做 `setActive(tab)` —— 用户落到一份
 * **未筛选**的列表上，必须把刚才输的词再打一遍。带上 `nonce` 是为了让「同一个词
 * 连续点两次」也能重新种入（只靠值变化的话第二次不会触发）。
 */
export interface SearchSeed {
  tab: WechatTab
  q: string
  nonce: number
}

/** Render the active tab; unimplemented tabs show a placeholder. */
function renderTab(
  tab: WechatTab,
  onNavigate: (t: WechatTab) => void,
  onOpenChat: (username: string, localId?: number) => void,
  chatTarget: ChatTarget | null,
  onChatTargetHandled: (nonce: number) => void,
  onOpenMoments: (username: string) => void,
  momentAuthor: string | null,
  clearMomentAuthor: () => void,
  onOpenSettings: (section?: string) => void,
  seed: SearchSeed | null,
  onOpenKbFile: (kbId: number, fileId: number) => void,
  kbFocus: { fileId: number; nonce: number } | null,
  onOpenPortrait: (username: string) => void,
  portraitFocus: string | null,
): React.JSX.Element {
  const chatViews: Partial<Record<string, ChatView>> = {
    chats: 'chats', bizchats: 'bizchats', servicechats: 'servicechats', kefu: 'kefu',
  }
  switch (tab) {
    case 'overview': return <OverviewPanel onNavigate={(tab) =>{  onNavigate(tab as WechatTab) }} onOpenChat={onOpenChat} onOpenMoments={onOpenMoments} />
    case 'ask': return <AskPanel onOpenChat={onOpenChat} onOpenKbFile={onOpenKbFile} />
    // 通话记录 2026-10-17 并入「聊天会话」：微信里通话本就发生在会话中
    // （`CallsPanel` 的每条记录都带 `onOpenChat` 跳回对应会话），它是消息的一种。
    // 因此 `calls` 不再占侧栏条目，由「聊天会话」面板顶部的段条切换。
    case 'chats':
    case 'bizchats':
    case 'servicechats':
    case 'kefu':
    case 'revoked':
    case 'calls': return (
      <MergedSections
        ariaLabel="消息视图"
        initial={tab === 'revoked' ? 'revoked' : tab === 'calls' ? 'calls' : 'chats'}
        sections={[
          { key: 'chats', label: '消息', render: () => <ChatsPanel initialView={chatViews[tab] ?? 'chats'} initialTarget={chatTarget} onInitialTargetHandled={onChatTargetHandled} onOpenMoments={onOpenMoments} /> },
          { key: 'calls', label: '通话', render: () => <CallsPanel onOpenChat={onOpenChat} /> },
          { key: 'revoked', label: '撤回', render: () => <RevokedPanel onOpenSettings={onOpenSettings} /> },
        ]}
      />
    )
    // 通讯录与社交图谱是**同一批人的两种看法**（联系人列表 / 关系图）：2026-09-17 起
    // 收进同一个导航项，由面板顶部段条切换。目前**共 8 组**合并视图走同一个外壳
    // （MergedSections：本文件 8 处 + KbShell.tsx 1 处 = 9）。
    // ⚠️ 组数以 `grep -c "<MergedSections"` 为准 —— 这里曾写「六组」，与实际差两组；
    // 由 panels/merged-sections.wiring.spec.ts 守着，改组数会在这里转红。
    // 两个 tab 必须都列全：深链 #contacts / #graph 要落到正确分段，
    // MergedSections 内部也是靠 `initial={tab}` 的变化来同步（它的 useState 只在首次生效）。
    // 图谱面板内部零改动（Graph.tsx 的 PanelHeader / 统计条 / 画布 / 右侧控制栏 /
    // 海报与 SVG·PNG 导出全部原样），因此不存在功能丢失。
    case 'contacts':
    case 'graph': return (
      <MergedSections
        ariaLabel="联系人与社交视图"
        initial={tab}
        sections={[
          { key: 'contacts', label: '通讯录', render: () => <ContactsPanel onNavigate={(t) =>{  onNavigate(t as WechatTab) }} onOpenChat={onOpenChat} onOpenMoments={onOpenMoments} seedQuery={seed?.tab === 'contacts' ? seed : undefined} /> },
          { key: 'graph', label: '社交图谱', render: () => <GraphPanel variant="social" onOpenChat={onOpenChat} onOpenPortrait={onOpenPortrait} /> },
        ]}
      />
    )
    case 'portraits': return <PortraitsPanel onOpenChat={onOpenChat} focusUsername={portraitFocus} />
    // 知识图谱与知识库是**同一批笔记的两种看法**（同一个 `wechat_notes.db` 的 notes 表）：
    // 图谱把笔记当「网」看（力导向画布 / [[链接]] 边 / 待补节点），知识库把它当「文档」看
    // （列表 / 详情 / 新建编辑 / 标签 / 关键词搜索）。2026-09-18 起收进同一个导航项，
    // 由面板顶部段条切换 —— 与「通讯录/社交图谱」「收藏与表情」「文件与存储」等其余 7 组
    // 走同一个外壳（MergedSections，合计 8 组）。
    // 三个 tab 必须都列全：深链 #kb / #knowledge / #kbfiles 要落到正确分段，
    // MergedSections 内部也是靠 `initial={tab}` 的变化来同步（它的 useState 只在首次生效）。
    // 2026-09-19：分段与库切换一起搬进 `KbShell`（三栏：库 rail + 分段 + 面板体），
    // 这里只留一个分支 —— 三个 tab 仍各自是合法深链目标，落点由 `initial` 决定。
    // 注意**不要**把它们拆进 contacts|graph 那一段：笔记不属于通讯录语义，
    // 「联系人与社交」组下只有一次合并（contacts|graph）。
    case 'knowledge':
    case 'kb':
    case 'kbfiles': return (
      <KbShell
        initial={tab}
        onOpenChat={onOpenChat}
        focusFileId={kbFocus?.fileId ?? null}
        focusNonce={kbFocus?.nonce ?? 0}
      />
    )
    // 朋友圈与朋友圈洞察是**同一批朋友圈数据的两种看法**（浏览 / 分析）：
    // 2026-10-17 起收进同一个导航项，由面板顶部段条切换 —— 与「通讯录/社交图谱」
    // 「知识库/知识图谱」等其余组走同一个外壳（MergedSections）。
    // 两个 tab 必须都列全：深链 #moments / #momentsinsights 要落到正确分段，
    // MergedSections 内部也是靠 `initial={tab}` 的变化来同步（它的 useState 只在首次生效）。
    case 'moments':
    case 'momentsinsights': return (
      <MergedSections
        ariaLabel="朋友圈视图"
        initial={tab}
        sections={[
          { key: 'moments', label: '朋友圈', render: () => <MomentsPanel author={momentAuthor} onClearAuthor={clearMomentAuthor} /> },
          { key: 'momentsinsights', label: '洞察', render: () => <MomentsInsightsPanel /> },
        ]}
      />
    )
    // ── 合并面板：同一主题的多个视图收进一个导航项，顶部分段切换。
    //    每个 case 都列全被合并的 tab，保证深链（#assetinsights 等）仍落到正确分段。
    case 'favorites':
    case 'emoticons':
    case 'assetinsights': return (
      <MergedSections
        ariaLabel="收藏与表情视图"
        initial={tab}
        sections={[
          { key: 'favorites', label: '收藏', keepAlive: false, render: () => <FavoritesPanel seedQuery={seed?.tab === 'favorites' ? seed : undefined} /> },
          { key: 'emoticons', label: '表情', keepAlive: false, render: () => <EmoticonsPanel /> },
          { key: 'assetinsights', label: '统计', keepAlive: false, render: () => <AssetInsightsPanel /> },
        ]}
      />
    )
    case 'files':
    case 'mediaassets':
    case 'storage':
    case 'officialassets': return (
      <MergedSections
        ariaLabel="文件与存储视图"
        initial={tab}
        sections={[
          { key: 'files', label: '文件', keepAlive: false, render: () => <FilesPanel seedQuery={seed?.tab === 'files' ? seed : undefined} /> },
          { key: 'mediaassets', label: '媒体', keepAlive: false, render: () => <MediaAssetsPanel onNavigate={(t) =>{  onNavigate(t as WechatTab) }} /> },
          { key: 'storage', label: '存储', keepAlive: false, render: () => <StoragePanel onOpenChat={onOpenChat} /> },
          { key: 'officialassets', label: '公众号', keepAlive: false, render: () => <OfficialAssetsPanel onOpenChat={onOpenChat} /> },
        ]}
      />
    )
    case 'records':
    case 'ledger': return (
      <FundsView
        onOpenChat={onOpenChat}
        seedQuery={seed?.tab === 'records' ? seed : undefined}
      />
    )
    case 'tasks': return <TasksPanel onOpenChat={onOpenChat} />
    // 本地工具（2026-11-24）：本项目所有可调用工具的清单（问答检索 / AI 回复 / 出网触发 /
    // 本机能力）。清单由后端从各注册表现算，这里只负责卡片展示。
    case 'localtools': return <LocalToolsPanel />
    // 应用托管（2026-11-24）：SuperLanguage 实例的席位、部署与运行态。
    // 授权主机在主进程；面板只读摘要，写操作全部由主进程过功能位。
    case 'apps': return <AppsHostPanel />
    // 任务信息（2026-10-19）：关键词触发式任务 + 触发记录（双栏）。与「待办日程」是两件事：
    // 待办从聊天文本里提取 TODO，这里的任务是用户显式创建的监听任务（命中关键词 → 记录 → 回调）。
    case 'taskinfo': return <TaskCenterPanel />
    case 'schedule': return <SchedulePanel />
    case 'messagelist': return <MessageListPanel mode="records" onOpenRules={() => { onNavigate('msgrules') }} />
    case 'msgrules': return <MessageListPanel mode="rules" />
    case 'groupinsights':
    case 'monitor': return (
      <MergedSections
        ariaLabel="群聊分析视图"
        initial={tab}
        sections={[
          { key: 'groupinsights', label: '洞察', render: () => <GroupInsightsPanel onOpenChat={onOpenChat} onNavigate={(t) =>{  onNavigate(t as WechatTab) }} /> },
          { key: 'monitor', label: '监控', render: () => <MonitorPanel onOpenChat={onOpenChat} /> },
        ]}
      />
    )
    // 只读数据视图留在主内容区：操作日志（审计长表）。
    // ⚠️ 隐私体检 2026-10-17 已迁回「设置」弹窗（见 DIALOG_SECTION_OF 与 Settings.tsx）。
    case 'oplog': return <OperationLogPanel />
    // 「数据边界与出网 / 备份恢复 / 数据健康（数据库健康、原图链路自检）」在「设置」弹窗里
    // （见 DIALOG_SECTION_OF），这里没有对应的主内容区页面。
    case 'annual':
    case 'dailysummary':
    case 'period': return (
      <MergedSections
        ariaLabel="总结与报告视图"
        // 2026-10-17：每日总结与周期总结**合并成一个「总结」工作台**。
        // 改前是两个面板，而每日总结内部还有 3 个 tab —— 用户要在 5 个视图间跳
        // 才能完成"生成一份总结并回看"。两者本质是同一件事（按时间范围总结聊天），
        // 只是粒度不同，所以用一个时间范围选择器驱动。
        // ⚠️ 分段 key 必须是**真实可路由的 tab**（`merged-sections.wiring.spec.ts` 会咬住）：
        // 深链 `#dailysummary` / `#period` 都落到 `dailysummary` 这个 key 上。
        initial={tab === 'annual' ? 'annual' : 'dailysummary'}
        sections={[
          { key: 'dailysummary', label: '总结', render: () => <SummaryWorkbench onOpenSettings={onOpenSettings} /> },
          { key: 'annual', label: '年度报告', render: () => <AnnualPanel /> },
        ]}
      />
    )
    default:
      return (
        <div className={css.placeholder}>
          <p>🚧 「{tabLabelOf(tab)}」面板正在重构中</p>
          <p>该页签的 React 版本将在后续迭代中接入。</p>
        </div>
      )
  }
}

/**
 * 不再占主内容区的页签 → 打开「设置」弹窗时落到哪一节。
 *
 * 「数据边界与出网 / 备份恢复 / 数据健康（数据库健康、原图链路自检）」原先是侧栏里的独立页，
 * 2026-09 起迁进「微信数据配置」弹窗（现已改名「设置」）：它们要么是配置，要么是维护与自检动作。
 * 但深链（#privacytrust / #health …）与跨页跳转（数据总览的风险提示、各面板的
 * 「前往设置 / 文件资产」按钮）仍走这几个 tab id，所以这里做一次改道。
 *
 * **不在这张表里的页签就是留在主界面的**：`oplog`（操作日志）2026-09 一度也进过弹窗，
 * 现按「只读数据视图回主界面、配置与维护动作留设置」迁回 —— 它是审计长表。
 * ⚠️ 2026-10-17：`privacy`（隐私体检）**又迁回弹窗**（用户要求）—— 它与「数据边界与出网」
 * 同属隐私主题，放一起才是一条完整的「隐私」叙事。迁回后**保留了「跳转 ›」**
 * （`onOpenChat` 由宿主传入，会先关弹窗再切主内容区）。
 */
const DIALOG_SECTION_OF: Readonly<Record<string, string>> = {
  settings: 'detect',
  privacytrust: 'boundary',
  privacy: 'privacy',
  backup: 'backup',
  health: 'health',
  hook: 'hook',
}

/**
 * 深链 hash → 设置弹窗的落节。**只认自有属性**：`#toString` / `#__proto__` 不能再
 * 命中 `Object.prototype` 把函数当成节名传给设置面板。
 * @param hash - 带不带前导 `#` 都可以。
 * @returns 节名；不是设置类深链时 undefined。
 */
function dialogSectionOf(hash: string): string | undefined {
  return ownValue<string>(DIALOG_SECTION_OF, hashKey(hash))
}

/**
 * 侧栏底部固定区：**设置**按钮。
 *
 * 为什么拆成独立组件（2026-09-30）：本文件的主组件有行数棘轮（只能变小），
 * 而「模型余额」是新加的一行。把这一整块提出来，主组件反而比原来少 30 行；
 * 顺带让「底部固定区」有了一个明确的名字。
 *
 * ⚠️ 2026-10-17 三块**全部迁到标题栏右上角**（窗口控制按钮前）：
 * · 主题切换 —— 与最小化/全屏/关闭同属「全局动作」；
 * · 模型余额 + 数据就绪 —— 描述的是**整个应用**的状态（模型能不能用、数据读不读得到），
 *   而不是当前页签的内容。侧栏是「导航」，不该兼当「状态栏」。
 * 所以这里只剩「设置」一个按钮。
 * @param props - 设置弹窗状态与打开动作。
 * @returns 底部固定区元素。
 */
function SidebarFooter({
  settingsOpen,
  onOpenSettings,
}: {
  settingsOpen: boolean
  onOpenSettings: () => void
}): React.JSX.Element {
  // Bug 反馈是纯全局动作：状态只属于底部固定区，不上升到主面板（避免主组件多一个无关 state）。
  const [bugReportOpen, setBugReportOpen] = useState(false)
  return (
    <div className={css.sidebarFooter}>
      {/* 底部固定区域：「Bug 反馈」+「设置」始终可见（均为弹窗，不切换主内容区） */}
      <button
        type="button"
        className={css.navItem}
        title="操作引导"
        data-guide-anchor="feature-guides"
        aria-haspopup="dialog"
        onClick={() => { requestFeatureGuides() }}
      >
        <svg className={css.navIcon} viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 11v6" />
          <path d="M12 7h.01" />
        </svg>
        <span className={css.navLabel}>操作引导</span>
      </button>
      <button
        type="button"
        className={css.navItem}
        data-active={bugReportOpen || undefined}
        onClick={() => { setBugReportOpen(true) }}
        title="Bug 反馈"
        aria-haspopup="dialog"
        aria-expanded={bugReportOpen}
      >
        {/* 24×24 线稿 bug：与设置齿轮区分开，避免两个入口同图 */}
        <svg className={css.navIcon} viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m8 2 1.88 1.88" />
          <path d="M14.12 3.88 16 2" />
          <path d="M9 7.13v-1a3.003 3.003 0 1 1 6 0v1" />
          <path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6" />
          <path d="M12 20v-9" />
          <path d="M6.53 9C4.6 8.8 3 7.1 3 5" />
          <path d="M6 13H2" />
          <path d="M3 21c0-2.1 1.7-3.9 3.8-4" />
          <path d="M20.97 5c0 2.1-1.6 3.8-3.5 4" />
          <path d="M22 13h-4" />
          <path d="M17.2 17c2.1.1 3.8 1.9 3.8 4" />
        </svg>
        <span className={css.navLabel}>Bug 反馈</span>
      </button>
      <button
        type="button"
        className={css.navItem}
        data-active={settingsOpen || undefined}
        onClick={() => { onOpenSettings() }}
        title="设置"
        aria-haspopup="dialog"
        aria-expanded={settingsOpen}
      >
        <svg className={css.navIcon} viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <g dangerouslySetInnerHTML={{ __html: NAV_GROUPS.flatMap(g => g.items).find(it => it.tab === 'settings')?.icon ?? '' }} />
        </svg>
        <span className={css.navLabel}>设置</span>
      </button>
      <BugReportDialog open={bugReportOpen} onClose={() => { setBugReportOpen(false) }} />
    </div>
  )
}

interface DataPanelSidebarProps {
  apiStatus: ApiStatus
  active: WechatTab
  navOpen: boolean
  setNavOpen: React.Dispatch<React.SetStateAction<boolean>>
  navMore: { top: boolean; bottom: boolean }
  navRef: React.MutableRefObject<HTMLElement | null>
  updateNavMore: () => void
  setChatTarget: React.Dispatch<React.SetStateAction<ChatTarget | null>>
  setMomentAuthor: React.Dispatch<React.SetStateAction<string | null>>
  setActive: (tab: WechatTab) => void
  searchQuery: string
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>
  searchOpen: boolean
  setSearchOpen: React.Dispatch<React.SetStateAction<boolean>>
  searchInputRef: React.MutableRefObject<HTMLInputElement | null>
  searchLoading: boolean
  searchResults: GlobalSearchResultsState
  gsQuery: string
  openChat: (username: string, localId?: number) => void
  openMoments: (username: string) => void
  seedTo: (tab: WechatTab, query: string) => void
  settingsOpen: boolean
  openSettings: (section?: string) => void
}

/** Persistent data-panel sidebar: brand, global search, navigation groups, settings. */
function DataPanelSidebar({
  apiStatus,
  active,
  navOpen,
  setNavOpen,
  navMore,
  navRef,
  updateNavMore,
  setChatTarget,
  setMomentAuthor,
  setActive,
  searchQuery,
  setSearchQuery,
  searchOpen,
  setSearchOpen,
  searchInputRef,
  searchLoading,
  searchResults,
  gsQuery,
  openChat,
  openMoments,
  seedTo,
  settingsOpen,
  openSettings,
}: DataPanelSidebarProps): React.JSX.Element {
  return (
    <aside className={css.sidebar} data-open={navOpen || undefined}>
      <div className={css.navBrand} title="Super Time">
        <span className={css.navBrandLogo}>
          <BrandAvatar online={apiStatus === 'online'} />
        </span>
        <span className={css.navBrandText}>
          <BrandTitle />
        </span>
      </div>

      <div className={css.navSearch}>
        <GlobalSearch
          value={searchQuery}
          onChange={setSearchQuery}
          open={searchOpen}
          onOpenChange={setSearchOpen}
          inputRef={searchInputRef}
        >
          <GlobalSearchResults
            query={gsQuery}
            loading={searchLoading}
            results={searchResults}
            onClose={() => { setSearchOpen(false) }}
            onOpenSession={openChat}
            onOpenMoments={openMoments}
            onSeed={seedTo}
          />
        </GlobalSearch>
      </div>

      <button
        type="button"
        className={css.navToggle}
        onClick={() => setNavOpen((value) => !value)}
        title={navOpen ? '收起导航' : '展开导航'}
        aria-label={navOpen ? '收起导航' : '展开导航'}
        aria-expanded={navOpen}
      >
        <IconNavToggle open={navOpen} />
        <span className={css.navLabel}>{navOpen ? '收起导航' : '展开导航'}</span>
      </button>

      <div
        className={css.navWrap}
        data-more-top={navMore.top || undefined}
        data-more-bottom={navMore.bottom || undefined}
      >
        <nav ref={navRef} className={css.nav} onScroll={updateNavMore}>
          {NAV_GROUPS.map((group) => {
            const items = group.items.filter((item) => !item.hidden && item.tab !== 'settings')
            if (items.length === 0) return null
            return (
              <div key={group.label} className={css.navGroup}>
                <div className={css.navGroupLabel}>{group.label}</div>
                {items.map((item) => (
                  <button
                    key={item.tab}
                    type="button"
                    className={css.navItem}
                    data-guide={'nav-' + item.tab}
                    data-active={active === item.tab || undefined}
                    onClick={() => {
                      setChatTarget(null)
                      setMomentAuthor(null)
                      setActive(item.tab)
                    }}
                    title={item.label}
                  >
                    {(() => {
                      const isFilled = item.icon.startsWith('<g')
                      return (
                        <svg className={css.navIcon} viewBox="0 0 24 24" width="17" height="17" fill={isFilled ? "currentColor" : "none"} stroke={isFilled ? "none" : "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <g dangerouslySetInnerHTML={{ __html: item.icon }} />
                        </svg>
                      )
                    })()}
                    <span className={css.navLabel}>{item.label}</span>
                  </button>
                ))}
              </div>
            )
          })}
        </nav>
        {navMore.top && (
          <span className={css.navHint} data-dir="up" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M18 15l-6-6-6 6" /></svg>
          </span>
        )}
        {navMore.bottom && (
          <span className={css.navHint} data-dir="down" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>
          </span>
        )}
      </div>
      <SidebarFooter settingsOpen={settingsOpen} onOpenSettings={openSettings} />
    </aside>
  )
}

interface DataPanelSettingsDialogProps {
  open: boolean
  onClose: () => void
  initialSection: string | undefined
  onNavigateOut: (tab: string) => void
  onOpenChat: (username: string, localId?: number) => void
}

function DataPanelSettingsDialog({
  open,
  onClose,
  initialSection,
  onNavigateOut,
  onOpenChat,
}: DataPanelSettingsDialogProps): React.JSX.Element {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      className={css.settingsDialog}
      title={(
        <span className={css.settingsDialogTitle}>
          设置
          <span className={css.settingsDialogDesc}>{runtimeCapabilities().isBrowser && runtimeCapabilities().desktopEquivalent !== true ? '手机这一侧能看的只有数据边界 · 其余各节要在电脑上完成' : '配置向导 · 智能与隐私 · 授权与更新 · 维护与自检 · 高级'}</span>
        </span>
      )}
    >
      <div className={css.settingsDialogBody}>
        <SettingsPanelGate
          inDialog
          initialSection={initialSection}
          onNavigateOut={onNavigateOut}
          onOpenChat={onOpenChat}
        />
      </div>
    </Dialog>
  )
}

/**
 * 深链 hash 的浏览器侧同步（hashchange / 前进后退）。
 *
 * 抽成模块级 hook 是为了让主组件贴着函数体棘轮：这里只做事件订阅，
 * 切换口径仍与 `setActive` / `dialogSectionOf` 共用一套判断。
 * @param setActive - 页签 setter（已含原型键白名单）。
 * @param setSection - 设置弹窗落节 setter。
 * @param setSettingsOpen - 设置弹窗开关 setter。
 */
function useHashNavigation(
  setActive: React.Dispatch<React.SetStateAction<WechatTab>>,
  setSection: React.Dispatch<React.SetStateAction<string | undefined>>,
  setSettingsOpen: React.Dispatch<React.SetStateAction<boolean>>,
): void {
  useEffect(() => {
    const syncFromHash = (): void => {
      const raw = typeof location === 'undefined' ? '' : location.hash.replace('#', '')
      const section = dialogSectionOf(raw)
      if (section !== undefined) { setSection(section); setSettingsOpen(true); return }
      const tab = tabFromHash(raw)
      if (tab === null) return
      setSettingsOpen(false)
      setActive(tab)
    }
    window.addEventListener('hashchange', syncFromHash)
    window.addEventListener('popstate', syncFromHash)
    return () => { window.removeEventListener('hashchange', syncFromHash); window.removeEventListener('popstate', syncFromHash) }
  }, [setActive, setSection, setSettingsOpen])
}

/**
 * Render the WeChat data panel shell.
 * @returns the data panel element tree.
 */
export function WechatDataPanel(): React.JSX.Element {
  /** #settings / #privacytrust / #health 深链直接开弹窗落节；#privacy / #oplog 反过来留主内容区（只读视图）不开弹窗。 */
  const initialHash = typeof location !== 'undefined' ? location.hash.replace('#', '') : ''
  const initialSection = dialogSectionOf(initialHash)
  const [active, setActiveState] = useState<WechatTab>(() => (initialSection === undefined ? tabFromHash(initialHash) : null) ?? 'overview')
  /** 「数据配置」以弹窗呈现（详见 renderTab 上方的说明），settingsSection 决定它开在哪一节。 */
  const [settingsOpen, setSettingsOpen] = useState(() => initialSection !== undefined)
  const [settingsSection, setSettingsSection] = useState<string | undefined>(() => initialSection)
  const setActive = useCallback((t: WechatTab): void => {
    // 原型键（#toString / #__proto__）在运行时可能是字符串，绝不能进入 state / 写入 hash。
    if (!isWechatTab(t)) return
    setActiveState(t)
    try {
      // replaceState 不触发 hashchange（避免和下面的事件监听互相拉扯），也不会为切页签堆历史。
      if (typeof location !== 'undefined' && location.hash.slice(1) !== t) history.replaceState(null, '', '#' + t)
    } catch { /* hash 写入失败可忽略 */ }
  }, [])
  /** 浏览器前进/后退或手动改 hash：与 `setActive` 统一的页签/弹窗切换入口。 */
  useHashNavigation(setActiveState, setSettingsSection, setSettingsOpen)
  const apiStatus = useSyncExternalStore(subscribeApiStatus, getApiStatus)
  /** 导航栏展开态：开关按钮切换，**默认展开**（2026-09-30 起；理由见文件头，无持久化）。 */
  const [navOpen, setNavOpen] = useState(true)
  const {
    searchQuery, setSearchQuery, searchOpen, setSearchOpen, searchLoading,
    searchInputRef, searchResults, gsQuery,
  } = useGlobalSearchState(navOpen, setNavOpen)
  /** 导航轨滚动感知：滚动条已隐藏（scrollbar-width:none），改用「边缘渐隐 + 箭头」
   *  告诉用户上/下方向还有条目。top=true 表示上方有被滚出的内容。 */
  const navRef = useRef<HTMLElement | null>(null)
  const [navMore, setNavMore] = useState({ top: false, bottom: false })
  const updateNavMore = useCallback((): void => {
    const el = navRef.current
    if (!el) return
    const top = el.scrollTop > 4
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight > 4
    setNavMore(prev => (prev.top === top && prev.bottom === bottom) ? prev : { top, bottom })
  }, [])
  /** 布局变化点都要重算：挂载后（字体加载完高度才稳定）、展开/折叠切换（组标签
   *  显隐改变内容高度）、窗口尺寸变化（nav 视口高度变化）。 */
  useEffect(() => {
    const el = navRef.current
    if (!el) return
    let frame = 0
    const scheduleUpdate = (): void => {
      if (frame !== 0) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = 0
        updateNavMore()
      })
    }
    scheduleUpdate()
    const t = setTimeout(updateNavMore, 500) // 字体晚到兜底
    const ro = new ResizeObserver(scheduleUpdate)
    ro.observe(el)
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      clearTimeout(t)
      ro.disconnect()
    }
  }, [updateNavMore, navOpen])
  const [chatTarget, setChatTarget] = useState<ChatTarget | null>(null)
  const [portraitFocus, setPortraitFocus] = useState<string | null>(null)
  const chatTargetNonceRef = useRef(0)
  const [momentAuthor, setMomentAuthor] = useState<string | null>(null)
  useReleaseImagesOnTab(active, chatTarget?.username) // W3-10.1：切页签释放看不见的图片槽（语义表见 use-release-images-on-tab.ts）
  /**
   * 打开「数据配置」弹窗。
   *
   * 为什么改弹窗：这个界面是"一次性把账号/密钥/图片/语音配好"的流程型页面，
   * 拆成主内容区的一个页签时，用户配完还得再切回去，看不到自己在哪一页。
   * 弹窗形式下主内容区留在原处，关掉就回到原视图。
   */
  const openSettings = useCallback((section?: string): void => {
    setChatTarget(null)
    setMomentAuthor(null)
    setSettingsSection(section)
    setSettingsOpen(true)
  }, [])
  /**
   * 导航入口统一走这里。
   *
   * 落进 DIALOG_SECTION_OF 的 tab（数据配置 / 数据边界与出网 / 隐私体检）改为开弹窗
   * 并指定节；其余照旧切换主内容区页签。
   */
  const navigate = useCallback((t: WechatTab): void => {
    const section = dialogSectionOf(t)
    if (section !== undefined) { openSettings(section); return }
    setActive(t)
  }, [openSettings, setActive])
  /** Cross-panel navigation: jump to the chats tab and open/locate a session. */
  const openChat = useCallback((username: string, localId?: number): void => {
    const normalized = username.trim()
    if (!normalized) return
    const nonce = Math.max(Date.now(), chatTargetNonceRef.current + 1)
    chatTargetNonceRef.current = nonce
    const target: ChatTarget = { username: normalized, nonce }
    if (localId !== undefined && Number.isFinite(localId)) target.localId = localId
    setChatTarget(target)
    setActive('chats')
  }, [])
  const openPortrait = useCallback((username: string): void => {
    const normalized = username.trim()
    if (normalized) { setPortraitFocus(normalized); setActive('portraits') }
  }, [])
  /** 外部跳转意图已经被消息面板消费，清掉它，避免分段切换重挂时再次打开旧会话。 */
  const onChatTargetHandled = useCallback((nonce: number): void => {
    setChatTarget(current => current?.nonce === nonce ? null : current)
  }, [])

  /**
   * 问答引用 → 知识库文件：切到「知识库 · 文件」分段并就地选中那一份文件。
   *
   * 与 `openChat` 同形态（定点跳转 = 记目标 + 切页签），但目标有**两个**字段：
   * 文件 id 是全局自增的，只带 `fileId` 切库之后会把用户送到另一个库里的同号文件。
   * 先 `setActiveKb` 再导航 —— 文件面板的取数与首帧缓存都按当前库算，
   * 顺序反了它会拿旧库去查，列表里根本没有这一条。
   */
  const [kbFocus, setKbFocus] = useState<{ fileId: number; nonce: number } | null>(null)
  const openKbFile = useCallback((kbId: number, fileId: number): void => {
    setActiveKb(kbId)
    setKbFocus({ fileId, nonce: Date.now() })
    setActive('kbfiles')
  }, [setActive])

  /**
   * 弹窗里装不下的跳转（如「文件资产 / 存储分析」）：关掉弹窗，再走正常导航切主内容区。
   * 装得下的那几节由 SettingsPanel 内部直接切节，不会走到这里。
   */
  const navigateFromDialog = useCallback((tab: string): void => {
    setSettingsOpen(false)
    navigate(tab as WechatTab)
  }, [navigate])

  /**
   * 弹窗里的「跳转 ›」（2026-10-17 隐私体检迁进弹窗后新增）：**先关弹窗再跳会话**。
   *
   * 为什么不能直接用 `openChat`：它只切主内容区，弹窗还开着会盖住刚跳过去的会话 ——
   * 用户看到的是「点了没反应」。与 `navigateFromDialog` 同款打法（先关再跳）。
   */
  const openChatFromDialog = useCallback((username: string, localId?: number): void => {
    setSettingsOpen(false)
    openChat(username, localId)
  }, [openChat])

  /**
   * 全局搜索命中 → 切到目标页签并把关键词种进去（面板靠 `nonce` 变化重新种入）。
   * 刻意保留全局搜索框里已输入的内容（不清空）：用户可能还想看下一组命中。
   */
  const [seed, setSeed] = useState<SearchSeed | null>(null)
  const seedTo = useCallback((tab: WechatTab, q: string): void => {
    setSeed({ tab, q, nonce: Date.now() })
    setActive(tab)
  }, [setActive])

  /** Cross-panel navigation: jump to the moments tab filtered by one author. */
  const openMoments = useCallback((username: string): void => {
    setMomentAuthor(username || null)
    setActive('moments')
  }, [])

  useEffect(() => {
    void checkApiHealth()
    // 轻量配置只取 db_dir：目录指纹用于渲染缓存命名与保活重置，不在这里读密钥。
    void apiGetWechatConfig().then((c) => { setDataDirIdentity(c.db_dir) }).catch(() => { /* 读不到就保持空指纹 */ })
  }, [])

  const activePanel = useMemo(
    () => renderTab(active, navigate, openChat, chatTarget, onChatTargetHandled, openMoments, momentAuthor, () => { setMomentAuthor(null) }, openSettings, seed, openKbFile, kbFocus, openPortrait, portraitFocus),
    [active, navigate, openChat, chatTarget, onChatTargetHandled, openMoments, momentAuthor, openSettings, seed, openKbFile, kbFocus, openPortrait, portraitFocus],
  )
  const keepAlivePanel = useKeepAlivePanel(active, activePanel)

  return (
    /* 根级边界：侧栏 / 顶栏 / 弹窗任何一处渲染期抛错都不许把整棵根树卸成白屏。
       主内容区还有自己的边界（见下），这里是最后一道。 */
    <ErrorBoundary label="微信数据">
    {/* ConfirmProvider 包在次外层：全应用共用一个应用内确认框实例。
        不用原生 window.confirm（系统白框、不跟主题、阻塞渲染进程）。 */}
    <ConfirmProvider>
    <div className={`${css.panel} ${compactCss.compactChrome}`}>
      {/* 顶栏已整体迁入左侧导航栏（2026-09）：品牌 / 全局搜索 / 主题 / 数据状态
          原先各占顶栏一段，那条 54px 的横条只服务这四件事，却永久占掉首屏高度；
          迁进常驻的导航栏后不再需要 `FoldableBar` 的展开/自动收起（以及它带来的
          inert 与裁剪两处坑）。搜索的结果面板改用 Portal 定位 ——
          因为 `.sidebar` 带 `overflow: hidden`，绝对定位的下拉会被裁掉。 */}

      {/* 主动提醒卡片（右下角悬浮）：新版本已下载可装 / 许可证临期。此前这两件事只在
          「设置」弹窗里能看到，用户不主动点进去就感知不到 —— 新版本静默装好，许可证则到期
          当天才由解锁页硬拦。悬浮而非顶栏横条：这两件事与当前在看哪一页无关，且不占版面。 */}
      <NoticeBanner onOpenLicense={() => { openSettings('license') }} />

      {/* 首次进入系统的配置向导卡（左下角悬浮）：把「还差哪几步、点一下去哪配」摆到眼前。
          它只是指路 —— 配置动作仍在设置里那几节完成（点某一步即打开设置并落到该节）。
          设置弹窗打开时传 open=false，免得压在弹窗上。 */}
      <SetupGuide open={!settingsOpen} onOpenStep={(k) => { openSettings(k) }} />
      <FeatureGuideHost onNavigate={navigate} />
      <MobileNavHost active={active} onSelect={(t) => { setChatTarget(null); setMomentAuthor(null); setActive(t) }} onOpenSettings={() => { openSettings() }} />
      <div className={css.body}>
        <DataPanelSidebar
          apiStatus={apiStatus}
          active={active}
          navOpen={navOpen}
          setNavOpen={setNavOpen}
          navMore={navMore}
          navRef={navRef}
          updateNavMore={updateNavMore}
          setChatTarget={setChatTarget}
          setMomentAuthor={setMomentAuthor}
          setActive={setActive}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          searchOpen={searchOpen}
          setSearchOpen={setSearchOpen}
          searchInputRef={searchInputRef}
          searchLoading={searchLoading}
          searchResults={searchResults}
          gsQuery={gsQuery}
          openChat={openChat}
          openMoments={openMoments}
          seedTo={seedTo}
          settingsOpen={settingsOpen}
          openSettings={openSettings}
        />
        <main className={css.content}>
          {/* 主内容区边界：按 active tab 重置错误态；keep-alive 的外层 key 只跟数据身份走，
              所以切页签不会重挂已缓存面板（否则滚动位置/搜索词会丢）。每个 pane 内部还有
              一层按 tab 的边界，见 keep-alive.tsx。 */}
          <ErrorBoundary label={tabLabelOf(active)} resetKey={active}>
            <Suspense fallback={<div className={css.loadingFallback}>正在加载面板…</div>}>
              {keepAlivePanel}
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>

      {/* 「设置」弹窗：主内容区保持原页，关闭（× / Esc / 点遮罩）后回到原处。
          面板自身不再画标题栏 —— 标题与关闭按钮由弹窗提供，避免两个标题叠在一起。 */}
      <DataPanelSettingsDialog
        open={settingsOpen}
        onClose={() => { setSettingsOpen(false) }}
        initialSection={settingsSection}
        onNavigateOut={navigateFromDialog}
        onOpenChat={openChatFromDialog}
      />

    </div>
    </ConfirmProvider>
    </ErrorBoundary>
  )
}
