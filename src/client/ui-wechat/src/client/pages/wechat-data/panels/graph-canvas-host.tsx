/**
 * `GraphCanvas.tsx` 的「画布宿主组件（forwardRef 的 GraphCanvas，消费 support）」部分（M21 拆分）。
 *
 * 从原模块原样搬出，**行为逐字节不变**；原文件继续以 `export *` 转发
 * ⇒ 所有既有 import 一行都不用改。
 *
 * @module graph-canvas-hostx
 */

import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef } from 'react'
import { apiGetAvatarsLocal } from '../api.ts'
import { createRestartableTimer, type RestartableTimer } from './timers.ts'
import { loadSavedPositions, previewLayout, savePositions, socialLookStale, warmLayoutIterations, type GridPos } from './graph-layout.ts'
import { useGraphLayoutSession } from './graph-layout-session.ts'
import { SELF_ID, communityColor, groupCommunities, neighboursOf, type BuiltGraph, type GNode, type GraphSettings } from './graph-model.ts'
import { PARAM_PREVIEW_BLEND, blendPositions, createPositionMotion, forcePreviewIntervalMs, stepPositionMotion, type PositionMotion } from './graph-motion.ts'
import {
  avatarBudget,
  avatarCandidates,
  buildRevealPlan,
  decodeAvatar,
  drawHoverBubble,
  drawScene,
  fitCamera,
  frameEdges,
  graphTheme,
  hasAvatar,
  nodeRadius,
  pickEdge,
  pickNode,
  relaxCollisions,
  revealProgressMap,
  sceneToSvg,
  screenToWorld,
  spacingScale,
  zoomAt,
  type AvatarAsset,
  type Camera,
  type Point,
  type RevealPlan,
  type Scene,
  type ViewSize,
} from './graph-canvas.ts'
import {
  DEFAULT_PHYSICS,
  anchorNodes,
  createPhysicsWorld,
  physicsMaxStep,
  pinAt,
  stepPhysics,
  syncPhysicsToPositions,
  syncPositionsToPhysics,
  type PhysicsWorld,
} from './graph-physics.ts'
import { buildPoster, getPosterLayout, posterToDataUrl, type PosterCommunity, type PosterInput, type PosterLegendItem, type PosterRatio, type PosterRelation, type PosterStatItem, type PosterStyle } from './graph-poster.ts'
import css from './graph.module.css'
import { DragSimState, DragState, EMPTY_SET, EXPORT_BG, EXPORT_SIZES, GraphCanvasHandle, GraphCanvasProps, MiniTransform, PERSIST_SETTLE_MS, POSITION_CACHE_MAX, RELAYOUT_SETTLE_MS, REST_STEP, SETTLE_MS, avatarAssets, forceKeyOf, styleIsDark } from './graph-canvas-support.ts'
import { drawGraphMinimap } from './graph-canvas-minimap.ts'

/**
 * 渲染图谱画布。
 * @param props - graph / settings / 交互回调。
 * @param ref - 命令式句柄（适应视图 / 居中 / 重排 / 导出）。
 * @returns 画布 + 小地图。
 */
