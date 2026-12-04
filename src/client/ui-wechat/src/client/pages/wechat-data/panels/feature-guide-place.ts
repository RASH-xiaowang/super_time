/** 把引导卡片放在高亮块旁边，并夹在视口内。 */

export interface GuideRect {
  top: number
  left: number
  width: number
  height: number
}

export interface GuidePoint {
  top: number
  left: number
}

const CARD_WIDTH = 320
const CARD_HEIGHT = 168
const GAP = 12

export function placeGuideCard(target: GuideRect | null, viewportWidth: number, viewportHeight: number): GuidePoint {
  const maxLeft = Math.max(GAP, viewportWidth - CARD_WIDTH - GAP)
  const maxTop = Math.max(GAP, viewportHeight - CARD_HEIGHT - GAP)
  if (target === null) {
    return {
      top: Math.min(maxTop, Math.max(GAP, Math.round((viewportHeight - CARD_HEIGHT) / 2))),
      left: Math.min(maxLeft, Math.max(GAP, Math.round((viewportWidth - CARD_WIDTH) / 2))),
    }
  }
  const below = target.top + target.height + GAP
  const above = target.top - CARD_HEIGHT - GAP
  const top = below + CARD_HEIGHT <= viewportHeight - GAP
    ? below
    : Math.max(GAP, above)
  const left = Math.min(maxLeft, Math.max(GAP, target.left))
  return { top: Math.min(maxTop, top), left }
}

/** 功能目录固定在窗口右下角。 */
export function placeGuideMenu(
  _anchor: GuideRect | null,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; bottom: number; width: number; maxHeight: number } {
  const width = Math.min(300, Math.max(220, viewportWidth - 32))
  return {
    left: Math.max(16, viewportWidth - width - 16),
    bottom: 16,
    width,
    maxHeight: Math.max(160, viewportHeight - 32),
  }
}

export function holeStyle(target: GuideRect): { top: string; left: string; width: string; height: string } {
  const pad = 6
  return {
    top: String(Math.max(0, target.top - pad)) + 'px',
    left: String(Math.max(0, target.left - pad)) + 'px',
    width: String(target.width + pad * 2) + 'px',
    height: String(target.height + pad * 2) + 'px',
  }
}
