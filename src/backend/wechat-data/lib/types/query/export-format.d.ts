/**
 * `query/export.ts` 的「格式化器：文本/CSV/HTML/Markdown/SQL/JSON 与 xlsx 流式写出」部分（M21 拆分）。
 *
 * 从 `export.ts` 原样搬出，**行为逐字节不变**；`export.ts` 继续以 `export *` 转发
 * ⇒ 所有 `from './export.ts'` 的导入一行都不用改。
 *
 * @module export-format
 */
import type { StreamControl } from './zip.ts';
import type { WechatMessage } from '../types.ts';
import type { ExportMediaLinks } from './export-media.ts';
/** Format a unix timestamp as YYYY-MM-DD HH:MM. */
export declare function fmtFull(ts: number): string;
/**
 * Collect a conversation messages chronologically (oldest first).
 * @param decryptedDir - decrypted data root.
 * @param username - conversation username.
 * @param count - 0 = all (max 50000), else up to count.
 * @param ctrl - 可选的进度/取消（每页检查一次取消）。
 */
export declare function collectMessages(decryptedDir: string, username: string, count: number, ctrl?: StreamControl): WechatMessage[];
/**
 * `collectMessages` 的**让出版**：翻页口径完全相同，只是每 8 页让出一次事件循环。
 *
 * 只给异步入口用（`exportSessionMessagesStreamed` / `exportAllSessions`）—— 同步入口
 * `exportSessionMessages` 的 RPC 契约必须同步返回，改不了。
 * @param decryptedDir - decrypted data root.
 * @param username - conversation username.
 * @param count - 0 = all (max 50000), else up to count.
 * @param ctrl - 可选的进度/取消。
 */
export declare function collectMessagesAsync(decryptedDir: string, username: string, count: number, ctrl?: StreamControl): Promise<WechatMessage[]>;
/** Escape a CSV cell (wrap in quotes, double inner quotes). */
export declare function csvCell(v: string): string;
/**
 * UTF-8 BOM。**所有 CSV 都必须带上它**。
 *
 * 不带的后果（用户实测报障）：文件内容确实是 UTF-8，但 **Excel 在中文 Windows 上
 * 不会自动识别无 BOM 的 UTF-8**，会按系统 ANSI（GBK）去解码，于是中文整片乱码
 * （「用户名」变成「鐢ㄦ埛鍚」这类）。BOM 是 Office 认 UTF-8 的唯一可靠信号，
 * 也是官方推荐做法；记事本/VS Code/`Import-Csv` 都能正确跳过它。
 */
export declare const UTF8_BOM = "\uFEFF";
/**
 * 由「表头 + 数据行」构造 CSV 正文（带 UTF-8 BOM）。
 *
 * 所有 CSV 出口都走这里，避免再出现「某个出口忘了加 BOM」——此前 `formatCsv`
 * 与 `exportCsv` 各写一份、两份都没 BOM，就是这个问题的来源。
 *
 * @param header - 表头各列。
 * @param rows - 数据行（每行长度应与表头一致）。
 * @returns 可直接写盘的完整 CSV 文本（含 BOM）。
 */
export declare function buildCsv(header: readonly string[], rows: ReadonlyArray<readonly string[]>): string;
/**
 * `buildCsv` 的**分块**版：块与块之间补 `'\r\n'`，拼起来与 `buildCsv` 逐字节相同。
 *
 * 为什么需要它：`buildCsv` 先把所有行 join 成一个整串（对 `rows` 的二次拷贝），
 * 几万行的联系人 CSV 会同时存在「所有行数组」+「整份字符串」。这里只留一块。
 *
 * @param header - 表头各列。
 * @param rows - 数据行源。
 */
export declare function csvChunks(header: readonly string[], rows: Iterable<readonly string[]>): Generator<string>;
/** HTML-escape a string. */
export declare function htmlEscape(v: string): string;
/** Render one message row to export columns. */
export declare function rowOf(m: WechatMessage, username: string): {
    time: string;
    sender: string;
    typeLabel: string;
    text: string;
};
/** txt export body. */
export declare function formatTxt(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): string;
/**
 * `formatTxt` 的**流式**版本：逐块产出，拼起来与 `formatTxt(...)` **逐字节相同**。
 *
 * ## 为什么需要（W2-8.1）
 *
 * `formatTxt` 先把整个会话拼成一个字符串，再交给 `ZipFileWriter.addFile` →
 * `deflateRawSync` —— 那是**一次同步压缩整块输入**。一个会话最多 5 万条消息，
 * 拼出来的串有几 MB 到几十 MB，这一次 `deflateRawSync` 能把后端 worker 独占几百毫秒：
 * 期间所有面板都动不了，而用户只看到「导出中」。
 *
 * H8 已经把**收集段**改成了让出版（每 8 页一次），也把 xlsx 的 sheet 改成了
 * `addStream`；AllSessions 的 txt 是剩下最后一条还走整块同步 deflate 的路径 —— 本条接上同一套。
 *
 * ## 两条不许退化的性质
 *
 * ① **逐字节相同**：块与块之间补一个 `'\n'`，第一个块不补 —— 拼接结果正好等于
 *    `lines.join('\n')``。改动导出内容的失败形态是「用户拿到一份不一样的归档」，
 *    而那不报错、也几乎不会被发现。
 * ② **块间让出**：`for await` 的续体只是微任务，微任务永远不让定时器与其它请求插进来
 *    （H8 那一轮实测过同一个坑），所以每块之后显式 `await yieldToEventLoop()`。
 *
 * @param msgs - 会话消息（与 `formatTxt` 同一个口径）。
 * @param username - 会话用户名（用于解析发送者）。
 * @param ctrl - 可选的进度/取消。
 * @returns 文本块序列。
 */
