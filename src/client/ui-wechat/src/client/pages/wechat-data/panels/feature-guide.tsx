/**
 * 功能操作引导。
 *
 * 侧栏「操作引导」打开目录。选中一项后，用聚光灯标出真实按钮：
 * 点中高亮处进入下一步，填写步骤则由卡片上的「下一步」推进。随时可以结束。
 */
import { useEffect, useState } from 'react'
import type { WechatTab } from '../nav-config.ts'
import { FEATURE_GUIDES, guideById, nextIndexAfterClick, type GuideStep } from './feature-guides.ts'
import { holeStyle, placeGuideCard, placeGuideMenu, type GuideRect } from './feature-guide-place.ts'
import css from './feature-guide.module.css'

const OPEN_EVENT = 'super-time:feature-guides'

/** 点击留在引导卡片上，不冒泡到 document。模态抽屉会把冒到 document 的点击当成点到外面并关闭。 */
function keepGuidePointer(event: { stopPropagation: () => void }): void {
  event.stopPropagation()
}

function sameRect(prev: GuideRect | null, next: GuideRect): boolean {
  return prev !== null
    && prev.top === next.top
    && prev.left === next.left
    && prev.width === next.width
    && prev.height === next.height
}

export function requestFeatureGuides(): void {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT))
}

