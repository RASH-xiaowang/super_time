/**
 * 「任务信息 / 任务触发记录」域的共享类型（2026-10-19）。
 *
 * 这一域是用户显式创建的**触发式任务**：某会话（单聊/群聊 + 群内目标用户）的消息命中
 * 关键词时，记一条「触发记录」（触发时间 / 触发群聊 / 触发对象 / 触发图片 / 触发文本），
 * 已完善（`ready`）的任务再按**触发方式**把这条记录送出去：Webhook 回调（整条记录 POST
 * 到用户填的地址），或八爪鱼 RPA（`api-rpa.bazhuayu.com`；参数映射与能力见 {@link RpaVendorDescriptor}）。
 *
 * 触发方式是**注册表驱动**的（2026-10-21）：`triggerMethod` 是内置 `webhook` 或厂商 id，
 * 厂商配置存通用 `triggerConfig`（非敏感）与 `triggerSecret`（敏感，永不回读），
 * 不再为某一家厂商新增专用列/专用字段。旧列 `callback_url` / `bazhuayu_flow_id` /
 * `bazhuayu_api_key` 只在迁移窗口内双写/回退读。
 *
 * 与相邻概念的分工（别混）：
 *  · `wechat-tasks.ts` 的待办：从聊天**文本规则**提取的 TODO，没有目标/关键词/回调；
 *  · `chat-collect.ts` 的收集任务：创建时**快照**最近 N 条文本 + M 张图，没有触发语义；
 *  · 本域：任务本身只有配置，触发记录由**后续新消息**产生，图片是触发时按
 *    「该对象最近 M 张」现取的。
 *
 * 前后端共用：`build:types` 会把本文件生成到 `lib/types/`，渲染层只从
 * `@deepseek-ai/dsh-wechat-data/types` 取类型，不 import 后端实现。
 */
import type { RpaTriggerConfig, RpaTriggerSecretInput, RpaTriggerSecretSet } from './types-rpa.ts';
/** 任务状态：待完善（不能触发/回调） / 已完善（可用）。 */
export type TaskInfoStatus = 'incomplete' | 'ready';
/** 任务所属会话类型。 */
export type TaskInfoChatType = 'private' | 'group';
/**
 * 任务的下游触发方式（2026-10-21 起是**开放字符串**）：
 *  · `webhook`  —— 把整条触发记录 JSON POST 到用户填写的回调地址（原有能力，内置）；
 *  · 厂商 id   —— 注册表里的八爪鱼（`bazhuayu`）；描述符见 `listRpaVendors` 返回值。
 * 旧库没有该列时按 `webhook` 处理，保证既有任务行为不变；未知 id（厂商已下线）不崩，
 * 只在投递时 skipped 并显示可读原因。
 */
export type TaskTriggerMethod = string;
/**
 * 一条触发记录的回调投递状态。
 *
 * `sent_unconfirmed` 表示已经持久化“准备出网”标记，但本地尚未得到可落库的终态：
 * 可能正在投递、进程在投递中崩溃，或远端已受理但终态写入失败。后台批投不会自动
 * 重试该状态，只允许用户核对后人工重投。
 */
