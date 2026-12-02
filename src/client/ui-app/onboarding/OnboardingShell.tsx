/**
 * Super Time 多页面启动页（2026-10-19 微信化改版）
 *
 * 四页：首页 / 功能引导 / 使用说明 / 关于；之后是隐私同意与授权两道闸门。
 * 首次启动必须浏览全部介绍页；再次启动可跳过直接进入主界面。
 *
 * 版式（微信定调：简洁、克制、一致）：
 *   · 自适应单列 —— 内容列 max-width 760、超出上下滚动，不再有 1180×760 的固定舞台
 *     与等比缩放（那套「演示文稿感」已被删除）；
 *   · 只有一处品牌名（自绘标题栏），启动页顶部只留页面导航与主题切换；
 *   · 页脚只留「上一步 / 下一步（或进入系统）」+ 一行「第 X 步 / 共 N 步」，
 *     删掉进度环、进度点与 `STAGE 01/04` 这类英文装饰标签；
 *   · 背景/粒子/HUD/扫描线/渐变文字全部移除，只保留白卡 + 灰底 + 微信绿主按钮。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
// 启动页可能先于 WechatDataPanel 挂载，主题令牌需在此加载
import { getThemeMode, toggleThemeMode } from '@deepseek-ai/dsh-client-ui-wechat/theme'
import {
  ONBOARDING_PAGES,
  completeOnboarding,
  loadOnboardingState,
  markPageVisited,
  saveOnboardingState,
} from './store.ts'
import { LicenseAuthPanel, isLicenseUsable } from '../license/LicenseAuthPanel.tsx'
import type { LicenseStatus } from '../license/LicenseGate.tsx'
// 隐私同意是启动页的第五站（H14）：直接复用主界面那一屏，文案与守卫都是同一份，
// 不另写一个「精简版同意提示」（两份声明会漂，而这是给用户看的法律性文本）。
import { PrivacyConsentGate } from '../privacy/PrivacyConsentGate.tsx'
import { PRIVACY_VERSION } from '../privacy/consent.ts'
// 启动页（含最后一站「授权验证」也要能看到「有新版本可装 / 许可证即将到期」——
// 更新与到期是主进程的事，与「有没有进主界面」无关。这一屏没有设置弹窗，故不传 onOpenLicense。
import { NoticeBanner } from '@deepseek-ai/dsh-client-ui-wechat/notice'
import css from './onboarding.module.css'
import cssstage from './onboarding-stage.module.css'
import cssstages from './onboarding-stages.module.css'
// 2026-10-12 拆屏：四个内容页与舞台零件各归各的文件，本文件只留状态机与外壳。
// 四页仍然从这里**转出导出** —— `scripts/onboarding-ssr.tsx` 按这个路径导入它们，
// 拆分因此不改变那份冒烟的用法（也别改：它是这些页面唯一的渲染级判据）。
import { StageHead } from './stage-chrome.tsx'
import { AboutPage } from './pages/AboutPage.tsx'
import { FeaturesPage } from './pages/FeaturesPage.tsx'
import { HelpPage } from './pages/HelpPage.tsx'
import { HomePage } from './pages/HomePage.tsx'
import { CONSENT_STAGE, LICENSE_STAGE, SETUP_STAGE, licenseContinueAction, stepIntroStage, visibleIntroStage, type OnboardingStage, type RuntimeVersions } from './runtime.ts'
import { AccountSetup } from '@deepseek-ai/dsh-client-ui-wechat/host'

export { AboutPage, FeaturesPage, HelpPage, HomePage }
export type { RuntimeVersions }

export interface OnboardingShellProps {
  /** 完成或跳过后进入主界面。 */  onComplete: () => void
  /**
   * `switch`：只打开账号配置，用来换成另一个已保留或新检测到的账号。
   * 不重看介绍页，也不清掉隐私同意。
   */
  mode?: 'intro' | 'switch'
  /**
   * 还没取得隐私同意时为 true：此时「隐私同意」排在「授权验证」**之前**，且没同意不算完成。
   *
   * 同意的**记录**仍由调用方（`ui-entry`）持有，这里只把它排进流程 —— 两处各存一份会漂。
   * 之所以排在这里而不是「授权之后再拦一道」：没有有效许可证的机器原本永远看不到同意屏
   * （授权失败就回启动页，走不到同意），而同意是合规前提，不能被商业闸门挡在后面（H14）。
   */
  requireConsent?: boolean
  /** 用户在同意的屏幕上点了「同意并继续」。不传则同意这一站不成立（见 `consentGate`）。 */
  onConsentAccepted?: () => void
  /** 点了「不同意并退出」。不传则屏幕上只给提示、不给退出按钮。 */
  onConsentExit?: () => void
}

