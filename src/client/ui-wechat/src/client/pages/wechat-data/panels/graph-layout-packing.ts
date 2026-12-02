/**
 * 坐标初值与岛座位（原 `graph-layout.ts` 第 340–866 行）。
 *
 * 三条约定：
 *   ① 初值由节点 id 哈希而来（不用 `Math.random`）⇒ 同一份输入永远同一份坐标；
 *   ② 单独展示区、外圈、圈子座位都按「已放置集合」工作，重复调用不会漂移；
 *   ③ 这里的函数全部只读入参、只写传进来的 `positions`，不碰全局。
 *
 * @module graph-layout-packing
 */
import { SELF_ID, remarkIslandCounts, remarkIslandKey, type GEdge, type GNode } from './graph-model.ts'
import { nodeRadius } from './graph-canvas.ts'
import type { GraphSettings } from './graph-model.ts'
import type { GridPos } from './graph-layout-params.ts'

/** 坐标初值的半径区间：与旧画布的坐标量级同档（几百像素），避免画布 fit 时精度被榨干。 */
const INIT_RADIUS_MIN = 60
const INIT_RADIUS_SPREAD = 240

/** id + 盐 → [0,1) 的确定性伪随机（同一 id 在任何机器、任何会话得到同一个值）。 */
function hashUnit(text: string, salt: number): number {
  let hash = 2166136261 ^ salt
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) / 4294967296
}

/**
 * 单个节点的初值坐标。为什么必须是确定性的：
 *   力导向是「迭代收敛」，初值不同会收敛到不同的局部形状（整体旋转/翻转/松散度），
 *   用户会看到「同一个图谱每次打开都长不一样」；而且「同一份输入 → 同一份坐标」
 *   是把布局写成回归用例的前提（spec 直接断言两次坐标逐位相等）。
 * 为什么用 id 哈希而不是数组下标：与上游的排序/筛选顺序解耦 —— 换个排序不该换来一套初值，
 * 这也让「数组顺序不进指纹」这条成立（否则指纹说没变、初值却变了）。
 */
function initialPosition(id: string): GridPos {
  const angle = hashUnit(id, 0) * Math.PI * 2
  const radius = INIT_RADIUS_MIN + hashUnit(id, 1) * INIT_RADIUS_SPREAD
  return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius }
}

/** 初值：历史坐标优先（用户上次调好的形状），缺哪条就用哪条的确定性初值补齐。 */
export function initialPositions(nodes: readonly GNode[], saved?: ReadonlyMap<string, GridPos>): Map<string, GridPos> {
  const out = new Map<string, GridPos>()
  for (const node of nodes) {
    const hit = saved?.get(node.id)
    out.set(
      node.id,
      hit && Number.isFinite(hit.x) && Number.isFinite(hit.y) ? { x: hit.x, y: hit.y } : initialPosition(node.id),
    )
  }
  return out
}

/**
 * 边权归一化。上游权重是「消息量 / 共同群数」量级（1 ~ 数千），原样喂给 FA2 会让
 * 「我」的枢纽边把其余节点全吸成一条线；压到 1 ~ 4 之后强弱只体现为「拉得更紧一点」。
 */
export function layoutWeight(weight: number): number {
  const w = Number.isFinite(weight) && weight > 0 ? weight : 1
  return Math.min(4, 1 + Math.log2(1 + w) / 3)
}

/** 单独展示区的列数上限（超过就换行，免得排成一条看不到头的长队）。 */
const ISOLATED_MAX_COLS = 12
/** 相邻槽位在「相切」之上再留的空隙（px）。 */
const ISOLATED_GUTTER = 6
/** 单独展示区与主簇之间的空档（按槽距的倍数）——够看出「这是另一区」，又不至于把画面撑开。 */
const ISOLATED_STRIP_GAP = 1.6