export function FeatureGuideHost(props: {
  onNavigate: (tab: WechatTab) => void
}): React.JSX.Element | null {
  const [picker, setPicker] = useState(false)
  const [anchor, setAnchor] = useState<GuideRect | null>(null)
  const [guideId, setGuideId] = useState('')
  const [index, setIndex] = useState(0)
  const [box, setBox] = useState<GuideRect | null>(null)
  const guide = guideById(guideId)
  const step = guide?.steps[index]
  const stepId = step?.id ?? ''
  const [boxedStep, setBoxedStep] = useState(stepId)
  if (boxedStep !== stepId) {
    setBoxedStep(stepId)
    setBox(null)
  }
  const done = guide !== undefined && index >= guide.steps.length
  const liveTarget = step !== undefined && step.target !== '' ? document.querySelector(step.target) : null
  const targetMissing = !done && step !== undefined && step.target !== '' && liveTarget === null
  const waitingForTarget = targetMissing && step.waitForTarget === true

  useEffect(() => {
    const open = (): void => {
      const node = document.querySelector('[data-guide-anchor="feature-guides"]')
      const rect = node?.getBoundingClientRect()
      setAnchor(rect === undefined
        ? null
        : { top: rect.top, left: rect.left, width: rect.width, height: rect.height })
      setPicker(true)
    }
    window.addEventListener(OPEN_EVENT, open)
    return () => { window.removeEventListener(OPEN_EVENT, open) }
  }, [])

  useEffect(() => {
    if (step === undefined || step.advance !== 'click') return
    const onClick = (event: MouseEvent): void => {
      const node = event.target instanceof Element ? event.target : null
      const next = guide === undefined ? null : nextIndexAfterClick(guide.steps, index, node)
      if (next !== null) setIndex(next)
    }
    document.addEventListener('click', onClick, true)
    return () => { document.removeEventListener('click', onClick, true) }
  }, [guide, index, step])

  useEffect(() => {
    if (step === undefined) return
    let alive = true
    let seen: Element | null = null
    const measure = (): void => {
      if (!alive) return
      const node = step.target === '' ? null : document.querySelector(step.target)
      if (node === null) {
        seen = null
        setBox((prev) => (prev === null ? prev : null))
        return
      }
      if (node !== seen) {
        seen = node
        node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
      const rect = node.getBoundingClientRect()
      const next = { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
      setBox((prev) => (sameRect(prev, next) ? prev : next))
    }
    measure()
    const timer = window.setInterval(measure, 400)
    const observer = new MutationObserver(measure)
    observer.observe(document.body, { childList: true, subtree: true })
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => {
      alive = false
      window.clearInterval(timer)
      observer.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
    }
  }, [step])

  if (picker) {
    return <GuidePicker anchor={anchor} onClose={() => { setPicker(false) }} onStart={(id) => {
      setPicker(false)
      setGuideId(id)
      setIndex(0)
    }} />
  }
  if (guide === undefined) return null
  return (
    <GuideCard
      title={done ? '引导完成' : step?.title ?? ''}
      body={done
        ? '规则是否启用看「发送规则」，有没有发出去看「发送记录」。'
        : step?.body ?? ''}
      kicker={done ? guide.title : String(index + 1) + ' / ' + String(guide.steps.length)}
      missing={targetMissing ? (step.missing ?? '这一步的按钮还没出现。') : ''}
      box={done ? null : box}
      canBack={!done && index > 0 || done}
      primary={done ? '完成' : waitingForTarget ? '等待出现' : '下一步'}
      primaryDisabled={waitingForTarget}
      onBack={() => {
        if (done) {
          setIndex(guide.steps.length - 1)
          return
        }
        const previous = guide.steps[index - 1]
        if (previous?.tab !== undefined) props.onNavigate(previous.tab)
        setIndex((value) => Math.max(0, value - 1))
      }}
      onPrimary={() => {
        if (done) {
          setGuideId('')
          return
        }
        if (waitingForTarget) return
        if (step?.tab !== undefined) props.onNavigate(step.tab)
        setIndex((value) => value + 1)
      }}
      onClose={() => { setGuideId('') }}
    />
  )
}

function GuidePicker(props: {
  anchor: GuideRect | null
  onClose: () => void
  onStart: (id: string) => void
}): React.JSX.Element {
  const place = placeGuideMenu(props.anchor, window.innerWidth, window.innerHeight)
  useEffect(() => {
    const onPointer = (event: MouseEvent): void => {
      const node = event.target instanceof Element ? event.target : null
      if (node?.closest('[data-guide-popover="feature-guides"]') !== null) return
      if (node?.closest('[data-guide-anchor="feature-guides"]') !== null) return
      props.onClose()
    }
    document.addEventListener('mousedown', onPointer)
    return () => { document.removeEventListener('mousedown', onPointer) }
  }, [props.onClose])
  return (
    <section
      className={css.picker}
      data-guide-popover="feature-guides"
      role="dialog"
      aria-label="操作引导"
      style={{ left: place.left, bottom: place.bottom, width: place.width, maxHeight: place.maxHeight }}
      onPointerDown={keepGuidePointer}
    >
      <p className={css.kicker}>操作引导</p>
      <h2 className={css.title}>选择要跟着做的功能</h2>
      <p className={css.body}>高亮的是页面上的真实按钮。点中它会进入下一步，也可以随时结束。</p>
      <ul className={css.guideList}>
        {FEATURE_GUIDES.map((guide) => (
          <li key={guide.id}>
            <button type="button" className={css.guideBtn} onClick={() => { props.onStart(guide.id) }}>
              {guide.title}
              <div className={css.done}>{guide.summary}</div>
            </button>
          </li>
        ))}
      </ul>
      <div className={css.actions}>
        <button type="button" onClick={props.onClose}>关闭</button>
      </div>
    </section>
  )
}

function GuideCard(props: {
  kicker: string
  title: string
  body: string
  missing: string
  box: GuideRect | null
  canBack: boolean
  primary: string
  primaryDisabled?: boolean
  onBack: () => void
  onPrimary: () => void
  onClose: () => void
}): React.JSX.Element {
  const point = placeGuideCard(
    props.box,
    window.innerWidth,
    window.innerHeight,
  )
  return (
    <>
      {props.box !== null && <div className={css.hole} style={holeStyle(props.box)} />}
      <section
        className={css.card}
        data-guide-popover="feature-guides"
        role="dialog"
        aria-label="操作引导"
        style={{ top: point.top, left: point.left }}
        onPointerDown={keepGuidePointer}
      >
        <p className={css.kicker}>{props.kicker}</p>
        <h2 className={css.title}>{props.title}</h2>
        <p className={css.body}>{props.body}</p>
        {props.missing !== '' && <p className={css.missing}>{props.missing}</p>}
        <div className={css.actions}>
          {props.canBack && <button type="button" onClick={props.onBack}>上一步</button>}
          <button type="button" onClick={props.onClose}>结束</button>
          <button type="button" data-primary="true" disabled={props.primaryDisabled === true} onClick={props.onPrimary}>{props.primary}</button>
        </div>
      </section>
    </>
  )
}

export type { GuideStep }
