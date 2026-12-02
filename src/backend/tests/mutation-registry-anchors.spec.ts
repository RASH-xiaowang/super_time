/**
 * 变异登记表的**锚点不许腐烂**守卫（登记纪律自己的机检）。
 *
 * 为什么现在补这一条：本仓有三次「改了代码 ⇒ 某条早就登记的变异锚点悄悄失配」的事故
 * （M63/M64 因 `cachedBySig`→`cachedBySigAsync` 改名、M54 因写入侧改动、M124 因空白差异）。
 * 三次都**不是人眼看到的**，而是有人手动跑了全表才报出「锚点失效 / 未执行」——
 * 而全表一次要跑两百多次 vitest，事实上没人每轮都跑。于是「这条守卫到底会不会咬」
 * 这个事实在两轮之间是**没人守着**的：锚点失配 = 那条反证静默失效 = 下一轮以为还防着。
 *
 * 这一条把那个检查变成普通单测里的一环：每条变异的 `from` 必须在目标文件里**恰好命中一次**
 * （命中 0 次 ⇒ 锚点腐烂；命中 ≥2 次 ⇒ 跑手会拒绝执行，因为它无法确定改哪一处）。
 * 顺手把登记表的其他结构性前提一起钉：条目数量级、id 唯一、`spec` 文件存在、`to` 与 `from` 不同。
 * @vitest-environment node
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

type Mutation = { id: string; why: string; file: string; from: string; to: string; spec: string }
/**
 * 登记表是 `.mjs`（跑手与判据共用一份数据），测试树没开 `allowJs` ⇒ 走**动态导入**，
 * 形状由 `scripts/mutations-registry.d.mts` 声明（静态 `import` 与动态 `import` 都会被
 * tsc 报成「找不到声明文件」）。声明与数据是否对得上，由下面那条「每条的字段都是非空字符串
 * （`to` 允许为空 —— 那是「把这段删掉」型变异）」的运行时断言兜住 —— 写错的声明不会让这条守卫静默变宽。
 */