/**
 * 「一条边都没有」的节点 → 排在主簇下方的**单独展示区**（确定性网格，不参与力导向）。
 *
 * 为什么要单独安置，而不是让它们留在力导向里：
 *   力导向对无边节点的作用是**纯斥力 + 向心力**，两者的平衡点由缩放比与节点数决定 ——
 *   它们会被甩到离主簇很远的地方，彼此之间又没有任何约束，于是散成一片稀疏的点。
 *   代价是双重的：① 画面出现「一大片空白」；② `fitCamera` 按包围盒取景，**几个散点就能把
 *   整个取景框撑大**，主簇被缩成中间一小团（这才是「不紧凑」的主要来源）。
 *
 * 放进网格区之后：
 *   - 主簇只由**有结构的节点**决定形状，包围盒不再被无意义的散点撑大；
 *   - 无边节点仍然全部可见、可点、可选中（它们只是没有线，不是不该出现）；
 *   - 位置只由「节点半径 + nodeGap + 主簇包围盒」决定，**与六个力度滑杆无关** ——
 *     调力度不会让它们重新到处乱跑（「除外/单独展示的节点不受紧凑布局影响」）；
 *   - 槽距按最大半径算，所以彼此**不可能重叠**。
 *
 * 为什么用「网格区」而不是「环绕主簇的环」：环的半径得取主簇最远点，真实数据里最远点常常
 * 是 p50 的两倍多（好友网络 832 vs 357），环会被推到很远、自己造出一圈新的空白；
 * 网格区贴着主簇下沿铺开，包围盒只增加「槽距 × 行数」。
 * @param isolated - 无边节点（按图的节点顺序，决定网格里的先后）。
 * @param radiusOf - 取渲染半径（与画布同一口径）。
 * @param placed - 已经定好位的主簇坐标（用它算包围盒；空表表示主簇为空）。
 * @param nodeGap - 节点间距滑杆（间距是「疏密」参数，跟着它放大是正确的；力度滑杆不影响这里）。
 * @returns 这些节点的坐标。
 */
export function isolatedStripPositions(
  isolated: readonly GNode[],
  radiusOf: (node: GNode) => number,
  placed: ReadonlyMap<string, GridPos>,
  nodeGap: number,
): Map<string, GridPos> {
  const out = new Map<string, GridPos>()
  if (isolated.length === 0) return out
  let maxR = 1
  for (const n of isolated) maxR = Math.max(maxR, radiusOf(n))
  const pitch = maxR * 2 * Math.max(1, nodeGap) + ISOLATED_GUTTER

  let minX = 0
  let maxY = 0
  let hasBounds = false
  let cx = 0
  for (const p of placed.values()) {
    if (!hasBounds) {
      minX = p.x
      maxY = p.y
      cx = p.x
      hasBounds = true
    } else {
      if (p.x < minX) minX = p.x
      if (p.y > maxY) maxY = p.y
      cx += p.x
    }
  }
  if (hasBounds) cx /= Math.max(1, placed.size)
  const cols = Math.max(1, Math.min(ISOLATED_MAX_COLS, Math.ceil(Math.sqrt(isolated.length))))
  const startY = (hasBounds ? maxY : 0) + pitch * ISOLATED_STRIP_GAP
  // 横向以主簇中心对齐：整块看起来是「主图的附属条」，而不是贴到左边去的一块
  const startX = (hasBounds ? cx : 0) - ((cols - 1) * pitch) / 2
  isolated.forEach((node, i) => {
    const col = i % cols
    const row = Math.floor(i / cols)
    out.set(node.id, { x: startX + col * pitch, y: startY + row * pitch })
  })
  return out
}

/**
 * 这个人是否和「我」以外的人有关系。
 * 只和我有消息、或仅仅名字首字相同，都算没有关系，排到外圈。
 */
export function hasPeerRelation(id: string, edges: readonly GEdge[]): boolean {
  for (const edge of edges) {
    if (edge.kind === 'initial') continue
    const other = edge.source === id ? edge.target : edge.target === id ? edge.source : ''
    if (other !== '' && other !== id && other !== SELF_ID) return true
  }
  return false
}

/** 已经分好组的人留在各自的岛上。没有分组的人不另排一座岛。 */
export function splitOuterNodes(nodes: readonly GNode[], edges: readonly GEdge[]): { core: GNode[]; outer: GNode[] } {
  const counts = remarkIslandCounts(nodes)
  const assigned = nodes.some((node) => node.community >= 0)
  const core: GNode[] = []
  const outer: GNode[] = []
  for (const node of nodes) {
    if (node.id === SELF_ID || node.kind === 'self' || remarkIslandKey(node, counts) !== '') {
      core.push(node)
      continue
    }
    const inside = assigned ? node.community >= 0 : hasPeerRelation(node.id, edges)
    if (inside) core.push(node)
    else outer.push(node)
  }
  return { core, outer }
}