export function OnboardingShell({
  onComplete, mode = 'intro', requireConsent = false, onConsentAccepted, onConsentExit,
}: OnboardingShellProps): React.JSX.Element {
  /**
   * 同意这一站是否成立：调用方既要求同意、又给了「同意之后做什么」的回调。
   * 少了回调就没有任何出口，那时宁可把这一站整体撤掉，也不能把人永久关在门外。
   * 定义在 `useState` 之前，是因为初始阶段也要按它来定（否则未接线时会停在出不去的同意站）。
   */
  const consentGate = requireConsent && onConsentAccepted !== undefined
  const [state, setState] = useState(() => loadOnboardingState())
  /**
   * 当前阶段。首启一律从「首页」开始 —— 先介绍是什么、有什么，最后才要许可证；
   * 只有「启动页已完成、再次被拉回来纯粹是因为闸门没过」才直接落到最后一站。
   */
  const [requestedPage, setPage] = useState<OnboardingStage>(() => (
    !state.completed ? 'home' : consentGate ? CONSENT_STAGE : LICENSE_STAGE
  ))
  const [versions, setVersions] = useState<RuntimeVersions | null>(null)
  const [theme, setTheme] = useState(() => getThemeMode())
  const [lic, setLic] = useState<LicenseStatus | null>(null)
  const bodyRef = useRef<HTMLElement | null>(null)
  /** 滚轮翻页冷却：一次手势只切一页，避免触控板惯性连翻。 */
  const wheelLockRef = useRef(false)
  const wheelAccRef = useRef(0)

  // 用 requireConsent 而不是 consentGate：就算调用方漏接同意回调，也不能放行。
  const continueAction = licenseContinueAction(state, requireConsent, isLicenseUsable(lic))
  const setupReady = continueAction === 'setup'
  const page = mode === 'switch' ? SETUP_STAGE : visibleIntroStage(requestedPage, consentGate, setupReady)
  const onLicenseStage = page === LICENSE_STAGE
  const onConsentStage = page === CONSENT_STAGE
  const onSetupStage = page === SETUP_STAGE
  const pageOrder = useMemo<OnboardingStage[]>(
    () => mode === 'switch'
      ? [SETUP_STAGE]
      : [...ONBOARDING_PAGES.map((p) => p.id), ...(consentGate ? [CONSENT_STAGE] : []), LICENSE_STAGE,
        ...(state.completed ? [] : [SETUP_STAGE])],
    [consentGate, mode, state.completed],
  )
  const pageIndex = Math.max(0, pageOrder.indexOf(page))

  // 切换账号由宿主的 LicenseGate 包裹；不重复发授权状态请求。
  useEffect(() => {
    if (mode === 'switch') return
    let cancelled = false
    const api = window.electronAPI?.license
    if (!api?.status) {
      setLic({ state: 'error', licensed: false, reason: 'license_api_missing' })
      return
    }
    void api.status().then((s: LicenseStatus) => {
      if (!cancelled) setLic(s)
    }).catch((err: Error) => {
      if (!cancelled) setLic({ state: 'error', licensed: false, reason: err.message })
    })
    return () => { cancelled = true }
  }, [mode])

  useEffect(() => {
    if (mode === 'switch') return
    const api = window.electronAPI
    if (!api?.getVersions) return
    void api.getVersions().then((v: RuntimeVersions) => {
      if (v) setVersions(v)
    }).catch(() => { /* 版本信息非关键 */ })
  }, [mode])

  // 进入某页即记为已浏览（首启强制覆盖全部页）；同意与授权是闸门，不是内容页，不记录
  useEffect(() => {
    if (page === LICENSE_STAGE || page === CONSENT_STAGE || page === SETUP_STAGE) return
    setState((prev) => {
      const next = markPageVisited(prev, page)
      if (next === prev) return prev
      saveOnboardingState(next)
      return next
    })
  }, [page])

  // 切页后回到内容区顶部
  useEffect(() => {
    bodyRef.current?.scrollTo?.({ top: 0 })
  }, [page])

  const stepBy = useCallback((delta: 1 | -1) => {
    if (mode === 'intro') setPage((requested) => stepIntroStage(requested, delta, pageOrder, consentGate, setupReady))
  }, [mode, consentGate, pageOrder, setupReady])

  /**
   * 滚轮翻页：内容区能滚且未到顶/底时优先滚内容；
   * 已到边或内容不可滚时，累计足够 deltaY 后切上/下一页。
   */
  useEffect(() => {
    const shell = bodyRef.current?.parentElement
    if (!shell) return

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return
      // 同意站上的滚轮归同意屏自己：那份声明比屏幕长，滚轮被抢走就读不完，
      // 而「没读完就点同意」不叫显式同意。这一站的前进只由它自己的按钮决定。
      if (page === CONSENT_STAGE || page === SETUP_STAGE) return
      const body = bodyRef.current
      if (!body) return

      const maxScroll = body.scrollHeight - body.clientHeight
      const atTop = body.scrollTop <= 1
      const atBottom = body.scrollTop >= maxScroll - 1
      const scrollingDown = e.deltaY > 0
      const scrollingUp = e.deltaY < 0

      // 内容还可滚：交给浏览器，不切页
      if (maxScroll > 2 && !((scrollingDown && atBottom) || (scrollingUp && atTop))) {
        return
      }

      e.preventDefault()
      if (wheelLockRef.current) return

      wheelAccRef.current += e.deltaY
      const THRESHOLD = 40
      if (Math.abs(wheelAccRef.current) < THRESHOLD) return

      const dir = wheelAccRef.current > 0 ? 1 : -1
      wheelAccRef.current = 0
      wheelLockRef.current = true
      window.setTimeout(() => { wheelLockRef.current = false }, 420)

      stepBy(dir > 0 ? 1 : -1)
    }

    shell.addEventListener('wheel', onWheel, { passive: false })
    return () => { shell.removeEventListener('wheel', onWheel) }
  }, [page, stepBy])

  const goPage = useCallback((id: OnboardingStage) => {
    setPage(visibleIntroStage(id, consentGate, setupReady))
  }, [consentGate, setupReady])

  /** 同意站只由它自己那两个按钮决定（滚轮已在这一站让位，见 wheel effect）。 */
  const acceptConsentHere = useCallback(() => { onConsentAccepted?.() }, [onConsentAccepted])

  const goPrev = useCallback(() => stepBy(-1), [stepBy])

  const goNext = useCallback(() => stepBy(1), [stepBy])

  const continueFromLicense = useCallback(() => {
    if (mode !== 'intro' || !onLicenseStage) return
    if (continueAction === 'setup') goNext()
    else if (continueAction === 'enter') onComplete()
  }, [mode, onLicenseStage, continueAction, goNext, onComplete])

  const finishSetup = useCallback(() => {
    if (mode === 'switch') { onComplete(); return }
    if (!onSetupStage || !setupReady) return
    setState(completeOnboarding(state))
    onComplete()
  }, [mode, onSetupStage, setupReady, onComplete, state])

  // 翻页快捷键只归介绍和授权页；不能代替账号保存，也不抢账号表单的按键。
  useEffect(() => {
    if (onSetupStage) return
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (e.defaultPrevented || tag === 'INPUT' || tag === 'TEXTAREA') return
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault()
        goNext()
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault()
        goPrev()
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && onLicenseStage) {
        e.preventDefault()
        continueFromLicense()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [goNext, goPrev, onSetupStage, onLicenseStage, continueFromLicense])

  const toggleTheme = useCallback(() => {
    toggleThemeMode()
    setTheme(getThemeMode())
  }, [])

  return (
    <div className={cssstage.stage} data-theme={theme}>
      <div className={cssstage.shell}>
        {/* 主动提醒（右下角悬浮）：启动页上也要能看到「有新版本可装 / 许可证即将到期」。
            同意站除外 —— `PrivacyConsentGate` 自己带一份，两个 fixed 堆叠在同一角上会叠成
            两张一样的卡（点掉一张还剩一张，看起来像「关闭」坏了）。 */}
        {!onConsentStage ? <NoticeBanner /> : null}

        <header className={cssstage.top}>
          <div className={cssstage.topInner}>
            <nav className={cssstage.tabs} aria-label="启动页导航">
              {mode === 'intro' ? ONBOARDING_PAGES.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`${css.tab}${page === p.id ? ` ${css.tabActive}` : ''}`}
                  onClick={() => goPage(p.id)}
                  aria-current={page === p.id ? 'page' : undefined}
                >
                  {p.label}
                </button>
              )) : null}
              {/* 同意这一站只在还缺同意时出现；同意了就直接消失（不必留着让人回来看一份已生效的声明）。 */}
              {mode === 'intro' && consentGate ? (
                <button
                  type="button"
                  className={`${css.tab}${onConsentStage ? ` ${css.tabActive}` : ''}`}
                  onClick={() => goPage(CONSENT_STAGE)}
                  aria-current={onConsentStage ? 'page' : undefined}
                >
                  隐私同意
                </button>
              ) : null}
              {/* 首次配置在同意和授权之后；恢复授权不要求重新配置。 */}
              {mode === 'intro' ? (
                <button
                  type="button"
                  className={`${css.tab}${onLicenseStage ? ` ${css.tabActive}` : ''}`}
                  onClick={() => goPage(LICENSE_STAGE)}
                  aria-current={onLicenseStage ? 'page' : undefined}
                >
                  授权验证
                </button>
              ) : null}
              {mode === 'switch' || !state.completed ? (
                <button
                  type="button"
                  className={`${css.tab}${onSetupStage ? ` ${css.tabActive}` : ''}`}
                  onClick={() => goPage(SETUP_STAGE)}
                  disabled={mode === 'intro' && !setupReady}
                  aria-current={onSetupStage ? 'page' : undefined}
                  autoFocus={mode === 'switch'}
                >
                  账号配置
                </button>
              ) : null}
            </nav>
            <button
              type="button"
              className={cssstage.toolBtn}
              onClick={toggleTheme}
              title={theme === 'light' ? '切换到深色' : '切换到浅色'}
              aria-label="切换主题"
            >
              {theme === 'light' ? '深色' : '浅色'}
            </button>
          </div>
        </header>

        <main className={cssstage.body} ref={bodyRef}>
          {onConsentStage ? (
            /* 同意站：页头交给统一的 `StageHead`，同意屏自己只管「单列滚动 + 底部同意条」。
               ⚠️ 这里不用 `.page`：同意屏内部需要一条确定的高度链
               （`.body` → `.consentPage` → `.shell` → 滚动区 → 同意条），
               `.consentPage` 的 `height: 100%` 负责把它钉在内容区高度上。 */
            <div className={css.consentPage}>
              <StageHead
                title="隐私与数据边界"
                lead={`开始之前，请确认你了解它会读什么、会往哪里发。完整声明见 docs/PRIVACY.md（声明版本 v${PRIVACY_VERSION}）。`}
              />
              {/* `embedded`：页头由上面的 StageHead 给，本组件只排正文 + 同意条。
                  独立整屏（声明升版后的重新同意）走默认值，自己渲染页头并填满 #root。 */}
              <PrivacyConsentGate embedded onAccepted={acceptConsentHere} onExit={onConsentExit} />
            </div>
          ) : onLicenseStage ? (
            /* 授权站与同意站同一套骨架：`StageHead` 页头 + 铺满型容器。
               面板内部两栏（左栏状态 / 右栏操作），这里只负责给它一条确定的高度链。 */
            <div className={`${css.consentPage} ${css.widePage}`}>
              <StageHead
                title="License 授权验证"
                lead="已经拿到厂商签发的许可证就直接导入；没有就先导出「激活请求」交给签发方。首启时请浏览全部介绍页，验证授权后继续账号配置。"
              />
              <LicenseAuthPanel
                status={lic}
                compact
                onStatusChange={(next) => {
                  setLic(next)
                }}
              />
            </div>
          ) : onSetupStage ? (
            <AccountSetup
              fresh={mode !== 'switch'}
              submitLabel={mode === 'switch' ? '完成并切换到此账号' : '完成配置'}
              onFinished={finishSetup}
              onCancel={mode === 'switch' ? onComplete : undefined}
            />
          ) : (
            <>
              {page === 'home' && <HomePage onExplore={() => goPage('features')} />}
              {page === 'features' && <FeaturesPage />}
              {page === 'help' && <HelpPage />}
              {page === 'about' && <AboutPage versions={versions} />}
            </>
          )}
        </main>

        <footer className={cssstage.footer}>
          <div className={cssstage.footerInner}>
            <span className={cssstages.progressText}>{`第 ${pageIndex + 1} 步 / 共 ${pageOrder.length} 步`}</span>
            {mode === 'intro' && <div className={cssstages.actions}>
              <button
                type="button"
                className={`${css.btn} ${css.btnGhost}`}
                onClick={goPrev}
                disabled={pageIndex <= 0}
              >
                上一步
              </button>
              {onConsentStage ? (
                /* 这一站不给「下一步」：能往前走的只有同意屏自己的「同意并继续」。
                   留着一颗点了没用的按钮，比不给按钮更糟（人会以为它坏了）。 */
                null
              ) : onSetupStage ? (
                null
              ) : pageIndex < pageOrder.length - 1 ? (
                <button type="button" className={`${css.btn} ${css.btnPrimary}`} onClick={onLicenseStage ? continueFromLicense : goNext} disabled={onLicenseStage && !setupReady}>
                  {onLicenseStage ? '继续账号配置' : '下一步'}
                </button>
              ) : (
                <button
                  type="button"
                  className={`${css.btn} ${css.btnPrimary}`}
                  onClick={continueFromLicense}
                  disabled={continueAction !== 'enter'}
                >
                  进入系统
                </button>
              )}
            </div>}
          </div>
        </footer>
      </div>
    </div>
  )
}