export type TaskTriggerCallbackStatus = 'pending' | 'sent' | 'failed' | 'skipped' | 'sent_unconfirmed';
/** 一条任务配置。 */
export interface TaskInfo {
    id: number;
    /** 任务名（用户可改；缺省由会话名 + 关键词生成）。 */
    name: string;
    /** 被监听的会话 username（单聊对象或群）。 */
    chatUsername: string;
    /** 会话显示名（创建时快照；群名/昵称后续变化不回写）。 */
    chatName: string;
    /** 会话对应的企微企业名称（仅展示，不写入任务快照）。 */
    chatEnterpriseName?: string;
    /** 会话类型：群聊必须指定目标用户。 */
    chatType: TaskInfoChatType;
    /** 触发对象：单聊 = 会话对象本身；群聊 = 群内被监听的那个成员。 */
    targetUsername: string;
    /** 触发对象显示名。 */
    targetName: string;
    /** 触发对象对应的企微企业名称（仅展示，不写入任务快照）。 */
    targetEnterpriseName?: string;
    /** 触发关键词（任意一个命中即触发）。 */
    keywords: string[];
    /** 触发时携带「该对象最近 M 张图片」的张数（0 = 不带图片）。 */
    photoLimit: number;
    /** 触发时携带「触发人最近 N 条文本消息」的条数（0 = 不带文本；只取触发人发的）。 */
    textLimit: number;
    /** 触发时携带「触发人最近 N 个文件」的个数（0 = 不带文件；回调里传本机路径）。 */
    fileLimit: number;
    /** 仅匹配结构化 @ 登录账号的群消息；单聊始终为 false。 */
    mentionMeOnly: boolean;
    /** 命中关键词后是否把问候语写入消息队列。缺省关闭。 */
    greetingEnabled: boolean;
    /** 写入消息队列的问候语。只有 {@link greetingEnabled} 为 true 且非空时才会写入。 */
    greetingText: string;
    /** 下游触发方式（缺省 / 旧库 = `webhook`；当前厂商 id 见 `listRpaVendors`）。 */
    triggerMethod: TaskTriggerMethod;
    /**
     * 当前触发方式的**非敏感配置**（键 = 厂商描述符的 `fields[].key`）。
     *
     * 内置 `webhook` 的地址、八爪鱼的 FlowId 都在这里；厂商配置不再有专用字段。
     */
    triggerConfig: RpaTriggerConfig;
    /**
     * 当前触发方式的凭据**是否已保存**（键 = secret 字段 key）。
     *
     * 凭据原文只在本机任务库里，投递时由后端读出；不进 Remote 返回值（列表会被只读会话读到）。
     */
    triggerSecretSet: RpaTriggerSecretSet;
    /** 保存时厂商描述符的版本；与当前注册表不一致时 UI 提示复核（厂商参数可能已变）。 */
    triggerVendorVersion: string;
    /**
     * Webhook 地址（**兼容别名**，= `triggerConfig.url`；2026-10-21 前是独立字段）。
     * @deprecated 新代码用 `triggerConfig` / `listRpaVendors`；连接口搜索仍读它。
     */
    callbackUrl: string;
    /**
     * 八爪鱼 RPA 流程 id（**兼容别名**，= `triggerConfig.flowId`）。
     * @deprecated 新代码用 `triggerConfig`。
     */
    bazhuayuFlowId: string;
    /**
     * 是否已保存八爪鱼 API Key（**兼容别名**，= `triggerSecretSet.apiKey`）。
     * @deprecated 新代码用 `triggerSecretSet`。
     */
    bazhuayuApiKeySet: boolean;
    status: TaskInfoStatus;
    createdAt: number;
    updatedAt: number;
    /** 最近一次触发时间（毫秒）。 */
    lastTriggeredAt?: number;
    /** 触发记录总数（列表徽标用；以记录表为准，这里是缓存值）。 */
    triggerCount: number;
}
/** 新建/更新任务的入参（`id` 缺省 = 新建）。 */
export interface TaskInfoInput {
    id?: number;
    name?: string;
    chatUsername: string;
    chatName?: string;
    chatType: TaskInfoChatType;
    targetUsername?: string;
    targetName?: string;
    keywords: string[];
    photoLimit?: number;
    /** 触发时携带的文本条数（0..{@link TEXT_LIMIT_MAX}；只取触发人发的文本）。 */
    textLimit?: number;
    /** 触发时携带的文件个数（0..9；只取触发人发的文件，回调传本机路径）。 */
    fileLimit?: number;
    mentionMeOnly?: boolean;
    /** 命中后是否写入消息队列。缺省 = 沿用旧值；新建为关闭。 */
    greetingEnabled?: boolean;
    /** 消息队列问候语。缺省 = 沿用旧值；开启时不能为空。 */
    greetingText?: string;
    /** 下游触发方式；缺省 = 新建按 `webhook`、更新沿用旧值。 */
    triggerMethod?: TaskTriggerMethod;
    /**
     * 当前触发方式的非敏感配置；**整体替换**（缺省 = 沿用旧配置）。
     *
     * 厂商默认值由后端按描述符补齐；未传的键沿用旧值（这里不做深合并，避免厂商参数
     * 被旧值悄悄复活；前端提交处已带全量 config）。
     */
    triggerConfig?: RpaTriggerConfig;
    /**
     * 凭据字段：**出现的键才覆盖**；`''` = 清空，缺省 = 保留旧值。
     * 编辑表单从不回读凭据原文，所以「没改」必须能与「清空」区分开。
     */
    triggerSecret?: RpaTriggerSecretInput;
    /**
     * Webhook 地址（**兼容入参**，= `triggerConfig.url`；仅旧客户端/旧测试使用）。
     * @deprecated 新代码用 `triggerMethod` + `triggerConfig`。
     */
    callbackUrl?: string;
    /**
     * 八爪鱼流程 id（**兼容入参**，= `triggerConfig.flowId`；空串 = 清空）。
     * @deprecated 新代码用 `triggerMethod` + `triggerConfig`。
     */
    bazhuayuFlowId?: string;
    /**
     * 八爪鱼 API Key（**兼容入参**，= `triggerSecret.apiKey`；空串 = 清空）。
     * @deprecated 新代码用 `triggerSecret`。
     */
    bazhuayuApiKey?: string;
    status?: TaskInfoStatus;
}
/** 任务列表快照。 */
export interface TaskInfoSnapshot {
    items: TaskInfo[];
    total: number;
    /** 读库失败（与「确实没有任务」区分；见 `query/task-center.ts` 的读错误口径）。 */
    readError?: string;
}
/** 任务写操作结果。 */
export interface TaskInfoMutationResult {
    ok: boolean;
    id?: number;
    status?: TaskInfoStatus;
    error?: string;
}
/** 任务或触发记录的批量删除结果。 */
export interface TaskBatchMutationResult {
    ok: boolean;
    /** 实际删除的行数；重复或不存在的 id 不计入。 */
    removed: number;
    error?: string;
}
/** 触发记录里的一张图片（只存引用，弹窗用 `apiGetImageDataUrl` 按需解码）。 */
export interface TaskTriggerImage {
    /** 消息 local_id（与 `username` 一起定位图片）。 */
    localId: number;
    /** 图片消息时间（毫秒）。 */
    createTime: number;
    /** 发送者显示名。 */
    sender: string;
    /** 发送者 username（新扫描记录才写入；旧记录可能没有）。 */
    senderUsername?: string;
    /** 发送者所属企业（新扫描记录才写入；旧记录可能没有）。 */
    senderEnterpriseName?: string;
    /** 图片 md5（有则带上，便于排查/去重）。 */
    md5?: string;
    /**
     * 局域网可取地址。投递或打开源码时签出，不靠扫描时写入。
     * 形如 `http://<本机局域网 IPv4>:<端口>/api/rpa-media/<令牌>`。
     */
    url?: string;
}
/** 触发记录里的一个文件（存文件名和能定位到的本机路径，不把文件字节塞进回调）。 */
export interface TaskTriggerFile {
    /** 消息 local_id。 */
    localId: number;
    /** 文件消息时间（毫秒）。 */
    createTime: number;
    /** 发送者显示名。 */
    sender: string;
    /** 原始文件名。 */
    name: string;
    /** 本机文件路径；只用于在本机定位，回调里改发 {@link url}。 */
    path?: string;
    /** 局域网可取地址。投递时签出，形如 `http://<本机局域网 IPv4>:<端口>/api/rpa-media/<令牌>`。 */
    url?: string;
    /** 附件 MD5（有则带上，便于核对是不是这份文件）。 */
    fileMd5?: string;
    /** 附件字节数（有则带上）。 */
    fileSize?: number;
    /** 为什么没有路径。 */
    error?: string;
}
/** 触发记录里的一条文本消息（只存引用/正文，不存图片）。 */
export interface TaskTriggerText {
    /** 消息 local_id（与 `chatUsername` 一起定位）。 */
    localId: number;
    /** 消息时间（毫秒）。 */
    createTime: number;
    /** 发送者显示名。 */
    sender: string;
    /** 消息正文（已截断到可回调长度）。 */
    text: string;
}
/** 一条任务触发记录。 */
export interface TaskTriggerRecord {
    id: number;
    taskId: number;
    /** 触发时的任务名快照（任务改名/删除后记录仍可读）。 */
    taskName: string;
    chatUsername: string;
    chatName: string;
    /** 会话对应企微企业名称（仅展示）。 */
    chatEnterpriseName?: string;
    targetUsername: string;
    targetName: string;
    /** 触发对象对应企微企业名称（仅展示）。 */
    targetEnterpriseName?: string;
    /** 命中的关键词（保留用户配置里的原文）。 */
    keyword: string;
    /** 触发文本（命中那条消息的可读正文）。 */
    text: string;
    images: TaskTriggerImage[];
    /** 触发时携带的文本消息（时间正序；只含触发人发的文本）。 */
    texts: TaskTriggerText[];
    /** 触发时携带的文件（时间正序；只含触发人发的文件）。 */
    files: TaskTriggerFile[];
    /** 命中消息的 local_id / sort_seq（去重与跳回会话用）。 */
    messageLocalId: number;
    messageSortSeq: number;
    triggeredAt: number;
    callbackStatus: TaskTriggerCallbackStatus;
    callbackAt?: number;
    callbackError?: string;
    /**
     * 厂商侧的任务/运行 id（2026-10-21 多厂商接入新增；如八爪鱼无、影刀 `jobUuid`、
     * UiPath `Job.Key`、阿里云 `TaskId`）。用于到厂商控制台核对与后续轮询。
     */
    externalTaskId?: string;
}
/** 触发记录查询。 */
export interface TaskTriggerQuery {
    /** 只看某个任务（缺省 = 全部任务的记录）。 */
    taskId?: number;
    /**
     * 在正文、任务名、会话/对象、关键词与回调错误里做包含搜索。
     *
     * 后端 trim 后最多取 100 字；`%` / `_` 按普通字符匹配，不作为 SQL 通配符。
     */
    search?: string;
    /** 最多返回多少条（后端夹取 1..200，默认 100）。 */
    limit?: number;
    /**
     * 上一页最后一条记录的稳定游标；缺省 = 第一页。
     *
     * 用 `(triggeredAt, id)` 而非仅时间：同一毫秒内可能有多条记录，单列游标会漏页。
     */
    cursor?: TaskTriggerCursor;
}
/** 触发记录倒序列表的复合游标（`triggeredAt` 相同则按 id 继续）。 */
export interface TaskTriggerCursor {
    triggeredAt: number;
    id: number;
}
/** 触发记录快照。 */
export interface TaskTriggerSnapshot {
    items: TaskTriggerRecord[];
    /** 当前筛选条件下的记录总数（不是本页条数）。 */
    total: number;
    /** 下一页游标；没有更多记录时省略。 */
    nextCursor?: TaskTriggerCursor;
    readError?: string;
}
/** 一次触发扫描的结果。 */
export interface TaskTriggerScanResult {
    ok: boolean;
    /** 参与扫描的已完善任务数。 */
    tasks: number;
    /** 实际检查的新消息数。 */
    scanned: number;
    /** 新建的触发记录数。 */
    created: number;
    /** 顺手投递成功的回调数。 */
    dispatched: number;
    error?: string;
    /** 单个任务失败不连坐：逐条原因（只保留前 10 条）。 */
    errors?: string[];
}
/** 手动重试一次回调的结果。 */
export interface TaskCallbackDispatchResult {
    ok: boolean;
    status: TaskTriggerCallbackStatus;
    error?: string;
    /** 厂商侧任务/运行 id（成功投递时尽量带上，便于到厂商控制台核对）。 */
    externalTaskId?: string;
}
/**
 * 编辑抽屉「眼睛」按需回读的已保存凭据（2026-10-21）。
 *
 * 安全边界：只允许**桌面端本机界面**调用（HTTP 远程通道已列入 LOCAL_ONLY）；返回值
 * 绝不进任务列表/触发记录/日志，调用方拿到后只在当前抽屉内存里使用、关闭即丢弃。
 */