/**
 * 把没有关系的人收成一块网格，贴在核心的正下方，留一条窄缝。
 * 格子只由半径和间距决定，力度滑杆不会把他们打乱。
 */
export function outerRingPositions(
  outer: readonly GNode[],
  radiusOf: (node: GNode) => number,
  placed: ReadonlyMap<string, GridPos>,
  nodeGap: number,
): Map<string, GridPos> {
  const out = new Map<string, GridPos>()
  if (outer.length === 0) return out
  const ordered = [...outer].sort((a, b) => a.id.localeCompare(b.id))
  const grid = isolatedStripPositions(ordered, radiusOf, new Map(), nodeGap)
  let gx = 0
  let gy = 0
  for (const pos of grid.values()) {
    gx += pos.x
    gy += pos.y
  }
  gx /= grid.size
  gy /= grid.size
  let gridReach = 0
  for (const pos of grid.values()) gridReach = Math.max(gridReach, Math.hypot(pos.x - gx, pos.y - gy))
  let cx = 0
  let maxY = 0
  if (placed.size > 0) {
    let count = 0
    for (const pos of placed.values()) {
      cx += pos.x
      if (count === 0 || pos.y > maxY) maxY = pos.y
      count += 1
    }
    cx /= count
  }
  let maxR = 1
  for (const node of ordered) maxR = Math.max(maxR, radiusOf(node))
  const gap = Math.max(28, maxR * Math.max(1, nodeGap))
  const ox = cx
  const oy = maxY + gridReach + gap
  for (const [id, pos] of grid) out.set(id, { x: ox + pos.x - gx, y: oy + pos.y - gy })
  return out
}

/**
 * 把同一座岛里被拉开的人收到一团里。
 * 只缩小离岛心太远的人，谁在谁的哪一侧保持不变。还没有坐标的同岛成员补到岛心旁边。
 */
export function packIslands(nodes: readonly GNode[], positions: Map<string, GridPos>): void {
  const groups = new Map<number, GNode[]>()
  for (const node of nodes) {
    if (node.community < 0 || node.id === SELF_ID || node.kind === 'self') continue
    const list = groups.get(node.community)
    if (list) list.push(node)
    else groups.set(node.community, [node])
  }
  for (const members of groups.values()) {
    let sx = 0
    let sy = 0
    let count = 0
    for (const node of members) {
      const pos = positions.get(node.id)
      if (!pos) continue
      sx += pos.x
      sy += pos.y
      count += 1
    }
    const cx = count > 0 ? sx / count : 0
    const cy = count > 0 ? sy / count : 0
    let reach = 0
    for (const node of members) {
      const pos = positions.get(node.id)
      if (!pos) continue
      reach = Math.max(reach, Math.hypot(pos.x - cx, pos.y - cy))
    }
    const target = 22 * Math.sqrt(members.length)
    const scale = reach > target && reach > 0 ? target / reach : 1
    for (const node of members) {
      const pos = positions.get(node.id)
      if (!pos) continue
      pos.x = cx + (pos.x - cx) * scale
      pos.y = cy + (pos.y - cy) * scale
    }
    const missing = members.filter((node) => !positions.has(node.id))
    missing.forEach((node, index) => {
      const angle = -Math.PI / 2 + (index * Math.PI * 2) / missing.length
      positions.set(node.id, { x: cx + Math.cos(angle) * 28, y: cy + Math.sin(angle) * 28 })
    })
  }
}

/**
 * 把彼此离得太远的岛朝中间拉近。每座岛内部不动，左右前后的相对方向也不变。
 */
