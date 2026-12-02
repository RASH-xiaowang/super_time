/**
 * WechatDataGateway 方法面 · 只读快照与本地逻辑壳（数据读取 / 检索取消 / 历史删除）（M21 结构刀自 gateway.ts 拆出）。
 *
 * 这一层只有 `@Remote` 壳（装饰器 + 签名 + 一行转发）；装饰器标记会落到**最派生原型**上，
 * 因此协议层枚举到的方法面与拆分前逐名相同（守卫：`gateway-remote-surface.spec.ts`）。
 */
import type { AccountsSnapshot, SelfProfile, AnnualReport, AnnualSnapshot, AskHistoryClearResult, AskHistoryDeleteResult, CalendarSnapshot, CallsSnapshot, ChatHistoryResolveResult, ContactsSnapshot, DeleteFavoriteResult, DraftClearResult, DraftsClearResult, EditMutationResult, EditedListSnapshot, FavoritesSnapshot, GraphSnapshot, GroupInfoSnapshot, ImageDataUrlResult, ArticleCoversResult, MemberSearchSnapshot, MessagesSnapshot, MomentsSnapshot, OverviewInsights, OverviewSnapshot, PaymentStatus, RecordsSnapshot, RevokedSnapshot, SearchIndexStatus, SessionsSnapshot, StorageSnapshot, SummaryRecordSnapshot, VerifyKeyResult, VoiceTranscriptResult, VoiceTranscribeOneResult, AssetInsightsSnapshot, Contact360Snapshot, GroupInsightsSnapshot, LedgerSnapshot, MediaAssetsSnapshot, MomentsInsightsSnapshot, MomentsMonthlySnapshot, OfficialAssetsSnapshot, RegionMapSnapshot, UnifiedSearchSnapshot } from './types.ts';
import type { ChatCollectTaskResult, ChatCollectTaskSnapshot } from './types.ts';
import type { RerankWeights } from './query/retrieval/types.ts';
import type { WordCloudOptions, WordCloudResult } from './query/wordcloud.ts';
import type { PortraitVolume } from './types.ts';
import type { AnnualReview } from './query/annual-review.ts';
import { GatewayCore } from './gateway-core.ts';
/** 方法面的一层：继承链上的一环，不单独实例化（abstract：`runSummaryTask` 由更下面那层实现）。 */
export declare abstract class GatewayRead extends GatewayCore {
    getSessions(options?: {
        keyword?: string;
        limit?: number;
        offset?: number;
        jobId?: string;
    }): Promise<SessionsSnapshot>;
    /**
     * Contact book.
     * @param options - Optional page size + offset for incremental loading, plus a
     *   category filter (friend/group/official/service/enterprise/member/system/deleted).
     *   The filter is applied **before** pagination so a category tab shows its own
     *   complete list and an accurate `total`.
     * @returns ContactsSnapshot: contacts list (items + total) + per-category stats.
     */
    getContacts(options?: {
        limit?: number;
        offset?: number;
        category?: string;
        categories?: string[];
    }): Promise<ContactsSnapshot>;
    /**
     * One-screen data overview.
     * @returns OverviewSnapshot: aggregate counts for the overview screen.
     */
    getOverviewInsights(): Promise<OverviewInsights>;
    getOverview(): Promise<OverviewSnapshot>;
    /**
     * Friend-region map (世界板块地图): world → country → province → city → friends.
     * @returns RegionMapSnapshot.
     */
    getRegionMap(): Promise<RegionMapSnapshot>;
    /**
     * Records (revokes/transfers/redpackets/finder/miniprograms/friendverifications).
     * @param options - Record kind to query plus pagination/filter options.
     * @returns RecordsSnapshot: record items (items + total).
     */
    getRecords(options: {
        kind: string;
        limit?: number;
        offset?: number;
        q?: string;
        from?: number;
        to?: number;
        direction?: 'asc' | 'desc';
        sort?: 'time' | 'amount';
    }): Promise<RecordsSnapshot>;
    /**
     * Contact / group-member search.
     * @param options - search term, optional limit and room scope.
     * @returns MemberSearchSnapshot: matching members (items + total + source).
     * 保留理由：界面暂无入口（全局搜索走 searchUnified），保留给宿主/后续的群成员选择器。
     *   第 96 轮补上了群内路径漏掉的 `quan_pin`/`alias`（此前「按备注全拼在群里搜人」永远搜不到）；
     *   第 97 轮才发现 FTS 那条路径同样漏着（`contact_fts` 只有 `name` 可检索），且它才是默认路径。
     *   把关：`wechat-data/tests/members-search-columns.spec.ts`。
     */
    searchMembers(options: {
        q: string;
        limit?: number;
        roomUsername?: string;
    }): Promise<MemberSearchSnapshot>;
    /**
     * Revoked messages.
     * @param options - Optional limit for the number of rows returned.
     * @returns RevokedSnapshot: revoked message items.
     */
    getRevoked(options?: {
        limit?: number;
        offset?: number;
        q?: string;
    }): Promise<RevokedSnapshot>;
    /**
     * Storage stats.
     * @returns StorageSnapshot: per-category storage usage stats.
     */
    getStorageStats(): Promise<StorageSnapshot>;
    /**
     * Annual years.
     * @returns AnnualSnapshot: available yearly overview data.
     */
    getAnnual(): Promise<AnnualSnapshot>;
    /**
     * Relationship graph.
     * @returns GraphSnapshot: chat relationship graph data.
     */
    getGraph(): Promise<GraphSnapshot>;
    /**
     * Moments page.
     * @param options - Pagination (offset/limit) and optional author filter.
     * @returns MomentsSnapshot: moments items (items + total).
     */
    getMoments(options?: {
        offset?: number;
        limit?: number;
        author?: string;
    }): Promise<MomentsSnapshot>;
    /**
     * Return the current account's own WeChat username (user_name).
     * @returns { username } - used by the panel to filter "我" authored comments.
     */
    getSelfUsername(): {
        username: string;
    };
    /**
     * 当前账号的展示信息（备注 > 昵称 > 微信号），供侧栏品牌位显示用户网名。
     * 只读 contact.db 自己那一行；未解密/取不到时 name 为空串（调用方回退品牌名）。
     * @returns SelfProfile.
     */
    getSelfProfile(): Promise<SelfProfile>;
    /**
     * Full-history author activity counts (ranked desc).
     * @returns Array of { name, enterpriseName?, count } for every moments author.
     */
    getMomentsAuthors(): Promise<Array<{
        username: string;
        name: string;
        enterpriseName?: string;
        count: number;
    }>>;
    /**
     * Favorites list.
     * @param options - Optional limit for the number of rows returned.
     * @returns FavoritesSnapshot: favorite items (items + total).
     */
    getFavorites(options?: {
        limit?: number;
        offset?: number;
        q?: string;
    }): Promise<FavoritesSnapshot>;
    /**
     * Messages of one talker.
     * @param options - Talker username, optional limit and pagination cursor.
     * @returns MessagesSnapshot: message items for the talker.
     */
    getMessages(options: {
        /** 会话微信 ID —— 正名见 `WechatSession.username`。 */
        talker: string;
        limit?: number;
        cursor?: number;
        cursorLocalId?: number;
        beforeLocalId?: number;
    }): Promise<MessagesSnapshot>;
    /**
     * Incremental messages newer than a `(sort_seq, local_id)` watermark
     * (real-time polling).
     * @param options - talker, sort_seq watermark, optional local_id watermark
     *   and page limit. `afterLocalId` is optional for backward compatibility.
     * @returns MessagesSnapshot with newer messages, `hasMore`, and the next
     *   `cursor` / `cursorLocalId` pair.
     */
    getNewMessages(options: {
        /** 会话微信 ID —— 正名见 `WechatSession.username`。 */
        talker: string;
        after: number;
        afterLocalId?: number;
        limit?: number;
    }): Promise<MessagesSnapshot>;
    /**
     * 新建「聊天素材收集任务」：保留某会话最近 N 条文本 + M 张图片到任务目录。
     *
     * 图片解码密钥与账号根目录只在这一层解析（query 层不 import gateway-support，
     * 避免 query → gateway 的反向依赖）。
     */
    createChatCollectTask(options: {
        username: string;
        displayName?: string;
        textLimit?: number;
        imageLimit?: number;
    }): Promise<ChatCollectTaskResult>;
    /** 收集任务列表（最新在前；`readError` 与「确实没有任务」区分）。 */
    listChatCollectTasks(): ChatCollectTaskSnapshot;
    /**
     * Search index status.
     * @returns SearchIndexStatus: whether the FTS5 index exists and its row count.
     */
    getSearchIndexStatus(): SearchIndexStatus;
    /**
     * 取消一次正在跑的消息搜索（N9）。
     * @param options - `jobId` 为渲染层生成的任务标识。
     * @returns `ok: true` 表示确实打断了一个在跑的搜索；找不到（已跑完/从未注册）时为 false。
     */
    cancelSearch(options?: {
        jobId?: string;
    }): {
        ok: boolean;
    };
    /**
     * Group chat info (群聊信息): name/remark, announcement, own alias, member
     * grid and local settings mirror.
     * @param options - chatroom username.
     * @returns GroupInfoSnapshot: the group (null when unknown).
     */
    getGroupInfo(options: {
        username: string;
    }): Promise<GroupInfoSnapshot>;
    /**
     * Resolve a nested merged chat-log pointer by server_id.
     * @param options - the record's fromnewmsgid (server_id) value.
     * @returns ChatHistoryResolveResult: found flag plus the parsed message.
     */
    /**
     * Authoritative transfer/redpacket status by message server_id.
     * @param options - the message server_id (string, may exceed 2^53).
     * @returns PaymentStatus: found flag plus authoritative fields.
    */
    getPaymentStatus(options: {
        serverId: string;
    }): Promise<PaymentStatus>;
    resolveChatHistory(options: {
        serverId: string;
        talker?: string;
    }): Promise<ChatHistoryResolveResult>;
    /**
     * Per-day message counts for one month (chat calendar heatmap).
     * @param options - username, year and month to aggregate.
     * @returns CalendarSnapshot: per-day message counts.
     */
    getDailyCounts(options: {
        username: string;
        year: number;
        month: number;
    }): Promise<CalendarSnapshot>;
    /**
     * 重置调参权重回默认值（丢弃反馈带来的偏移；反馈记录本身保留）。
     */
    resetRetrievalWeights(): {
        ok: boolean;
        weights: RerankWeights;
    };
    /**
     * List edited messages (optionally for one session).
     * @param options - optional sessionId filter.
     * @returns EditedListSnapshot: edited message records (items + total).
     */
    listEditedMessages(options?: {
        sessionId?: string;
    }): Promise<EditedListSnapshot>;
    /**
     * Edit one message content (records the original in the edit store).
     * @param options - username, localId and new content.
     * @returns EditMutationResult: ok, or error on failure.
     */
    editChatMessage(options: {
        username: string;
        localId: number;
        content: string;
        mode?: 'text' | 'source';
    }): EditMutationResult;
    /**
     * 删除若干条问答历史。
     *
     * 与导出历史不同，这里**没有**「连带删除外部文件」这个选项 —— 问答记录的内容全部在库里，
     * 删记录就是删全部，没有第二个动作会顺手动到用户磁盘上的东西。
     * @param options - ids。
     * @returns 实际删除条数。
     */
    deleteAskHistory(options: {
        ids: number[];
    }): AskHistoryDeleteResult;
    /**
     * 清空全部问答历史（由界面上的显式入口 + 二次确认触发，不做任何自动清理）。
     * @returns 实际删除条数。
     */
    clearAskHistory(): AskHistoryClearResult;
    /**
     * Clear one session draft (decrypted copy only).
     * @param options - username of the session to clear.
     * @returns DraftClearResult: ok, or error on failure.
     */
    clearSessionDraft(options: {
        username: string;
    }): DraftClearResult;
    /**
     * Clear all session drafts, returning the cleared list.
     * @returns DraftsClearResult: cleared session list (items + total).
     */
    clearAllSessionDrafts(): DraftsClearResult;
    /**
     * List generated summary records.
     * @param options - optional taskId filter.
     * @returns SummaryRecordSnapshot: summary records (items + total).
     */
    listSummaryRecords(options?: {
        taskId?: number;
    }): SummaryRecordSnapshot;
    /**
     * Detect installed WeChat 4.x accounts.
     * @returns AccountsSnapshot: detected accounts (accounts + total).
     */
    detectWechatAccounts(): Promise<AccountsSnapshot>;
    /**
     * Verify a database key (SQLCipher PBKDF2 + AES + HMAC).
     * @param options - dbPath and encKeyHex of the key to verify.
     * @returns VerifyKeyResult: valid flag plus optional AES/HMAC checks.
     */
    verifyDatabaseKey(options: {
        dbPath: string;
        encKeyHex: string;
    }): Promise<VerifyKeyResult>;
    /**
     * Verify the saved image key pair against real V2 templates.
     * @returns VerifyImageKeyResult: verified flag + xor/template evidence.
     */
    /** Open the owned WeChat config.json (e.g. for manual edit). @returns the opened path. */
    /**
     * Open an owned path (config/output dir/file) with the system default.
     *
     * P2-6：这条路在 vendored 依赖里最终走到 `powershell.exe … Invoke-Item`，
     * 而对 `.exe` 那就是**直接执行** —— 渲染层被控时就成了 RCE 原语。
     * 现在只允许打开数据根之内、或应用确实往里写过产出的目录（导出对话框选过的位置），
     * 且可执行/脚本扩展名一律拒。被拒不等于静默失败：理由要回给界面，
     * 否则用户看到的又是「点了没反应」（P1-1 那一族的反面）。
     * @param options - 要打开的路径。
     * @param signal - 调用取消信号。
     * @returns 打开结果与被拒理由。
     */
    openPath(options: {
        path: string;
    }, signal?: AbortSignal): Promise<{
        ok: boolean;
        path: string;
        error?: string;
    }>;
    /**
     * Cached transcript for one voice message (if already transcribed).
     * @param options - message username + local_id + the selected server_id.
     * @returns VoiceTranscriptResult: text or an error.
     */
    getVoiceTranscript(options: {
        username: string;
        localId: number;
        svrId?: string;
    }): VoiceTranscriptResult;
    /**
     * Transcribe one voice message on demand (chat bubble 语音转文字).
     * @param options - message username + local_id + the selected server_id.
     * @returns VoiceTranscribeOneResult: ok + text, or an error.
     */
    transcribeVoiceMessage(options: {
        username: string;
        localId: number;
        svrId?: string;
    }): Promise<VoiceTranscribeOneResult>;
    /**
     * Delete favorite items by local_id.
     * @param options - ids of the favorite items to delete.
     * @returns DeleteFavoriteResult: ok + deleted count, or error.
     */
    deleteFavoriteItems(options: {
        ids: number[];
    }): DeleteFavoriteResult;
    /**
     * 年度回顾（看板）：15 张卡片所需的完整年度聚合。
     * 「人物类」指标只算我发出的（real_sender_id 归属），「规模类」算全部消息。
     * @param options - year to compute the report for.
     * @returns AnnualReview: 完整看板数据。
     */
    getAnnualReview(options: {
        year: number;
    }): Promise<AnnualReview>;
    getAnnualReport(options: {
        year: number;
    }): Promise<AnnualReport>;
    /**
     * Resolve a 公众号 article cover (og:image) to a base64 data URL.
     *
     * A4（2026-09-28）：先用朋友圈媒体索引确认本机有没有这张图 —— **索引命中才截流**，
     * 没命中一律照旧出网（见 `article-cover.ts` 的 `LocalCoverProbe`）。
     * @param options - mp.weixin.qq.com article URL.
     * @returns ImageDataUrlResult: base64 data URL or error.
     */
    getArticleCover(options: {
        contentUrl: string;
    }): Promise<ImageDataUrlResult>;
    /**
     * 批量解析公众号文章封面（A1，2026-09-28 性能修复）。
     *
     * 现场日志里 `getArticleCover` 是最频繁的慢调用（1221 次 / 均 1.9s），根因是前端逐张发 RPC。
     * 这个批量壳把一屏的封面收成一个 RPC，后端按 `COVER_CONCURRENCY` 分批并发。
     * A4 之后本机已有封面的那些**连网络都不出**（同一个探测函数）。
     * @param options - `urls` 为一屏待解析的文章链接（自动去重、忽略空串）。
     * @returns 逐条结果（键 = 请求的 url），顺序与去重后的入参一致。
     */
    getArticleCovers(options: {
        urls: readonly string[];
    }): Promise<ArticleCoversResult>;
    getAssetInsights(): Promise<AssetInsightsSnapshot>;
    getContact360(options: {
        username: string;
    }): Promise<Contact360Snapshot>;
    /**
     * 批量读取联系人的聊天、图片和朋友圈条数，供好友目录按信息量排序。
     * @param options - `usernames` 为目录里的好友 id。
     * @returns 每人三项计数；没有记录的人返回 0。
     */
    getPortraitVolumes(options: {
        usernames: string[];
    }): Promise<PortraitVolume[]>;
    getCalls(options?: {
        topPeers?: number;
        recentLimit?: number;
    }): Promise<CallsSnapshot>;
    getGroupInsights(options: {
        username: string;
    }): Promise<GroupInsightsSnapshot>;
    getLedger(options?: {
        month?: string;
    }): Promise<LedgerSnapshot>;
    getMediaAssets(): Promise<MediaAssetsSnapshot>;
    getWordCloud(options?: WordCloudOptions): Promise<WordCloudResult>;
    getMomentsInsights(options?: {
        author?: string;
    }): Promise<MomentsInsightsSnapshot>;
    getMomentsMonthly(options?: {
        author?: string;
        authorName?: string;
    }): Promise<MomentsMonthlySnapshot>;
    getOfficialAssets(): Promise<OfficialAssetsSnapshot>;
    /**
     * 跨消息、联系人、朋友圈等资源域执行全局搜索。
     *
     * 传入 `jobId` 后可通过 `cancelSearch` 取消；取消时返回已扫描域的部分结果，
     * 并以 `cancelled: true` 区分「尚未扫描」和「确实没有命中」。
     * @param options - 搜索词、单域上限和可选的取消任务标识。
     * @returns UnifiedSearchSnapshot：各域命中、诊断信息及可选取消标记。
     */
    searchUnified(options: {
        query: string;
        limit?: number;
        jobId?: string;
    }): Promise<UnifiedSearchSnapshot>;
}