const { MUTATIONS } = await import('../../../scripts/mutations-registry.mjs')
const rows: readonly Mutation[] = MUTATIONS

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/**
 * 登记表条数下限（**只许涨**）。2026-09-27 实测 379 条（同日 344 → 361：#19/#20 收尾 +7、
 * P3-1 收尾 M349–M355、whisper 只读目录闸门 M356–M362、签发私钥搬家 M363–M364、
 * P1-6 xlsx 换 SheetJS CDN 源 M365–M369、#24 的 ESLint DB 闸门 M370–M373、跑手自检靶子 M374、
 * 台账序号可追溯性 M375、总览留白审计的就绪钩子 M376、卡片折叠 M377/M378、世界层等距立体 M379–M382、
 * 172 接口性能修复 M383–M390），
 * 这个数**贴着实测条数**——下面那条反例判据
 * 只保证「丢 38 条必红」，留余量等于给这条下限打折。
 *
 * 为什么要有这个数：表按闸门容量切成多份之后，"新的一份忘了聚合进来"不报任何错 ——
 * 那天切完 `batch3c` 就漏接过一次，`MUTATIONS` 从 344 悄悄掉到 306，
 * 而当时唯一的数量判据是「>150」，全绿。号段连续性也拦不住（缺号才 4 个）。
 * 加一条变异就把这个数抬上去；掉下来就是有人把某份表弄丢了。
 * **抬数这件事自己也会漏**（2026-09-27 实测：只改了注释里的条数、`REGISTRY_MIN` 那行忘了改，
 * 于是它比实测松 4 条而全绿）—— 所以下面那条「松太多」的反例判据看的是**这个常量**与实测的差，
 * 不是注释。
 * **2026-09-30：出网开关全部移除后，登记表从 387 降到 367** —— 删掉的 20 条
 * （M24/M25/M26/M51/M52/M53/M54/M57/M58/M59/M182/M183/M187/M200/M284/M285/M286/M287/M288/M382）
 * 守的都是「开关打开 ⇒ 拦下 / 镜像 / 闸门顺序」这类**行为本身已不存在**的命题，
 * 留着锚点必腐烂、放宽又等于自欺，所以按纪律**删条目 + 同步降低这个下限**；
 * 另外 4 条（M184/M198/M199/M202）只换了锚点形态（脱敏与整批过闸的性质没变）。
 * **2026-10-08：文档精简，登记表从 370 降到 369** —— 删掉的 1 条（M375）守的是
 * 「整改台账那行的 `#12` 序号不许丢」，而它的靶子与判据
 * （`audit-ledger-coverage.spec.ts`）**都随文档精简一起删掉了**：那条命题的载体没有了，
 * 留着锚点必腐烂。与 2026-09-30 那次同性质，按同一条纪律处理：
 * **删条目 + 同步降低这个下限**，并在这里记明删的是哪条、为什么。
 * **2026-10-08：朋友圈图片「一屏 9 张全挂」的修复，登记表 369 → 376** —— 新增 7 条
 * （M394–M400），全部围同一个真因：微信 CDN 在 JPEG 的 EOI 之后恒定挂一段 24 字节签名块，
 * 而旧判据要求「最后两字节必须是 ff d9」，真机上 9/9 张好图全被判成失败。
 * 这批里 M394（不裁尾块）与 M397（不看 x-enc）**界面看不出区别**，只有字节级断言咬得住；
 * M395（搜索窗口放大到无界）与 M396（密钥流长度闸门）则是两道静默失效的闸门 ——
 * 前者让「图被截断」也判通过，后者让「头对尾错」一路走到用户屏幕上。
 *
 * **2026-10-08：高清原图（自动取原图 + 落盘 + 每次进入覆盖缩略图），376 → 382** ——
 * 新增 6 条（M401–M406）。这批围的是一个闭环：**后端把顺序排对还不够**，前端缓存
 * 若不记「这是不是原图」，老版本存下来的缩略图会永久遮住后来才拿得到的高清图（M405）。
 * 另有一条 M402 方向相反且更阴 —— 若让缩略图也写穿落盘缓存，它就成了永久的「高清」，
 * 功能被自己的缓存反转。两条都不影响界面显示，只能靠字节级/接线断言咬住。
 *
 * **2026-10-08：第二次修，382 → 385**（M407–M409）。用户仍看不到图，逐层查到两处：
 *   · **M407**：卡片在「后端还没回话」时拿朋友圈 CDN 地址当 src 顶着，而那是
 *     **WxIsaac64 密文**（响应头恒为 `x-enc: 1`，头四字节 `ce 6c e7 d1`）——
 *     这条兜底**原理上永远渲染失败**，却一直摆在那里当「兜底」；
 *   · **M408/M409**：前端 IndexedDB 里 1186 条缓存有 1093 条（331 MB）是修复前存进去的，
 *     **没有 `thumb` 字段** ⇒ 与「原图」无法区分 ⇒ 一格恢复出这样的图就永远挂着
 *     「图片加载失败」，还被标成「已取过」而永不重取。
 * 这三条都不产生任何显式报错，全靠接线断言与字节级清点才看得见。
 *
 * **2026-10-08：取图口径改成「先网后本」，385 → 388**（M410–M412）。产品规则：有网直接向
 * 微信 CDN 要 `/0` 那份原图显示、取回即落盘；**只有无网时**才用已下载的本地缓存。
 * 这三条分别钉住三个「看不出来」的退化：
 *   · **M410** 有网时若让本地压过 CDN ⇒ 规则被改回「本地优先」，界面照样显示原图，
 *     只是本该更新的图永远停在旧版本；
 *   · **M411** 界面不把网络状态告诉后端 ⇒ **断网时照样出网**，每次取图都要等一个
 *     注定失败的请求加超时，而 CDN 一失败又回落本地 ⇒ 用户感到的是「出不来而且很慢」，
 *     真实病因（断网）被完全掩盖；
 *   · **M412** 有网时也先恢复 IndexedDB ⇒ 等于把「不用经过本地判断」这条规则作废。
 *
 * **2026-10-08 阶段 0：渲染层 console 进诊断日志，388 → 392**（M413–M416）。修复前
 * `app.log` 里 `moments-media` / `renderer` / `取图失败` 各 **0 行** —— 渲染层的告警一行都
 * 取不到，排查朋友圈问题时只能靠「零 RPC + failed 分支」这类间接现象反推，连续判错三次。
 * 这批围的是**四个不产生任何报错**的退化：
 *   · **M413** 函数与测试都在、导出也在，但**没人调用** —— 死代码，且症状与修复前一模一样；
 *   · **M414** 忽略传入的 levels ⇒ `SUPERTIME_RENDERER_LOG_LEVELS` 看起来存在却无效，
 *     「加日志」这件事白做一轮；
 *   · **M415** 级别标签从 renderer 改掉 ⇒ 分不清一行是渲染层还是主进程写的；
 *   · **M416** 默认档位悄悄放宽成全收 ⇒ 把 2 MB × 3 份轮转冲掉，真正要查的行被挤掉。
 */