export function gatherIslands(nodes: readonly GNode[], positions: Map<string, GridPos>): void {
  const groups = new Map<number, string[]>()
  for (const node of nodes) {
    if (node.community < 0 || node.id === SELF_ID || node.kind === 'self') continue
    if (!positions.has(node.id)) continue
    const list = groups.get(node.community)
    if (list) list.push(node.id)
    else groups.set(node.community, [node.id])
  }
  if (groups.size < 2) return
  const islands = [...groups.entries()].map(([, ids]) => {
    let x = 0
    let y = 0
    for (const id of ids) {
      const pos = positions.get(id)
      if (!pos) continue
      x += pos.x
      y += pos.y
    }
    return { ids, x: x / ids.length, y: y / ids.length }
  })
  let gx = 0
  let gy = 0
  for (const island of islands) {
    gx += island.x
    gy += island.y
  }
  gx /= islands.length
  gy /= islands.length
  let max = 0
  for (const island of islands) max = Math.max(max, Math.hypot(island.x - gx, island.y - gy))
  const wanted = 48 + 28 * Math.sqrt(islands.length)
  if (max <= wanted || max < 1) return
  const scale = wanted / max
  for (const island of islands) {
    const dx = (island.x - gx) * (scale - 1)
    const dy = (island.y - gy) * (scale - 1)
    for (const id of island.ids) {
      const pos = positions.get(id)
      if (!pos) continue
      pos.x += dx
      pos.y += dy
    }
  }
}

interface SeatedIsland {
  local: Map<string, GridPos>
  minX: number
  minY: number
  w: number
  h: number
  maxR: number
}

function placeIsland(island: SeatedIsland, positions: Map<string, GridPos>, originX: number, originY: number): void {
  for (const [id, pos] of island.local) {
    positions.set(id, { x: originX + pos.x - island.minX, y: originY + pos.y - island.minY })
  }
}

/**
 * 每个圈子贴着「我」放到刚好不重叠的位置。
 * 半径只留头像之间的缝，不再按整圈里最大的岛把所有人一起往外推。
 */
function seatCircle(islands: readonly SeatedIsland[], positions: Map<string, GridPos>, nodeGap: number, selfR: number): void {
  const gap = 6 * Math.max(1, nodeGap)
  const placed: { x: number; y: number; reach: number }[] = []
  islands.forEach((island, index) => {
    const reach = Math.max(island.w, island.h) / 2 + island.maxR
    const minRing = selfR + gap + reach
    const prefer = -Math.PI / 2 + (islands.length <= 1 ? 0 : (index * Math.PI * 2) / islands.length)
    let spot = { x: Math.cos(prefer) * minRing, y: Math.sin(prefer) * minRing }
    const collides = (x: number, y: number): boolean => placed.some((other) => {
      return Math.hypot(other.x - x, other.y - y) < other.reach + reach + gap
    })
    if (collides(spot.x, spot.y)) {
      let found = false
      for (let step = 0; step < 48 && !found; step++) {
        const ring = minRing + step * 4
        for (let turn = 0; turn < 24; turn++) {
          const delta = turn === 0 ? 0 : (turn % 2 === 0 ? 1 : -1) * Math.ceil(turn / 2) * (Math.PI / 16)
          const angle = prefer + delta
          const x = Math.cos(angle) * ring
          const y = Math.sin(angle) * ring
          if (!collides(x, y)) {
            spot = { x, y }
            found = true
            break
          }
        }
      }
    }
    placed.push({ x: spot.x, y: spot.y, reach })
    placeIsland(island, positions, spot.x - island.w / 2, spot.y - island.h / 2)
  })
}

/** 1、2、3… 逐行变宽，最后一行收下剩下的人。 */
function pyramidCounts(total: number): number[] {
  const rows: number[] = []
  let left = total
  let width = 1
  while (left > 0) {
    const take = Math.min(width, left)
    rows.push(take)
    left -= take
    width += 1
  }
  return rows
}

/**
 * 一个分组摆成一座金字塔，再把这些岛也排成金字塔。
 * 人少的圈子靠近「我」，人多的圈子落在底层。
 */