export const GraphCanvas = forwardRef<GraphCanvasHandle, GraphCanvasProps>(function GraphCanvas(props, ref): React.JSX.Element {
  const { graph, dark = false, selectedId, settings, selfUsername, pinnedIds, focusCommunity, hoverCommunity, hoverNodeId, positionScope, hideMinimap = false } = props

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const miniRef = useRef<HTMLCanvasElement | null>(null)
  /** rAF 与事件回调里读最新 props：避免每个回调都随 props 重建（那会连锁触发所有 effect）。 */
  const propsRef = useRef(props)
  propsRef.current = props

  /** 节点坐标（可变：拖拽直接改它）。初值取上次落盘的布局，进面板即原地恢复。 */
  const positionsRef = useRef<Map<string, Point>>(new Map(loadSavedPositions(positionScope)))
  const dropStaleLookRef = useRef(socialLookStale(positionScope))
  if (dropStaleLookRef.current) {
    dropStaleLookRef.current = false
    positionsRef.current = new Map()
  }
  const radiiRef = useRef<Map<string, number>>(new Map())
  const camRef = useRef<Camera>({ x: 0, y: 0, k: 1 })
  const sizeRef = useRef<ViewSize>({ w: 0, h: 0 })
  const dprRef = useRef(1)
  const frameRef = useRef(0)
  /** 指针位置（canvas 本地 CSS 像素）；命中测试在 rAF 帧里做一次，而不是每个 move 事件都扫节点。 */
  const pointerRef = useRef<Point | null>(null)
  const dragRef = useRef<DragState | null>(null)
  /** 拖拽物理状态：松手后仍会保留一段时间用于收敛，因此与 `dragRef` 分开存。 */
  const simRef = useRef<DragSimState | null>(null)
  /** 首次布局完成后自动适应视图；之后不再抢用户的视角。 */
  const needsFitRef = useRef(true)
  const animRef = useRef<{ from: Camera; to: Camera; t0: number; dur: number } | null>(null)
  /** 进行中的出现动画（时间表 + 起点时刻）；`null` 表示没有动画，节点全亮。 */
  const revealRef = useRef<{ plan: RevealPlan; t0: number } | null>(null)
  const layoutTimerRef = useRef<RestartableTimer | null>(null)
  const persistTimerRef = useRef<RestartableTimer | null>(null)
  /** 已发出过头像请求的 username（含请求中）：避免重复拉取。 */
  const avatarAskedRef = useRef(new Set<string>())
  /** 组件是否仍挂载。头像解码是异步的，回来时组件可能已经切走了（见头像 effect 的说明）。 */
  const mountedRef = useRef(true)
  const minimapRef = useRef<MiniTransform | null>(null)
  // Reject late replies even when the worker finished before React's effect cleanup.
  const layoutSeqRef = useRef(0)
  /** 力度滑杆的逐帧轻量预览（与完整布局定时器分开）。 */
  const previewFrameRef = useRef(0)
  const layoutSession = useGraphLayoutSession(layoutTimerRef, previewFrameRef)
  /** 上一次预览的开始时刻与下一次允许预览的最小间隔（按真实计算耗时自适应）。 */
  const previewLastAtRef = useRef(Number.NEGATIVE_INFINITY)
  const previewIntervalRef = useRef(0)
  /** 正在执行的坐标过渡；拖拽、换库或新布局开始时直接作废。 */
  const motionRef = useRef<PositionMotion | null>(null)

  const nodeCount = graph.nodes.length

  /** 半径表：随图与 nodeScale 变；画布逐节点读取，所以拖「节点大小」滑杆不必重建整张图。 */
  const radii = useMemo(() => {
    const m = new Map<string, number>()
    for (const n of graph.nodes) m.set(n.id, nodeRadius(n, settings, nodeCount))
    return m
  }, [graph, settings.nodeScale, nodeCount])
  radiiRef.current = radii

  /** 节点 → 头像主人。知识节点没有头像（拿 'note:1' 这种伪用户名去查必然失败）。 */
  const avatarIdOf = useCallback((n: GNode): string => {
    if (!hasAvatar(n)) return ''
    return n.id === 'self' ? (selfUsername ?? '') : n.id
  }, [selfUsername])

  const hoverNeighbours = useMemo(
    () => (hoverNodeId ? neighboursOf(graph, hoverNodeId) : null),
    [graph, hoverNodeId],
  )
  /**
   * 悬停邻居通过 ref 交给 `buildScene` 读取，而**不是**作为它的 useCallback 依赖。
   *
   * 这是一处必须刻意断开的数据依赖：`paint → scheduleFrame → fitView → relayoutNow`
   * 是一条 useCallback 依赖链，而 relayoutNow 挂在「布局重排」的 effect 上。
   * 只要链上任何一环依赖了悬停/选中这类高频 state，**鼠标扫过节点就会触发整图重排** ——
   * 症状是「拖到一半的节点被 120ms 后的重排结果冲回原位」，而且看起来像拖拽功能坏了。
   * （真机探针实测过：拖拽后 localStorage 里 0 个坐标变化，就是这条链导致的。）
   */
  const hoverNeighboursRef = useRef<ReadonlySet<string> | null>(null)
  hoverNeighboursRef.current = hoverNeighbours

  /** 已解码的 sprite 表（键为头像主人）。 */
  const spriteMap = useCallback((): Map<string, HTMLCanvasElement> => {
    const out = new Map<string, HTMLCanvasElement>()
    for (const [username, asset] of avatarAssets) {
      if (asset.sprite) out.set(username, asset.sprite)
    }
    return out
  }, [])

  /** 组装场景：屏幕绘制、SVG 导出、离屏导出共用同一份口径。 */
  const buildScene = useCallback((opts: {
    positions: ReadonlyMap<string, Point>
    radii: ReadonlyMap<string, number>
    sprites: ReadonlyMap<string, HTMLCanvasElement>
    camera: Camera
    size: ViewSize
    isDark: boolean
    /** 是否带上悬停状态（导出时关掉，避免把「导出时鼠标正好停在某个节点上」烘进成品） */
    interactive: boolean
    /**
     * 出现动画的当前进度。**导出路径一律不传** —— 成品图必须是完整的，
     * 不能有「还没长出来」的节点（默认 `null` 即全部按 1 画）。
     */
    reveal?: ReadonlyMap<string, number> | null
  }): Scene => {
    const p = propsRef.current
    return {
      nodes: p.graph.nodes,
      edges: p.graph.edges,
      positions: opts.positions,
      radii: opts.radii,
      sprites: opts.sprites,
      avatarIdOf,
      camera: opts.camera,
      size: opts.size,
      dark: opts.isDark,
      settings: p.settings,
      selectedId: p.selectedId,
      hoverNodeId: opts.interactive ? (p.hoverNodeId ?? null) : null,
      hoverNeighbours: opts.interactive ? hoverNeighboursRef.current : null,
      pinnedIds: p.pinnedIds ?? EMPTY_SET,
      focusCommunity: opts.interactive ? (p.focusCommunity ?? null) : null,
      hoverCommunity: opts.interactive ? (p.hoverCommunity ?? null) : null,
      reveal: opts.reveal ?? null,
    }
  }, [avatarIdOf])

  /**
   * 落盘用的坐标快照（形状与改前一致：`Record<id, {x,y}>`）。
   *
   * 为什么**不**剔除「当前图里没有的节点」：社交图谱与知识图谱是两个并列面板，共用这一份
   * localStorage。改前（以及本次重写的第一版）会在落盘时按当前图裁剪，于是「进一次知识图谱」
   * 就把 251 个好友的坐标全删了 —— 回到社交图谱时布局从零重算，用户手动拖过的位置也一并丢掉。
   * 代价是坐标表会随浏览过的图累积，因此按条数封顶（Map 的插入顺序即先后，超限时丢最早的那批）。
   */
  const positionsForPersist = useCallback((): Map<string, GridPos> => {
    const out = new Map<string, GridPos>()
    const all = [...positionsRef.current]
    const keep = all.length > POSITION_CACHE_MAX ? all.slice(all.length - POSITION_CACHE_MAX) : all
    // 坐标取整再落盘：节点坐标是逻辑单位，小数位对画面没有任何影响（相机把它们缩放到像素，
    // 亚像素差异看不出来），但一条记录能从 `{"x":-1234.5678901234567,"y":1234.5678901234567}`
    // 的 ~50 字符压到 ~20 字符 —— 真机实测渲染进程的 localStorage 会被消息缓存占到写不进新键，
    // 这层压缩直接决定了「节点上限拉到全部」之后布局还能不能存下来。
    for (const [id, p] of keep) out.set(id, { x: Math.round(p.x), y: Math.round(p.y) })
    return out
  }, [])

  /** 小地图绘制放在纯模块中；这里只把成功结果同步给点击跳转使用。 */
  const drawMinimap = useCallback((scene: Scene): void => {
    const transform = drawGraphMinimap(miniRef.current, dprRef.current, scene)
    if (transform !== null) minimapRef.current = transform
  }, [])

  /** 指针下的节点（世界坐标命中测试）。拖拽过程中不做命中，避免悬停状态跟着手抖。 */
  const hoverHit = useCallback((): string | null => {
    const lp = pointerRef.current
    if (!lp || dragRef.current) return null
    const p = propsRef.current
    const world = screenToWorld(camRef.current, sizeRef.current, lp.x, lp.y)
    return pickNode(p.graph.nodes, positionsRef.current, n => radiiRef.current.get(n.id) ?? 8, camRef.current, world.x, world.y)
  }, [])

  /**
   * 画一帧：清屏 → 场景 → 悬停气泡 → 小地图。
   *
   * 悬停命中测试放在这里（而不是 pointermove 回调）的理由：一帧只算一次；移动事件一秒
   * 可以来几百条，逐条扫节点在几千节点的图上会明显掉帧。命中结果变化时才回调 React，
   * 因此这个「帧里 setState」会在一两帧内收敛，不会自激。
   */
  const paint = useCallback((): void => {
    frameRef.current = 0
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const { w, h } = sizeRef.current
    if (w <= 0 || h <= 0) return
    const p = propsRef.current
    // 力度/结构布局的稳态过渡：每帧向目标插值，过渡期间继续排帧。
    const motion = motionRef.current
    if (motion) {
      const stepped = stepPositionMotion(positionsRef.current, motion, performance.now())
      if (stepped.done) {
        motionRef.current = null
        persistTimerRef.current?.restart()
      } else {
        scheduleFrame()
      }
    }
    // 拖拽跟随 + 碰撞都放在 rAF 帧里推进（不在 pointermove 里做）：
    // 高采样率鼠标一秒几百次 move，逐次做既白烧主线程，又让手感随鼠标轮询率变化。
    const sim = simRef.current
    if (sim) {
      const now = performance.now()
      // 被拖节点钉在指针上（速度恒 0）；固定节点在建世界时已锚定
      pinAt(sim.world, sim.id, sim.target.x, sim.target.y)
      // 松手后阻尼逐渐加重：让图平滑停下来，而不是到点硬停（硬停一眼看得出是假的）
      let damping = DEFAULT_PHYSICS.damping
      if (sim.releasedAt > 0) {
        const progress = Math.min(1, (now - sim.releasedAt) / SETTLE_MS)
        damping = DEFAULT_PHYSICS.damping * (1 - 0.7 * progress)
      }
      for (let i = 0; i < DEFAULT_PHYSICS.substeps; i++) stepPhysics(sim.world, { damping })
      syncPhysicsToPositions(sim.world, positionsRef.current)
      // 软碰撞只保证「大致推开」，硬性不重叠由 relaxCollisions 兜底；它改的是坐标表，
      // 必须再写回世界 —— 否则下一步的积分会拿旧坐标把碰撞结果覆盖掉（表现为怎么都推不开）。
      relaxCollisions(p.graph.nodes, positionsRef.current, radiiRef.current, { iterations: 2, skip: p.pinnedIds })
      syncPositionsToPhysics(sim.world, positionsRef.current)
      if (sim.releasedAt > 0) {
        const elapsed = now - sim.releasedAt
        if (physicsMaxStep(sim.world) < REST_STEP || elapsed > SETTLE_MS) {
          // 收敛完成：收掉残余重叠再落盘 —— 存下来的必须是不重叠的最终态。
          // 轮数给足：密集区里节点可能被夹在中间，雅可比松弛要好几轮才解得开
          // （真机实测 8 轮不够，收尾后仍有一对被挤在 7 单位处）。
          relaxCollisions(p.graph.nodes, positionsRef.current, radiiRef.current, { iterations: 24, skip: p.pinnedIds })
          simRef.current = null
          persistTimerRef.current?.restart()
        } else {
          scheduleFrame()
        }
      }
    }
    const nextHover = hoverHit()
    if (nextHover !== (p.hoverNodeId ?? null)) p.onHoverNode?.(nextHover)
    const dpr = dprRef.current
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    // 出现动画的当前进度：每帧现算（250 个节点一次 Map 写入），不做缓存也没必要 ——
    // 「按 id 缓存 + 失效」在这一处会引入比它省下的开销更多的一致性风险。
    const rev = revealRef.current
    const scene = buildScene({
      positions: positionsRef.current,
      radii: radiiRef.current,
      sprites: spriteMap(),
      camera: camRef.current,
      size: sizeRef.current,
      isDark: p.dark ?? false,
      interactive: true,
      reveal: rev ? revealProgressMap(rev.plan, performance.now() - rev.t0) : null,
    })
    const drawn = drawScene(ctx, scene)
    const hovered = nextHover ? p.graph.nodes.find(n => n.id === nextHover) : undefined
    if (hovered && positionsRef.current.has(hovered.id)) drawHoverBubble(ctx, scene, hovered)
    drawMinimap(scene)
    // 实际画出的标签数：标签有贪心避重叠（密集图上多余的标签会被挤掉），
    // 因此「全部标签」开关是否真的多画了东西，只能看这个数（见 graph-canvas.spec.ts 的说明）。
    canvas.dataset.labels = String(drawn.labels.size)
    // 真正用头像位图画出来的节点数：用来区分「头像没拉到/被预算截掉」与「本地就没有头像数据」
    canvas.dataset.avatars = String(drawn.avatars)
    // 实际绘制的节点数：邻域深度过滤作用在传给画布的图上，而面板的统计条统计的是**完整**图，
    // 因此「深度过滤是否生效」只能看这个数（见 graph-canvas.wiring.spec.ts 的说明）。
    canvas.dataset.nodes = String(scene.nodes.length)
  }, [buildScene, drawMinimap, hoverHit, spriteMap])

  const scheduleFrame = useCallback((): void => {
    if (frameRef.current !== 0) return
    frameRef.current = requestAnimationFrame(() => { paint() })
  }, [paint])

  /** 适应视图（只动相机）。 */
  const fitView = useCallback((): void => {
    const cam = fitCamera(propsRef.current.graph.nodes, positionsRef.current, n => radiiRef.current.get(n.id) ?? 8, sizeRef.current)
    if (cam) camRef.current = cam
    scheduleFrame()
  }, [scheduleFrame])

  /**
   * 跑一次布局并把结果并进坐标表。
   *
   * 两个易漏点：
   *   ① 固定节点必须在布局后**按原位置还原**。布局模块只接收一份坐标表，没有「固定」的概念；
   *      不还原的话「📌 固定」按下去、再动一下力度滑杆就白按了（改前 ECharts 版靠 `fixed:true` 做到了）。
   *   ② 结构变化后要清掉已消失节点的坐标，否则 localStorage 会随浏览过的图单调膨胀。
   * @param fresh - 是否从确定性初值重算（「重新布局」按钮）。
   */
  const relayoutNow = useCallback(async (fresh: boolean): Promise<void> => {
    const p = propsRef.current
    if (!layoutSession.visible || p.graph.nodes.length === 0) return
    layoutTimerRef.current?.cancel()
    layoutSession.dirty = true
    layoutSession.fresh = fresh
    // 完整收敛开始后不再补一帧旧参数的预览，避免它把刚开始的平滑过渡打断。
    if (previewFrameRef.current !== 0) {
      cancelAnimationFrame(previewFrameRef.current)
      previewFrameRef.current = 0
    }
    const seq = ++layoutSeqRef.current
    const graphAtStart = p.graph
    const forceAtStart = forceKeyOf(p.settings)
    const pinned = p.pinnedIds ?? EMPTY_SET
    const pinnedSnapshot = new Map<string, Point>()
    for (const id of pinned) {
      const pos = positionsRef.current.get(id)
      if (pos) pinnedSnapshot.set(id, { x: pos.x, y: pos.y })
    }
    // 自动布局从当前坐标热启动，没必要跑满首次布局的迭代数；手动「重新布局」仍跑完整档位。
    const iterations = fresh || needsFitRef.current ? undefined : warmLayoutIterations(p.graph.nodes.length)
    const result = await layoutSession.runner.run({
      graph: p.graph,
      settings: p.settings,
      scope: p.positionScope,
      ...(fresh ? { fresh: true } : { saved: positionsRef.current }),
      ...(iterations !== undefined ? { iterations } : {}),
    })
    // 期间又发起了新的布局、参数变化或结构变化：这份结果已经过期，丢掉。
    const current = propsRef.current
    if (
      !layoutSession.visible || result.engine === 'cancelled' || seq !== layoutSeqRef.current ||
      current.graph !== graphAtStart || current.positionScope !== p.positionScope ||
      current.settings.islandShape !== p.settings.islandShape || forceKeyOf(current.settings) !== forceAtStart
    ) return
    layoutSession.dirty = false

    // 先在目标副本上完成尺度归一、固定节点还原与碰撞松弛，再一次性开始过渡。
    // 直接改 positionsRef 会让画面在目标计算到一半时短暂停留在半成品坐标上。
    const target = new Map<string, Point>()
    for (const n of p.graph.nodes) {
      const pos = result.positions.get(n.id)
      if (pos) target.set(n.id, { x: pos.x, y: pos.y })
    }
    // 把坐标尺度校准到「按节点半径表达的间距」。FA2 的坐标是无量纲的：节点少时自然尺度极小
    // （2 个节点约 ±6 单位），而节点半径是 5~23px，两个圆会直接叠住，画布的自适应缩放又有上限补不回来。
    // 这一步必须在还原固定节点**之前**做，否则固定节点会与其余节点失去相对一致性。
    const scale = spacingScale(p.graph.nodes, radiiRef.current, target, p.settings.nodeGap)
    if (Math.abs(scale - 1) > 1e-6) {
      for (const pos of target.values()) {
        pos.x *= scale
        pos.y *= scale
      }
    }
    for (const [id, pos] of pinnedSnapshot) target.set(id, pos)
    // 布局落定后再松弛一次：FA2 只保证「不挤成一团」，不保证圆不相交；
    // 固定节点在上面已经还原到位，这里让它们作为障碍把别人推开而自己不动。
    //
    // 轮数由 4 提到 24：间距归一改成双向之后，**压缩会一次性造出十几处相交**
    // （真机 65 节点的群组网络压到 0.45× 后一次相交 16 对）。实测残留相交对：
    // 2 轮 7 对 / 4 轮 **3 对** / 8 轮 0 对 / 16 轮 0 对 / 24 轮 0 对且最小间距比 1.078
    // （目标 1.08，等于已收敛）/ 32 轮 1.080。松弛是网格化 Jacobi，250 节点一轮 <1ms，
    // 多出来的二十轮远小于前面 FA2 那 70ms；而 4 轮会把「压缩」的收益又用重叠赔回去。
    relaxCollisions(p.graph.nodes, target, radiiRef.current, { iterations: 24, skip: p.pinnedIds })
    if (needsFitRef.current || positionsRef.current.size === 0) {
      // 首次布局没有“上一帧”可过渡：直接落到目标并取景。
      for (const [id, pos] of target) positionsRef.current.set(id, { x: pos.x, y: pos.y })
      needsFitRef.current = false
      motionRef.current = null
      fitView()
    } else {
      // 自动布局的目标通常与当前坐标有几十到几百单位的差；插值让这段变化成为
      // 可见的连续运动，而不是一帧内整体跳过去。
      motionRef.current = createPositionMotion(
        positionsRef.current,
        target,
        performance.now(),
        undefined,
        p.pinnedIds ?? EMPTY_SET,
      )
    }
    persistTimerRef.current?.restart()
    scheduleFrame()
  }, [fitView, scheduleFrame, layoutSession])

  /**
   * 拖动六个力度滑杆时，先用少量 FA2 迭代做一帧预览。
   *
   * 这不是最终布局：它只让用户在按住滑杆期间看到连续反馈；停止拖动 90ms 后仍由
   * `relayoutNow(false)` 用当前坐标热启动做一次完整收敛，再由 `PositionMotion` 平滑过去。
   * 预览与完整布局分开，避免每个 input 事件都跑满迭代数把主线程钉住。
   */
  const runForcePreview = useCallback((): void => {
    if (!layoutSession.visible || previewFrameRef.current !== 0) return
    if (performance.now() - previewLastAtRef.current < previewIntervalRef.current) return
    previewFrameRef.current = requestAnimationFrame(() => {
      previewFrameRef.current = 0
      const p = propsRef.current
      if (!layoutSession.visible || needsFitRef.current || p.settings.lockLayout || simRef.current || p.graph.nodes.length < 2) return
      const startedAt = performance.now()
      const next = previewLayout({
        graph: p.graph,
        settings: p.settings,
        positions: positionsRef.current,
      })
      previewLastAtRef.current = startedAt
      previewIntervalRef.current = forcePreviewIntervalMs({
        nodeCount: p.graph.nodes.length,
        elapsedMs: performance.now() - startedAt,
      })
      if (next.size === 0) return
      // 新滑杆值到来时，旧的完整布局过渡必须让位给实时预览；否则旧目标会覆盖这一帧。
      motionRef.current = null
      const moved = blendPositions(positionsRef.current, next, PARAM_PREVIEW_BLEND, p.pinnedIds ?? EMPTY_SET)
      if (moved > 0) scheduleFrame()
    })
  }, [scheduleFrame, layoutSession])

  // Auto layouts use a warm start unless the graph needs its first fit.
  const forceKey = forceKeyOf(settings)
  const shapeKey = settings.islandShape
  const previousGraphRef = useRef<BuiltGraph | null>(null)
  const previousForceKeyRef = useRef<string | null>(null)
  const previousShapeRef = useRef<string | null>(null)
  const scopeRef = useRef<string | null>(null)
  useEffect(() => {
    const graphChanged = previousGraphRef.current !== graph || scopeRef.current !== positionScope
    const forceChanged = previousForceKeyRef.current !== forceKey
    const shapeChanged = previousShapeRef.current !== null && previousShapeRef.current !== shapeKey
    previousGraphRef.current = graph
    previousForceKeyRef.current = forceKey
    previousShapeRef.current = shapeKey
    if (!graphChanged && !forceChanged && !shapeChanged) return
    layoutSession.runner.cancel()
    if (graphChanged) {
      motionRef.current = null
      if (previewFrameRef.current !== 0) {
        cancelAnimationFrame(previewFrameRef.current)
        previewFrameRef.current = 0
      }
    }
    if (forceChanged && !graphChanged && !shapeChanged && !propsRef.current.settings.lockLayout) runForcePreview()
    // 锁定力度不妨碍首次安置、结构变化或切换岛形状。
    if (forceChanged && !graphChanged && !shapeChanged && propsRef.current.settings.lockLayout && !needsFitRef.current) {
      layoutTimerRef.current?.cancel()
      layoutSession.dirty = false
      return
    }
    layoutSession.dirty = true
    layoutSession.fresh = false
    if (!layoutTimerRef.current) {
      layoutTimerRef.current = createRestartableTimer({
        delayMs: RELAYOUT_SETTLE_MS,
        run: () => { void relayoutNow(layoutSession.fresh) },
      })
    }
    if (layoutSession.visible) layoutTimerRef.current.restart()
  }, [graph, forceKey, shapeKey, positionScope, relayoutNow, runForcePreview, layoutSession])

  // 坐标落盘：走静默期合并；卸载时兜住最后一笔（布局落定/拖拽结束后立刻切走的情形）。
  useEffect(() => {
    const persist = createRestartableTimer({
      delayMs: PERSIST_SETTLE_MS,
      run: () => { savePositions(positionScope, positionsForPersist()) },
    })
    persistTimerRef.current = persist
    return () => {
      if (persist.pending()) {
        persist.cancel()
        savePositions(positionScope, positionsForPersist())
      }
      persist.dispose()
    }
  }, [positionScope, positionsForPersist])

  /**
   * 作用域变了（切库 / 切到社交图谱）：把坐标表整个换成新的那一份。
   *
   * 为什么画布必须知道这件事：节点 id 不带库前缀，所以上个作用域的坐标对 id 相同的节点
   * （`note:7` 在甲库与乙库是**两条不同的笔记**）会被当成新作用域的初值 —— 切一次就把甲库
   * 调好的形状带进乙库，落盘时还会把只属于甲库的 id 写进乙库的记录里。
   * 设计稿 §4.4 说「同一份 map 里根本不会同时出现两个库的节点」，落实的就是这一段。
   *
   * **顺序很关键**：本 effect 必须排在上面那个落盘 effect **之后**。切作用域时 React 先跑完
   * 所有 cleanup、再依次跑所有 setup：落盘 effect 的 cleanup 会先把**旧表**写回**旧作用域**
   * （它闭包里的 positionScope 还是旧的），之后才轮到这里把坐标表换新。
   * 反过来（把本段放前面）会给旧作用域写进一张空表，等于把旧库的布局清掉。
   *
   * 换完还要重新取景（`needsFitRef`）：新库的包围盒与旧库无关，否则相机会停在上一个库的位置上。
   * 首次挂载时这里也会跑一次（`scopeRef` 初值为 null），等价于把手写初值那条路再走一遍，
   * 结果是幂等的。
   */
  useEffect(() => {
    if (scopeRef.current === positionScope) return
    scopeRef.current = positionScope
    motionRef.current = null
    previewLastAtRef.current = Number.NEGATIVE_INFINITY
    previewIntervalRef.current = 0
    if (previewFrameRef.current !== 0) {
      cancelAnimationFrame(previewFrameRef.current)
      previewFrameRef.current = 0
    }
    positionsRef.current = new Map(loadSavedPositions(positionScope))
    if (socialLookStale(positionScope)) positionsRef.current = new Map()
    needsFitRef.current = true
  }, [positionScope])

  // 尺寸变化：按 DPR 调 backing store，并重画（相机不动，只换视口大小）
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const apply = (): void => {
      const rect = canvas.getBoundingClientRect()
      const w = Math.max(1, Math.round(rect.width))
      const h = Math.max(1, Math.round(rect.height))
      const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1))
      dprRef.current = dpr
      sizeRef.current = { w, h }
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      const mini = miniRef.current
      if (mini) {
        const mw = 148
        const mh = 96
        mini.width = Math.round(mw * dpr)
        mini.height = Math.round(mh * dpr)
        mini.style.width = `${mw}px`
        mini.style.height = `${mh}px`
      }
      scheduleFrame()
    }
    apply()
    const ro = new ResizeObserver(apply)
    ro.observe(canvas)
    return () => { ro.disconnect() }
  }, [scheduleFrame])

  useEffect(() => () => { if (frameRef.current !== 0) cancelAnimationFrame(frameRef.current) }, [])

  // 挂载标志：进 effect 时置回 true，是为了兼容 StrictMode 的「挂载 → 卸载 → 再挂载」
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  /**
   * 头像加载：批量一次请求，而不是逐节点 60 次 RPC。
   *
   * 改前是 `apiGetAvatar` + 并发 6 + 上限 60 个节点；换成 `apiGetAvatarsLocal`（本地
   * head_image.db 优先，未命中再由后端用 contact 表 URL 兜底）之后 RPC 从 60 次降到 1 次，
   * 预算也从 60 提到「小图全覆盖、大图前 240」—— 更快也更完整。
   *
   * 重画守卫用 `mountedRef` 而**不是** effect 作用域里的 `alive`：effect 依赖 `graph`
   * （每次 buildGraph 都重建引用），重跑时 cleanup 会把上一轮的 `alive` 置 false ——
   * 而这一轮请求的头像解码还在进行中，于是「解码完成 → 重画」这一步永远等不到，
   * 画布停在「先解码完的那一批」上（真机实测：240 个头像只画出 131 个，等 20 秒也不动，
   * 且与视口无关）。只有组件**卸载**才该放弃重画，重跑 effect 不算。
   */
  useEffect(() => {
    const wanted: string[] = []
    for (const n of avatarCandidates(graph.nodes, avatarBudget(nodeCount))) {
      const id = avatarIdOf(n)
      if (!id || avatarAskedRef.current.has(id)) continue
      avatarAskedRef.current.add(id)
      wanted.push(id)
    }
    if (wanted.length === 0) {
      // 全都拉过了（切走再切回、或这批节点已有缓存）：只需重画，让 sprite 生效
      scheduleFrame()
      return
    }
    void apiGetAvatarsLocal({ usernames: wanted })
      .then(async (map) => {
        const decodes: Promise<void>[] = []
        for (const username of wanted) {
          const url = map[username] ?? ''
          if (!url) {
            avatarAssets.set(username, { url: '', sprite: null })
            continue
          }
          decodes.push(decodeAvatar(username, url, avatarAssets))
        }
        await Promise.all(decodes)
        if (mountedRef.current) scheduleFrame()
      })
      .catch(() => {
        // 批量接口不可用（后端未就绪等）：把标记还回去，下次数据刷新后重试
        for (const username of wanted) {
          if (!avatarAssets.has(username)) avatarAskedRef.current.delete(username)
        }
      })
  }, [graph, nodeCount, avatarIdOf, scheduleFrame])

  // 外观与状态变化只重画，不重排布局
  useEffect(() => { scheduleFrame() }, [settings, graph, dark, selectedId, hoverNodeId, focusCommunity, hoverCommunity, pinnedIds, scheduleFrame])

  // 图的结构/数据一变，进行中的出现动画立刻作废：旧时间表里的节点 id 可能已经不在图里，
  // 继续按它算进度会留下「永远不亮」的节点。
  useEffect(() => { revealRef.current = null }, [graph])

  /* ── 指针交互 ──────────────────────────────────────────────────────── */

  /** 指针在 canvas 本地坐标系（CSS 像素）中的位置。 */
  const localPoint = (ev: { clientX: number; clientY: number }): Point => {
    const rect = canvasRef.current?.getBoundingClientRect()
    return { x: ev.clientX - (rect?.left ?? 0), y: ev.clientY - (rect?.top ?? 0) }
  }

  const hitAt = (lp: Point): string | null => {
    const p = propsRef.current
    const world = screenToWorld(camRef.current, sizeRef.current, lp.x, lp.y)
    return pickNode(p.graph.nodes, positionsRef.current, n => radiiRef.current.get(n.id) ?? 8, camRef.current, world.x, world.y)
  }

  const onPointerDown = (ev: React.PointerEvent<HTMLCanvasElement>): void => {
    // 只处理主键。右键会随后触发 contextmenu，若这里也建拖拽/选中状态，
    // 菜单打开时节点会被右键“顺手”拖住，而且指针捕获会让菜单点击变迟钝。
    if (ev.button !== 0) return
    // 用户开始直接拖图时，参数过渡必须立刻停下，否则 rAF 会继续把节点拉向旧目标。
    if (previewFrameRef.current !== 0) {
      cancelAnimationFrame(previewFrameRef.current)
      previewFrameRef.current = 0
    }
    motionRef.current = null
    const p = propsRef.current
    const lp = localPoint(ev)
    pointerRef.current = lp
    const hit = hitAt(lp)
    const lock = p.settings.lockLayout
    if (hit && !lock) {
      const pos = positionsRef.current.get(hit)
      const world = screenToWorld(camRef.current, sizeRef.current, lp.x, lp.y)
      dragRef.current = {
        kind: 'node',
        id: hit,
        grabDx: pos ? world.x - pos.x : 0,
        grabDy: pos ? world.y - pos.y : 0,
        camX: camRef.current.x,
        camY: camRef.current.y,
        startX: lp.x,
        startY: lp.y,
        moved: false,
      }
      // 建物理世界：弹簧自然长度取**按下瞬间的实际长度** ⇒ 此刻是零力状态，
      // 所以不拖动时图不会自己动起来（否则每次开始拖都会先抖一下再稳定）。
      const drawn = frameEdges(p.graph.edges, p.graph.nodes).drawn
      const simWorld = createPhysicsWorld({ ...p.graph, edges: drawn }, positionsRef.current, radiiRef.current)
      // 固定/锁定节点当锚点：在模拟里不动，也不参与质心约束
      anchorNodes(simWorld, p.pinnedIds ?? [])
      simRef.current = { world: simWorld, id: hit, target: { x: pos?.x ?? 0, y: pos?.y ?? 0 }, releasedAt: 0 }
    } else {
      dragRef.current = {
        kind: 'pan',
        grabDx: 0,
        grabDy: 0,
        camX: camRef.current.x,
        camY: camRef.current.y,
        startX: lp.x,
        startY: lp.y,
        moved: false,
      }
    }
    if (hit) p.onSelect(hit)
    ev.currentTarget.setPointerCapture(ev.pointerId)
  }

  const onPointerMove = (ev: React.PointerEvent<HTMLCanvasElement>): void => {
    const lp = localPoint(ev)
    pointerRef.current = lp
    const drag = dragRef.current
    if (!drag) {
      scheduleFrame()
      return
    }
    const moved = drag.moved || Math.abs(lp.x - drag.startX) > 3 || Math.abs(lp.y - drag.startY) > 3
    drag.moved = moved
    if (!moved) return
    if (drag.kind === 'node' && drag.id) {
      const world = screenToWorld(camRef.current, sizeRef.current, lp.x, lp.y)
      // 这里只更新「指针目标」；坐标由物理积分推进（在 paint 里逐帧做）。
      // 不在 pointermove 里推进：高采样率鼠标一秒几百次 move，等于把物理步进绑在
      // 轮询率上（145Hz 鼠标的模拟速度会是 60Hz 的两倍多），逐帧才是稳定手感。
      const sim = simRef.current
      if (sim && sim.id === drag.id) sim.target = { x: world.x - drag.grabDx, y: world.y - drag.grabDy }
      scheduleFrame()
      return
    }
    // 平移：屏幕位移除以 k 换回世界位移
    const k = camRef.current.k
    camRef.current = {
      k,
      x: drag.camX - (lp.x - drag.startX) / k,
      y: drag.camY - (lp.y - drag.startY) / k,
    }
    scheduleFrame()
  }

  const onPointerUp = (ev: React.PointerEvent<HTMLCanvasElement>): void => {
    const drag = dragRef.current
    dragRef.current = null
    ev.currentTarget.releasePointerCapture?.(ev.pointerId)
    if (!drag) return
    if (drag.kind === 'node') {
      // 拖拽结束才落盘：拖拽过程中逐帧写 localStorage 正是改前 L8 的问题
      if (drag.moved) {
        // 松手不是「停住」而是「开始收敛」：物理世界继续积分 SETTLE_MS 毫秒，
        // 期间阻尼逐渐加重让图平滑停下，收敛完成后才写最终态（存下来必须是不重叠的）。
        const sim = simRef.current
        if (sim && sim.id === drag.id) sim.releasedAt = performance.now()
        // 兜底落盘：万一用户在收敛途中关掉面板，至少有一份状态被写下（收敛完还会再写一次）
        persistTimerRef.current?.restart()
        scheduleFrame()
      } else {
        // 只是点了一下没拖动：没有要收敛的东西，把世界丢掉（否则它会一直挂在 ref 上）
        simRef.current = null
      }
    } else if (!drag.moved) {
      const world = screenToWorld(camRef.current, sizeRef.current, drag.startX, drag.startY)
      const edge = pickEdge(
        propsRef.current.graph.edges,
        positionsRef.current,
        camRef.current,
        world.x,
        world.y,
      )
      if (edge && propsRef.current.onSelectEdge) propsRef.current.onSelectEdge(edge)
      else propsRef.current.onSelect(null)
    }
    scheduleFrame()
  }

  const onPointerLeave = (): void => {
    pointerRef.current = null
    if (propsRef.current.hoverNodeId != null) propsRef.current.onHoverNode?.(null)
    scheduleFrame()
  }

  const onWheel = (ev: React.WheelEvent<HTMLCanvasElement>): void => {
    const lp = localPoint(ev)
    camRef.current = zoomAt(camRef.current, sizeRef.current, lp.x, lp.y, Math.pow(0.999, ev.deltaY))
    scheduleFrame()
  }

  const onDoubleClick = (ev: React.MouseEvent<HTMLCanvasElement>): void => {
    const hit = hitAt(localPoint(ev))
    if (hit) propsRef.current.onFocusNode?.(hit)
  }

  /**
   * 右键命中节点时打开节点菜单。
   *
   * 菜单坐标必须用 `clientX/clientY`：菜单挂在 `document.body` 的 portal 上，
   * 而画布 CSS 坐标以画布左上角为原点（页头/统计条会让两者相差上百像素）。
   * 空白处返回 `false`，保留浏览器原生菜单 —— 画布不能把所有右键都吃掉。
   */
  const onContextMenu = (ev: React.MouseEvent<HTMLCanvasElement>): void => {
    const hit = hitAt(localPoint(ev))
    if (!hit || !propsRef.current.onNodeContextMenu) return
    ev.preventDefault()
    pointerRef.current = localPoint(ev)
    // 右键也先选中该节点：菜单操作与画布高亮指向同一个目标，关闭菜单后状态不会错位。
    propsRef.current.onSelect(hit)
    propsRef.current.onNodeContextMenu(hit, { x: ev.clientX, y: ev.clientY })
  }

  const onMiniClick = (ev: React.PointerEvent<HTMLCanvasElement>): void => {
    const t = minimapRef.current
    if (!t) return
    const rect = miniRef.current?.getBoundingClientRect()
    const mx = ev.clientX - (rect?.left ?? 0)
    const my = ev.clientY - (rect?.top ?? 0)
    camRef.current = { k: camRef.current.k, x: (mx - t.ox) / t.s + t.minX, y: (my - t.oy) / t.s + t.minY }
    scheduleFrame()
  }

  /* ── 导出 ──────────────────────────────────────────────────────────── */

  /** 在离屏画布上按目标画幅与风格重绘（PNG 导出与海报图层共用）。 */
  const renderOffscreen = useCallback((opts: { w: number; h: number; style: PosterStyle }): HTMLCanvasElement => {
    const p = propsRef.current
    const scale = 2
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(opts.w * scale))
    canvas.height = Math.max(1, Math.round(opts.h * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建导出画布')
    ctx.setTransform(scale, 0, 0, scale, 0, 0)
    ctx.fillStyle = EXPORT_BG[opts.style]
    ctx.fillRect(0, 0, opts.w, opts.h)
    const size = { w: opts.w, h: opts.h }
    const cam = fitCamera(p.graph.nodes, positionsRef.current, n => radiiRef.current.get(n.id) ?? 8, size) ?? { x: 0, y: 0, k: 1 }
    drawScene(ctx, buildScene({
      positions: positionsRef.current,
      radii: radiiRef.current,
      sprites: spriteMap(),
      camera: cam,
      size,
      isDark: styleIsDark(opts.style),
      interactive: false,
    }))
    return canvas
  }, [buildScene, spriteMap])

  useImperativeHandle(ref, () => ({
    fitView,
    centerOn: (id: string) => {
      const pos = positionsRef.current.get(id)
      if (!pos) return
      camRef.current = { k: Math.max(camRef.current.k, 1.1), x: pos.x, y: pos.y }
      scheduleFrame()
    },
    /**
     * 「播放动画」= **由一个节点逐个衍生出全部节点**。
     *
     * 起点取 `self`（社交图谱是「我」—— 整张图的枢纽）；知识图谱没有「我」，
     * `buildRevealPlan` 会退回权重最高的那张笔记。节点按 BFS 层序、层内按到起点的
     * 距离依次淡入并放大（半径 0.35 → 1），边在两端都出现后才跟着淡入。
     *
     * 相机同时平滑适应全图：不推的话，刚衍生出来的节点很可能在视野外，等于白放。
     * 改前这个按钮只是推一次 550ms 的镜头，看不出一点「动画」。
     */
    runAnimation: () => {
      const p = propsRef.current
      if (p.graph.nodes.length === 0) return
      const plan = buildRevealPlan(p.graph.nodes, p.graph.edges, SELF_ID, positionsRef.current)
      if (plan.totalMs <= 0) return
      const to = fitCamera(p.graph.nodes, positionsRef.current, n => radiiRef.current.get(n.id) ?? 8, sizeRef.current)
      const t0 = performance.now()
      revealRef.current = { plan, t0 }
      if (frameRef.current !== 0) { cancelAnimationFrame(frameRef.current); frameRef.current = 0 }
      animRef.current = to ? { from: camRef.current, to, t0, dur: 550 } : null
      const step = (): void => {
        const anim = animRef.current
        if (anim) {
          const t = Math.min(1, (performance.now() - anim.t0) / anim.dur)
          // easeOutCubic：起步快、收尾稳，比线性更像「推镜头」
          const e = 1 - Math.pow(1 - t, 3)
          camRef.current = {
            k: anim.from.k + (anim.to.k - anim.from.k) * e,
            x: anim.from.x + (anim.to.x - anim.from.x) * e,
            y: anim.from.y + (anim.to.y - anim.from.y) * e,
          }
          if (t >= 1) animRef.current = null
        }
        paint()
        if (performance.now() - t0 < plan.totalMs) {
          frameRef.current = requestAnimationFrame(step)
        } else {
          // 收尾：清掉进度再画一帧，确保停在「完整图」上（别让最后一帧的半亮状态留在屏上）
          revealRef.current = null
          animRef.current = null
          frameRef.current = 0
          paint()
        }
      }
      frameRef.current = requestAnimationFrame(step)
    },
    relayout: () => { void relayoutNow(true) },
    exportSvg: () => {
      const p = propsRef.current
      const scene = buildScene({
        positions: positionsRef.current,
        radii: radiiRef.current,
        sprites: spriteMap(),
        camera: camRef.current,
        size: sizeRef.current,
        isDark: p.dark ?? false,
        interactive: false,
      })
      return Promise.resolve(sceneToSvg(scene, (n) => {
        const id = avatarIdOf(n)
        return id ? (avatarAssets.get(id)?.url ?? '') : ''
      }))
    },
    exportPng: (ratio, style) => {
      const { width, height } = EXPORT_SIZES[ratio]
      return Promise.resolve(renderOffscreen({ w: width, h: height, style }).toDataURL('image/png'))
    },
    renderPoster: async (ratio, style) => {
      const p = propsRef.current
      const g = p.graph
      const topFriends = [...g.nodes]
        .filter(n => n.kind !== 'self')
        .sort((a, b) => (b.intimacy ?? 0) - (a.intimacy ?? 0) || b.weight - a.weight)
        .slice(0, 5)
      const topRelations: PosterRelation[] = topFriends.map(n => ({
        name: n.label,
        msg: Math.round(n.intimacy ?? n.weight),
        sprite: avatarAssets.get(avatarIdOf(n))?.sprite ?? null,
      }))
      const communities: PosterCommunity[] = groupCommunities(g).slice(0, 8).map(c => ({
        color: communityColor(c.id),
        count: c.members.length,
        names: c.members.slice(0, 2).map(m => m.label).join('、'),
      }))
      const stats: PosterStatItem[] = [
        { label: '节点', value: String(g.nodes.length) },
        { label: '连线', value: String(g.edges.length) },
        { label: '圈子', value: String(g.communityCount) },
      ]
      // 海报里的图谱层按**目标框比例**渲染（内部再乘 2 倍抗锯齿）。
      // 旧版固定 16:9（1184×360）再 contain 进竖版框，宽高比不一致会把左右裁掉。
      const layout = getPosterLayout(ratio)
      const layer = renderOffscreen({ w: layout.graphArea.w, h: layout.graphArea.h, style })
      /** 图谱卡标题行的元信息：口径一眼可见。横版卡片窄，省略「中心：我」避免被图例挤成省略号。 */
      const graphMeta = ratio === '16:9'
        ? `${p.settings.friendsOnly ? '仅好友' : '全部联系人'} · 共同群 ≥ ${String(p.settings.minCommon)}`
        : `中心：我 · ${p.settings.friendsOnly ? '仅好友' : '全部联系人'} · 共同群 ≥ ${String(p.settings.minCommon)}`
      const legendItems: PosterLegendItem[] = [
        { kind: 'dot', color: '#36c08f', label: '颜色 = 圈子' },
        { kind: 'line', color: '#8a94a8', label: '灰线 = 共同群/群结构' },
        { kind: 'line', color: '#12a45f', label: '绿线 = 好友/邀请/回复/@提及' },
        { kind: 'line', color: '#3b82f6', label: '蓝线 = 亲密度' },
        { kind: 'dot', color: '#c9a227', label: '半径 = 消息量' },
      ]
      const input: PosterInput = {
        graphLayer: layer,
        ratio,
        style,
        tag: '社交关系图谱',
        title: '我的微信社交圈',
        subtitle: '基于本地消息数据 · 圈子洞察',
        graphMeta,
        stats,
        topRelations,
        communities,
        legendItems,
        blurNodes: p.settings.blurNodes,
        legend: '颜色 = 圈子 · 灰线 = 共同群/群结构 · 绿线 = 好友/邀请/回复/@提及 · 蓝线 = 与我亲密度 · 半径 = 消息量',
        footer: `由 DSH 本地生成 · ${new Date().toLocaleDateString()}`,
        scale: 2,
      }
      return posterToDataUrl(buildPoster(input), 'jpeg')
    },
  }), [avatarIdOf, buildScene, fitView, paint, relayoutNow, renderOffscreen, scheduleFrame, spriteMap])

  /** 网格底纹仍由 CSS 画（与改前一致），画布本身透出它。 */
  const gridBg = settings.showGrid
    ? (dark
      ? 'radial-gradient(circle at 1px 1px, rgba(255,255,255,0.04) 1px, transparent 0) 0 0 / 28px 28px, #141414'
      : 'radial-gradient(circle at 1px 1px, rgba(90,80,70,0.05) 1px, transparent 0) 0 0 / 28px 28px, #f7f6f3')
    : undefined

  return (
    <>
      <canvas
        ref={canvasRef}
        className={css.graphCanvas}
        style={gridBg ? { background: gridBg } : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerLeave}
        onPointerCancel={onPointerUp}
        onDoubleClick={onDoubleClick}
        onWheel={onWheel}
        onContextMenu={onContextMenu}
        data-locked={settings.lockLayout || undefined}
        // 把交互状态暴露成 data 属性：画布内容是位图，e2e 无法从 DOM 断言「悬停/选中是否生效」，
        // 只能靠截图逐字节比较（噪音大、失败时说不清是检测坏了还是绘制坏了）。
        data-hover={hoverNodeId ?? undefined}
        data-selected={selectedId ?? undefined}
        aria-label="社交关系图谱画布"
      />
      <canvas
        ref={miniRef}
        className={css.minimap}
        data-hidden={hideMinimap || undefined}
        aria-label="图谱小地图"
        onPointerDown={onMiniClick}
        onContextMenu={(ev) => { ev.preventDefault() }}
      />
    </>
  )
})
