# Remote 接口参考

> ⚙️ 本文件由 `npm run docs:api` 从 `src/backend/wechat-data/src/gateway*.ts` 各网关壳里的
> `@Remote('name')` 装饰器**自动生成**，请勿手工编辑；改了 gateway 请重跑生成命令。
> CI 的 `npm run docs:api:check` 会在文档与源码不一致时失败。

当前共 **243** 个 Remote 方法。

渲染进程通过这些方法与后端通信（方法面分布在 `src/backend/wechat-data/src/gateway*.ts` 的多个网关壳里）：
渲染层 → `preload.js` 的 `window.electronAPI.wechat.call(name, args)` → 主进程授权闸门 →
后端 worker → `gateway` 的同名方法。前端手写镜像 `WechatRemote`
（`src/client/ui-wechat/src/client/pages/wechat-data/api-core.ts`）必须与之一一对应，
由 `src/backend/wechat-data/tests/remote-contract.spec.ts` 守住。

## 概览

| # | 方法 | 说明 |
|---|---|---|
| 1 | `addKbFiles` | 登记一批文件（原生对话框多选的结果）。 |
| 2 | `addTask` | Add a WeChat task. |
| 3 | `analyzeMessage` | 分析一条消息（单聊与群聊用两套问题域）。 |
| 4 | `analyzePortraitPersonality` | 根据一位好友的图片、聊天和朋友圈，推测人物性格。 |
| 5 | `analyzePortraitVoice` | 根据一位好友的聊天整理人物风格，供大模型做人物定位。 |
| 6 | `askWechat` | AI Q&A over WeChat data: retrieve context + DSH LLM answer with citations. |
| 7 | `autoGetDbKey` | Auto-recover the V4 database key from the running WeChat process (key_v4 memory scan + Weixin.dll internal-ke… |
| 8 | `autoGetImageKey` | Auto-recover the image key (V2-verified): a saved-and-valid config key pair is returned first; otherwise the … |
| 9 | `batchDeleteMessageListRecords` | 批量删除消息记录；投递中的记录会跳过，只允许桌面端本机调用。 |
| 10 | `batchResendMessageListRecords` | 按消息列表记录 id 顺序批量重发；只允许桌面端本机调用。 |
| 11 | `buildKbVectorIndex` | 为**某个库**构建 / 增量更新向量索引（面板上那个「语义索引」按钮）。 |
| 12 | `buildRagVectorIndex` | 立即构建/增量更新稠密向量索引。 |
| 13 | `buildSearchIndex` | Build (or rebuild) the FTS5 message search index. |
| 14 | `cancelAsk` | 取消一轮正在生成的问答（W3-6.1）。 |
| 15 | `cancelExportJob` | Cancel one running export/backup job (M3). |
| 16 | `cancelKbIndexBuild` | 停止本库正在跑的向量构建（W3-11.5）。 |
| 17 | `cancelSearch` | 取消一次正在跑的消息搜索（N9）。 |
| 18 | `cancelSearchIndexBuild` | 停止一次正在跑的搜索索引构建（W3-11.5）。 |
| 19 | `cancelWhisperDownload` | 停止一次正在跑的模型/引擎下载（W3-5.5）。 |
| 20 | `checkDbIntegrity` | 逐库完整性体检（`PRAGMA integrity_check`）—— 「库文件已损坏」那条处方 （`wechat-host.js` 的 READABLE_ERRORS）指向的检查。与 `getDbHealth` 的 … |
| 21 | `clearAllSessionDrafts` | Clear all session drafts, returning the cleared list. |
| 22 | `clearAskHistory` | 清空全部问答历史（由界面上的显式入口 + 二次确认触发，不做任何自动清理）。 |
| 23 | `clearOperationLog` | — |
| 24 | `clearPrivacyAudit` | — |
| 25 | `clearSessionDraft` | Clear one session draft (decrypted copy only). |
| 26 | `createBackup` | Create a local backup snapshot. |
| 27 | `createChatCollectTask` | 新建「聊天素材收集任务」：保留某会话最近 N 条文本 + M 张图片到任务目录。 |
| 28 | `createEncryptedBackup` | — |
| 29 | `createKb` | Create one knowledge base. |
| 30 | `decryptAllDatabases` | Full SQLCipher decryption: every .db under db_storage is re-decrypted into the decrypted snapshot (逐库原子发布,单库失… |
| 31 | `decryptAllImages` | Batch-decode every md5-prefixed .dat image under msg/attach into the decoded-images cache (并行池,已缓存/HEVC 跳过)。实… |
| 32 | `deleteAiReplyReservations` | 桌面端专用：删除 AI 回复记录。 |
| 33 | `deleteAskHistory` | 删除若干条问答历史。 |
| 34 | `deleteBackup` | Delete one backup by name. |
| 35 | `deleteExportHistory` | 删除若干条导出历史记录。 |
| 36 | `deleteFavoriteItems` | Delete favorite items by local_id. |
| 37 | `deleteKb` | Delete one knowledge base. |
| 38 | `deleteKbFile` | 删除一个文件（连带它的分块 / FTS 行 / 向量 / blob 副本）。 |
| 39 | `deleteLocalTool` | 删除一条自定义工具。**内置工具不可删除**（只能停用）。 |
| 40 | `deleteMessageListRule` | — |
| 41 | `deleteNote` | Delete one knowledge note. |
| 42 | `deleteScheduledJob` | 删除一条定时任务。 |
| 43 | `deleteSummaryRecord` | Delete one generated summary record. |
| 44 | `deleteSummaryTask` | Delete a daily-summary task. |
| 45 | `deleteTask` | — |
| 46 | `deleteTaskInfo` | 删除任务配置。**关联触发记录保留**：记录里存了任务名/会话/对象快照，任务删了它仍是 已经发生过的事实，仍可用于列表查看。当前投递要求所属任务存在且已完善，因此删除后 的 pending / failed 记录不能… |
| 47 | `deleteTaskInfos` | 批量删除任务配置。**关联触发记录保留**：与单条删除同一语义，记录里的任务/会话/ 对象快照仍可用于回看历史。 |
| 48 | `deleteTaskTriggers` | 批量删除触发记录，并在同一事务里重算受影响任务的触发次数与最近触发时间。 |
| 49 | `detectWechatAccounts` | Detect installed WeChat 4.x accounts. |
| 50 | `dispatchTaskCallback` | 手动重投一条触发记录（面板上对失败记录点「重新投递」）。 |
| 51 | `downloadWhisperModel` | Download one official whisper.cpp ggml model into the models dir (streamed, atomic publish; huggingface.co wi… |
| 52 | `editChatMessage` | Edit one message content (records the original in the edit store). |
| 53 | `evaluateRetrieval` | 跑离线召回评估（合成评测集），并给出「混合 vs 纯稀疏」的消融对比。 |
| 54 | `exportAllSessions` | Export ALL sessions as a single txt ZIP archive (账号归档). |
| 55 | `exportAnnualReport` | — |
| 56 | `exportChatFile` | Save a chat file by resolving `(username, localId)` in the local message DB. |
| 57 | `exportChatImage` | 把一条聊天图片按**原图**写到用户选定路径。 |
| 58 | `exportChatVideo` | Save a chat video by copying the exact local `msg/video` file. |
| 59 | `exportCsv` | Export a CSV table. |
| 60 | `exportFavoriteFile` | Save a favorite attachment from the exact `business/favorite` cache. |
| 61 | `exportFavoriteImage` | Save a favorite image only from its declared full-content MD5 tier. |
| 62 | `exportFavoriteVideo` | Save a favorite video only from its declared full-content MD5 tier. |
| 63 | `exportFileAttachment` | Save one non-media attachment from `msg/file` without transcoding. |
| 64 | `exportFileImage` | Save one file-library image from its original (non-thumbnail) tier. |
| 65 | `exportFileVideo` | Save one file-library video from the exact local `msg/video` entity. |
| 66 | `exportMoments` | Export moments (朋友圈) with author + keyword + time filters. |
| 67 | `exportSessionMessages` | Export a conversation messages to txt/csv/excel/html. |
| 68 | `exportSnsImage` | 把一条朋友圈图片按**原图**写到用户选定路径。 |
| 69 | `exportSnsVideo` | 把一条朋友圈视频（本机缓存优先，否则 CDN 取回+解密）写到用户选定路径。 |
| 70 | `extractKbEntities` | 让模型读一遍本库的文件，抽出实体（推断层）。 |
| 71 | `extractTasks` | — |
| 72 | `fetchOriginalImagesBatch` | 批量取回原图（免登录直链）：全库那 16.6% 一次取完，**可续跑**（`<decoded>/.originals-index.json`）。 |
| 73 | `generateAnnualNarrative` | 生成 AI 年报叙述（W2-8.6）：**分段**取材 → 逐段 LLM → 逐段进度。 |
| 74 | `generateDailySummary` | — |
| 75 | `generateKeysFile` | Verify all DBs in db_dir and write all_keys.json. |
| 76 | `generatePeriodSummary` | — |
| 77 | `getAnnual` | Annual years. |
| 78 | `getAnnualReport` | — |
| 79 | `getAnnualReview` | 年度回顾（看板）：15 张卡片所需的完整年度聚合。 |
| 80 | `getArticleCover` | Resolve a 公众号 article cover (og:image) to a base64 data URL. |
| 81 | `getArticleCovers` | 批量解析公众号文章封面（A1，2026-09-28 性能修复）。 |
| 82 | `getAskHistory` | 读取问答历史（供「微信问答 → 历史记录」弹窗）。 |
| 83 | `getAssetInsights` | — |
| 84 | `getAvatar` | Resolve a user avatar (head_image.db data or contact URL). |
| 85 | `getAvatarsLocal` | 批量读取头像(head_image.db 优先,未命中再用 contact 表 URL 兜底;一次 RPC)。 |
| 86 | `getCalls` | — |
| 87 | `getChatAiReplyDefaultWebhook` | 读取当前账号、当前会话的默认 Webhook；只返回脱敏端点。 |
| 88 | `getChatAiReplyState` | 读取某个单聊的会话级 AI 回复状态。 |
| 89 | `getChatAiReplyTrace` | 读取一条 AI 回复记录的过程留痕（只读）。 |
| 90 | `getContact360` | — |
| 91 | `getContacts` | Contact book. |
| 92 | `getDailyCounts` | Per-day message counts for one month (chat calendar heatmap). |
| 93 | `getDataRevision` | 实时同步修订（纯内存读，1s 级轮询可用）。 |
| 94 | `getDbHealth` | — |
| 95 | `getDbStatus` | Decrypted DB status summary. |
| 96 | `getDecryptStatus` | Live decryption progress snapshot (polled by the settings panel). |
| 97 | `getEmoticonDataUrl` | Resolve a custom emoticon (sticker) md5 to an offline base64 data URL. |
| 98 | `getEmoticonDataUrls` | 批量取表情（E1，2026-09-28 性能修复）。 |
| 99 | `getEmoticons` | Custom emoticons. |
| 100 | `getExportHistory` | 读取导出历史（供「导出记录」弹窗）。 |
| 101 | `getExportProgress` | Poll one export/backup job's latest progress (M3). |
| 102 | `getFavoriteMediaDataUrl` | 收藏资源本地缓存解析。 |
| 103 | `getFavorites` | Favorites list. |
| 104 | `getFileImageDataUrl` | Resolve a file-library image to decoded-cache path / data URL. |
| 105 | `getFileImageDataUrls` | 批量取文件库图片（2026-10-21：把「一屏 N 格 = N 次 RPC」收成 1 次；借鉴 Alpha 的批量 token）。 |
| 106 | `getFiles` | Resource files. |
| 107 | `getGraph` | Relationship graph. |
| 108 | `getGroupInfo` | Group chat info (群聊信息): name/remark, announcement, own alias, member grid and local settings mirror. |
| 109 | `getGroupInsights` | — |
| 110 | `getHandoffReminds` | 保留理由：读 `general.db` 的 `handoff_remind_v0`（微信自带待办提醒）。本机实测**这张表不存在** （22 个库里没有任何 `handoff%` 表）⇒ 界面若直接接上去只会永远显示空… |
| 111 | `getImageDataUrl` | Decode one message image to a base64 data URL. |
| 112 | `getImageDataUrlsBatch` | Decode a whole batch of message images to base64 data URLs (N16)。 |
| 113 | `getImageOriginal` | 取一条图片消息的**原图**，但只走消息里自带的免登录预签名直链（`<img tpurl=…/tphdurl=…>`）。 |
| 114 | `getKbFileChunks` | 读某个文件解析出来的正文（分页）。界面上「就地展开看内容」走这一条。 |
| 115 | `getKbFiles` | 一个知识库里的文件列表（新上传的在前）。 |
| 116 | `getKbModelConfig` | 某个知识库的**模型设置**（三个角色的引用 + 各自实际生效的名字）。 |
| 117 | `getKbVectorIndex` | 某个知识库的**向量索引状态**（面板的「语义索引」按钮与状态 chip 读这个）。 |
| 118 | `getKbs` | Knowledge base list — the scope selector's data source. |
| 119 | `getKnowledgeGraph` | Knowledge graph: note nodes, `[[…]]` edges, unresolved stubs, **plus the document entity layer** (registered … |
| 120 | `getLedger` | — |
| 121 | `getLocalToolConfig` | AI 回复工具的配置快照（天气数据源 / 使用方式 / 搜索服务 + 密钥是否已保存）。 |
| 122 | `getLocalTools` | 本机全部可用工具的清单（问答检索 / AI 回复 / 出网触发 / 本机能力 + 自定义）。 |
| 123 | `getMapGeoJson` | 公共地图 GeoJSON 的后端代理。 |
| 124 | `getMediaAssets` | — |
| 125 | `getMessageFile` | Resolve a received message file (msg/file) to a base64 data URL. |
| 126 | `getMessageListWebhookInfo` | — |
| 127 | `getMessages` | Messages of one talker. |
| 128 | `getMoments` | Moments page. |
| 129 | `getMomentsAuthors` | Full-history author activity counts (ranked desc). |
| 130 | `getMomentsInsights` | — |
| 131 | `getMomentsMonthly` | — |
| 132 | `getNewMessages` | Incremental messages newer than a `(sort_seq, local_id)` watermark (real-time polling). |
| 133 | `getNotes` | Knowledge notes list of **one** knowledge base. |
| 134 | `getOfficialAssets` | — |
| 135 | `getOperationLog` | — |
| 136 | `getOriginalHarvestStatus` | 读原图自动收割的状态（纯内存，毫秒级）。 |
| 137 | `getOverview` | — |
| 138 | `getOverviewInsights` | One-screen data overview. |
| 139 | `getPaymentStatus` | Authoritative transfer/redpacket status by message server_id. |
| 140 | `getPortraitVolumes` | 批量读取联系人的聊天、图片和朋友圈条数，供好友目录按信息量排序。 |
| 141 | `getPrivacyAuditRows` | — |
| 142 | `getPrivacyScan` | Privacy scan. |
| 143 | `getPrivacyState` | — |
| 144 | `getRecords` | Records (revokes/transfers/redpackets/finder/miniprograms/friendverifications). |
| 145 | `getRegionMap` | Friend-region map (世界板块地图): world → country → province → city → friends. |
| 146 | `getRemoteImages` | 远程图片代理（M23）：一批 https 图片地址 → 后端取回并缓存 → data URL。 |
| 147 | `getRetrievalStatus` | RAG 检索层状态：配置 + 向量库 + 反馈统计 + 当前调参权重 + 意图分类自评。 |
| 148 | `getRevoked` | Revoked messages. |
| 149 | `getSearchIndexStatus` | Search index status. |
| 150 | `getSelfProfile` | 当前账号的展示信息（备注 > 昵称 > 微信号），供侧栏品牌位显示用户网名。 |
| 151 | `getSelfUsername` | Return the current account's own WeChat username (user_name). |
| 152 | `getSessions` | — |
| 153 | `getSnsImageDataUrl` | Resolve one SNS (朋友圈) media to a base64 data URL —— **本地优先、CDN 兜底**。 |
| 154 | `getSnsVideoCoverDataUrl` | 一条朋友圈视频封面 → data URL（W2-5.6 的单条入口保留；列表请走 `getSnsVideoCoversBatch`）。 |
| 155 | `getSnsVideoCoversBatch` | — |
| 156 | `getSnsVideoDataUrl` | Resolve one SNS (朋友圈) video body so it can be played inline. |
| 157 | `getStorageStats` | Storage stats. |
| 158 | `getVideoInfo` | Look up one video message: cover thumbnail + the on-disk video path. |
| 159 | `getVoiceDataUrl` | Resolve one voice message to an inline-playable wav data URL. |
| 160 | `getVoiceInfo` | Look up one voice message (silk decode degrades in Node). |
| 161 | `getVoiceTranscript` | Cached transcript for one voice message (if already transcribed). |
| 162 | `getWechatConfig` | WeChat config summary. |
| 163 | `getWechatConfigFull` | Read the full WeChat config (incl. |
| 164 | `getWechatKeysInfo` | Read all_keys.json info. |
| 165 | `getWhisperStatus` | Whisper transcription configuration status: engine detection, CUDA presence, models dir + installed ggml bina… |
| 166 | `getWordCloud` | — |
| 167 | `getWxcdnQuota` | 读「第三方原图服务」的额度（`wxcdn.c3o.re`）。 |
| 168 | `ingestMessageListWebhook` | — |
| 169 | `insertMessageListRecord` | — |
| 170 | `installWhisperEngine` | Download + install the whisper.cpp CLI engine into the models dir (`<modelsDir>/bin/whisper-cli.exe`), persis… |
| 171 | `listBackups` | List local WeChat backups. |
| 172 | `listChatCollectTasks` | 收集任务列表（最新在前；`readError` 与「确实没有任务」区分）。 |
| 173 | `listEditedMessages` | List edited messages (optionally for one session). |
| 174 | `listEnabledChatAiReplyStates` | 批量读取当前账号已开启 AI 回复的单聊。 |
| 175 | `listLlmModels` | List the provider's configured models (from the "设置 → 模型" settings section), falling back to the provider cat… |
| 176 | `listLlmProviders` | List the daily-summary model provider(s): the default model's provider (the one the user actually configured)… |
| 177 | `listMessageListRecords` | — |
| 178 | `listMessageListRules` | — |
| 179 | `listRetrievalFeedback` | 列出最近的问答反馈 + 汇总统计。 |
| 180 | `listRpaVendors` | 厂商目录（前端触发方式选择器 + 动态表单的唯一数据源，2026-10-21）。 |
| 181 | `listScheduledJobs` | 列出本机保存的定时任务（含已暂停的），按「启用优先 + 时间升序」排。 |
| 182 | `listSummaryRecords` | List generated summary records. |
| 183 | `listSummaryTasks` | List daily-summary tasks. |
| 184 | `listTaskInfos` | 任务列表（最新在前）。 |
| 185 | `listTaskTriggers` | 触发记录列表（triggered_at 倒序，最新在前）。 |
| 186 | `listTasks` | — |
| 187 | `openConfig` | 保留理由：与「数据配置」面板现有那条路径等价 —— 界面用 `getWechatPathConfig()` 拿到路径后 再 `openPath()` 打开（Settings.tsx）。这里保留一份「直接打开 confi… |
| 188 | `openPath` | Open an owned path (config/output dir/file) with the system default. |
| 189 | `optimizeAskQuestion` | 提问优化：把用户问题改写为更利于本机检索的形式，并给出改进建议。 |
| 190 | `originalHarvest` | 原图自动收割：监控微信 `msg/attach`，微信一落盘 `_h.dat` 就解进解码缓存。 |
| 191 | `planOriginalFetch` | 盘点「每条图片消息的原图能不能拿到」——**纯本机扫描，不联网**。 |
| 192 | `previewBackup` | Preview a backup's contents (bounded file list) before restore. |
| 193 | `probeMessageListWebhook` | 对某条记录或规则里已保存的下游地址做 GET 健康检查。 |
| 194 | `pruneExportHistory` | 按策略清理导出历史（按天数 / 保留最近 N 条 / 只清失效记录）。 |
| 195 | `queryMessageListWebhookJob` | 查询某条记录对应的下游异步发送任务。 |
| 196 | `regenerateChatAiReplyRecord` | 桌面端专用：重新生成一条空白失败的 AI 回复记录。 |
| 197 | `renameKb` | Rename one knowledge base. |
| 198 | `repairCorruptDbs` | 修复损坏的库：体检 → 只重解密损坏的那几个 → 复检（`query/db-repair.ts`）。 |
| 199 | `resendMessageListRecord` | — |
| 200 | `resetEditedMessage` | Restore a message to its original content. |
| 201 | `resetRetrievalWeights` | 重置调参权重回默认值（丢弃反馈带来的偏移；反馈记录本身保留）。 |
| 202 | `resolveChatHistory` | — |
| 203 | `restoreBackup` | — |
| 204 | `revealTaskTriggerSecret` | 编辑抽屉「眼睛」：按需回读某任务已保存的凭据原文（桌面端本机专用）。 |
| 205 | `runScheduledJobNow` | 立刻执行一次，不等它自己的时间（面板上的「立即运行」）。 |
| 206 | `runSummaryTask` | — |
| 207 | `saveChatAiReplyDefaultWebhook` | 保存默认 Webhook，并立即绑定缺失的精确规则、回填 AI pending 记录。 |
| 208 | `saveLocalTool` | 新建或更新一条自定义工具。 |
| 209 | `saveLocalToolConfig` | 保存 AI 回复工具的配置。 |
| 210 | `saveMessageListRule` | 保存消息列表规则。 |
| 211 | `saveNote` | Create (no `id`) or update (`id` given) one knowledge note. |
| 212 | `saveRetrievalConfig` | 保存检索参数（阈值/权重/容量）。 |
| 213 | `saveScheduledJob` | 新建或更新一条定时任务（`id` 为空是新建成，否则按 id 覆盖）。 |
| 214 | `saveSummaryTask` | Save (insert/update) a daily-summary task. |
| 215 | `saveTaskInfo` | 新建 / 更新任务配置（`options.id` 缺省 = 新建）。 |
| 216 | `saveWechatConfig` | Save the WeChat config (merge patch). |
| 217 | `scanChatAiReplyNow` | 立即扫描一次已开启的会话。 |
| 218 | `scanTaskTriggers` | 立即扫描一次（面板「立即检查」/ 调试用；常驻扫描见 {@link scanTaskTriggersBackground}）。 |
| 219 | `searchKb` | 在某个知识库里做检索 —— 稀疏（FTS5 bm25）+ 稠密（向量余弦）两路，RRF 名次融合。 |
| 220 | `searchMembers` | Contact / group-member search. |
| 221 | `searchMessages` | Full-text search over text messages (index first, scan fallback). |
| 222 | `searchUnified` | 跨消息、联系人、朋友圈等资源域执行全局搜索。 |
| 223 | `setChatAiReplyEnabled` | 开启或关闭某个会话的 AI 回复。 |
| 224 | `setChatAiReplyPersona` | 保存某个单聊的 AI 回复人格与知识库参与设置。 |
| 225 | `setKbFileRag` | 切换一个文件是否参与向量化（出网）。 |
| 226 | `setKbModelConfig` | 写某个知识库的模型覆盖（只改传进来的那几项；传空串 = 取消覆盖、回到继承）。 |
| 227 | `setLocalToolEnabled` | 启用/停用一个工具（内置或自定义）。 |
| 228 | `setPrivacyState` | — |
| 229 | `setTaskInfoStatus` | 标记任务「待完善 / 已完善」。 |
| 230 | `setTaskStatus` | — |
| 231 | `stageMessageListAttachment` | 桌面端选择附件后，把它复制到本机受控 spool。 |
| 232 | `submitAskFeedback` | 提交问答反馈（目标 5 的闭环入口）。 |
| 233 | `suggestKbLinks` | 笔记编辑器里的「模型建议的链接」—— 返回候选，**不写任何东西**。 |
| 234 | `suggestReplies` | 「推荐回复」：按**当前会话**的上下文（+ 用户选中的知识库）给出候选回复。 |
| 235 | `summarizeKbFile` | 用模型给某个知识库文件生成摘要。**这是一条出网调用**，与问答同一套闸门。 |
| 236 | `syncHandoffTasks` | — |
| 237 | `toggleSummaryTask` | Toggle a daily-summary task enabled state. |
| 238 | `transcribeVoiceBatch` | Batch-transcribe the most recent voice messages: silk → WAV (bundled wx_silk) → whisper-cli with the selected… |
| 239 | `transcribeVoiceMessage` | Transcribe one voice message on demand (chat bubble 语音转文字). |
| 240 | `upgradeDecodedImages` | 升级老解码缓存：把 `<decoded>/<md5>.<ext>` 里由低档 `.dat`（聊天版 / 缩略图）解出来的图， 用本机现存最好的一档（`_h` 原图，含 wxgf 转码）重解一遍。**不联网**。 |
| 241 | `verifyDatabaseKey` | Verify a database key (SQLCipher PBKDF2 + AES + HMAC). |
| 242 | `verifyImageKey` | — |
| 243 | `wechatImageAutoDownload` | 微信原图自动下载（实验）：`start` 打开开关并让微信开始下载新图片的原图 / `stop` 关闭并还原微信进程 / `status` 只读状态（界面轮询用）。 |

## 明细

### `addKbFiles`

```ts
addKbFiles(options: { kbId: number; paths: string[]; includeInRag?: boolean }): KbFileAddResult
```

登记一批文件（原生对话框多选的结果）。  逐个登记、逐个回执：每个文件各自一个事务，中途某一个失败不影响已经进来的那些。 于是一次多选的部分失败（重复 / 类型不支持 / 太大）是**可解释**的， 而不是一句笼统的「添加失败」。

- @param options - `kbId`、`paths`（绝对路径数组）、`includeInRag`（不给按 true）。
- @returns KbFileAddResult：`ok` = 至少进来一个；逐项原因在 `results` 里。

### `addTask`

```ts
addTask(options: { title: string; dueAt?: number }): TaskMutationResult
```

Add a WeChat task.

- @param options - title + optional dueAt.
- @returns TaskMutationResult.

### `analyzeMessage`

```ts
analyzeMessage(options: MessageAnalysisInput): Promise<MessageAnalysisResult>
```

分析一条消息（单聊与群聊用两套问题域）。  单聊回答「他想要什么、情绪如何、我该怎么回」；群聊回答「这条消息是否针对我、 他在群里做什么动作、我该不该接话、公开回还是私聊」。  走 `analyze_message` 隐私闸后调用**设置里的当前对话模型**，输出严格 JSON； 结果按（会话, 消息, 模型+提示词版本）缓存在 `<数据根>/message_analysis.db`。 只读当前会话、只取目标消息及之前的上下文，不写微信库、不投递、不生成回复正文。

- @param options - 会话 username、消息定位键（localId/sortSeq）与是否强制重算。
- @returns 结构化分析；会话级问题返回 `ok:false` + 可展示原因。

### `analyzePortraitPersonality`

```ts
async analyzePortraitPersonality(options: { username: string; refresh?: boolean; cacheOnly?: boolean }): Promise<PortraitPersonalityResult>
```

根据一位好友的图片、聊天和朋友圈，推测人物性格。 本机已有存档时直接返回；`refresh` 为 true 时重新分析并覆盖存档。

- @param options - `username` 为好友的微信 id。
- @returns 四段阅读；材料不足或没配模型时 `ok` 为 false，并在 `text` 里说明原因。

### `analyzePortraitVoice`

```ts
async analyzePortraitVoice(options: { username: string; refresh?: boolean; cacheOnly?: boolean }): Promise<PortraitVoiceResult>
```

根据一位好友的聊天整理人物风格，供大模型做人物定位。 本机已有存档时直接返回；`refresh` 为 true 时重新分析并覆盖存档。 `cacheOnly` 为 true 且没有存档时不调用模型。

- @param options - `username` 为好友的微信 id。
- @returns 五段正文；材料不足或没配模型时 `ok` 为 false，并在 `text` 里说明原因。

### `askWechat`

```ts
async askWechat(options: { question: string username?: string from?: string to?: string history?: Array<{ role: 'user' | 'assistant'; content: string }> streamId?: string source?: string usernameName?: string kbId?: number jobId?: string images?: Array<{ data: string, mediaType: string, name?: string }> threadState?: ThreadState }): Promise<AskResult>
```

AI Q&A over WeChat data: retrieve context + DSH LLM answer with citations.

- @param options - question to ask over the WeChat data.
- @returns AskResult: LLM answer with citations.

### `autoGetDbKey`

```ts
async autoGetDbKey(options: { dbPath?: string; wechatInstallDir?: string }): Promise<AutoDbKeyResult>
```

Auto-recover the V4 database key from the running WeChat process (key_v4 memory scan + Weixin.dll internal-key unmask).

- @param options - optional probe db path and install dir.
- @returns AutoDbKeyResult: ok + 64-hex key, or an error.

### `autoGetImageKey`

```ts
async autoGetImageKey(options: { accountDir?: string; pid?: number }): Promise<AutoImageKeyResult>
```

Auto-recover the image key (V2-verified): a saved-and-valid config key pair is returned first; otherwise the running WeChat process memory is scanned.

- @param options - account dir (wxid_* 文件夹或其 db_storage) and optional pid.
- @returns AutoImageKeyResult: ok + xor/aes pair, or an error.

### `batchDeleteMessageListRecords`

```ts
async batchDeleteMessageListRecords( options: { ids: number[] }, ): Promise<MessageListBatchDeleteResult>
```

批量删除消息记录；投递中的记录会跳过，只允许桌面端本机调用。

### `batchResendMessageListRecords`

```ts
async batchResendMessageListRecords( options: { ids: number[] }, ): Promise<MessageListBatchResendResult>
```

按消息列表记录 id 顺序批量重发；只允许桌面端本机调用。

### `buildKbVectorIndex`

```ts
async buildKbVectorIndex(options: { kbId: number; force?: boolean; jobId?: string }): Promise<KbVectorBuildWireResult>
```

为**某个库**构建 / 增量更新向量索引（面板上那个「语义索引」按钮）。  两条纪律： ① 只建本库 —— 出网范围必须与用户此刻的意图一致，一次建全库会把别的库的正文也发出去； ② 语料只取 `include_in_rag = 1` 的文件，且写在 SQL 里（见 `kb-vectors.ts` 头注）。

- @param options - `kbId`；`force` 时清空本库重算。
- @returns 构建结果（`ok` 为假时带 `error`）。

### `buildRagVectorIndex`

```ts
async buildRagVectorIndex(options?: { force?: boolean }): Promise<VectorBuildResult>
```

立即构建/增量更新稠密向量索引。 界面已不暴露该入口：首次提问时网关会自动增量构建（失败则降级纯稀疏）， 本方法留给诊断与自动化测试使用。

- @param options - force=true 时清空重建。
- @returns 构建结果。

### `buildSearchIndex`

```ts
async buildSearchIndex(options?: { force?: boolean; jobId?: string }): Promise<SearchBuildResult>
```

Build (or rebuild) the FTS5 message search index.

- @param options - force: rebuild even when the index already exists.
- @returns SearchBuildResult: build outcome with row counts.

### `cancelAsk`

```ts
cancelAsk(options: { jobId: string }): { ok: boolean; message?: string }
```

取消一轮正在生成的问答（W3-6.1）。  为什么单独一个方法而不是让 `askWechat` 自己超时：生成是流式的、时长不可知 （实测单次十几到几十秒），而用户等不及的点是按秒计的。`AbortSignal` 过不了 IPC （与导出/搜索同一约束），所以沿用那两处的老办法：渲染层带一个 jobId（就是那轮的 streamId），这里去捅后端的 AbortController。

- @param options - jobId（必填）：要取消的轮次标识。
- @returns ok=false 时 message 说明为什么没取消掉（通常是那一轮已经结束了）。

### `cancelExportJob`

```ts
cancelExportJob(options: { jobId: string }): { ok: boolean; error?: string }
```

Cancel one running export/backup job (M3).  渲染层点「取消」时调用：这里只唤醒 AbortController，真正的收尾（不留半成品）由 query 层在各耗时循环的检查点完成（`throwIfCancelled` + temp+rename）。

- @param options - jobId the renderer passed to the export call.
- @returns ok when a running job was aborted; error otherwise.

### `cancelKbIndexBuild`

```ts
async cancelKbIndexBuild(options: { jobId: string }): Promise<{ ok: boolean; message?: string }>
```

停止本库正在跑的向量构建（W3-11.5）。  取消在〔认领下一批〕之前生效；两阶段构建的阶段二在全部批次之后，所以取消 ⇒ 一行都没写 ⇒ 旧索引原样（不是「留半份向量」）。

- @param options - jobId（即 `buildKbVectorIndex` 那次的同一标识）。
- @returns ok + 停不上的原因（该批已算完 / 标识不认识）。

### `cancelSearch`

```ts
cancelSearch(options?: { jobId?: string }): { ok: boolean }
```

取消一次正在跑的消息搜索（N9）。

- @param options - `jobId` 为渲染层生成的任务标识。
- @returns `ok: true` 表示确实打断了一个在跑的搜索；找不到（已跑完/从未注册）时为 false。

### `cancelSearchIndexBuild`

```ts
async cancelSearchIndexBuild(options: { jobId: string }): Promise<{ ok: boolean; message?: string }>
```

停止一次正在跑的搜索索引构建（W3-11.5）。  取消只在**分片边界**与分片内的让出点生效；被取消的构建会 ROLLBACK， 所以旧索引原封不动（不是「留半份索引」）。

- @param options - jobId（必填，即 `buildSearchIndex` 那次的同一标识）。
- @returns ok + 停不上的原因（构建已结束 / 标识不认识）。

### `cancelWhisperDownload`

```ts
async cancelWhisperDownload(options: { jobId: string }): Promise<{ ok: boolean; message?: string }>
```

停止一次正在跑的模型/引擎下载（W3-5.5）。  取消只在下**一个 chunk** 生效；已下载的部分保留为 `.part`，下次可续传。

- @param options - jobId（即 `downloadWhisperModel` 那次的同一标识）。
- @returns ok + 停不上的原因。

### `checkDbIntegrity`

```ts
async checkDbIntegrity(): Promise<DbIntegrityResult>
```

逐库完整性体检（`PRAGMA integrity_check`）—— 「库文件已损坏」那条处方 （`wechat-host.js` 的 READABLE_ERRORS）指向的检查。与 `getDbHealth` 的 大小统计分开：后者被「原图链路自检」等面板启动时顺带读取，挂全库扫描 会让每次挂载多几秒阻塞（并发纪律见 `query-yield-discipline.spec.ts`）。

- @returns DbIntegrityResult: checked / corrupted（可重解密修复）/ unreadable（占用等）。

### `clearAllSessionDrafts`

```ts
clearAllSessionDrafts(): DraftsClearResult
```

Clear all session drafts, returning the cleared list.

- @returns DraftsClearResult: cleared session list (items + total).

### `clearAskHistory`

```ts
clearAskHistory(): AskHistoryClearResult
```

清空全部问答历史（由界面上的显式入口 + 二次确认触发，不做任何自动清理）。

- @returns 实际删除条数。

### `clearOperationLog`

```ts
clearOperationLog(): OperationLogClearResult
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `clearPrivacyAudit`

```ts
clearPrivacyAudit(): PrivacyAuditClearResult
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `clearSessionDraft`

```ts
clearSessionDraft(options: { username: string }): DraftClearResult
```

Clear one session draft (decrypted copy only).

- @param options - username of the session to clear.
- @returns DraftClearResult: ok, or error on failure.

### `createBackup`

```ts
async createBackup(options?: { jobId?: string }): Promise<BackupMutationResult>
```

Create a local backup snapshot.

- @param options - optional jobId for progress and cancellation.
- @returns BackupMutationResult: ok + backup name, or error.

### `createChatCollectTask`

```ts
async createChatCollectTask(options: { username: string; displayName?: string; textLimit?: number; imageLimit?: number }): Promise<ChatCollectTaskResult>
```

新建「聊天素材收集任务」：保留某会话最近 N 条文本 + M 张图片到任务目录。  图片解码密钥与账号根目录只在这一层解析（query 层不 import gateway-support， 避免 query → gateway 的反向依赖）。

### `createEncryptedBackup`

```ts
async createEncryptedBackup(options: { password: string; jobId?: string }): Promise<BackupMutationResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-export-ops.ts` 中该方法）_

### `createKb`

```ts
createKb(options: { name: string }): KbMutationResult
```

Create one knowledge base.

- @param options - `name`: required, normalized-unique, at most `KB_NAME_MAX` chars.
- @returns KbMutationResult: `{ ok, id }`, or `{ ok: false, error }`.

### `decryptAllDatabases`

```ts
async decryptAllDatabases(): Promise<DecryptAllResult>
```

Full SQLCipher decryption: every .db under db_storage is re-decrypted into the decrypted snapshot (逐库原子发布,单库失败不中断)。实时进度 通过 getDecryptStatus 轮询读取。

- @returns DecryptAllResult: total/ok/failed counts.

### `decryptAllImages`

```ts
async decryptAllImages(options?: { concurrency?: number }): Promise<DecryptImagesResult>
```

Batch-decode every md5-prefixed .dat image under msg/attach into the decoded-images cache (并行池,已缓存/HEVC 跳过)。实时进度通过 getDecryptStatus 轮询读取。

- @param options - optional worker concurrency (clamped 1..32).
- @returns DecryptImagesResult: total/ok/failed/skipped counts.

### `deleteAiReplyReservations`

```ts
deleteAiReplyReservations(options: { ids: number[] includeTerminal?: boolean }): AiReplyReservationCleanupResult
```

桌面端专用：删除 AI 回复记录。  按 sourceRef/segment_group_ref 整组删除，**不可撤销**。默认只删空白且从未投递的 预约/失败记录；传 `includeTerminal: true` 时允许删除已收口的记录（成功 / 已发出 未确认 / 失败），用于清理台账里已经结束的行。在途状态（生成中 / 投递中 / 下游 排队或执行）一律拒绝 —— 删除行不等于取消在途模型调用或投递。记录不存在算 skipped，重复调用幂等。

### `deleteAskHistory`

```ts
deleteAskHistory(options: { ids: number[] }): AskHistoryDeleteResult
```

删除若干条问答历史。  与导出历史不同，这里**没有**「连带删除外部文件」这个选项 —— 问答记录的内容全部在库里， 删记录就是删全部，没有第二个动作会顺手动到用户磁盘上的东西。

- @param options - ids。
- @returns 实际删除条数。

### `deleteBackup`

```ts
deleteBackup(options: { name: string }): BackupMutationResult
```

Delete one backup by name.

- @param options - name of the backup to delete.
- @returns BackupMutationResult: ok, or error on failure.

### `deleteExportHistory`

```ts
deleteExportHistory(options: { ids: number[]; deleteFiles?: boolean }): ExportHistoryDeleteResult
```

删除若干条导出历史记录。  `deleteFiles` **默认为 false**：删记录与删文件是两件事，风险差一个量级， 必须由界面显式选择（见 `query/export-history.ts` 的说明）。

- @param options - ids + 是否连带删除磁盘文件。
- @returns 删除计数与文件删除失败清单。

### `deleteFavoriteItems`

```ts
deleteFavoriteItems(options: { ids: number[] }): DeleteFavoriteResult
```

Delete favorite items by local_id.

- @param options - ids of the favorite items to delete.
- @returns DeleteFavoriteResult: ok + deleted count, or error.

### `deleteKb`

```ts
deleteKb(options: { id: number; action: KbDeleteAction }): KbMutationResult
```

Delete one knowledge base.  `action` **必填、无默认值**：库里的笔记是「搬到别的库」还是「一起删掉」只有调用方 能决定，而这里最危险的默认值恰好是「一起删」—— 一次「我以为只是删个空壳库」的点击 会直接把几十条笔记带走。默认库本身也不可删（它是迁移兜底）。

- @param options - `id` plus `action` (`{kind:'reassign',targetKbId}` or `{kind:'purge'}`).
- @returns KbMutationResult carrying `movedNotes` / `removedNotes`.

### `deleteKbFile`

```ts
deleteKbFile(options: { kbId: number; id: number }): KbFileMutationResult
```

删除一个文件（连带它的分块 / FTS 行 / 向量 / blob 副本）。  **不碰用户电脑上的原文件** —— 删的是知识库里的这一份，那份原文件仍然在他的盘上。 `kbId` 是**守卫**：文件 id 全局自增，拿甲库的 id 调乙库会删掉甲库那一条， 而删除是物理的、没有撤销（与 `deleteNote` 同一条纪律）。

- @param options - `kbId` plus the file row id.
- @returns KbFileMutationResult（回执里带连带清掉的分块数与副本是否被删）。

### `deleteLocalTool`

```ts
deleteLocalTool(options: { name: string }): LocalToolMutationResult
```

删除一条自定义工具。**内置工具不可删除**（只能停用）。

- @param options - `name` 为工具调用名。
- @returns 是否删除成功。

### `deleteMessageListRule`

```ts
deleteMessageListRule(options: { id: number }): MessageListMutationResult
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-message-list.ts` 中该方法）_

### `deleteNote`

```ts
deleteNote(kbId: number, options: { id: number }): NoteMutationResult
```

Delete one knowledge note.  `kbId` 不是「附加信息」而是**守卫**：笔记 id 全局自增，拿着甲库的 id 调乙库 会删掉甲库那一篇（数据直接没了）。归属不符时返回「笔记不存在」。

- @param kbId - expected owner; a row belonging to another kb is **not** deleted.
- @param options - Note id.
- @returns NoteMutationResult.

### `deleteScheduledJob`

```ts
deleteScheduledJob(options: { id: number }): ScheduledJobMutation
```

删除一条定时任务。  只删这张表里的行：已经写进消息列表的记录、已经产生的任务触发记录都不动。

- @param options.id - 任务 id；非正整数直接判不存在的。
- @returns `ok`；id 不存在时 `ok: false`。

### `deleteSummaryRecord`

```ts
deleteSummaryRecord(options: { id: number }): SummaryTaskMutationResult
```

Delete one generated summary record.

- @param options - id of the record to delete.
- @returns SummaryTaskMutationResult: ok, or error on failure.

### `deleteSummaryTask`

```ts
deleteSummaryTask(options: { id: number }): SummaryTaskMutationResult
```

Delete a daily-summary task.

- @param options - id of the task to delete.
- @returns SummaryTaskMutationResult: ok, or error on failure.

### `deleteTask`

```ts
deleteTask(options: { id: number }): TaskMutationResult
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `deleteTaskInfo`

```ts
deleteTaskInfo(options: { id: number }): TaskInfoMutationResult
```

删除任务配置。**关联触发记录保留**：记录里存了任务名/会话/对象快照，任务删了它仍是 已经发生过的事实，仍可用于列表查看。当前投递要求所属任务存在且已完善，因此删除后 的 pending / failed 记录不能再重新投递。

- @param options.id - 任务 id。
- @returns TaskInfoMutationResult：`ok` 表示确实删掉了一行。

### `deleteTaskInfos`

```ts
deleteTaskInfos(options: { ids: number[] }): TaskBatchMutationResult
```

批量删除任务配置。**关联触发记录保留**：与单条删除同一语义，记录里的任务/会话/ 对象快照仍可用于回看历史。

- @param options.ids - 任务 id 列表；去重后 1..500 条，超过上限整单拒绝。
- @returns TaskBatchMutationResult：`removed` 是实际删除行数（不存在的 id 不计入）。

### `deleteTaskTriggers`

```ts
deleteTaskTriggers(options: { ids: number[] }): TaskBatchMutationResult
```

批量删除触发记录，并在同一事务里重算受影响任务的触发次数与最近触发时间。  删除记录不会删除微信原始消息；任务配置也不受影响。若任一步写入失败，整单回滚。

- @param options.ids - 触发记录 id 列表；去重后 1..500 条，超过上限整单拒绝。
- @returns TaskBatchMutationResult：`removed` 是实际删除的记录数。

### `detectWechatAccounts`

```ts
async detectWechatAccounts(): Promise<AccountsSnapshot>
```

Detect installed WeChat 4.x accounts.

- @returns AccountsSnapshot: detected accounts (accounts + total).

### `dispatchTaskCallback`

```ts
async dispatchTaskCallback(options: { triggerId: number }): Promise<TaskCallbackDispatchResult>
```

手动重投一条触发记录（面板上对失败记录点「重新投递」）。  只投「任务已完善 + 当前触发方式的下游配置齐全」的记录：Webhook 要回调地址， 八爪鱼要 FlowId + 已保存的 API Key。正文先过隐私闸（`task_callback`：脱敏 + 审计， 两种方式同一口径）；Webhook 才逐张解码图片（单张失败只在请求体里带 `error`）， RPA 图片类参数只传签名直链，不把 base64 塞进厂商参数。

- @param options.triggerId - 触发记录 id。
- @returns TaskCallbackDispatchResult：`ok` + `sent`/`failed`/`skipped`；失败带可读 `error`。

### `downloadWhisperModel`

```ts
async downloadWhisperModel(options: { model: string; jobId?: string }): Promise<WhisperDownloadResult>
```

Download one official whisper.cpp ggml model into the models dir (streamed, atomic publish; huggingface.co with hf-mirror fallback).

- @param options - model id to download.
- @returns WhisperDownloadResult: ok + file/bytes, or an error.

### `editChatMessage`

```ts
editChatMessage(options: { username: string; localId: number; content: string; mode?: 'text' | 'source' }): EditMutationResult
```

Edit one message content (records the original in the edit store).

- @param options - username, localId and new content.
- @returns EditMutationResult: ok, or error on failure.

### `evaluateRetrieval`

```ts
evaluateRetrieval(options?: { k?: number }): RetrievalEvalResult
```

跑离线召回评估（合成评测集），并给出「混合 vs 纯稀疏」的消融对比。  不依赖真实数据，因此可以随时直连调一次就看到当前算法的 P/R/MRR/NDCG （界面无入口），也可以在 CI 里断言「混合不低于纯稀疏」防止退化。

- @param options - k（截断位置，默认 10）。
- @returns 可读报告 + 结构化指标。

### `exportAllSessions`

```ts
async exportAllSessions(options?: { dir?: string; filename?: string; jobId?: string }): Promise<ExportResult>
```

Export ALL sessions as a single txt ZIP archive (账号归档).

- @param options - optional dir/filename（+ 可选的 jobId：订阅 `wechat-export/progress` 进度并允许取消）.
- @returns ExportResult: written zip path + total messages.

### `exportAnnualReport`

```ts
async exportAnnualReport(options: { year: number; format: string; dir?: string; filename?: string; jobId?: string }): Promise<ExportResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-export-ops.ts` 中该方法）_

### `exportChatFile`

```ts
async exportChatFile(options: { username: string localId: number dest: string jobId?: string }): Promise<MediaOriginalExportResult>
```

Save a chat file by resolving `(username, localId)` in the local message DB.  Only the exact `msg/file` bytes are copied. File name, size and MD5 come from the canonical message row, never from renderer-supplied card props.

### `exportChatImage`

```ts
async exportChatImage(options: { username: string localId: number dest: string jobId?: string }): Promise<{ ok: boolean; path?: string; bytes?: number; format?: string; source?: string; error?: string }>
```

把一条聊天图片按**原图**写到用户选定路径。  解码结果带 `thumb: true` 时先走原图升级；仍只有缩略图则拒绝写盘。 该入口只处理已经解密的本机图片字节，不会把 CDN 密文保存成图片。

- @param options - 会话 username、消息 localId 与目标路径。
- @returns ok + 字节数/格式，或不可导出原因。

### `exportChatVideo`

```ts
async exportChatVideo(options: { username: string localId: number dest: string jobId?: string }): Promise<MediaOriginalExportResult>
```

Save a chat video by copying the exact local `msg/video` file.  The resolver never downloads a different rendition: if the original video is absent, the user receives an actionable "open it in WeChat first" error.

### `exportCsv`

```ts
async exportCsv(options: { kind: string; recordsKind?: string; dest?: string; category?: string; jobId?: string }): Promise<ExportResult>
```

Export a CSV table. when kind=records; `dest` = the full target path the user picked in the save dialog (falls back to `<dataRoot>/exports/` when omitted); `category` narrows kind=contacts to one category so the file matches what the panel is showing.

- @param options - `kind` (contacts/favorites/records/moments/privacy); `recordsKind`
- @returns ExportResult (path + filename + row count).

### `exportFavoriteFile`

```ts
async exportFavoriteFile(options: { fullMd5?: string md5?: string thumbMd5?: string kind?: 'file' dest: string jobId?: string }): Promise<MediaOriginalExportResult>
```

Save a favorite attachment from the exact `business/favorite` cache.

### `exportFavoriteImage`

```ts
async exportFavoriteImage(options: { fullMd5?: string md5?: string thumbMd5?: string kind?: 'image' dest: string jobId?: string }): Promise<MediaOriginalExportResult>
```

Save a favorite image only from its declared full-content MD5 tier.

### `exportFavoriteVideo`

```ts
async exportFavoriteVideo(options: { fullMd5?: string md5?: string thumbMd5?: string kind?: 'video' dest: string jobId?: string }): Promise<MediaOriginalExportResult>
```

Save a favorite video only from its declared full-content MD5 tier.

### `exportFileAttachment`

```ts
async exportFileAttachment(options: { fileName: string size?: number createTime?: number md5?: string dest: string jobId?: string }): Promise<MediaOriginalExportResult>
```

Save one non-media attachment from `msg/file` without transcoding.

### `exportFileImage`

```ts
async exportFileImage(options: { md5: string; dest: string; jobId?: string }): Promise<MediaOriginalExportResult>
```

Save one file-library image from its original (non-thumbnail) tier.

### `exportFileVideo`

```ts
async exportFileVideo(options: { md5: string; dest: string; jobId?: string }): Promise<MediaOriginalExportResult>
```

Save one file-library video from the exact local `msg/video` entity.

### `exportMoments`

```ts
async exportMoments(options?: { format?: string username?: string authorName?: string q?: string images?: boolean media?: string month?: string mine?: string zip?: boolean includeImages?: boolean includeVideos?: boolean includeLivePhotos?: boolean from?: number to?: number dir?: string filename?: string jobId?: string }): Promise<ExportResult>
```

Export moments (朋友圈) with author + keyword + time filters.

- @param options - format/username/authorName/q/from/to/dir/filename (+ 可选的 jobId 订阅进度/取消).
- @returns ExportResult: written file path + count.

### `exportSessionMessages`

```ts
async exportSessionMessages(options: { username: string format: string count?: number dir?: string types?: number[] richTypes?: string[] from?: number to?: number filename?: string zip?: boolean sessionName?: string jobId?: string }): Promise<ExportResult>
```

Export a conversation messages to txt/csv/excel/html.  M3：本入口改为 `async` 并走**流式**实现 —— 同步版必须「先把整份 xlsx 拼进内存」， 行数一大峰值就与行数成正比；`exportSessionMessagesStreamed` 把 sheet 逐块写进 zip 条目 （峰值与行数无关）。契约没变：仍是 `Promise<ExportResult>`，客户端镜像无需改。

- @param options - username, export format and optional message count.
- @returns ExportResult: exported file path/count info.

### `exportSnsImage`

```ts
async exportSnsImage(options: { md5: string timelineId?: string mediaId?: string url?: string token?: string seed?: string key?: string originalWidth?: number originalHeight?: number originalBytes?: number uhdUrl?: string uhdToken?: string uhdSeed?: string dest: string jobId?: string }): Promise<{ ok: boolean; path?: string; bytes?: number; format?: string; source?: 'local' | 'cdn'; error?: string }>
```

把一条朋友圈图片按**原图**写到用户选定路径。  顺序为长期归档 → 解码原图缓存 → 本机非缩略图 → CDN `/0` 原图；CDN 解密后再次校验图片魔数。缩略图和未解密密文一律不落盘。

- @param options - 媒体 md5/定位信息、可选 CDN 三件套与目标路径。
- @returns ok + 字节数/格式/来源，或错误说明。

### `exportSnsVideo`

```ts
async exportSnsVideo(options: { md5?: string; timelineId?: string; mediaId?: string; url?: string; key?: string; dest: string; jobId?: string }): Promise<{ ok: boolean; path?: string; bytes?: number; format?: string; source?: 'local' | 'cdn'; error?: string }>
```

把一条朋友圈视频（本机缓存优先，否则 CDN 取回+解密）写到用户选定路径。  为什么放在后端写：视频本体几十 MB，走渲染端 `<a download>` 既落不了盘 （实测点了没反应），把 base64 经 IPC 传回主进程也白白多一次几十 MB 的拷贝。 这里直接取字节写文件 —— 路径由主进程的保存对话框给出。

- @param options - 缓存键 / 远端地址与种子 / 目标路径。
- @returns ok + 字节数，或错误说明。

### `extractKbEntities`

```ts
async extractKbEntities(options: { kbId: number; fileIds?: number[]; limit?: number }): Promise<KbExtractResult>
```

让模型读一遍本库的文件，抽出实体（推断层）。  两条纪律： ① 只处理 `include_in_rag = 1` 的文件 —— 关掉那个开关的文件连一次抽取都不该被发出去 （条件在 SQL 里，见 `extract.ts` 的 `readDigestForExtract`）； ② 按文件、不按 chunk，且**整批替换**上一次结果（重跑不是追加）。

- @param options - `kbId`；`fileIds` 限定范围（默认整库）；`limit` 单次最多几个文件。
- @returns 逐文件结果 + 汇总（失败的逐个带原因，不因一个失败就整批失败）。

### `extractTasks`

```ts
async extractTasks(options?: { days?: number }): Promise<TaskMutationResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `fetchOriginalImagesBatch`

```ts
async fetchOriginalImagesBatch(options?: { limit?: number; concurrency?: number }): Promise<OriginalBatchResult>
```

批量取回原图（免登录直链）：全库那 16.6% 一次取完，**可续跑**（`<decoded>/.originals-index.json`）。  边界：已有解密类任务在跑时一条请求都不发（回 `blocked`）；逐条失败不中断整批。 **明确不碰**只有 `cdnbigimgurl`/`cdnmidimgurl` 的那 83.4% —— 那要微信登录态凭据（边界见 `query/image-original.ts`），只能在微信里点开后用 「升级为原图」收进来。实时进度通过 getDecryptStatus 读取（`op` = `image-original-batch`）。

- @param options - `limit`（0/不传 = 本次不限）、`concurrency`（默认 4，封顶 8）。
- @returns OriginalBatchResult：候选/尝试/成功/失败/字节/耗时/逐条失败原因。

### `generateAnnualNarrative`

```ts
async generateAnnualNarrative(options: { year: number; jobId?: string }): Promise<AnnualNarrativeResult>
```

生成 AI 年报叙述（W2-8.6）：**分段**取材 → 逐段 LLM → 逐段进度。

- @param options - 年份 + 可选的进度任务标识（jobId）。
- @returns AnnualNarrativeResult: 各段结果 + 拼接全文 + 是否被段数上限截断。

### `generateDailySummary`

```ts
async generateDailySummary(options: { date: string; provider?: string; model?: string; format?: string }): Promise<DailySummaryResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-ask-ops.ts` 中该方法）_

### `generateKeysFile`

```ts
generateKeysFile(options: { dbDir: string; keysFile: string; encKeyHex: string; keyFormat?: string }): GenerateKeysResult
```

Verify all DBs in db_dir and write all_keys.json.

- @param options - dbDir, keysFile, encKeyHex and optional keyFormat.
- @returns GenerateKeysResult: generation outcome.

### `generatePeriodSummary`

```ts
async generatePeriodSummary(options: { from: string; to: string; provider?: string; model?: string; format?: string }): Promise<PeriodSummaryResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-ask-ops.ts` 中该方法）_

### `getAnnual`

```ts
async getAnnual(): Promise<AnnualSnapshot>
```

Annual years.

- @returns AnnualSnapshot: available yearly overview data.

### `getAnnualReport`

```ts
async getAnnualReport(options: { year: number }): Promise<AnnualReport>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getAnnualReview`

```ts
async getAnnualReview(options: { year: number }): Promise<AnnualReview>
```

年度回顾（看板）：15 张卡片所需的完整年度聚合。 「人物类」指标只算我发出的（real_sender_id 归属），「规模类」算全部消息。

- @param options - year to compute the report for.
- @returns AnnualReview: 完整看板数据。

### `getArticleCover`

```ts
async getArticleCover(options: { contentUrl: string }): Promise<ImageDataUrlResult>
```

Resolve a 公众号 article cover (og:image) to a base64 data URL.  A4（2026-09-28）：先用朋友圈媒体索引确认本机有没有这张图 —— **索引命中才截流**， 没命中一律照旧出网（见 `article-cover.ts` 的 `LocalCoverProbe`）。

- @param options - mp.weixin.qq.com article URL.
- @returns ImageDataUrlResult: base64 data URL or error.

### `getArticleCovers`

```ts
async getArticleCovers(options: { urls: readonly string[] }): Promise<ArticleCoversResult>
```

批量解析公众号文章封面（A1，2026-09-28 性能修复）。  现场日志里 `getArticleCover` 是最频繁的慢调用（1221 次 / 均 1.9s），根因是前端逐张发 RPC。 这个批量壳把一屏的封面收成一个 RPC，后端按 `COVER_CONCURRENCY` 分批并发。 A4 之后本机已有封面的那些**连网络都不出**（同一个探测函数）。

- @param options - `urls` 为一屏待解析的文章链接（自动去重、忽略空串）。
- @returns 逐条结果（键 = 请求的 url），顺序与去重后的入参一致。

### `getAskHistory`

```ts
getAskHistory(options?: AskHistoryQuery): AskHistorySnapshot
```

读取问答历史（供「微信问答 → 历史记录」弹窗）。  与 `getExportHistory` 同样**不走**宿主的结果缓存：历史是「按当前事实」的数据， 刚问完就打开列表必须能看到那一条，缓存住的旧结果会表现成「问答没被保存」。

- @param options - 搜索 / 来源筛选 / 状态筛选 / 时间范围 / 排序 / 分页。
- @returns 一页条目 + 命中总数 + 各聚合计数。

### `getAssetInsights`

```ts
async getAssetInsights(): Promise<AssetInsightsSnapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getAvatar`

```ts
getAvatar(options: { username: string; nickname?: string }): AvatarResult
```

Resolve a user avatar (head_image.db data or contact URL).

- @param options - username to resolve the avatar for.
- @returns AvatarResult: avatar data URL or fallback info.

### `getAvatarsLocal`

```ts
getAvatarsLocal(options: { usernames: string[] }): Record<string, string>
```

批量读取头像(head_image.db 优先,未命中再用 contact 表 URL 兜底;一次 RPC)。

- @param options - usernames 列表。
- @returns username → data URL(本地)或 https URL(远端兜底)映射;未命中的不在其中。

### `getCalls`

```ts
async getCalls(options?: { topPeers?: number; recentLimit?: number }): Promise<CallsSnapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getChatAiReplyDefaultWebhook`

```ts
getChatAiReplyDefaultWebhook(options: { chatUsername: string chatName?: string }): ChatAiReplyDefaultWebhookState
```

读取当前账号、当前会话的默认 Webhook；只返回脱敏端点。

### `getChatAiReplyState`

```ts
getChatAiReplyState(options: { chatUsername: string; chatName?: string }): ChatAiReplyState
```

读取某个单聊的会话级 AI 回复状态。 默认关闭；状态只包含开关、执行阶段、游标和最近一次记录，不含凭据。

### `getChatAiReplyTrace`

```ts
getChatAiReplyTrace(options: { recordId: number }): ChatAiReplyTraceReadResult
```

读取一条 AI 回复记录的过程留痕（只读）。  返回本轮实际送进模型的上下文、知识库命中、system/user 提示词、模型输出与 各阶段时间戳，供消息列表详情「回复过程」展示。只有本机自建表，不含 Webhook 地址或模型凭据；旧记录没有留痕时 `ok:false`，界面据此显示「无留痕」。

### `getContact360`

```ts
async getContact360(options: { username: string }): Promise<Contact360Snapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getContacts`

```ts
async getContacts(options?: { limit?: number; offset?: number; category?: string; categories?: string[] }): Promise<ContactsSnapshot>
```

Contact book. category filter (friend/group/official/service/enterprise/member/system/deleted). The filter is applied **before** pagination so a category tab shows its own complete list and an accurate `total`.

- @param options - Optional page size + offset for incremental loading, plus a
- @returns ContactsSnapshot: contacts list (items + total) + per-category stats.

### `getDailyCounts`

```ts
async getDailyCounts(options: { username: string; year: number; month: number }): Promise<CalendarSnapshot>
```

Per-day message counts for one month (chat calendar heatmap).

- @param options - username, year and month to aggregate.
- @returns CalendarSnapshot: per-day message counts.

### `getDataRevision`

```ts
getDataRevision(): DataRevision
```

实时同步修订（纯内存读，1s 级轮询可用）。  聊天面板的轮询用 `revision` 判断「这一秒有没有新数据落地」，用 `messageChanged` 判断「值不值得真去查一次消息增量」—— 把每秒一次消息 SQL 降成每秒一次内存读。

- @returns DataRevision: revision / updatedAt / shards / messageChanged。

### `getDbHealth`

```ts
getDbHealth(): DbHealthSnapshot
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `getDbStatus`

```ts
getDbStatus(): DbStatusSnapshot
```

Decrypted DB status summary.

- @returns DbStatusSnapshot: per-database status summary.

### `getDecryptStatus`

```ts
getDecryptStatus(): DecryptStatus
```

Live decryption progress snapshot (polled by the settings panel).

- @returns DecryptStatus: op/done/total/failed/skipped + current item.

### `getEmoticonDataUrl`

```ts
async getEmoticonDataUrl(options: { md5: string; emojiUrl?: string }): Promise<ImageDataUrlResult>
```

Resolve a custom emoticon (sticker) md5 to an offline base64 data URL. 先读 decoded 缓存 → 扫 msg/attach 与微信的表情缓存目录里解密； 本地解不开时（微信 4.x 的表情缓存是加密文件，项目里没有对应解码器） 用消息 XML 带来的 `cdnurl` 下载一次并落进 decoded 缓存。

- @param options - emoticon md5 (+ optional CDN url from the message).
- @returns ImageDataUrlResult: base64 data URL or error.

### `getEmoticonDataUrls`

```ts
async getEmoticonDataUrls(options: { items: Array<{ md5: string; emojiUrl?: string }>; localOnly?: boolean }): Promise<EmoticonDataUrlsResult>
```

批量取表情（E1，2026-09-28 性能修复）。  现场日志里 `getEmoticonDataUrl` 均 27.2s、峰值 71.9s。这个批量壳把一屏的表情收成 一个 RPC；后端先做一趟纯本地解码，再对剩下的按 {@link EMOTICON_FETCH_CONCURRENCY} 并发出网 —— 于是「N 条表情 = N 次网络往返」变成「1 次 RPC + ceil(N/8) 批」。

- @param options - `items` 为一屏待取的表情（自动去重、忽略空 md5）。
- @returns 逐条结果（键 = md5），顺序与去重后的入参一致。

### `getEmoticons`

```ts
getEmoticons(options?: { limit?: number; offset?: number; includeOthers?: boolean }): Promise<EmoticonsSnapshot>
```

Custom emoticons.

- @param options - Optional limit/offset for incremental loading.
- @returns EmoticonsSnapshot: emoticon items.

### `getExportHistory`

```ts
getExportHistory(options?: ExportHistoryQuery): ExportHistorySnapshot
```

读取导出历史（供「导出记录」弹窗）。

- @param options - 搜索 / 种类筛选 / 状态筛选 / 时间范围 / 排序 / 分页。
- @returns 一页条目 + 命中总数 + 各聚合计数。

### `getExportProgress`

```ts
getExportProgress(options: { jobId: string }): { found: boolean phase: string done: number total: number finished: boolean status: 'running' | 'ok' | 'error' | 'canceled' cancelRequested: boolean error?: string }
```

Poll one export/backup job's latest progress (M3).  为什么除了事件推送还要有这个轮询入口：进度事件要经过「宿主事件 → 渲染层」的中继， 而中继只对白名单事件名生效（见 `ui-app/ui-entry.tsx`）。轮询不依赖中继，是 「进度确实推得出去」的那条兜底路径。

- @param options - jobId the renderer passed to the export call.
- @returns 最近一次进度；`found:false` 表示 jobId 未知（如进程重启过）。

### `getFavoriteMediaDataUrl`

```ts
getFavoriteMediaDataUrl(options: { md5?: string thumbMd5?: string fullMd5?: string kind?: 'image' | 'video' | 'audio' | 'file' | 'unknown' ext?: string fileName?: string size?: number }): ImageDataUrlResult
```

收藏资源本地缓存解析。  微信收藏的图片/视频/文件/语音文件位于 `business/favorite`，文件名是不透明 哈希，XML 只提供明文内容 MD5。此入口与 SNS 图片接口分开，避免继续拿 朋友圈缓存去碰运气。

- @param options - XML 中的 md5/thumbMd5/fullMd5 + 类型提示。
- @returns data URL 或本地未命中说明。

### `getFavorites`

```ts
async getFavorites(options?: { limit?: number; offset?: number; q?: string }): Promise<FavoritesSnapshot>
```

Favorites list.

- @param options - Optional limit for the number of rows returned.
- @returns FavoritesSnapshot: favorite items (items + total).

### `getFileImageDataUrl`

```ts
async getFileImageDataUrl(options: { md5: string; thumbFirst?: boolean }): Promise<ImageDataUrlResult>
```

Resolve a file-library image to decoded-cache path / data URL.  2026-10-21：按需解密（`msg/attach` 索引 → `.dat` → decoded 缓存）， 桌面端返回 `file`（相对路径）供 `wechat-media://` 流式显示； `thumbFirst`：网格取 `_t` 缩略档，灯箱取原图档。

- @param options - file image key (attachment filename md5 prefix) + optional thumbFirst.
- @returns ImageDataUrlResult: `file`（优先）/ `url` / error.

### `getFileImageDataUrls`

```ts
async getFileImageDataUrls(options: { keys: string[]; thumbFirst?: boolean }): Promise<FileImageDataUrlsResult>
```

批量取文件库图片（2026-10-21：把「一屏 N 格 = N 次 RPC」收成 1 次；借鉴 Alpha 的批量 token）。  后端去重、单次上限 48、块内并行且总解码并发 ≤4；返回逐条 `{key, file?, error?}`， 桌面端按 `file` 拼 `wechat-media://` 流式显示。

- @param options - `keys` 屏上可见格 key；`thumbFirst` 网格传 true（`_t` 档优先）。
- @returns FileImageDataUrlsResult（`key` 回信，顺序 = 去重后的入参顺序）。

### `getFiles`

```ts
getFiles(options?: { limit?: number; offset?: number; category?: string; q?: string }): FilesSnapshot
```

Resource files.

- @param options - Optional limit/offset and category filter for incremental loading.
- @returns FilesSnapshot: resource file items.

### `getGraph`

```ts
async getGraph(): Promise<GraphSnapshot>
```

Relationship graph.

- @returns GraphSnapshot: chat relationship graph data.

### `getGroupInfo`

```ts
async getGroupInfo(options: { username: string }): Promise<GroupInfoSnapshot>
```

Group chat info (群聊信息): name/remark, announcement, own alias, member grid and local settings mirror.

- @param options - chatroom username.
- @returns GroupInfoSnapshot: the group (null when unknown).

### `getGroupInsights`

```ts
async getGroupInsights(options: { username: string }): Promise<GroupInsightsSnapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getHandoffReminds`

```ts
getHandoffReminds(): HandoffRemindsSnapshot
```

保留理由：读 `general.db` 的 `handoff_remind_v0`（微信自带待办提醒）。本机实测**这张表不存在** （22 个库里没有任何 `handoff%` 表）⇒ 界面若直接接上去只会永远显示空列表，因此只保留接口； 「待办日程」面板用的是导入路径 `syncHandoffTasks`（把源数据落进插件自己的任务库）。

### `getImageDataUrl`

```ts
async getImageDataUrl(options: { username: string; localId: number; fileOnly?: boolean }): Promise<ImageDataUrlResult>
```

Decode one message image to a base64 data URL.

- @param options - username and localId of the message image.
- @returns ImageDataUrlResult: base64 data URL or error.

### `getImageDataUrlsBatch`

```ts
async getImageDataUrlsBatch(options: { items: Array<{ username: string; localId: number }>; fileOnly?: boolean }): Promise<{ items: ImageBatchItem[] }>
```

Decode a whole batch of message images to base64 data URLs (N16)。  理由与实测数字（20 万行 17.27ms/次、30 张 ≈518ms、以及「预热之后每张仍走一次单张入口」 那条诚实边界）**写在 `query/media-image.ts` 的 `resolveImageFilePathsByMd5`** 上 —— 这一层只是协议壳，不重复一份（重复的那份一定会漂）。

- @param options - `items`: 一批 (username, localId)；超过 {@link IMAGE_BATCH_MAX} 的截断。
- @returns 与传入顺序一一对应的条目（`url` 或 `error`，语义同单张入口）。

### `getImageOriginal`

```ts
async getImageOriginal(options: { username?: string; localId?: number }): Promise<{ ok: boolean; format?: string; bytes?: number; note?: string; error?: string }>
```

取一条图片消息的**原图**，但只走消息里自带的免登录预签名直链（`<img tpurl=…/tphdurl=…>`）。  为什么只做这一类：本机 39,923 张图片消息里 93% 磁盘上只有缩略图，而指向原图的指针有两种， `cdnbigimgurl` 那一种需要**微信登录态凭据**去发私有媒体请求 —— 那已经不是「读本机已有的密钥」， 而是「以你的身份向服务器发请求」，与本应用「不登录、不连微信服务器同步」的边界冲突 （口径写在 `query/image-original.ts` 的模块注释）。所以拿不到直链时要把话说清： 让用户回微信里打开那张图点「查看原图」，本机存下来之后这里自然就是原图。  取回的原图写进 `<decoded>/<md5>.<ext>`，也就是 `getImageDataUrl` 第 1a 步优先读的缓存槽， 于是**下一次渲染直接是原图**、之后离线可用（网络只花一次）。字节不经 RPC 回传。 `note` 是成功时要一并告诉用户的话（例如「这次是重解本机那一份，没联网」）。

- @param options - `username` 会话 username；`localId` 消息 local_id。
- @returns `{ok:true, format, bytes?, note?}`；失败时 `{ok:false, error}`，error 可直接显示。

### `getKbFileChunks`

```ts
getKbFileChunks(kbId: number, fileId: number, options?: { limit?: number; offset?: number }): KbFileChunkPage
```

读某个文件解析出来的正文（分页）。界面上「就地展开看内容」走这一条。  与 `getKbFiles` 同样：`kbId` 必填、没有「所有库」模式，而且这一条**还多一道** `fileId` 必须属于该库的确认 —— 它返回的是内容而不是计数，跨库串起来的后果重得多。 返回的是解析文本，不是原文件排版（表格 / 图片 / 页眉页脚在解析阶段已丢）， 界面上必须这样标注，别让人以为在看原稿。

- @param kbId - 目标库（必填）。
- @param fileId - 目标文件。
- @param options - 分页（limit 上限 200 块）。
- @returns KbFileChunkPage。

### `getKbFiles`

```ts
getKbFiles(kbId: number, options?: { limit?: number; offset?: number }): KbFileListSnapshot
```

一个知识库里的文件列表（新上传的在前）。  与 `getNotes` 同口径，`kbId` 必填：文件、分块、检索全部按库划作用域， **没有**「所有库的文件」这种视图 —— 那正是多库之后最容易出现的串数据。 好让面板说「读不到」而不是「还没有文件」。

- @param kbId - the knowledge base to read; required, there is no "all kbs" mode.
- @param options - Pagination (limit/offset).
- @returns KbFileListSnapshot. 库读不到时给 `readError` 而不是空列表，

### `getKbModelConfig`

```ts
getKbModelConfig(options: { kbId: number }): KbModelConfigView
```

某个知识库的**模型设置**（三个角色的引用 + 各自实际生效的名字）。  回包里同时给「引用串」和「解析结果」：下拉框要回填前者（用户改过什么）， 而界面要说的是后者（现在到底在用哪个模型）。只给一个就会出现 「显示的是全局值、实际用的是覆盖值」这类看起来无害的错位。 + 实体抽取的进度（同一个回包：弹层开一次要读三样，分开读会让首帧分三次跳）。

- @param options - `kbId`。
- @returns 设置 + 三角色的解析结果 + 全局值（下拉里「继承全局：xxx」那半句要用）

### `getKbVectorIndex`

```ts
getKbVectorIndex(options: { kbId: number }): KbVectorIndexView
```

某个知识库的**向量索引状态**（面板的「语义索引」按钮与状态 chip 读这个）。  为什么要单独一个读接口：向量索引此前只有一个隐式入口 —— 提问时顺手补齐 （`askWechat` 里那段），于是界面上既**触发不了**它也**看不见**它： 用户只知道「有时能语义搜到、有时搜不到」，而差别其实只是这个库建没建过。

- @param options - `kbId`。
- @returns 当前生效的模型名、是否配了通道、按库状态、以及本进程内的在飞构建进度。

### `getKbs`

```ts
getKbs(): KbListSnapshot
```

Knowledge base list — the scope selector's data source.  两个库文件在这里**合流**：笔记数来自笔记库（`listKbs`），文件数来自文件库 （`countKbFilesByKb`，一次 GROUP BY）。合并只能写在这一层 —— `notes.ts` 看不到文件库。  少了这次合并，界面上的 `fileCount` 会恒为 0，于是删库弹层对一个「0 条笔记 / 5 个文件」 的库说「这个库是空的」（真机探针实测）。文件库读失败时 `countKbFilesByKb` 返回空表 ⇒ 退化成 0，与本次改动前的行为一致，不是新增风险。 unreadable note store yields an empty list **plus** `readError`; callers must not read that as "there is no kb at all" and create one over the top.

- @returns KbListSnapshot: every kb with its note count **and** file count. An

### `getKnowledgeGraph`

```ts
getKnowledgeGraph(kbId: number): KnowledgeSnapshotRead
```

Knowledge graph: note nodes, `[[…]]` edges, unresolved stubs, **plus the document entity layer** (registered files and their normalized sections).  与 `getGraph` 分开而不是合并：社交图谱的节点口径（联系人/群/我）和知识图谱 （笔记/未解析目标）是两套语义，合并会让两个面板都变脆。 两份快照**不在前端拼**：知识图谱的节点必须只来自知识库，人/群是通讯录数据， 因此曾经的「融合视图」已删除（见前端 panels/graph-model.ts 的文件头约束）。  **一库一图**：`kbId` 必填且没有默认值可给 —— 改前这张图是全库合并的， 多库之后会把两个库里同名的笔记并成一个节点，`[[链接]]` 也会指错库。  文档实体在这里合流，而不是在 `notes.ts` 里：笔记库与文件库是**两个 db 文件**， `notes.ts` 那一层物理上看不见文件（它自己的注释就写着 `fileCount` 恒为 0）。 与 `getKbs` 的 fileCount 合流是同一个理由、同一个位置。 文件库读不到时图谱照常返回笔记部分，但把原因并进 `readError` —— 「这个库没登记过文件」与「文件库打不开」必须是两句话（N1）。

- @param kbId - the knowledge base to build from.
- @returns KnowledgeSnapshot（含运行期可能带上的 `readError`，见 `KnowledgeSnapshotRead`）。

### `getLedger`

```ts
async getLedger(options?: { month?: string }): Promise<LedgerSnapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getLocalToolConfig`

```ts
getLocalToolConfig(): LocalToolConfig
```

AI 回复工具的配置快照（天气数据源 / 使用方式 / 搜索服务 + 密钥是否已保存）。  卡片上写着「待配置」的工具，靠这里判定的四个配置项解锁。**密钥永不回读**： 只回 `apiKeySaved`，与任务中心的凭据同一口径。

- @returns 配置快照 + 可选项（下拉不硬编码在前端）。

### `getLocalTools`

```ts
getLocalTools(): LocalToolsSnapshot
```

本机全部可用工具的清单（问答检索 / AI 回复 / 出网触发 / 本机能力 + 自定义）。  清单从各注册表**现算**：新增/停用/删除工具后界面自动反映，不需要改前端， 也不会与「文档里写了、界面没有」漂移。结果不含凭据，也不触发任何数据读取。

- @returns 四组工具 + 自定义工具 + 分组元信息。

### `getMapGeoJson`

```ts
async getMapGeoJson(options: { urls?: string[] }): Promise<MapGeoJsonResult>
```

公共地图 GeoJSON 的后端代理。 渲染层只给候选地址，真正出网由后端按 `query/map-geo.ts` 的固定白名单执行。

- @param options - `urls`: 候选 GeoJSON 地址。
- @returns 第一份可用的 GeoJSON，或失败原因。

### `getMediaAssets`

```ts
async getMediaAssets(): Promise<MediaAssetsSnapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getMessageFile`

```ts
getMessageFile(options: { fileName: string; size?: number; createTime?: number; fileMd5?: string }): ImageDataUrlResult
```

Resolve a received message file (msg/file) to a base64 data URL.

- @param options - original file name plus size/createTime/fileMd5 attribution hints.
- @returns ImageDataUrlResult: data URL or error.

### `getMessageListWebhookInfo`

```ts
getMessageListWebhookInfo(): MessageListWebhookInfo
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-message-list.ts` 中该方法）_

### `getMessages`

```ts
async getMessages(options: { talker: string limit?: number cursor?: number cursorLocalId?: number beforeLocalId?: number }): Promise<MessagesSnapshot>
```

Messages of one talker.

- @param options - Talker username, optional limit and pagination cursor.
- @returns MessagesSnapshot: message items for the talker.

### `getMoments`

```ts
async getMoments(options?: { offset?: number; limit?: number; author?: string }): Promise<MomentsSnapshot>
```

Moments page.

- @param options - Pagination (offset/limit) and optional author filter.
- @returns MomentsSnapshot: moments items (items + total).

### `getMomentsAuthors`

```ts
async getMomentsAuthors(): Promise<Array<{ username: string; name: string; enterpriseName?: string; count: number }>>
```

Full-history author activity counts (ranked desc).

- @returns Array of { name, enterpriseName?, count } for every moments author.

### `getMomentsInsights`

```ts
async getMomentsInsights(options?: { author?: string }): Promise<MomentsInsightsSnapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getMomentsMonthly`

```ts
async getMomentsMonthly(options?: { author?: string; authorName?: string }): Promise<MomentsMonthlySnapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getNewMessages`

```ts
async getNewMessages(options: { talker: string after: number afterLocalId?: number limit?: number }): Promise<MessagesSnapshot>
```

Incremental messages newer than a `(sort_seq, local_id)` watermark (real-time polling). and page limit. `afterLocalId` is optional for backward compatibility. `cursor` / `cursorLocalId` pair.

- @param options - talker, sort_seq watermark, optional local_id watermark
- @returns MessagesSnapshot with newer messages, `hasMore`, and the next

### `getNotes`

```ts
getNotes(kbId: number, options?: { query?: string; limit?: number }): NotesSnapshot
```

Knowledge notes list of **one** knowledge base.  命中集与 `total` 都只统计本库：改前 `total` 是全表 `COUNT(*)`，多库之后 会显示成「12 / 37」这种跨库数字。

- @param kbId - the knowledge base to read; required, there is no "all kbs" mode.
- @param options - Optional case-insensitive search query and row cap.
- @returns NotesSnapshot: notes (newest first) plus the same-kb unpaged total.

### `getOfficialAssets`

```ts
async getOfficialAssets(): Promise<OfficialAssetsSnapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getOperationLog`

```ts
getOperationLog(options?: OperationLogQuery): OperationLogSnapshot
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `getOriginalHarvestStatus`

```ts
async getOriginalHarvestStatus(): Promise<HarvestStatus>
```

读原图自动收割的状态（纯内存，毫秒级）。  **单独一个 Remote 而不是 `originalHarvest('status')`**：后者会被归成重任务， 而收割本身占着唯一的重任务槽 —— 收割期间读进度会被「重任务队列已满」拒掉， 界面只能干等（2026-10-17 实测：1,459 个文件要 69 秒）。

- @returns 是否在监控、累计收割/失败张数、手动收割的实时进度。

### `getOverview`

```ts
async getOverview(): Promise<OverviewSnapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getOverviewInsights`

```ts
async getOverviewInsights(): Promise<OverviewInsights>
```

One-screen data overview.

- @returns OverviewSnapshot: aggregate counts for the overview screen.

### `getPaymentStatus`

```ts
async getPaymentStatus(options: { serverId: string }): Promise<PaymentStatus>
```

Authoritative transfer/redpacket status by message server_id.

- @param options - the message server_id (string, may exceed 2^53).
- @returns PaymentStatus: found flag plus authoritative fields.

### `getPortraitVolumes`

```ts
async getPortraitVolumes(options: { usernames: string[] }): Promise<PortraitVolume[]>
```

批量读取联系人的聊天、图片和朋友圈条数，供好友目录按信息量排序。

- @param options - `usernames` 为目录里的好友 id。
- @returns 每人三项计数；没有记录的人返回 0。

### `getPrivacyAuditRows`

```ts
getPrivacyAuditRows(): PrivacyAuditRow[]
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `getPrivacyScan`

```ts
async getPrivacyScan(): Promise<PrivacySnapshot>
```

Privacy scan.

- @returns PrivacySnapshot: privacy scan result.

### `getPrivacyState`

```ts
getPrivacyState(): PrivacyStateSnapshot
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `getRecords`

```ts
async getRecords(options: { kind: string; limit?: number; offset?: number; q?: string; from?: number; to?: number; direction?: 'asc' | 'desc'; sort?: 'time' | 'amount' }): Promise<RecordsSnapshot>
```

Records (revokes/transfers/redpackets/finder/miniprograms/friendverifications).

- @param options - Record kind to query plus pagination/filter options.
- @returns RecordsSnapshot: record items (items + total).

### `getRegionMap`

```ts
async getRegionMap(): Promise<RegionMapSnapshot>
```

Friend-region map (世界板块地图): world → country → province → city → friends.

- @returns RegionMapSnapshot.

### `getRemoteImages`

```ts
async getRemoteImages(options: { urls?: string[] }): Promise<{ items: Array<{ url: string; dataUrl?: string; fromCache?: boolean; error?: string }> }>
```

远程图片代理（M23）：一批 https 图片地址 → 后端取回并缓存 → data URL。  存在的原因：卡片缩略图 / 朋友圈远程图 / 视频号封面此前由**渲染层直接向消息里的地址发请求**， 那条路径不进操作记录、没有缓存、也不受主机白名单约束。 收到后端之后这三件事才成立，而 CSP `img-src` 的 `https:` 通配也才可能拿掉。 只代取腾讯系主机（判据见 `query/cdn-hosts.ts`）；站外图床会被拒。

- @param options - `urls`: 图片地址列表（去重后最多取 40 张，超出的条目回错误）。
- @returns `{items}`：每条 `{url, dataUrl?, fromCache?, error?}`，`url` 原样带回当键。

### `getRetrievalStatus`

```ts
getRetrievalStatus(): RetrievalStatus
```

RAG 检索层状态：配置 + 向量库 + 反馈统计 + 当前调参权重 + 意图分类自评。

- @returns 供「数据健康」面板与诊断脚本展示（原「检索设置」面板已于 2026-09-17 下线）。

### `getRevoked`

```ts
async getRevoked(options?: { limit?: number; offset?: number; q?: string }): Promise<RevokedSnapshot>
```

Revoked messages.

- @param options - Optional limit for the number of rows returned.
- @returns RevokedSnapshot: revoked message items.

### `getSearchIndexStatus`

```ts
getSearchIndexStatus(): SearchIndexStatus
```

Search index status.

- @returns SearchIndexStatus: whether the FTS5 index exists and its row count.

### `getSelfProfile`

```ts
async getSelfProfile(): Promise<SelfProfile>
```

当前账号的展示信息（备注 > 昵称 > 微信号），供侧栏品牌位显示用户网名。 只读 contact.db 自己那一行；未解密/取不到时 name 为空串（调用方回退品牌名）。

- @returns SelfProfile.

### `getSelfUsername`

```ts
getSelfUsername(): { username: string }
```

Return the current account's own WeChat username (user_name).

- @returns { username } - used by the panel to filter "我" authored comments.

### `getSessions`

```ts
async getSessions(options?: { keyword?: string limit?: number offset?: number jobId?: string }): Promise<SessionsSnapshot>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getSnsImageDataUrl`

```ts
async getSnsImageDataUrl(options: { md5: string timelineId?: string mediaId?: string url?: string token?: string seed?: string originalWidth?: number originalHeight?: number originalBytes?: number uhdUrl?: string uhdToken?: string uhdSeed?: string offline?: boolean }): Promise<ImageDataUrlResult>
```

Resolve one SNS (朋友圈) media to a base64 data URL —— **本地优先、CDN 兜底**。  顺序：`<数据根>/moments-media` 长期归档 → `decoded_images/sns-media` → 微信原始目录原图 → 仅在线且都没有时向 CDN 要 `/0` → 最后才是缩略图。 长期归档跨重启/换密钥保留；本地命中时不再出网（用户 2026-10-19 口径）。  顺序与理由见 `remotes/media.ts` 的 `snsImageWithCdnFirst`。  `offline` 由界面按 `navigator.onLine` 判定，缺省按有网处理（仅影响「本地都没有时能否出网」）。

- @param options - `md5` 来自朋友圈 XML；`url`/`token`/`seed` 是 CDN 三件套；
- @returns ImageDataUrlResult: base64 data URL（`thumb: true` = 只能给缩略图）或 error。

### `getSnsVideoCoverDataUrl`

```ts
async getSnsVideoCoverDataUrl(options: { md5?: string; timelineId?: string; mediaId?: string; thumb?: string; key?: string; offline?: boolean }): Promise<ImageDataUrlResult>
```

一条朋友圈视频封面 → data URL（W2-5.6 的单条入口保留；列表请走 `getSnsVideoCoversBatch`）。

- @param options - md5 / timelineId / mediaId / thumb / key / offline。
- @returns ImageDataUrlResult。

### `getSnsVideoCoversBatch`

```ts
async getSnsVideoCoversBatch(options: SnsVideoCoverBatchOptions): Promise<SnsVideoCoverBatchResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-media-ops.ts` 中该方法）_

### `getSnsVideoDataUrl`

```ts
async getSnsVideoDataUrl(options: { md5?: string; timelineId?: string; mediaId?: string; url?: string; key?: string }): Promise<ImageDataUrlResult>
```

Resolve one SNS (朋友圈) video body so it can be played inline.  两级来源：**先本机缓存**（明文，离线、最快），没有缓存再按朋友圈 XML 里的 `<url>` 从微信 CDN 按需取回。取回要过隐私闸门（与 AI 调用同一套：脱敏与审计， 见 `gateway-privacy.ts` —— 2026-09-30 起它只做这两件事，不再有拦截）， CDN 返回的是客户端加密流，按 `<enc key>` 解密后再**校验容器头与 md5**， 免得把一个放不出来的二进制塞给 <video>。

- @param options - media md5 from the moments XML（+ 本地缓存键、`<url>` 与 `<enc key>`）。
- @returns ImageDataUrlResult: base64 data URL or an error explaining which source failed.

### `getStorageStats`

```ts
async getStorageStats(): Promise<StorageSnapshot>
```

Storage stats.

- @returns StorageSnapshot: per-category storage usage stats.

### `getVideoInfo`

```ts
getVideoInfo(options: { username?: string; localId?: number; md5?: string }): VideoInfoResult
```

Look up one video message: cover thumbnail + the on-disk video path. 封面与实体都在真实微信目录 `msg/video` 下，所以要带上数据根目录。

- @param options - username + localId，或撤回记录里已有的 md5。
- @returns VideoInfoResult: video cover/thumbnail info.

### `getVoiceDataUrl`

```ts
async getVoiceDataUrl(options: { username?: string; localId?: number; svrId?: string }): Promise<VoiceDataUrlResult>
```

Resolve one voice message to an inline-playable wav data URL. 语音实体是 silk，需要解码成 wav 才能播；产物落在转写链路同一份缓存里。 收藏语音没有聊天会话/locale_id，可直接用 XML 里的 `svrId` 定位。

- @param options - svrId，或 username + localId（二选一）。
- @returns VoiceDataUrlResult: base64 wav data URL (+ duration) or error.

### `getVoiceInfo`

```ts
getVoiceInfo(options: { username: string; localId: number; svrId?: string }): VoiceInfoResult
```

Look up one voice message (silk decode degrades in Node).

- @param options - username, localId, and the selected message's svrId when available.
- @returns VoiceInfoResult: voice metadata / decoded file info.

### `getVoiceTranscript`

```ts
getVoiceTranscript(options: { username: string; localId: number; svrId?: string }): VoiceTranscriptResult
```

Cached transcript for one voice message (if already transcribed).

- @param options - message username + local_id + the selected server_id.
- @returns VoiceTranscriptResult: text or an error.

### `getWechatConfig`

```ts
getWechatConfig(): ConfigSnapshot
```

WeChat config summary.

- @returns ConfigSnapshot: current WeChat config summary.

### `getWechatConfigFull`

```ts
getWechatConfigFull(): WechatConfigFull
```

Read the full WeChat config (incl. keys + resolved paths).

- @returns WechatConfigFull: complete config with resolved paths.

### `getWechatKeysInfo`

```ts
getWechatKeysInfo(): KeysInfoResult
```

Read all_keys.json info.

- @returns KeysInfoResult: key format/count/loaded state.

### `getWhisperStatus`

```ts
getWhisperStatus(): WhisperStatus
```

Whisper transcription configuration status: engine detection, CUDA presence, models dir + installed ggml binaries, active download progress (inference itself stays bridge-side).

- @returns WhisperStatus: engine/hasCuda/models inventory.

### `getWordCloud`

```ts
async getWordCloud(options?: WordCloudOptions): Promise<WordCloudResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `getWxcdnQuota`

```ts
async getWxcdnQuota(): Promise<{ quota?: WxcdnQuota; error?: string }>
```

读「第三方原图服务」的额度（`wxcdn.c3o.re`）。  这是本机数据上**唯一能覆盖那 81.6%** 的通路：用 `cdnbigimgurl` 的 fileid 换原图 （实测 6/6 成功，拿到 2,751 KB 的真原图）。按流量计费，Free 套餐 50 MB/天。 开关是 `wxcdn_enabled`（默认 **false**）—— 该服务不是腾讯官方，且需要把本机的 `all_users/config/global_config` 发给它，所以必须由用户显式打开。

- @returns 套餐名、总量、已用、剩余、重置时间；失败时 `{ error }`。

### `ingestMessageListWebhook`

```ts
async ingestMessageListWebhook(payload: MessageListWebhookPayload): Promise<MessageListRecordResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-message-list.ts` 中该方法）_

### `insertMessageListRecord`

```ts
async insertMessageListRecord(options: MessageListRecordInput): Promise<MessageListRecordResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-message-list.ts` 中该方法）_

### `installWhisperEngine`

```ts
async installWhisperEngine(options?: { jobId?: string }): Promise<WhisperDownloadResult>
```

Download + install the whisper.cpp CLI engine into the models dir (`<modelsDir>/bin/whisper-cli.exe`), persisting the path as whisper_bin.

- @returns WhisperDownloadResult: ok + path, or an error.

### `listBackups`

```ts
listBackups(): BackupSnapshot
```

List local WeChat backups.

- @returns BackupSnapshot: backup entries (items + total).

### `listChatCollectTasks`

```ts
listChatCollectTasks(): ChatCollectTaskSnapshot
```

收集任务列表（最新在前；`readError` 与「确实没有任务」区分）。

### `listEditedMessages`

```ts
async listEditedMessages(options?: { sessionId?: string }): Promise<EditedListSnapshot>
```

List edited messages (optionally for one session).

- @param options - optional sessionId filter.
- @returns EditedListSnapshot: edited message records (items + total).

### `listEnabledChatAiReplyStates`

```ts
listEnabledChatAiReplyStates(): ChatAiReplyEnabledChatsResult
```

批量读取当前账号已开启 AI 回复的单聊。 只返回列表筛选所需的轻量摘要，不含游标、Webhook 或模型凭据。

### `listLlmModels`

```ts
async listLlmModels(options: { provider: string }): Promise<{ models: Array<{ id: string; name: string }> }>
```

List the provider's configured models (from the "设置 → 模型" settings section), falling back to the provider catalog.

### `listLlmProviders`

```ts
listLlmProviders(): { providers: Array<{ id: string; name: string }> }
```

List the daily-summary model provider(s): the default model's provider (the one the user actually configured), clean and unambiguous.

### `listMessageListRecords`

```ts
listMessageListRecords(options?: MessageListQuery): MessageListSnapshot
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-message-list.ts` 中该方法）_

### `listMessageListRules`

```ts
listMessageListRules(): MessageListRuleSnapshot
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-message-list.ts` 中该方法）_

### `listRetrievalFeedback`

```ts
listRetrievalFeedback(options?: { limit?: number }): { items: FeedbackRecord[] stats: { total: number; up: number; down: number } }
```

列出最近的问答反馈 + 汇总统计。

- @param options - limit。

### `listRpaVendors`

```ts
listRpaVendors(): RpaVendorCatalog
```

厂商目录（前端触发方式选择器 + 动态表单的唯一数据源，2026-10-21）。  返回**可序列化描述符**（字段/鉴权/映射/请求模板/风险；不含任何钩子或凭据）。 前端不打包厂商清单：新增厂商只改后端注册表，`listRpaVendors` 自动带出。

- @returns RpaVendorCatalog：`items`（顺序即 UI 顺序）+ `registryVersion`。

### `listScheduledJobs`

```ts
listScheduledJobs(): ScheduledJobSnapshot
```

列出本机保存的定时任务（含已暂停的），按「启用优先 + 时间升序」排。  表在 `wechat_task_center.db` 的 `scheduled_jobs`，与「任务信息」同库不同表。 读失败不抛：返回 `items: []` 并带上 `readError`，让面板能显示原因而不是空白页。

- @returns `items` 全量列表；库打不开时附带 `readError`。

### `listSummaryRecords`

```ts
listSummaryRecords(options?: { taskId?: number }): SummaryRecordSnapshot
```

List generated summary records.

- @param options - optional taskId filter.
- @returns SummaryRecordSnapshot: summary records (items + total).

### `listSummaryTasks`

```ts
listSummaryTasks(): SummaryTaskSnapshot
```

List daily-summary tasks.

- @returns SummaryTaskSnapshot: summary tasks (items + total).

### `listTaskInfos`

```ts
listTaskInfos(): TaskInfoSnapshot
```

任务列表（最新在前）。  任务只有配置，触发记录才由后续新消息产生（见 `query/task-center.ts` 文件头）。 （与「确实还没有任务」区分，见 N1 口径）。

- @returns TaskInfoSnapshot：任务列表 + 总数；读不到库时 `readError` 非空

### `listTaskTriggers`

```ts
listTaskTriggers(options?: TaskTriggerQuery): TaskTriggerSnapshot
```

触发记录列表（triggered_at 倒序，最新在前）。

- @param options.taskId - 只看某个任务（缺省 = 全部任务）。
- @param options.search - 在正文、任务名、会话/对象、关键词与投递错误里包含搜索；`%` / `_` 按普通字符处理。
- @param options.limit - 最多返回多少条（夹 1..200，默认 100）。
- @param options.cursor - 上一页返回的 `nextCursor`；缺省为第一页。
- @returns TaskTriggerSnapshot：记录列表 + 真实总数 + 下一页游标；读不到库时 `readError` 非空。

### `listTasks`

```ts
listTasks(): TasksSnapshot
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `openConfig`

```ts
async openConfig(signal: AbortSignal = new AbortController().signal): Promise<{ ok: boolean; path: string; error?: string }>
```

保留理由：与「数据配置」面板现有那条路径等价 —— 界面用 `getWechatPathConfig()` 拿到路径后 再 `openPath()` 打开（Settings.tsx）。这里保留一份「直接打开 config.json」的接口给宿主调用。

### `openPath`

```ts
async openPath(options: { path: string }, signal: AbortSignal = new AbortController().signal): Promise<{ ok: boolean; path: string; error?: string }>
```

Open an owned path (config/output dir/file) with the system default.  P2-6：这条路在 vendored 依赖里最终走到 `powershell.exe … Invoke-Item`， 而对 `.exe` 那就是**直接执行** —— 渲染层被控时就成了 RCE 原语。 现在只允许打开数据根之内、或应用确实往里写过产出的目录（导出对话框选过的位置）， 且可执行/脚本扩展名一律拒。被拒不等于静默失败：理由要回给界面， 否则用户看到的又是「点了没反应」（P1-1 那一族的反面）。

- @param options - 要打开的路径。
- @param signal - 调用取消信号。
- @returns 打开结果与被拒理由。

### `optimizeAskQuestion`

```ts
async optimizeAskQuestion(options: { question: string username?: string from?: string to?: string history?: Array<{ role: 'user' | 'assistant'; content: string }> }): Promise<AskOptimizeResult>
```

提问优化：把用户问题改写为更利于本机检索的形式，并给出改进建议。 供「微信问答」面板的「优化提问」按钮调用；出站前同样过隐私闸门。

- @param options - question（必填）+ 可选 scope/history 作上下文。
- @returns AskOptimizeResult: optimized + suggestions。

### `originalHarvest`

```ts
async originalHarvest(options: { action: 'start' | 'stop' | 'now' }): Promise<HarvestResult | HarvestStatus>
```

原图自动收割：监控微信 `msg/attach`，微信一落盘 `_h.dat` 就解进解码缓存。  这是**拿到高清原图唯一不越界的通路**。2026-10-17 实测确认了三条死路： ① 消息 XML 的 `tphdurl`/`tpurl` 本机 20,431 条全部指向企业微信 `wwfile` 端点，匿名 GET 一律 403； ② 进程内存里确实有 `tpauthkey`（806 处），但拼进 URL 的 5 种变体**全部 403** —— 它是给 mmtls 私有协议用的，不是 HTTP 凭据； ③ 进程内存里有 225 个完整 JPEG，但与数据库 48,882 个图片 md5 **交集为 0** —— 那是界面渲染缓存，不是聊天原图。  结论：聊天图片走 mmtls 私有 RPC，不是 HTTP 直链。但微信**自己**会下载原图 （用户点「查看原图」时落盘 `<md5>_h.dat`，实测本机 1,459 个且仍在新增）。 本接口就盯住这个落盘动作：**微信负责下载，我们负责收割**，不联网、不碰凭据、不注入进程。

- @param options - `action`：`start` 启动监控 / `stop` 停止监控 / `now` 手动收割一次。
- @returns `start`/`now` 回 `HarvestResult`，`stop` 回 `HarvestStatus`。

### `planOriginalFetch`

```ts
async planOriginalFetch(): Promise<OriginalFetchPlan>
```

盘点「每条图片消息的原图能不能拿到」——**纯本机扫描，不联网**。  三类答案分开报：本机已有 `_h`（离线就有）/ 有免登录直链可联网补 / 只有 `cdnbig*` （需微信登录态，本应用不取）。没有这个数，界面上只能给一句「取不到」。 与批量执行共用同一次扫描（`scanImageOriginalPlan`），所以两份数字对得上。

- @returns OriginalFetchPlan：条数、可补条数、需登录条数、XML 声明的预计字节数。

### `previewBackup`

```ts
previewBackup(options: { name: string }): BackupPreviewSnapshot
```

Preview a backup's contents (bounded file list) before restore.

- @param options - backup name.
- @returns BackupPreviewSnapshot: items + total.

### `probeMessageListWebhook`

```ts
probeMessageListWebhook(options: { recordId?: number ruleId?: number }): Promise<MessageListWebhookProbe>
```

对某条记录或规则里已保存的下游地址做 GET 健康检查。 输入不是任意 URL；返回值不含路径令牌，仅桌面端可调用。

### `pruneExportHistory`

```ts
pruneExportHistory(options?: ExportHistoryPruneOptions): ExportHistoryDeleteResult
```

按策略清理导出历史（按天数 / 保留最近 N 条 / 只清失效记录）。

- @param options - 清理策略；三项都缺省时**什么都不删**（安全闸）。
- @returns 删除计数与文件删除失败清单。

### `queryMessageListWebhookJob`

```ts
queryMessageListWebhookJob(options: { recordId: number jobId?: string }): Promise<MessageListWebhookJob>
```

查询某条记录对应的下游异步发送任务。 默认使用落库的 job id；只允许保守字符集，状态字段原样返回，不做送达推断。

### `regenerateChatAiReplyRecord`

```ts
regenerateChatAiReplyRecord(options: { recordId: number expectedSourceRef: string }): Promise<ChatAiReplyRegenerateResult>
```

桌面端专用：重新生成一条空白失败的 AI 回复记录。  只允许 24 小时内、整组无正文/图片/投递事实，且失败分类为 superseded、 generation_failed 或 config_changed 的记录。**会再调用一次付费模型并可能出网， 成功后不可撤销**；expectedSourceRef 用于防止点击后目标记录被替换。

### `renameKb`

```ts
renameKb(options: { id: number; name: string }): KbMutationResult
```

Rename one knowledge base.  笔记**不动**：归属存在 `kb_id` 上，库名只是显示名。用库名当外键的话， 「改名」会退化成「迁移全部笔记」，还要处理迁移到一半崩掉。

- @param options - `id` plus the new `name`.
- @returns KbMutationResult.

### `repairCorruptDbs`

```ts
async repairCorruptDbs(): Promise<DbRepairResult>
```

修复损坏的库：体检 → 只重解密损坏的那几个 → 复检（`query/db-repair.ts`）。 与「立即解密」（`decryptAllDatabases`）的区别是**范围**：那个 22 个库一律 重解（分钟级），这个只动坏的 —— 这正是那条处方里「必要时对该库重新解密」 此前缺失的动作。实时进度走 `getDecryptStatus`（`op` = `databases`）。

- @returns DbRepairResult: found / repaired / stillCorrupted + 修不了的与原因。

### `resendMessageListRecord`

```ts
async resendMessageListRecord(options: { id: number }): Promise<MessageListRecordResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-message-list.ts` 中该方法）_

### `resetEditedMessage`

```ts
resetEditedMessage(options: { username: string; localId: number }): EditMutationResult
```

Restore a message to its original content.

- @param options - username and localId of the edited message.
- @returns EditMutationResult: ok, or error on failure.

### `resetRetrievalWeights`

```ts
resetRetrievalWeights(): { ok: boolean; weights: RerankWeights }
```

重置调参权重回默认值（丢弃反馈带来的偏移；反馈记录本身保留）。

### `resolveChatHistory`

```ts
async resolveChatHistory(options: { serverId: string; talker?: string }): Promise<ChatHistoryResolveResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-read.ts` 中该方法）_

### `restoreBackup`

```ts
restoreBackup(options: { name: string; password: string }): BackupRestoreResult
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-export-ops.ts` 中该方法）_

### `revealTaskTriggerSecret`

```ts
revealTaskTriggerSecret(options: { id: number }): TaskTriggerSecretRevealResult
```

编辑抽屉「眼睛」：按需回读某任务已保存的凭据原文（桌面端本机专用）。  默认所有列表/快照都只回「是否已配置」；本方法是**唯一**例外，只用于用户在本机点击 「眼睛」核对已保存的 API Key。HTTP 远程通道已把它列入 LOCAL_ONLY（手机/浏览器拿到也调 不到）；处理器不写日志、不落盘，界面拿到后只在当前抽屉内存里使用、关闭即丢弃。

- @param options.id - 任务 id。
- @returns 触发方式 + 凭据字段原文；任务不存在时 `ok=false` + 可读错误。

### `runScheduledJobNow`

```ts
async runScheduledJobNow(options: { id: number }): Promise<ScheduledJobRunResult>
```

立刻执行一次，不等它自己的时间（面板上的「立即运行」）。  与到点执行走**同一条** `runScheduledJob`：成功会写消息列表或派任务触发并广播 `message-list/updated`；失败的 `lastStatus` / `lastError` 也会落库，供面板显示。 `repeat: 'once'` 执行成功后会把自己停用，和后台到点执行一致。

- @param options.id - 任务 id。
- @returns 执行结果；任务不存在返回 `ok: false`。

### `runSummaryTask`

```ts
async runSummaryTask(options: { id: number }): Promise<SummaryTaskRunResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-ask-ops.ts` 中该方法）_

### `saveChatAiReplyDefaultWebhook`

```ts
saveChatAiReplyDefaultWebhook(options: { chatUsername: string chatName?: string webhookUrl: string appInstanceId?: string }): ChatAiReplyDefaultWebhookMutationResult
```

保存默认 Webhook，并立即绑定缺失的精确规则、回填 AI pending 记录。

### `saveLocalTool`

```ts
saveLocalTool(input: LocalToolInput): LocalToolSaveResult
```

新建或更新一条自定义工具。  校验全在 `validateCustomTool`（名字形状、目标必须存在、固定参数必须在目标 schema 里…）： 一条执行不了的 alias 比拒绝保存更糟，它会在模型调用时才失败。

- @param input - 工具配置（不可信输入）。
- @returns 保存后的卡片；失败带可读原因。

### `saveLocalToolConfig`

```ts
saveLocalToolConfig(input: LocalToolConfigInput): LocalToolConfigSaveResult
```

保存 AI 回复工具的配置。  只写「出现的字段」；密钥写进 `secrets.json`（`saveConfig` 的密钥族）， `config.json` 里永远不留它们。保存后工具卡片的「待配置」当场变成「可用」， 因为清单每次都是现读配置算出来的。

- @param input - 要写入的字段（不可信）。
- @returns 保存结果（成功时带新快照）。

### `saveMessageListRule`

```ts
saveMessageListRule(options: MessageListRuleInput): MessageListMutationResult
```

保存消息列表规则。  Feather Webhook 只能是基础发送地址 `/webhook/<token>`； `/webhook/<token>/resources` 只是附件上传端点，会被拒绝保存。 旧记录若已有资源端点快照，dispatch 会在任何出网前失败并记录 `failed`。  保存会顺带把地址回填到同类 pending 记录；回填后立刻调度一次投递批次， 兑现界面上「配置发送地址后自动投递」的承诺，不再等下一次任务触发。

### `saveNote`

```ts
saveNote(kbId: number, options: { id?: number title: string body?: string tags?: string[] | string sourceKind?: 'manual' | 'ask' | 'file' sourceUsername?: string sourceQuestion?: string sourceFileId?: number }): NoteMutationResult
```

Create (no `id`) or update (`id` given) one knowledge note.  `sourceKind: 'ask'` marks a note distilled from a WeChat Q&A answer — that is the join point with the social graph: the panel draws an edge from the note to its source chat instead of leaving knowledge nodes floating.  `sourceKind: 'file'`（2026-10-17 新增）marks a note distilled from a knowledge-base file's summary/body. 改前文件摘要只存在文件元数据里、不会变成笔记 —— 「文件 → 笔记 → 图谱」这条链路是断的（导入并解析了 195 块，笔记库却永远是空的）。 Title uniqueness is checked **within** that kb, not across the whole store.

- @param kbId - owning knowledge base for a new note / expected owner for an update.
- @param options - Note fields; title is required and unique in that kb (case-insensitive).
- @returns NoteMutationResult: `{ ok, id }`, or `{ ok: false, error }`.

### `saveRetrievalConfig`

```ts
saveRetrievalConfig(options?: { patch?: RetrievalConfigPatch } | RetrievalConfigPatch): { ok: boolean; config: RetrievalConfig }
```

保存检索参数（阈值/权重/容量）。 **界面已不再暴露该入口**（面板下线，参数固化为产品默认值）——仅供诊断与自动化测试参考使用。

- @param options - 形如 `{ patch: {...} }`，或直接给字段子集。
- @returns 落盘后的完整配置。

### `saveScheduledJob`

```ts
saveScheduledJob(options: ScheduledJobInput): ScheduledJobMutation
```

新建或更新一条定时任务（`id` 为空是新建成，否则按 id 覆盖）。  校验全在 `query/scheduled-jobs.ts#validate`：时间必须 24 小时制 `HH:mm`； 群消息必须指定收件成员（否则不知道该 @ 谁）；`api` 源必须是 https； `task` 源必须指向一条存在的「任务信息」。

- @param options.id - 要更新的任务 id；省略即新建。
- @returns `ok` 与写入后的 `id`；校验失败带可读中文 `error`。

### `saveSummaryTask`

```ts
saveSummaryTask(options: { task: SummaryTaskInput }): SummaryTaskMutationResult
```

Save (insert/update) a daily-summary task.  入参里没有 `lastRunAt` / `lastStatus` / `lastError` —— 那是运行状态，只有 `runSummaryTask` 那条路（`updateSummaryTaskRunState`）会写。理由见 `types-calls.ts` 的 `SummaryTaskInput`。

- @param options - task payload (id present = update, absent = insert).
- @returns SummaryTaskMutationResult: ok + id, or error.

### `saveTaskInfo`

```ts
saveTaskInfo(options: TaskInfoInput): TaskInfoMutationResult
```

新建 / 更新任务配置（`options.id` 缺省 = 新建）。  校验失败返回**中文原因**而不是静默修正：会话必填、群聊必须选目标用户、关键词至少 1 个 （去重、每个 ≤64 字、最多 20 个）、`photoLimit` 夹 0..9、回调地址非空时必须是合法 http/https；「已完善」要求关键词 + 群聊目标齐全，再加**当前触发方式**对应的一侧配置： webhook 要回调地址，bazhuayu 要 FlowId + API Key（缺省 = 保留旧 Key，空串 = 清空）。

- @param options - 任务配置（`id` 缺省 = 新建）。
- @returns TaskInfoMutationResult：`ok` + 任务 id / 状态；失败带 `error`。

### `saveWechatConfig`

```ts
saveWechatConfig(options: { patch: WechatConfigPatch }): SimpleResult
```

Save the WeChat config (merge patch).

- @param options - patch of config fields to merge.
- @returns SimpleResult: ok, or error on failure.

### `scanChatAiReplyNow`

```ts
scanChatAiReplyNow(): Promise<ChatAiReplyScanResult>
```

立即扫描一次已开启的会话。 正常由实时同步事件和 10 秒兜底触发；此方法主要供桌面端诊断使用。

### `scanTaskTriggers`

```ts
async scanTaskTriggers(): Promise<TaskTriggerScanResult>
```

立即扫描一次（面板「立即检查」/ 调试用；常驻扫描见 {@link scanTaskTriggersBackground}）。  只扫「已完善」任务；逐任务失败不连坐（`errors` 只保留前 10 条）。扫描完顺手投递 一批 `pending` 记录，投递成功数回填在 `dispatched`。 与后台节拍走同一个单飞调度器：手动点击撞上后台扫描时复用同一拍，不会并发开库。

- @returns TaskTriggerScanResult：参与任务数 / 检查消息数 / 新建记录数 / 投递成功数。

### `searchKb`

```ts
async searchKb(options: { kbId: number; query?: string; topK?: number }): Promise<KbSearchResult>
```

在某个知识库里做检索 —— 稀疏（FTS5 bm25）+ 稠密（向量余弦）两路，RRF 名次融合。  为什么稠密这一路要在网关做而不下沉进 `searchKbRows`：稠密要**出网**（把查询词送去 embedding），而隐私闸门与模型名解析都住在这一层；query 层保持「给什么函数用什么函数」， 才能被问答管道与面板同时复用（`retrieval/kb-channel.ts` 走的就是同一个 `searchKbDense`）。  `degraded` 现在说的是**本次真话**（原来是一句硬编码的「未建向量索引」）： 未配模型 / 索引过期 / embedding 失败 / 稠密跑成功，四种情形的出路完全不同， 混成一句会让用户以为「知识库里没有这个东西」。

- @param options - `kbId`、查询词、可选条数（上限 `MAX_KB_TOP_K`）。
- @returns KbSearchResult：命中 + 统计 + 降级说明。

### `searchMembers`

```ts
async searchMembers(options: { q: string; limit?: number; roomUsername?: string }): Promise<MemberSearchSnapshot>
```

Contact / group-member search. 保留理由：界面暂无入口（全局搜索走 searchUnified），保留给宿主/后续的群成员选择器。 第 96 轮补上了群内路径漏掉的 `quan_pin`/`alias`（此前「按备注全拼在群里搜人」永远搜不到）； 第 97 轮才发现 FTS 那条路径同样漏着（`contact_fts` 只有 `name` 可检索），且它才是默认路径。 把关：`wechat-data/tests/members-search-columns.spec.ts`。

- @param options - search term, optional limit and room scope.
- @returns MemberSearchSnapshot: matching members (items + total + source).

### `searchMessages`

```ts
async searchMessages(options: { query: string; limit?: number; username?: string; jobId?: string }): Promise<SearchSnapshot>
```

Full-text search over text messages (index first, scan fallback).  N9：可取消。渲染层每次搜索生成一个 `jobId`，切换面板/发起新搜索时用 `cancelSearch({ jobId })` 打断上一次 —— 兜底扫描会在百毫秒内收尾并返回部分结果（见 `query/search.ts` 的 `SearchControl`）。 不带 jobId 时行为与从前一致（跑完为止）。

- @param options - query string, optional result limit and optional talker scope.
- @returns SearchSnapshot: matched message items（被取消时带 `cancelled: true`）。

### `searchUnified`

```ts
async searchUnified(options: { query: string; limit?: number; jobId?: string }): Promise<UnifiedSearchSnapshot>
```

跨消息、联系人、朋友圈等资源域执行全局搜索。  传入 `jobId` 后可通过 `cancelSearch` 取消；取消时返回已扫描域的部分结果， 并以 `cancelled: true` 区分「尚未扫描」和「确实没有命中」。

- @param options - 搜索词、单域上限和可选的取消任务标识。
- @returns UnifiedSearchSnapshot：各域命中、诊断信息及可选取消标记。

### `setChatAiReplyEnabled`

```ts
setChatAiReplyEnabled(options: { chatUsername: string chatName?: string enabled: boolean provider?: 'dsh-wechat-bridge' | 'custom-webhook' expectedRevision?: number }): ChatAiReplyMutationResult
```

开启或关闭某个会话的 AI 回复。 仅桌面端可写；单聊与群聊都支持（群聊只有 @我 的消息会触发），缺少账号或 旧 revision 写入会被拒绝。开启时尽量预置当前水位， 避免回放历史消息；关闭后不再生成或投递该会话的新回复。

### `setChatAiReplyPersona`

```ts
setChatAiReplyPersona(options: { chatUsername: string chatName?: string personaName: string personaPrompt: string splitReply?: boolean kbEnabled?: boolean kbId?: number contextWindowHours?: number safetyHandoff?: string safetyBlocked?: string expectedRevision?: number }): ChatAiReplyMutationResult
```

保存某个单聊的 AI 回复人格与知识库参与设置。 人格只影响模型语气与措辞，不能覆盖后端固定的防注入和安全规则；勾选知识库后， 每轮生成会先按最近上下文检索该库并把命中的片段作为**不可信材料**交给模型。 写入会推进 revision，并取消该会话尚未完成的旧回复任务。

### `setKbFileRag`

```ts
setKbFileRag(options: { kbId: number; id: number; includeInRag: boolean }): KbFileMutationResult
```

切换一个文件是否参与向量化（出网）。  关掉之后该文件**完全不出网**，但仍然留在 FTS 索引里可被关键词搜到 —— 这正是「库里有合同，但我还想搜到它」的实现方式（设计稿 §9.2）。

- @param options - `kbId`、文件 id、是否参与。
- @returns KbFileMutationResult.

### `setKbModelConfig`

```ts
setKbModelConfig(options: { kbId: number; chatRef?: string; embedRef?: string; rerankRef?: string }): KbModelConfigResult
```

写某个知识库的模型覆盖（只改传进来的那几项；传空串 = 取消覆盖、回到继承）。  这一层**不写凭据**：引用串只能是「继承」或「m:<模型名>」，端点与 Key 永远只在 `llm.json`。 为什么收窄到这样：一条 profile 是一套同厂商的连接参数，按库引用它就会把 「A 家地址 + B 家 Key」这种 401 陷阱重新请回来（见 `model-config.ts` 头注）。

- @param options - `kbId` 加可选的 `chatRef` / `embedRef` / `rerankRef`。
- @returns 最新设置；引用串不合法时 `{ ok: false, error }`（不静默改成继承）。

### `setLocalToolEnabled`

```ts
setLocalToolEnabled(options: { name: string; enabled: boolean }): LocalToolMutationResult
```

启用/停用一个工具（内置或自定义）。  停用内置 = 写一条覆盖行；停用自定义 = 改它自己那一行的 `enabled`。 安全阀：不允许把「问答题工具」全部停用 —— 那样问答会拿到零工具， 模型只能说「没有能力」，而这种状态用户很难自己看出来。

- @param options - `name` 为工具调用名，`enabled` 为目标状态。
- @returns 是否生效。

### `setPrivacyState`

```ts
setPrivacyState(options: { redactSensitive?: boolean }): PrivacyStateSnapshot
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `setTaskInfoStatus`

```ts
setTaskInfoStatus(options: { id: number; status: TaskInfoStatus }): TaskInfoMutationResult
```

标记任务「待完善 / 已完善」。  只有「已完善」任务参与触发扫描与投递（按各自触发方式）。由「待完善」变「已完善」时会把扫描水位 重置为该会话当前最大 `sort_seq` —— 否则一启用就会把历史消息全部触发一遍。 （webhook 回调地址 / bazhuayu FlowId + API Key）或关键词等前置条件时带 `error`。

- @param options.id - 任务 id。
- @param options.status - `incomplete`（待完善） / `ready`（已完善）。
- @returns TaskInfoMutationResult：`ok` + 落库后的状态；缺当前触发方式的下游配置

### `setTaskStatus`

```ts
setTaskStatus(options: { id: number; status: 'open' | 'done' }): TaskMutationResult
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `stageMessageListAttachment`

```ts
async stageMessageListAttachment( options: MessageListAttachmentStageInput, ): Promise<MessageListAttachmentStageResult>
```

桌面端选择附件后，把它复制到本机受控 spool。 只允许桌面端调用，避免远程会话借任意路径读取本机文件。

### `submitAskFeedback`

```ts
submitAskFeedback(options: { retrievalId?: string rating: 'up' | 'down' useful?: number[] useless?: number[] question?: string answer?: string }): { ok: boolean; adaptedWeights?: RerankWeights; features?: string[]; feedbackTotal?: number; message?: string }
```

提交问答反馈（目标 5 的闭环入口）。  反馈 → 特征归因 → 权重微调 → 落盘。权重**由全部历史反馈重算**（幂等、可重放）， 而不是在旧权重上累加 —— 累加会因为重复提交同一条反馈而漂移。  N27：同一轮反馈在 10 秒窗口内的重复提交会被挡掉并返回可读的「已在处理」， 不再产生第二条反馈记录 / 第二次权重适配（前端闸门只管同一个面板的连点， 两个面板同时提交、旧版客户端重试、直接 RPC 调用都落到这里）。

- @param options - retrievalId（AskResult 里回传）+ rating + 有用/无用引用序号。
- @returns 调参后的权重；重复提交时 `ok:false` + `message`。

### `suggestKbLinks`

```ts
async suggestKbLinks(options: { kbId: number; text?: string; topK?: number; excludeTitle?: string }): Promise<KbLinkSuggestResult>
```

笔记编辑器里的「模型建议的链接」—— 返回候选，**不写任何东西**。  两条纪律（V6 的全部内容）： ① 出去的是**正文 + 候选标题**，所以 gate 的 texts 必须一次带上两边 （`makeEmbedFn` 内部对整批文本过一次闸，漏一半就等于漏的那半没脱敏）； ② 本方法**没有任何写路径**：连一行正文都不碰。边只在用户点芯片之后由 `parseWikiLinks` 从正文里派生 —— 模型判断错的代价因此是「没人点」， 而不是「图谱里多了一条用户没写过的边」。

- @param options - `kbId`、正在编辑的 `text`、可选 `topK` 与自身标题 `excludeTitle`。
- @returns 候选（按相似度降序）+ 参与排序的池大小 + 说明。

### `suggestReplies`

```ts
async suggestReplies(options: { username?: string kbId?: number count?: number targetLocalId?: number force?: boolean }): Promise<ReplySuggestResult>
```

「推荐回复」：按**当前会话**的上下文（+ 用户选中的知识库）给出候选回复。  与问答的区别是**不检索全库**：上下文只取这个会话最近若干条，知识库片段也只在用户 显式选了库时才取。会话级功能不该把别处的聊天悄悄端上来 —— 这正是「单聊里冒出别人 消息」那类报障的教训。  出站顺序与当日总结一致：模型不可用时如实说明原因。 `targetLocalId` 分析面板选中的消息（缺省时按最新上下文推荐）。

- @param options - `username` 会话；`kbId` 当前选中的库（可缺省）；`count` 想要几条（默认 3，上限 5）；
- @returns 候选回复；模型不可用时 `ok=false` 且 `error` 说明原因。

### `summarizeKbFile`

```ts
async summarizeKbFile(options: { kbId: number; id: number }): Promise<KbSummaryResult>
```

用模型给某个知识库文件生成摘要。**这是一条出网调用**，与问答同一套闸门。  顺序是硬性的（照 `optimizeAskQuestion` 的口径，理由写在它头上）： ① `include_in_rag = 0` 直接拒绝：那个开关的语义是「这份文件永不出网」， 给它做摘要等于推翻用户已经做过的决定，不是「再确认一下」能补的。 ② 发出去之前过一次 `privacyGate`（脱敏 + 审计）。  ⚠ 只喂得下前若干字：一份文件最多两万块、约一千万字，一次请求装不进去。 所以按 `SUMMARY_INPUT_CHARS` 截断，并把**实际覆盖的字符数**一起返回并落库 —— 界面必须据此标出「这只是前 N 字的摘要」。不标就是让一个局部摘要 顶着「摘要」的名字被当成整份文件的概括读，那是界面在骗人。

- @param options - `kbId`（守卫）与 `id`（目标文件）。
- @returns KbSummaryResult。

### `syncHandoffTasks`

```ts
syncHandoffTasks(): TaskMutationResult
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `toggleSummaryTask`

```ts
toggleSummaryTask(options: { id: number; enabled: boolean }): SummaryTaskMutationResult
```

Toggle a daily-summary task enabled state.

- @param options - task id and the new enabled flag.
- @returns SummaryTaskMutationResult: ok, or error on failure.

### `transcribeVoiceBatch`

```ts
async transcribeVoiceBatch(options?: { limit?: number }): Promise<VoiceTranscribeResult>
```

Batch-transcribe the most recent voice messages: silk → WAV (bundled wx_silk) → whisper-cli with the selected model → text cached per message.

- @param options - optional message count (default 50, clamped 1..200).
- @returns VoiceTranscribeResult: done/failed/skipped counts.

### `transcribeVoiceMessage`

```ts
async transcribeVoiceMessage(options: { username: string; localId: number; svrId?: string }): Promise<VoiceTranscribeOneResult>
```

Transcribe one voice message on demand (chat bubble 语音转文字).

- @param options - message username + local_id + the selected server_id.
- @returns VoiceTranscribeOneResult: ok + text, or an error.

### `upgradeDecodedImages`

```ts
async upgradeDecodedImages(): Promise<ImageUpgradeResult>
```

升级老解码缓存：把 `<decoded>/<md5>.<ext>` 里由低档 `.dat`（聊天版 / 缩略图）解出来的图， 用本机现存最好的一档（`_h` 原图，含 wxgf 转码）重解一遍。**不联网**。  为什么要有这一条：缓存是「谁先解出来谁占坑」（见 `query/media-image.ts` 的 `cachedImage`）， 逐条读图时命中缓存就直接返回、不会回头找更好的源。所以 2026-09 那批先解了缩略图的缓存， 在用户后来于微信里点开原图、或本机装上 wxgf 解码库之后**仍然是糊的那一份**。 判据是「重解结果严格更大才覆盖」⇒ 幂等、且永远不会把 CDN 原图降级成本机的较小那份。 实时进度通过 getDecryptStatus 轮询读取（`op` = `image-upgrade`）。

- @returns ImageUpgradeResult: 检查/已升级/无需升级/本机无源/失败 计数 + 明细。

### `verifyDatabaseKey`

```ts
async verifyDatabaseKey(options: { dbPath: string; encKeyHex: string }): Promise<VerifyKeyResult>
```

Verify a database key (SQLCipher PBKDF2 + AES + HMAC).

- @param options - dbPath and encKeyHex of the key to verify.
- @returns VerifyKeyResult: valid flag plus optional AES/HMAC checks.

### `verifyImageKey`

```ts
async verifyImageKey(): Promise<VerifyImageKeyResult>
```

_（源码中未附说明 —— 请直接阅读 `src/backend/wechat-data/src/gateway-config-ops.ts` 中该方法）_

### `wechatImageAutoDownload`

```ts
async wechatImageAutoDownload(options?: { action?: WechatImageAutoDownloadAction }): Promise<WechatImageAutoDownloadStatus>
```

微信原图自动下载（实验）：`start` 打开开关并让微信开始下载新图片的原图 / `stop` 关闭并还原微信进程 / `status` 只读状态（界面轮询用）。  这是仓库里唯一会**修改微信进程内存**的入口：复用上游 WeFlow-X（MIT）的 `img_helper.dll`，把注入/还原/落 marker 的生命周期放在 `query/wechat-image-autodownload.ts`；本方法只做转发。 仅桌面端可调（`http-remote-policy.js` 的 A 族）——手机/浏览器态没有本机微信进程。

- @param options - 动作（默认 `status`）。
- @returns 最新状态快照（含错误码与清理提示）。
