/**
 * `kit.tsx` 的「浮层与分段：Tabs / Segmented / Drawer / Dialog 及 Esc、焦点两个钩子」部分（M21 拆分）。
 *
 * 从原模块原样搬出，**行为逐字节不变**；原文件继续以 `export *` 转发
 * ⇒ 所有既有 import 一行都不用改。
 *
 * @module kit-overlay
 */

import * as React from 'react'
import { forwardRef, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import * as TabsPrimitive from '@radix-ui/react-tabs'
import * as ToggleGroup from '@radix-ui/react-toggle-group'
import overlayCss from './kit-overlay.module.css'

function CloseIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  )
}

/** 胶囊标签页（Radix Tabs 样式化）。 */
export function Tabs({ tabs, value, onChange, children }: {
  tabs: ReadonlyArray<{ value: string; label: React.ReactNode }>
  value: string
  onChange: (value: string) => void
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <TabsPrimitive.Root className={overlayCss.tabs} value={value} onValueChange={onChange}>
      <TabsPrimitive.List className={overlayCss.tabList}>
        {tabs.map(t => (
          <TabsPrimitive.Trigger key={t.value} className={overlayCss.tabTrigger} value={t.value}>
            {t.label}
          </TabsPrimitive.Trigger>
        ))}
      </TabsPrimitive.List>
      {children}
    </TabsPrimitive.Root>
  )
}

/** 分段选择器（Radix ToggleGroup 样式化，单选）。 */
export function Segmented({ options, value, onChange, ariaLabel }: {
  options: ReadonlyArray<{ value: string; label: React.ReactNode }>
  value: string
  onChange: (value: string) => void
  ariaLabel?: string
}): React.JSX.Element {
  /*
   * ⚠️ Radix `ToggleGroup` **不接受空字符串作为 item value**（2026-10-17 实测踩到）：
   * `''` 是它内部的「无选中」哨兵 —— 传 `value=''` 时它认为**没有任何项被选中**，
   * 于是「全部」这一项永远不高亮；点它时 Radix 认为「已经是空」，`onValueChange` 不再回调
   * ⇒ 表现为「**只能点一次**」（分段筛选与操作日志里的「全部」等）。
   *
   * 修法：内部把空字符串换成哨兵 `'\u0000empty'`（不可能与真实值撞），对外仍原样传 `''`。
   * 这样 Radix 眼里「全部」是一个**正常的、非空的值**，选中/切换都正常。
   */
  const EMPTY = '\u0000empty'
  const toRadix = (v: string): string => (v === '' ? EMPTY : v)
  const fromRadix = (v: string): string => (v === EMPTY ? '' : v)
  return (
    <ToggleGroup.Root
      className={overlayCss.seg}
      type="single"
      value={toRadix(value)}
      aria-label={ariaLabel}
      onValueChange={(v) => { if (v !== '') onChange(fromRadix(v)) }}
    >
      {options.map(o => (
        <ToggleGroup.Item key={o.value} className={overlayCss.segItem} value={toRadix(o.value)}>
          {o.label}
        </ToggleGroup.Item>
      ))}
    </ToggleGroup.Root>
  )
}

/**
 * 右侧抽屉（Radix Dialog）：详情/筛选面板统一入口。
 *
 * `modal` 默认 true（焦点陷阱 + 背景 inert，适合纯查看/筛选类抽屉）。
 * **抽屉里还要弹应用内确认框时传 `modal={false}`**：Radix 模态会把 `#root` 从可访问性树
 * 隐藏并给 body 加 `pointer-events:none`，而 `ConfirmProvider` 的 `role="alertdialog"`
 * 渲染在 `#root` 里 —— 结果确认框**看得见却读不到、点不了**（2026-10-21 任务编辑抽屉里
 * 删除按钮实测踩到）。非模态抽屉仍保留「点遮罩/×/Esc 关闭」，只是不再禁用背景。
 */
