import type { RpaVendorCatalog, TaskCallbackDispatchResult, TaskBatchMutationResult, TaskInfoInput, TaskInfoMutationResult, TaskInfoSnapshot, TaskInfoStatus, TaskTriggerQuery, TaskTriggerScanResult, TaskTriggerSecretRevealResult, TaskTriggerSnapshot } from './types.ts';
import { createTaskCenterRemotes } from './remotes/task-center.ts';
import { GatewayChatAiReply } from './gateway-chat-ai-reply.ts';
import type { ScheduledJobInput, ScheduledJobMutation, ScheduledJobRunResult, ScheduledJobSnapshot } from './types-schedule.ts';
import type { RpaMediaLinkFactory } from './query/rpa/media-links.ts';
/** 投递一拍的结果形状（与 `query/task-center-callback.ts` 的 `PendingDispatchResult` 相容）。 */
interface TaskDispatchOutcome {
    dispatched: number;
    failed: number;
    errors?: string[];
}
/** 方法面的一层：继承链上的一环，不单独实例化。 */
export declare abstract class GatewayTaskCenter extends GatewayChatAiReply {
    /**
     * 任务列表（最新在前）。
     *
     * 任务只有配置，触发记录才由后续新消息产生（见 `query/task-center.ts` 文件头）。
     * @returns TaskInfoSnapshot：任务列表 + 总数；读不到库时 `readError` 非空
     *   （与「确实还没有任务」区分，见 N1 口径）。
     */
    listTaskInfos(): TaskInfoSnapshot;
    /**
     * 厂商目录（前端触发方式选择器 + 动态表单的唯一数据源，2026-10-21）。
     *
     * 返回**可序列化描述符**（字段/鉴权/映射/请求模板/风险；不含任何钩子或凭据）。
     * 前端不打包厂商清单：新增厂商只改后端注册表，`listRpaVendors` 自动带出。
     * @returns RpaVendorCatalog：`items`（顺序即 UI 顺序）+ `registryVersion`。
     */
    listRpaVendors(): RpaVendorCatalog;
    /**
     * 编辑抽屉「眼睛」：按需回读某任务已保存的凭据原文（桌面端本机专用）。
     *
     * 默认所有列表/快照都只回「是否已配置」；本方法是**唯一**例外，只用于用户在本机点击
     * 「眼睛」核对已保存的 API Key。HTTP 远程通道已把它列入 LOCAL_ONLY（手机/浏览器拿到也调
     * 不到）；处理器不写日志、不落盘，界面拿到后只在当前抽屉内存里使用、关闭即丢弃。
     * @param options.id - 任务 id。
     * @returns 触发方式 + 凭据字段原文；任务不存在时 `ok=false` + 可读错误。
     */
    revealTaskTriggerSecret(options: {
        id: number;
    }): TaskTriggerSecretRevealResult;
    /**
     * 新建 / 更新任务配置（`options.id` 缺省 = 新建）。
     *
     * 校验失败返回**中文原因**而不是静默修正：会话必填、群聊必须选目标用户、关键词至少 1 个
     * （去重、每个 ≤64 字、最多 20 个）、`photoLimit` 夹 0..9、回调地址非空时必须是合法
     * http/https；「已完善」要求关键词 + 群聊目标齐全，再加**当前触发方式**对应的一侧配置：
     * webhook 要回调地址，bazhuayu 要 FlowId + API Key（缺省 = 保留旧 Key，空串 = 清空）。
     * @param options - 任务配置（`id` 缺省 = 新建）。
     * @returns TaskInfoMutationResult：`ok` + 任务 id / 状态；失败带 `error`。
     */
    saveTaskInfo(options: TaskInfoInput): TaskInfoMutationResult;
    /**
     * 删除任务配置。**关联触发记录保留**：记录里存了任务名/会话/对象快照，任务删了它仍是
     * 已经发生过的事实，仍可用于列表查看。当前投递要求所属任务存在且已完善，因此删除后
     * 的 pending / failed 记录不能再重新投递。
     * @param options.id - 任务 id。
     * @returns TaskInfoMutationResult：`ok` 表示确实删掉了一行。
     */
    deleteTaskInfo(options: {
        id: number;
    }): TaskInfoMutationResult;
    /**
     * 批量删除任务配置。**关联触发记录保留**：与单条删除同一语义，记录里的任务/会话/
     * 对象快照仍可用于回看历史。
     * @param options.ids - 任务 id 列表；去重后 1..500 条，超过上限整单拒绝。
     * @returns TaskBatchMutationResult：`removed` 是实际删除行数（不存在的 id 不计入）。
     */
    deleteTaskInfos(options: {
        ids: number[];
    }): TaskBatchMutationResult;
    /**
     * 批量删除触发记录，并在同一事务里重算受影响任务的触发次数与最近触发时间。
     *
     * 删除记录不会删除微信原始消息；任务配置也不受影响。若任一步写入失败，整单回滚。
     * @param options.ids - 触发记录 id 列表；去重后 1..500 条，超过上限整单拒绝。
     * @returns TaskBatchMutationResult：`removed` 是实际删除的记录数。
     */
    deleteTaskTriggers(options: {
        ids: number[];
    }): TaskBatchMutationResult;
    /**
     * 标记任务「待完善 / 已完善」。
     *
     * 只有「已完善」任务参与触发扫描与投递（按各自触发方式）。由「待完善」变「已完善」时会把扫描水位
     * 重置为该会话当前最大 `sort_seq` —— 否则一启用就会把历史消息全部触发一遍。
     * @param options.id - 任务 id。
     * @param options.status - `incomplete`（待完善） / `ready`（已完善）。
     * @returns TaskInfoMutationResult：`ok` + 落库后的状态；缺当前触发方式的下游配置
     *   （webhook 回调地址 / bazhuayu FlowId + API Key）或关键词等前置条件时带 `error`。
     */
    setTaskInfoStatus(options: {
        id: number;
        status: TaskInfoStatus;
    }): TaskInfoMutationResult;
    /**
     * 触发记录列表（triggered_at 倒序，最新在前）。
     * @param options.taskId - 只看某个任务（缺省 = 全部任务）。
     * @param options.search - 在正文、任务名、会话/对象、关键词与投递错误里包含搜索；`%` / `_` 按普通字符处理。
     * @param options.limit - 最多返回多少条（夹 1..200，默认 100）。
     * @param options.cursor - 上一页返回的 `nextCursor`；缺省为第一页。
     * @returns TaskTriggerSnapshot：记录列表 + 真实总数 + 下一页游标；读不到库时 `readError` 非空。
     */
    listTaskTriggers(options?: TaskTriggerQuery): TaskTriggerSnapshot;
    /**
     * 立即扫描一次（面板「立即检查」/ 调试用；常驻扫描见 {@link scanTaskTriggersBackground}）。
     *
     * 只扫「已完善」任务；逐任务失败不连坐（`errors` 只保留前 10 条）。扫描完顺手投递
     * 一批 `pending` 记录，投递成功数回填在 `dispatched`。
     * 与后台节拍走同一个单飞调度器：手动点击撞上后台扫描时复用同一拍，不会并发开库。
     * @returns TaskTriggerScanResult：参与任务数 / 检查消息数 / 新建记录数 / 投递成功数。
     */
    scanTaskTriggers(): Promise<TaskTriggerScanResult>;
    /**
     * 手动重投一条触发记录（面板上对失败记录点「重新投递」）。
     *
     * 只投「任务已完善 + 当前触发方式的下游配置齐全」的记录：Webhook 要回调地址，
     * 八爪鱼要 FlowId + 已保存的 API Key。正文先过隐私闸（`task_callback`：脱敏 + 审计，
     * 两种方式同一口径）；Webhook 才逐张解码图片（单张失败只在请求体里带 `error`），
     * RPA 图片类参数只传签名直链，不把 base64 塞进厂商参数。
     * @param options.triggerId - 触发记录 id。
     * @returns TaskCallbackDispatchResult：`ok` + `sent`/`failed`/`skipped`；失败带可读 `error`。
     */
    dispatchTaskCallback(options: {
        triggerId: number;
    }): Promise<TaskCallbackDispatchResult>;
    /**
     * 列出本机保存的定时任务（含已暂停的），按「启用优先 + 时间升序」排。
     *
     * 表在 `wechat_task_center.db` 的 `scheduled_jobs`，与「任务信息」同库不同表。
     * 读失败不抛：返回 `items: []` 并带上 `readError`，让面板能显示原因而不是空白页。
     * @returns `items` 全量列表；库打不开时附带 `readError`。
     */
    listScheduledJobs(): ScheduledJobSnapshot;
    /**
     * 新建或更新一条定时任务（`id` 为空是新建成，否则按 id 覆盖）。
     *
     * 校验全在 `query/scheduled-jobs.ts#validate`：时间必须 24 小时制 `HH:mm`；
     * 群消息必须指定收件成员（否则不知道该 @ 谁）；`api` 源必须是 https；
     * `task` 源必须指向一条存在的「任务信息」。
     * @param options.id - 要更新的任务 id；省略即新建。
     * @returns `ok` 与写入后的 `id`；校验失败带可读中文 `error`。
     */
    saveScheduledJob(options: ScheduledJobInput): ScheduledJobMutation;
    /**
     * 删除一条定时任务。
     *
     * 只删这张表里的行：已经写进消息列表的记录、已经产生的任务触发记录都不动。
     * @param options.id - 任务 id；非正整数直接判不存在的。
     * @returns `ok`；id 不存在时 `ok: false`。
     */
    deleteScheduledJob(options: {
        id: number;
    }): ScheduledJobMutation;
    /**
     * 立刻执行一次，不等它自己的时间（面板上的「立即运行」）。
     *
     * 与到点执行走**同一条** `runScheduledJob`：成功会写消息列表或派任务触发并广播
     * `message-list/updated`；失败的 `lastStatus` / `lastError` 也会落库，供面板显示。
     * `repeat: 'once'` 执行成功后会把自己停用，和后台到点执行一致。
     * @param options.id - 任务 id。
     * @returns 执行结果；任务不存在返回 `ok: false`。
     */
    runScheduledJobNow(options: {
        id: number;
    }): Promise<ScheduledJobRunResult>;
    /**
     * 后台到点执行（由 `GatewayCore` 的 10s tick 驱动，不对外暴露）。
     *
     * 每一次跑完都补推一次消息列表投递：定时任务只负责把内容**写进**消息列表，
     * 真正的出网由已配置的 Webhook / 托管应用完成。不在这里推，用户就得等到
     * 下一次有人手动重发才看得到消息发出去。
     */
    protected runScheduledJobsBackground(): Promise<void>;
    private scheduleRunDeps;
    /**
     * 启动钩子：**同步节拍到达时立即扫**（2026-10-19 提速），10s 定时器只作兜底。
     *
     * 之前只有一颗 30s 定时器：微信刚写入的新消息，要等最多 30s 才被判定 —— 用户看到
     * 的就是「触发很慢」。现在 `GatewayCore` 的实时同步回调在 `synced.length > 0` 时
     * 直接调这里，延迟降到「同步完成 + 一次扫描」。
     *
     * 失败只记日志：一次扫描失败（库被占用、分片正在重解密）不能把常驻能力停掉。
     */
    protected scanTaskTriggersBackground(): Promise<void>;
    /** 正在跑的扫描（单飞：同一时刻只允许一个扫描开任务库）。 */
    protected _taskScan: Promise<TaskTriggerScanResult> | null;
    /** 扫描期间又来了请求：结束后补跑**一拍**（不是每个请求各跑一次）。 */
    protected _taskScanQueued: boolean;
    /** 正在跑的投递（与扫描分开单飞：投递 HTTP 再慢也不能卡住扫描）。 */
    protected _taskDispatch: Promise<TaskDispatchOutcome> | null;
    /** 投递期间又来了请求：结束后补跑一拍。 */
    protected _taskDispatchQueued: boolean;
    /**
     * 单飞 + 合并的**扫描**调度器。
     *
     * 为什么必须合并：同步节拍、兜底定时器、面板「立即检查」三处都会触发；不合并会出现
     * 两个并发扫描同时 `withWritableDb` 打开同一个任务库，把同一批消息记两遍（UNIQUE 只挡住
     * 记录重复，但外部下游会被真的投递两次）。
     *
     * 关键提速点：扫描与**投递**解耦 —— 记录落库后立刻广播 `task-center/updated`，然后
     * 投递在后台单飞跑；下游 HTTP 慢/超时不会拖住下一拍扫描，面板也不会等 HTTP 才看到记录。
     * @returns 这一拍（或正在跑的那一拍）的扫描结果；`dispatched` 由手动入口另行合并。
     */
    protected scheduleTaskTriggerScan(): Promise<TaskTriggerScanResult>;
    /**
     * 单飞 + 合并的**投递**调度器。
     *
     * 与扫描分开：一批先捞 10 条，最多 4 条同时出网；写满且有成功就继续捞。
     * 每条 Webhook 最多 2 次尝试 / 15s 超时。投递再慢也不能堵住下一拍扫描。
     * @returns 这一拍（或正在跑的那一拍）的投递摘要。
     */
    protected scheduleTaskDispatch(): Promise<TaskDispatchOutcome>;
    /** 广播「任务中心已变」，让面板立刻回源（而不是等下一次微信同步事件）。 */
    protected emitTaskCenterUpdated(created: number, dispatched: number): void;
    protected _taskCenterRemotes?: ReturnType<typeof createTaskCenterRemotes>;
    /**
     * 局域网/公网基址。
     *
     * 优先用 `config.json` 的 `rpa_media_base_url`（云端 RPA 必须走反代/公网入口）；
     * 没配时用宿主最可能绑定的那块网卡 + `api_port`。两方面都与监听面同口径：
     *  · 地址：{@link pickLanIPv4} 与 `http-server.js#lanAddresses` 的排序规则一致；
     *  · 端口：宿主从 `api_port` 开始试，正常情况就用它。若首选端口被占用，宿主会顺延
     *    监听，此时请把 `rpa_media_base_url` 配成设置页显示的实际地址（见文档）。
     * @param cfg - 当前配置（`getConfig` 的合并视图）。
     * @returns `http://<地址>:<端口>`；没有可用网卡时为空串。
     */
    protected defaultMediaBaseUrl(cfg: Record<string, unknown>): string;
    /**
     * 按当前配置构造 RPA 图片直链工厂。
     *
     * **每次投递都重读配置**：轮换 `api_token` 会让已发出的链接立即失效，改端口/公网入口
     * 后下一次投递立即生效。局域网访问没开（`api_enabled !== true` 或令牌为空）时返回
     * `undefined` —— 参数里会如实写「未打开局域网访问」，而不是发一个取不到的地址。
     * @param recordId - 触发记录 id（写进令牌载荷，便于排查）。
     * @returns 链接工厂，或 `undefined`（入站面未启用）。
     */
    protected rpaMediaLinks(recordId: number): RpaMediaLinkFactory | undefined;
    /**
     * 任务信息域的处理器（体在 `remotes/task-center.ts`）；这里只组装 ctx 与转发。
     *
     * 图片解码上下文（账号根 + AES/XOR 密钥）按 `gateway-read.ts#createChatCollectTask`
     * 同一套方式解析：**只在网关层**调 `rawWechatBase` / `resolveImageKeyPair`，
     * query 层不 import gateway 侧（避免 query → gateway 的反向依赖）。
     * @returns 装配好的处理器（惰性建一次，之后复用）。
     */
    protected taskCenterRemotes(): ReturnType<typeof createTaskCenterRemotes>;
}
export {};