// 2026-10-13：旧自动回复链路（batch3g，M478–M481）⇒ 453 → 457；
// 同日前端多实例收口再加两条（M482 会话查询丢 slot、M483 事件丢 slot）⇒ 457 → 459；
// M5（来源区分 + 当前实例标记）三条 ⇒ 459 → 462。
// 同日「快照旁文件纪律」（batch3i）三条（M492 换代留旧 -wal、M494 修复不清本地残留、
// M495 FTS 分词器误判成损坏）⇒ 467 → 470。**同批一条没进表**：「清不掉就不发布」单独
// 造不出可观测状态（理由写在那份表的头注里）—— 按规矩不塞永远咬不住的那一条。
// 2026-10-13 聊天信息抽屉**实时刷新**（batch3j，M496–M499）四条 ⇒ 470 → 474。
// 同日同步 **WAL 实时推送**（batch3k，M500–M502）三条 ⇒ 474 → 477。
// 同日会话/消息列表**实时更新收口**（batch3l，M503–M507）五条 ⇒ 477 → 482。
// 同日微信数据面 **WAL 实时刷新全覆盖**（batch3m，M508–M510）三条 ⇒ 482 → 485。
// 同日同步主库**尾部增量解密**（batch3n，M511–M513）三条 ⇒ 485 → 488。
// 同日内联分析**异步转写**（batch3o，M514–M516）三条 ⇒ 488 → 491；
// 会话列表「推送即刷」（M517）一条 ⇒ 491 → 492。
// 同日主库**页级差分**增量（batch3p，M518–M520）三条 ⇒ 492 → 495。
// 同日 wxgf 高清原图 **ffmpeg 兜底**（batch3q，M521–M523）三条 ⇒ 495 → 498。
// 次日**入站监听面的隐私口径**（batch3r，M524–M526）三条 ⇒ 498 → 501。
// 同日局域网远程访问 **HTTP 服务**（batch3s，M527–M534）八条 ⇒ 501 → 509。
// 同日**浏览器态 Remote 与事件中继**（batch3t，M535–M539）五条 ⇒ 509 → 514。
// 同日远程访问**控制面与设置卡片**（batch3u，M540–M543）四条 ⇒ 514 → 518。
// 同日**手机端外壳**（batch3v，M544–M546）三条 ⇒ 518 → 521。
// 同日**手机端聊天页**（batch3w，M547–M552）六条 ⇒ 521 → 527（三栏→单栏栈 / 长按菜单 /
// 选择器转义腐烂；其中 M547 与 M551 是「构建与既有守卫全绿」的死 CSS 型失效）；
// 同日头部居中的可行性门槛（M553）一条 ⇒ 527 → 528；
// 同日 **M6 真数据实测**（总览长条分母 / 总览八格 / 年报卡头 / 单列跨度 / 更多芯片，M554–M558）五条 ⇒ 528 → 533；
// 同日 **M7 触摸目标下限**（batch3x，M559–M560）两条 ⇒ 533 → 535；
// 同日 **M8 表格手机档 + hover 可达性**（batch3y，M561–M563）三条 ⇒ 535 → 538。
// 2026-10-14 发布闭环补全：release.yml 也必须跑全量变异（M579）⇒ 553 → 554。
// 同日设置页 SSR 桥守卫（M580）⇒ 554 → 555。
// 同日 keys.json db_key 多账号分槽 + 零引用导出守卫（M581–M583）⇒ 555 → 558。
// 同日远程访问一次性配对码（M584–M586）⇒ 558 → 561。
// 2026-10-15 远程 HTTP Host 头校验（M587）⇒ 561 → 562。
// 同日 @Remote 入参 schema 硬拒试点（M588）⇒ 562 → 563。
// 2026-10-16 底图 GeoJSON 缓存不许记失败（M589）⇒ 563 → 564。
// 同日历史多实例交互（M590–M591）⇒ 564 → 566。
// 2026-10-17 实例行整行可点（M592）⇒ 566 → 567。
// 同日筛选条一行式（M593）⇒ 567 → 568。
// 同日设置视图合并成一张卡（M594）⇒ 568 → 569。
// 同日实例轨与工作区视觉统一（M595）⇒ 569 → 570。
// 同日会话视图合并成一张卡（M596）⇒ 570 → 571。
// 同日筛选条搜索框不独占整行（M597）⇒ 571 → 572。
// 同日筛选条保留全部预设 chip（M598）⇒ 572 → 573。
// 同日 Segmented 空值选项（M599）⇒ 573 → 574。
// 同日历史导航文案调整（M600）⇒ 574 → 575。
// 同日实例行最后消息时间（M601）⇒ 575 → 576。
// 同日语音时长（M602）⇒ 576 → 577。
// 同日自动回复数据面限定（M603–M604）⇒ 577 → 579。
// 同日系统提示词链路（M605–M606）⇒ 579 → 581。
// 同日长回复分段发送（M607）⇒ 581 → 582。
// 同日默认提示词在输入框中显示（M608）⇒ 582 → 583。
// 同日设置视图两栏布局重设计（M609–M611）⇒ 583 → 586。
// 同日设置视图撑满容器高度（M612–M613）⇒ 586 → 588。
// 同日自动回复规则按数据面分叉 + 30 字上限（M614–M615）⇒ 588 → 590。
// 同日 0 命中兜底对话 + 次级标点切分（M616–M617）⇒ 590 → 592。
// 同日禁止解释自己（M618）⇒ 592 → 593。
// 同日默认提示词第二轮修订（M619–M620）⇒ 593 → 595。
// 同日兜底提示词禁角标（M621）⇒ 595 → 596。
// 2026-10-18 全屏改为铺满工作区（M689，不再盖住任务栏）⇒ 663 → 664。
// 2026-10-19 移除「设置 → 远程访问（手机）」UI（M542/M543/M580 三条守的正是那张已删除的卡片）
// ⇒ 664 → 661。行为本身已不存在，按纪律删条目并同步降低下限。
// 同日删除群聊信息区③ 四条只读开关行（M489 的锚点随 ReadOnlySwitch 一起没了，
// 改注回「不许复活」；另加 M690/M690b/M690c 三条 ⇒ 661 → 664）。
// 同日「导出聊天记录按钮压住群主那一行」（M691–M693 三条：槽位位置 / 塞进内容包 / 滚动区不是 flex）
// ⇒ 664 → 667。
// 2026-10-19 群聊信息改为「滚动区 + 滚动区外固定 footer」后，M691/M692/M693/M490 四条旧布局
// 变异（都在守「槽位在滚动区内 / 用 margin-top:auto 贴底」）已与目标相反，按纪律删条目并同步降低下限
// ⇒ 667 → 663。新布局的归属与 CSS 判据由 `chats-group-info-view.wiring.spec.ts` 与 jsdom 用例覆盖。
// 2026-10-31：自动化集群模块整体移除后删除对应条目 ⇒ 663 → 588。
// 2026-11-29：定时任务落地补 M852/M853（来源不许退回 manual、只跑一次要自停用）
// + M854（到点执行必须补推一次投递）⇒ 588 → 591。
// 同日清理 12 条**已失去靶子**的腐烂条目 ⇒ 591 → 583，逐条理由见下：
//   · M22/M23 —— 它们守的「空态要写长说明」已被用户改反（`consistency-r7.wiring.spec.ts`
//     现在断言的是**不许**写成长说明）；留着等于要求把用户改掉的行为改回来。
//   · M126/127/128/405/412/420 —— 朋友圈媒体页的「前端直连 CDN」旧实现整体迁到
//     `RemoteImg` + 后端图片代理，旧锚点所在形状一处不剩；新守卫是 `remote-image-wiring.spec.ts`（5 项）。
//   · M642/643/644/645 —— 年度报告骨架屏 `annual-skeleton.tsx` 已被
//     `annual-common.tsx#CardCanvasSkeleton` 取代，文件本身不在了。
//   保留并修好 M18/M19（计数守卫仍成立，只是锚点数字跟着真源追到 242 / 43）。
const REGISTRY_MIN = 583