export function Drawer({ open, onClose, title, children, footer, width, maxWidth = 560, fill = false, modal = true }: {
  open: boolean
  onClose: () => void
  title: React.ReactNode
  children: React.ReactNode
  footer?: React.ReactNode
  width?: number
  /** 比默认 560 更宽时传入。手机档仍用样式把抽屉改成全宽底部 sheet。 */
  maxWidth?: number
  /** 内容自己滚动。关掉外层滚动，避免和内部表格叠成两条滚动条。 */
  fill?: boolean
  /** 是否模态（默认 true）。抽屉内要弹 `role="alertdialog"` 确认框时必须传 false。 */
  modal?: boolean
}): React.JSX.Element {
  return (
    <DialogPrimitive.Root open={open} modal={modal} onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={overlayCss.drawerOverlay} />
        <DialogPrimitive.Content
          className={overlayCss.drawer}
          data-fill={fill ? '' : undefined}
          style={width ? { width: `min(${Math.min(width, maxWidth)}px, 92vw)` } : undefined}
          // 与 kit `Dialog` 同一套守卫：确认框（更高一层模态）开着时，
          // 点它或按 Esc 都不算「点到了抽屉外面」，避免把抽屉一起关掉。
          onInteractOutside={(e) => {
            const t = e.target
            if (hasHigherModal() || (t instanceof Element && t.closest('[role="alertdialog"], [data-guide-popover]') !== null)) e.preventDefault()
          }}
          onEscapeKeyDown={(e) => { if (hasHigherModal()) e.preventDefault() }}
        >
          <div className={overlayCss.drawerHd}>
            <DialogPrimitive.Title className={overlayCss.drawerTitle}>{title}</DialogPrimitive.Title>
            <DialogPrimitive.Close className={overlayCss.drawerClose} aria-label="关闭"><CloseIcon /></DialogPrimitive.Close>
          </div>
          <div className={overlayCss.drawerBd}>{children}</div>
          {footer && <div className={overlayCss.drawerFt}>{footer}</div>}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/** 有更上层的应用内模态（确认框 `role="alertdialog"`）盖着时，弹窗不该把它上面的交互
 * 当成"点到外面/按了 Esc"。
 *
 * ── 为什么（2026-09-29 修「每次删除备份都会把设置界面关掉」）──────────────
 * 设置弹窗是 Radix `Dialog`，它默认"**内容区外 pointerdown 就关闭**"。而删除备份时弹出的
 * 应用内确认框由 `ConfirmProvider` 渲染在**弹窗内容区之外**（互为兄弟），于是：
 *   设置弹窗 → 点「删除」→ 确认框弹出 → 点确认按钮 ⇒ Radix 判定"点到外面"⇒ `onClose()`
 * ⇒ 设置界面被关掉（用户看到的就是"删一次关一次"，且不会自己回来）。
 * Esc 同理：两层都听 keydown，一次 Esc 会把两层一起关掉。
 *
 * 判据用 `role="alertdialog"`（`confirm.tsx` 的确认框就是它），不依赖具体组件引用。
 * @returns 当前是否有更高的模态层在展示。
 */
function hasHigherModal (): boolean {
  try {
    return typeof document !== 'undefined' && document.querySelector('[role="alertdialog"]') !== null
  } catch {
    return false
  }
}

/** 居中对话框（Radix Dialog）：确认/表单类弹窗。 */
export function Dialog({ open, onClose, title, children, footer, className }: {
  open: boolean
  onClose: () => void
  title?: React.ReactNode
  children: React.ReactNode
  footer?: React.ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={overlayCss.dialogOverlay} />
        <DialogPrimitive.Content
          className={clsx(overlayCss.dialog, className)}
          // 点/聚焦落在确认框上时，不算"点到外面"（见 hasHigherModal 的说明）
          onInteractOutside={(e) => {
            const t = e.target
            if (hasHigherModal() || (t instanceof Element && t.closest('[role="alertdialog"], [data-guide-popover]') !== null)) e.preventDefault()
          }}
          // 确认框开着时，Esc 归它处理：否则一次 Esc 会把设置弹窗和确认框一起关掉
          onEscapeKeyDown={(e) => { if (hasHigherModal()) e.preventDefault() }}
        >
          {title && (
            <div className={overlayCss.drawerHd}>
              <DialogPrimitive.Title className={overlayCss.drawerTitle}>{title}</DialogPrimitive.Title>
              <DialogPrimitive.Close className={overlayCss.drawerClose} aria-label="关闭"><CloseIcon /></DialogPrimitive.Close>
            </div>
          )}
          <div className={overlayCss.dialogBd}>{children}</div>
          {footer && <div className={overlayCss.drawerFt}>{footer}</div>}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/**
 * 手写覆盖层的 Escape 关闭栈。
 *
 * 为什么需要：kit 的 `Drawer`/`Dialog` 走 Radix，Esc 是白送的；但面板里还有一批
 * **手写**的 `role="dialog"` 覆盖层（导出弹窗、聊天记录查看器、日历、已编辑消息、
 * 文件灯箱、任务表单…），它们只支持点遮罩关闭。WAI-ARIA 的 dialog 模式要求 Esc 可关闭，
 * 键盘用户会在这些弹窗里被困住。
 *
 * 用**栈**而不是各自监听：聊天记录查看器支持嵌套打开，若每个覆盖层都监听 Esc，
 * 一次按键会把整摞弹窗全部关掉。只让最后打开的那层响应。
 */
export const escStack: Array<() => void> = []

/**
 * 让一个覆盖层支持 Escape 关闭。
 * @param open - 覆盖层是否打开。
 * @param onClose - 关闭回调（身份可变，内部用 ref 持有）。
 */
export function useEscapeToClose(open: boolean, onClose: () => void): void {
  const ref = useRef(onClose)
  useEffect(() => { ref.current = onClose })
  useEffect(() => {
    if (!open) return
    const entry = (): void => { ref.current() }
    escStack.push(entry)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      // 更高层的 Radix 弹窗（alertdialog 确认框）在 document 捕获阶段已经处理并
      // preventDefault；它也按 Esc 时不能再顺手关掉下面这层手写浮层。
      if (e.defaultPrevented) return
      if (escStack[escStack.length - 1] !== entry) return   // 只让最上层响应
      e.stopPropagation()
      ref.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      const i = escStack.indexOf(entry)
      if (i >= 0) escStack.splice(i, 1)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])
}

/**
 * 手写弹窗的**焦点管理**：进入时把焦点移进弹窗、Tab 在弹窗内循环、关闭后焦点还原。
 *
 * 为什么需要（第 57 轮实测）：文件灯箱打开后 `document.activeElement` 仍是窗口的
 * 「最小化」按钮（焦点根本没进来），按 3 次 Tab 之后焦点跑到了背景页的
 * 「切换到浅色主题」按钮上 —— 键盘用户可以操作**弹窗背后的界面**，而弹窗里的 5 个按钮
 * 一个都到不了。Radix 的 Dialog 自带这套行为，手写的没有。
 *
 * 用选择器而不是 ref：手写弹窗分散在 4 个面板、共 8 处，逐个建 ref 只会让 diff 变长；
 * 给容器加 `data-st-dialog="<名字>"` 属性即可（效果在渲染后查询，元素此时已存在）。
 *
 * @param open - 弹窗是否打开。
 * @param selector - 弹窗容器的 CSS 选择器（通常是 `[data-st-dialog="x"]`）。
 */
export function useDialogFocus(open: boolean, selector: string): void {
  useEffect(() => {
    if (!open) return
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = document.querySelector<HTMLElement>(selector)
    const focusables = (): HTMLElement[] => {
      const el = document.querySelector<HTMLElement>(selector)
      if (!el) return []
      return [...el.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        .filter(x => x.offsetParent !== null || x === document.activeElement)
    }
    // 进入：优先第一个可聚焦元素，没有则让容器自己可聚焦
    const enter = focusables()
    if (enter.length > 0) enter[0]?.focus()
    else if (root) { root.tabIndex = -1; root.focus() }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab') return
      const el = document.querySelector<HTMLElement>(selector)
      if (!el) return
      // keep-alive 把整个面板 `display:none` 之后，浮层容器仍在 DOM 里但不可见。
      // 此时可聚焦元素列表为空，若继续 preventDefault，会让**全应用**的 Tab 失效
      // （用户切到别的页签后按 Tab 完全没反应）。
      if (el.getClientRects().length === 0) return
      const list = focusables()
      if (list.length === 0) { e.preventDefault(); return }
      const first = list[0]
      const last = list[list.length - 1]
      if (!first || !last) return
      const active = document.activeElement
      const outside = !(active instanceof Node) || !el.contains(active)
      if (e.shiftKey && (active === first || outside)) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && (active === last || outside)) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      if (prev && document.contains(prev)) prev.focus()
    }
  }, [open, selector])
}