export function seatIslands(
  nodes: readonly GNode[],
  positions: Map<string, GridPos>,
  radiusOf: (node: GNode) => number,
  nodeGap: number,
  shape: GraphSettings['islandShape'] = 'pyramid',
): void {
  const groups = new Map<number, GNode[]>()
  for (const node of nodes) {
    if (node.community < 0 || node.kind === 'self' || node.id === SELF_ID) continue
    const list = groups.get(node.community)
    if (list) list.push(node)
    else groups.set(node.community, [node])
  }
  const gap = 72
  const selfNode = nodes.find((node) => node.kind === 'self' || node.id === SELF_ID)
  const selfR = selfNode ? radiusOf(selfNode) : 14
  const islands = [...groups.entries()]
    .sort((a, b) => a[1].length - b[1].length || a[0] - b[0])
    .map(([, members]) => {
      const ordered = [...members].sort((a, b) => a.id.localeCompare(b.id))
      let maxR = 1
      for (const node of ordered) maxR = Math.max(maxR, radiusOf(node))
      const pitch = maxR * 2 * Math.max(1, nodeGap) * (shape === 'circle' ? 0.85 : 1) + (shape === 'circle' ? 2 : 6)
      const local = new Map<string, GridPos>()
      const rows = pyramidCounts(ordered.length)
      let index = 0
      let y = 0
      for (const count of rows) {
        const rowW = (count - 1) * pitch
        for (let col = 0; col < count; col++) {
          const node = ordered[index++]
          if (!node) break
          local.set(node.id, { x: -rowW / 2 + col * pitch, y })
        }
        y += pitch
      }
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const pos of local.values()) {
        minX = Math.min(minX, pos.x)
        minY = Math.min(minY, pos.y)
        maxX = Math.max(maxX, pos.x)
        maxY = Math.max(maxY, pos.y)
      }
      if (!Number.isFinite(minX)) {
        minX = 0
        minY = 0
        maxX = 0
        maxY = 0
      }
      return { local, minX, minY, w: maxX - minX, h: maxY - minY, maxR }
    })
  if (islands.length === 0) return
  if (shape === 'circle') {
    seatCircle(islands, positions, nodeGap, selfR)
  } else {
    const rows = pyramidCounts(islands.length)
    let index = 0
    let y = 0
    for (const count of rows) {
      const row = islands.slice(index, index + count)
      index += count
      const rowW = row.reduce((sum, island, rowIndex) => sum + island.w + (rowIndex > 0 ? gap : 0), 0)
      let x = -rowW / 2
      let rowH = 0
      for (const island of row) {
        placeIsland(island, positions, x, y)
        x += island.w + gap
        rowH = Math.max(rowH, island.h)
      }
      y += rowH + gap
    }
  }
  const self = positions.get(SELF_ID)
  if (self) {
    self.x = 0
    self.y = shape === 'circle' ? 0 : -gap
  }
}

/**
 * 只把叠在一起的圈子推开，圈子内部的相对位置不动。
 * 不把圈子摆成绕着「我」的圆环，避免整张图变成机械的花瓣。
 */
export function spreadCommunities(
  nodes: readonly GNode[],
  positions: Map<string, GridPos>,
  separation: number,
): void {
  const groups = new Map<number, string[]>()
  for (const node of nodes) {
    if (node.community < 0 || node.id === SELF_ID || node.kind === 'self') continue
    if (!positions.has(node.id)) continue
    const list = groups.get(node.community)
    if (list) list.push(node.id)
    else groups.set(node.community, [node.id])
  }
  if (groups.size < 2) return
  const gap = 20 * Math.max(0.6, separation)
  for (let pass = 0; pass < 16; pass++) {
    const placed = [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, ids]) => {
      let x = 0
      let y = 0
      let reach = 12
      let count = 0
      for (const id of ids) {
        const pos = positions.get(id)
        if (!pos) continue
        x += pos.x
        y += pos.y
        count += 1
      }
      if (count === 0) return null
      x /= count
      y /= count
      for (const id of ids) {
        const pos = positions.get(id)
        if (!pos) continue
        reach = Math.max(reach, Math.hypot(pos.x - x, pos.y - y))
      }
      return { ids, x, y, reach }
    }).filter((group): group is { ids: string[]; x: number; y: number; reach: number } => group !== null)
    let moved = false
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        const left = placed[i]
        const right = placed[j]
        if (!left || !right) continue
        let dx = right.x - left.x
        let dy = right.y - left.y
        let dist = Math.hypot(dx, dy)
        if (dist < 1) {
          const angle = (left.ids[0] ?? '').length
          dx = Math.cos(angle)
          dy = Math.sin(angle)
          dist = 1
        }
        const need = left.reach + right.reach + gap
        if (dist >= need) continue
        const push = (need - dist) / 2
        const ux = dx / dist
        const uy = dy / dist
        const shift = (ids: string[], sx: number, sy: number): void => {
          for (const id of ids) {
            const pos = positions.get(id)
            if (!pos) continue
            pos.x += sx
            pos.y += sy
          }
        }
        shift(left.ids, -ux * push, -uy * push)
        shift(right.ids, ux * push, uy * push)
        moved = true
      }
    }
    if (!moved) break
  }
}