/**
 * 表里除 `to` 之外的五个字段都必须是非空字符串（缺一个字段，跑手就会报成"锚点失效"这种误导性结论）。
 * `to` 允许为空：那是「把这段删掉」型变异（实测有七条这么写）。
 */
const FIELDS = ['id', 'why', 'file', 'from', 'spec'] as const

/**
 * 数锚点命中次数，**与跑手 `scripts/mutation-check.mjs#locate` 同口径**：
 * 先按 LF 找，找不到再按 CRLF 找（本仓既有 LF 文件也有 CRLF 文件，锚点一律写 LF）。
 * 两边必须同一套规则，否则这条守卫会报假腐烂 —— 第一次写就踩到了（三条"缺陷"其实都能命中）。
 */
function countHits(haystack: string, needle: string): number {
  const lf = haystack.split(needle).length - 1
  if (lf === 1) return 1
  const crlf = needle.replace(/\n/g, '\r\n')
  if (crlf === needle) return lf
  const cn = haystack.split(crlf).length - 1
  return cn > 0 ? cn : lf
}

/** 一张表里所有锚点问题：`id → 说明`。判据与反例自证共用这一段，保证测的是同一条码路径。 */
function anchorDefects(list: readonly Mutation[]): string[] {
  const bad: string[] = []
  for (const m of list) {
    const abs = join(ROOT, m.file)
    if (!existsSync(abs)) { bad.push(`${m.id} 目标文件不存在：${m.file}`); continue }
    const hits = countHits(readFileSync(abs, 'utf8'), m.from)
    if (hits === 0) bad.push(`${m.id} 锚点命中 0 次（腐烂：那个形状已经从源码里改掉或删了）：${m.file}`)
    else if (hits > 1) bad.push(`${m.id} 锚点命中 ${String(hits)} 次（不唯一，跑手无法确定改哪一处）：${m.file}`)
    if (m.from === m.to) bad.push(`${m.id} 的 from 与 to 相同（这条变异不会改变任何东西）`)
    if (!existsSync(join(ROOT, m.spec))) bad.push(`${m.id} 指定的判据文件不存在：${m.spec}`)
  }
  return bad
}