export declare function formatTxtChunksAsync(msgs: WechatMessage[], username: string, ctrl?: StreamControl, mediaByMessage?: ExportMediaLinks): AsyncGenerator<string>;
/** 会话消息 → CSV 的分块（同步源；流式版只是给它套上让出与取消）。 */
export declare function csvMessageChunks(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string>;
/** csv export body. */
export declare function formatCsv(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): string;
/**
 * `formatCsv` 的**流式**版本：逐块产出，拼起来与 `formatCsv(...)` **逐字节相同**。
 *
 * 逐字节等价是结构性的：两边都是 `csvMessageChunks` 的消费者，只是这里多了块间让出与
 * 每块一次的取消检查（原先几万行是一整段同步循环，取消要等它跑完）。
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param ctrl - 可选的进度/取消。
 * @param mediaByMessage - 媒体链接表（决定列数与资源列）。
 */
export declare function formatCsvChunksAsync(msgs: WechatMessage[], username: string, ctrl?: StreamControl, mediaByMessage?: ExportMediaLinks): AsyncGenerator<string>;
/** 会话消息 → HTML 的分块（同步源）。 */
export declare function htmlBodyChunks(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string>;
/** html chat-log export body (date dividers + bubbles). */
export declare function formatHtml(msgs: WechatMessage[], username: string, now: string, mediaByMessage?: ExportMediaLinks): string;
/**
 * `formatHtml` 的**流式**版本：逐块产出，拼起来与 `formatHtml(...)` **逐字节相同**。
 *
 * 为什么需要：`formatHtml` 用 `body += ...` 把整个会话拼成一整份字符串（几万条时十几 MB）
 * 才交给写盘，峰值内存与消息数线性。这里只留一块。
 *
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param now - 导出时间（与 `formatHtml` 同一个字符串）。
 * @param ctrl - 可选的进度/取消。
 * @param mediaByMessage - 媒体链接表（决定资源行与附件块）。
 */
export declare function formatHtmlChunksAsync(msgs: WechatMessage[], username: string, now: string, ctrl?: StreamControl, mediaByMessage?: ExportMediaLinks): AsyncGenerator<string>;
/** markdown chat-log export body (date dividers + bullets). */
export declare function formatMarkdown(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): string;
/**
 * Markdown 的行序列（同步/流式两条路共用，逐字节兼容的关键）。
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param mediaByMessage - 媒体链接表。
 */
export declare function markdownLines(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string>;
/**
 * `formatMarkdown` 的**流式**版本：逐块产出，拼起来与 `formatMarkdown(...)` **逐字节相同**。
 *
 * ⚠️ 导语里的 `new Date().toLocaleString()`：同步与流式各自取一次，跨秒可能不同
 * （请求级契约；spec 里用假时钟把两侧钉在同一毫秒）。
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param ctrl - 可选的进度/取消。
 * @param mediaByMessage - 媒体链接表。
 */
export declare function formatMarkdownChunksAsync(msgs: WechatMessage[], username: string, ctrl?: StreamControl, mediaByMessage?: ExportMediaLinks): AsyncGenerator<string>;
/** 会话消息 → SQL 的 INSERT 分块（同步源）。 */
export declare function sqlInsertChunks(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string>;
/** SQL export body (CREATE TABLE + INSERTs). */
export declare function formatSql(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): string;
/**
 * `formatSql` 的**流式**版本：逐块产出，拼起来与 `formatSql(...)` **逐字节相同**。
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param ctrl - 可选的进度/取消。
 * @param mediaByMessage - 媒体链接表。
 */
export declare function formatSqlChunksAsync(msgs: WechatMessage[], username: string, ctrl?: StreamControl, mediaByMessage?: ExportMediaLinks): AsyncGenerator<string>;
/** JSON export body. */
export declare function formatJson(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): string;
/**
 * 一条消息的 JSON 片段（数组元素，缩进已按 `JSON.stringify(..., null, 2)` 的层级补好）。
 *
 * `JSON.stringify(items, null, 2)` 对数组元素的做法是「把对象各自缩进 2 空格、元素间 `,\n`」，
 * 所以这里可以逐条产出而**不**改变一个字节 —— 这正是流式化能保住逐字节等价的原因。
 * @param m - 一条消息。
 * @param username - 会话用户名。
 * @param mediaByMessage - 媒体链接表。
 */
export declare function jsonItemChunk(m: WechatMessage, username: string, mediaByMessage?: ExportMediaLinks): string;
/** 会话消息 → JSON 的分块（同步源）。 */
export declare function jsonItemChunks(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string>;
/**
 * `formatJson` 的**流式**版本：逐块产出，拼起来与 `formatJson(...)` **逐字节相同**。
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param ctrl - 可选的进度/取消。
 * @param mediaByMessage - 媒体链接表。
 */
export declare function formatJsonChunksAsync(msgs: WechatMessage[], username: string, ctrl?: StreamControl, mediaByMessage?: ExportMediaLinks): AsyncGenerator<string>;
/** XML-escape a value for OOXML. */
export declare function xmlEsc(v: string): string;
/** sheet 的头部（`<sheetData>` 之前）—— 内存/流式两条路径必须拼出完全相同的字符串。 */
export declare const XLSX_SHEET_HEAD: string;
/** sheet 的尾部（`</sheetData>` 之后）。 */
export declare const XLSX_SHEET_TAIL = "</sheetData></worksheet>";
/**
 * 一块里放多少行。
 *
 * 块越大压缩率越好、内存上界越大：200 行 ≈ 24KB，10 万行的峰值也就几十 KB 级别，
 * 相对于「整份 sheet（10MB+）」差三个数量级。
 */
export declare const XLSX_CHUNK_ROWS = 200;
/** xlsx 除 sheet1.xml 之外的固定部件（顺序与流式路径一致，避免两条路产物不同）。 */
export declare function xlsxStaticParts(): Array<{
    name: string;
    data: string;
}>;
/** 一行 `<row>` 的 XML（表格内容为空时也保持与改造前一致的结构）。 */
export declare function xlsxRowXml(row: string[]): string;
/**
 * 分块规则：按 `XLSX_CHUNK_ROWS` 行攒一块。
 *
 * 抽出来是为了让「内存版」和「流式版」用同一套规则 —— 否则两条路的产物一旦漂移，
 * 同一份数据经过两个入口导出的 xlsx 就不同了。
 */
export declare function makeXlsxChunker(ctrl: StreamControl | undefined, total: number): {
    push: (row: string[]) => string | null;
    finish: () => string[];
};
/**
 * sheetData 的分块源（同步行源）：内存版走这条，逐块 join 出与改造前相同的字符串。
 * @param rows - 行源（含表头）。
 * @param ctrl - 进度/取消。
 * @param total - 已知总行数（未知传 0，只影响进度展示）。
 */
export declare function xlsxSheetChunks(rows: Iterable<string[]>, ctrl?: StreamControl, total?: number): Generator<string>;
/**
 * sheetData 的分块源（同步/异步行源都可）：流式版走这条。
 *
 * 这是「xlsx 不再随行数涨内存」的关键——改造前是先把所有行变成 `rows` 数组、
 * 再由 `parts.join('')` 拼出整份 sheet，峰值与行数线性（10 万行时同时存在
 * 整份 XML 与所有行数组）。
 */
export declare function xlsxSheetChunksAsync(rows: Iterable<string[]> | AsyncIterable<string[]>, ctrl?: StreamControl, total?: number): AsyncGenerator<string>;
/** 消息 → xlsx 行（含表头）。 */
export declare function messageRows(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string[]>;
/** 内存版 sheet XML（与流式路径同一套分块规则，保证解出来的字节一致）。 */
export declare function xlsxSheetXml(rows: Iterable<string[]>, ctrl?: StreamControl): string;
/**
 * Minimal real .xlsx (OOXML single sheet, no deps) —— 内存版，保持既有调用点行为不变。
 *
 * 行数不可控（整账号/大会话）时走 `writeXlsxStream`：那才是峰值与行数无关的路径。
 */
export declare function formatXlsx(msgs: WechatMessage[], username: string, ctrl?: StreamControl, mediaByMessage?: ExportMediaLinks): Uint8Array;
/**
 * 把「一行一条记录」的流写成 .xlsx 文件（流式，峰值与行数无关）。
 *
 * 供大数据量导出使用：sheet XML 逐块产出 → `ZipFileWriter.addStream` 流式 deflate
 * → temp + rename 原子落地。取消/失败都不留半成品。
 *
 * @param filePath - 目标路径。
 * @param rows - 行源（含表头；同步或异步迭代器）。
 * @param ctrl - 可选的进度/取消。
 */
export declare function writeXlsxStream(filePath: string, rows: Iterable<string[]> | AsyncIterable<string[]>, ctrl?: StreamControl, 
/** 行数总量（已知就传）：不传则 'format' 阶段报 total=0，界面只能显示不定量进度。 */
total?: number): Promise<void>;