export interface TaskTriggerSecretRevealResult {
    ok: boolean;
    /** 任务的触发方式 id；任务不存在时省略。 */
    triggerMethod?: string;
    /** 凭据字段 → 本机保存的原文；没有凭据的字段不出现。 */
    secrets?: Record<string, string>;
    error?: string;
}
/** 回调请求体（后端按此形状 POST JSON；不持久化，只发出去）。 */
export interface TaskCallbackPayload {
    taskId: number;
    taskName: string;
    recordId: number;
    triggeredAt: number;
    triggeredAtText: string;
    chat: {
        username: string;
        name: string;
        type: TaskInfoChatType;
    };
    target: {
        username: string;
        name: string;
    };
    keyword: string;
    text: string;
    /** 用户显式配置的附加参数（Webhook 默认空对象；不参与三参数隐式映射）。 */
    params: Record<string, string>;
    images: Array<{
        localId: number;
        createTime: number;
        sender: string;
        md5?: string;
        /** `data:image/...;base64,...`（解码失败时缺省，但会带上 error）。 */
        dataUrl?: string;
        /**
         * 局域网可取的短时地址（`imageDelivery=lanUrl`）。
         * 形如 `http://<本机局域网 IPv4>:<端口>/api/rpa-media/<令牌>`，默认 1 小时有效。
         */
        url?: string;
        error?: string;
    }>;
    /** 触发时携带的文本消息（时间正序；只含触发人发的文本，正文已过隐私闸）。 */
    texts: Array<{
        localId: number;
        createTime: number;
        sender: string;
        text: string;
    }>;
    /** 触发时携带的文件（时间正序；`url` 是局域网可取地址）。 */
    files: Array<{
        localId: number;
        createTime: number;
        sender: string;
        name: string;
        fileMd5?: string;
        fileSize?: number;
        /** `http://<本机局域网 IPv4>:<端口>/api/rpa-media/<令牌>`，默认 1 小时有效。 */
        url?: string;
        error?: string;
    }>;
}
/**
 * 八爪鱼 RPA 的「启动流程」请求体（2026-10-21 首版接入时的形状，保留作兼容/对照）。
 *
 * 2026-10-21 多厂商改造后，八爪鱼只是注册表里的一个厂商描述符；该形状由
 * `rpa/vendors/bazhuayu.ts` 的请求模板生成，字段映射规则不变：
 *  · `Params.room_name` ← 会话名；`Params.content` ← 触发文本（过隐私闸后）；
 *  · `Params.at_name` ← 触发对象显示名；单聊回落会话名 `chatName`。
 *
 * 说明：该旧类型只保留兼容形状；当前 RPA 的图片类参数走短时签名直链，
 * `photoLimit` 决定记录里最多收集几张图片引用。
 *
 * @deprecated 厂商协议已由描述符承载，新代码不要直接引用该类型。
 */
export interface TaskBazhuayuStartPayload {
    FlowId: string;
    /** 固定 `ByNewestContent`：让流程取最新一条内容，而不是指定版本。 */
    FlowContentRetrievalMode: 'ByNewestContent';
    /** 固定空串（接口必填但暂不支持指定版本）。 */
    SpecifiedPublicationVersion: string;
    /** 固定空串（接口必填但暂不支持指定机器人）。 */
    SpecifiedBot: string;
    Params: {
        room_name: string;
        content: string;
        at_name: string;
    };
    /** 固定 `OpenApi`：来源是本应用的外部 API 触发。 */
    UserStartSource: 'OpenApi';
}