describe('变异登记表的锚点不许腐烂', () => {
  it('表不是空的，也不是半张表（聚合出问题的话判据会退化成恒真）', () => {
    expect(rows.length, '一条变异都没登记到 —— 聚合是不是坏了').toBeGreaterThan(150)
    /**
     * 条目数下限 = 实测条数。由来：把表按容量切成多份之后，"新份忘了聚合进来"是
     * **一条错都不报**的 —— 实测切完 `batch3c` 就漏接过一次，表从 344 悄悄掉到 306，
     * 上面那条 >150 与号段连续性都拦不住（缺口才 4 个号）。所以这里放一个**只许涨**的数：
     * 每登记一条就把 `REGISTRY_MIN` 抬上去；掉下来说明有整份表没接进来或被删了。
     */
    expect(rows.length, `登记表只剩 ${String(rows.length)} 条（下限 ${String(REGISTRY_MIN)}）—— 多半是某一份表没被聚合进 MUTATIONS`).toBeGreaterThanOrEqual(REGISTRY_MIN)
    // 反例自证：丢 38 条（那天真实漏接的量）必须被这个数拦住，否则它只是个装饰。
    expect(rows.length - 38 >= REGISTRY_MIN, `少 38 条仍然过 ⇒ 下限 ${String(REGISTRY_MIN)} 比实测 ${String(rows.length)} 松太多`).toBe(false)
    // 「只许涨」的另一半：它**也不许比实测松**。加了几条就得抬几行，否则这道闸门在守一份
    // 越来越空的清单 —— 2026-09-27 真漏过一次（注释里的条数抬到 370，常量还是 366，全绿）。
    // 8 条是"一批"的余量：一次收口通常加 3~7 条，再多就该在提交前先把数对齐。
    expect(rows.length - REGISTRY_MIN,
      `下限比实测松 ${String(rows.length - REGISTRY_MIN)} 条（>8）—— 把 REGISTRY_MIN 抬到实测值`).toBeLessThanOrEqual(8)
    const nums = rows.map((m) => Number(/^M(\d+)-/.exec(m.id)?.[1] ?? 0)).filter((n) => n > 0)
    expect(new Set(nums).size, '有重号（两份表装了同一条）').toBe(nums.length)
    expect(Math.max(...nums), '读不到号段').toBeGreaterThan(300)
    // 打的那一刀可以在源码、脚本或文档里（`scripts/panel-audit.mjs`、`docs/PRIVACY.md` 都有），
    // 但**判据**必须在测试树里 —— 不然「这条守卫会不会咬」就没有可跑的东西。
    const offSpec = rows.filter((m) => !m.spec.startsWith('src/')).map((m) => m.id)
    expect(offSpec, '这些条目指定的判据不在 src 测试树里').toEqual([])
  })

  it('每条都有 why（反证不是靠猜：为什么这一刀该咬人必须写在表里）', () => {
    const thin = rows.filter((m) => m.why.trim().length < 12).map((m) => m.id)
    expect(thin, '这些条目没写理由').toEqual([])
  })

  it('id 唯一（重号会让 --only 与结果账本错位）', () => {
    const seen = new Set<string>()
    const dup = rows.filter((m) => (seen.has(m.id) ? true : (seen.add(m.id), false))).map((m) => m.id)
    expect(dup, '这些变异 id 重复了').toEqual([])
  })

  /**
   * 登记表三份文件的每个字段值都写成**一行双引号串** ⇒ 值里出现裸 `"` 就把字符串提前闭合，
   * 整张表加载失败，报出来的是 `Unexpected identifier` 这种看不出根因的错（本仓已撞三次，
   * 每次都是新加一条变异时把中文引号打成 ASCII 引号）。这里按文本扫，是为了让下一次得到
   * 「哪份文件第几行」的精确红，而不是全表 26 条用例一起崩。要在值里引用一段话，用「」。
   *
   * 2026-09-28：本机 `core.autocrlf=true`，被 git 判定为「未修改」的登记表在**工作区**是 CRLF，
   * 而 `split('\n')` 会留下一个尾巴 `\r` —— 于是 `",?$` 这个收尾永远匹配不上，一条裸引号都没有
   * 的文件也被判成 787 行有罪（假红）。**判据不能依赖行尾**：扫描前先把 `\r` 剥掉。
   * （这条不是放宽 —— 它只在"确实没有裸引号"时才放过，CRLF 与 LF 都是合法的工作区状态。）
   */
  it('登记表文本里没有会提前闭合字符串的裸引号', () => {
    const files = [
      'scripts/mutations-registry.mjs',
      'scripts/mutations-registry.batch3.mjs',
      'scripts/mutations-registry.batch3b.mjs',
      'scripts/mutations-registry.batch3c.mjs',
      'scripts/mutations-registry.batch3d.mjs',
    ]
    const FIELD_LINE = /^(\s*)(id|why|file|from|to|spec): "/
    const CLEAN_LINE = /^\s*(?:id|why|file|from|to|spec): "(?:[^"\\]|\\.)*",?$/
    const bad: string[] = []
    let scanned = 0
    for (const f of files) {
      // 剥掉行尾 `\r`：判据关乎「值里有没有裸引号」，与 LF/CRLF 无关。
      const lines = readFileSync(join(ROOT, f), 'utf8').split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
      lines.forEach((line, i) => {
        if (!FIELD_LINE.test(line)) return
        scanned += 1
        if (!CLEAN_LINE.test(line)) bad.push(`${f}:${String(i + 1)}`)
      })
    }
    expect(scanned, '一个字段行都没扫到 ⇒ 路径或写法判错，这条是恒真').toBeGreaterThan(100)
    expect(bad, `这些行的值里有裸引号（改用「」引用）：\n  ${bad.join('\n  ')}`).toEqual([])
  })

  it('每条的字段都是非空字符串（形状与 `mutations-registry.d.mts` 那份声明对得上）', () => {    const bad: string[] = []
    for (const m of rows) {
      for (const f of FIELDS) {
        const v = m[f]
        if (typeof v !== 'string' || v.trim() === '') bad.push(`${m.id}.${f}`)
      }
    }
    expect(bad, '这些字段缺失或为空 —— 跑手对缺字段的条目会报成「锚点失效」那种误导性结论').toEqual([])
  })

  it('每条锚点在目标文件里恰好命中一次，且指定的判据文件还在', () => {
    expect(anchorDefects(rows), `登记表有 ${String(rows.length)} 条，逐条核对结果：`).toEqual([])
  })

  it('反例自证：四种坏法都能被同一段判据分出来', () => {
    // 锚点拼出来写：**字面量写进本文件就会让它在文件里出现两次**（定义 + 这条用例自己），
    // 于是"恰好命中一次"的对照条目自己把自己判成坏 —— 第一次写就踩到了这个自指坑。
    const sample = ['function ', 'countHits('].join('')
    const dupFrom = ['bad.pu', 'sh('].join('')
    const good: Mutation = { id: 'G-ok', why: '这是一条用来当对照的好条目', file: 'src/backend/tests/mutation-registry-anchors.spec.ts', from: sample, to: 'function countHitsX(', spec: 'src/backend/tests/mutation-registry-anchors.spec.ts' }
    expect(anchorDefects([good]), '连对照条目都报坏 ⇒ 判据本身有问题').toEqual([])
    // ① 锚点腐烂（现仓不存在的一段）
    const rotten: Mutation = { ...good, id: 'R-rotten', from: ['const ', '这段全仓都不存在的锚点 = 1'].join('') }
    expect(anchorDefects([rotten])[0] ?? '').toContain('命中 0 次')
    // ② 锚点不唯一（本文件里这段出现两次以上）
    const dup: Mutation = { ...good, id: 'R-dup', from: dupFrom }
    expect(anchorDefects([dup])[0] ?? '').toContain('命中')
    // ③ from === to（改了等于没改）
    const noop: Mutation = { ...good, id: 'R-noop', to: sample }
    expect(anchorDefects([noop])[0] ?? '').toContain('不会改变任何东西')
    // ④ 判据文件不存在（跑手会把红记到一个不存在的文件上）
    const ghost: Mutation = { ...good, id: 'R-ghost', spec: 'src/backend/tests/这个文件不存在.spec.ts' }
    expect(anchorDefects([ghost])[0] ?? '').toContain('判据文件不存在')
    // ⑤ 目标文件不存在
    const missing: Mutation = { ...good, id: 'R-missing', file: 'src/backend/这个文件不存在.ts' }
    expect(anchorDefects([missing])[0] ?? '').toContain('目标文件不存在')
  })

  /**
   * 跑手自己的自检靶子（`--self-test` 用的那两个文件与那把锚点）。
   *
   * 为什么单独守：2026-09-27 实测漂过一整次 —— `wiring-kit` 从 `panels/` 搬进 `test-helpers/` 之后，
   * 自检的 S3/S4 一起报「锚点失效」，而**没有任何一条判据会发现这件事**：全量表逐条 spawn 的是
   * 各条目自己的 `spec`，从不读那三个常量，于是「验证守卫的守卫」坏了而 `npm test` 与
   * `check:mutation` 都照样绿。这里不重跑自检（那要在 vitest 里嵌套一层 vitest，慢且会互抢 worker），
   * 只钉住自检成立的前提；三个常量都从跑手源码里现读，不在这里重抄一遍（重抄就会二次漂）。
   */
  function selfTargetDefects(toolText: string): string[] {
    const pick = (name: string): string => {
      const m = new RegExp(`^const ${name} = '([^']*)'$`, 'm').exec(toolText)
      return m?.[1] ?? ''
    }
    const bad: string[] = []
    const file = pick('SELF_FILE')
    const spec = pick('SELF_SPEC')
    const anchor = pick('SELF_ANCHOR')
    if (file === '' || spec === '' || anchor === '') {
      bad.push(`读不到自检常量（跑手改了写法？现在：SELF_FILE='${file}' SELF_SPEC='${spec}'）`)
      return bad
    }
    for (const [label, p] of [['SELF_FILE', file], ['SELF_SPEC', spec]] as const) {
      if (!existsSync(join(ROOT, p))) bad.push(`${label} 指向的文件不在了（多半是被搬走或改名）：${p}`)
    }
    if (existsSync(join(ROOT, file))) {
      const hits = countHits(readFileSync(join(ROOT, file), 'utf8'), anchor)
      if (hits !== 1) bad.push(`自检锚点在 ${file} 里命中 ${String(hits)} 次（必须恰好 1 次）：${anchor}`)
    }
    return bad
  }

  it('跑手自己的自检靶子还在（它坏了的时候，全量表可以一声不吭地绿）', () => {
    const toolPath = join(ROOT, 'scripts', 'mutation-check.mjs')
    expect(existsSync(toolPath), 'scripts/mutation-check.mjs 不在了').toBe(true)
    const tool = readFileSync(toolPath, 'utf8').replace(/\r\n/g, '\n')
    expect(selfTargetDefects(tool), '自检靶子的现状').toEqual([])
    // 反例①：路径漂了（就是 2026-09-27 真实发生过的那件事）
    const realFile = /const SELF_FILE = '([^']*)'/.exec(tool)?.[1] ?? ''
    expect(realFile, '上面那条已经读不到常量了，反例无从构造').not.toBe('')
    const ghost = selfTargetDefects(tool.replace(`const SELF_FILE = '${realFile}'`, "const SELF_FILE = 'src/client/__不存在的目录__/wiring-kit.ts'"))
    expect(ghost.join(' | '), '把靶子路径改没，判据必须报').not.toEqual([])
    // 反例②：锚点改成永远命不中（等价于「自检静默失效」的另一半）
    const mangled = selfTargetDefects(tool.replace(/^const SELF_ANCHOR = '(.*)'$/m, "const SELF_ANCHOR = 'export function __atLeastNotAnymore__('"))
    expect(mangled.join(' | '), '把自检锚点改坏，判据必须报').not.toEqual([])
    // 反例自证自己也得可信：这两个反例都该指向**同一个**跑手文件，否则说明 replace 打空了
    expect(tool.includes("const SELF_FILE = '"), 'replace 的锚点形状与跑手源码不符 ⇒ 两个反例都是假的').toBe(true)
    expect(tool.includes('const SELF_ANCHOR = '), 'replace 的锚点形状与跑手源码不符 ⇒ 第二个反例是假的').toBe(true)
  })
})
