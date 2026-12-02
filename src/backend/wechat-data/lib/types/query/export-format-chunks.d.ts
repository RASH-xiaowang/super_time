/**
 * 导出链的**分块落盘**与**块间让出**（W2-8 剩余入口的流式化）。
 *
 * 为什么单独一份：`export-format.ts` 已经是 697 行、`export-flows.ts` 950 行，两个都在
 * 1000 行棘轮（`m21-file-size-ratchet.spec.ts`）的边沿上。把「怎么把一串 chunk 原子地写进
 * 文件」和「块与块之间怎么让出事件循环」放在这里，两个文件都只各加几行。
 *
 * 依赖方向是**单向**的：`export-format.ts` / `export-flows.ts` → 本文件 → `zip.ts`。
 * 本文件不 import 上面两个，否则 `module-cycle-guard` 会多出一条环。
 *
 * @module export-format-chunks
 */
import { type StreamControl } from './zip.ts';
/**
 * 给一个（同步）分块源套上「进度/取消 + 块间让出」。
 *
 * 为什么不直接用 `for await (const c of syncIterable)`：那只是微任务，后端 worker 仍然
 * 不会被让出（H8 那条「导出期间别的面板还查得到东西」正是栽在这个区别上）。
 *
 * @param chunks - 同步分块源。
 * @param ctrl - 可选的进度/取消。
 * @param every - 每多少块让出一次。
 */
export declare function paced<T>(chunks: Iterable<T>, ctrl?: StreamControl, every?: number): AsyncGenerator<T>;
/**
 * 把一个已有文件**分块读回**（`ZipFileWriter.addStream` 的条目源）。
 *
 * 为什么需要它：`zip:true` + excel 的内层 xlsx 必须先落成一个完整的 xlsx 文件
 * （流式写、峰值与行数无关），再把这个文件的字节塞进 ZIP 条目。整份 `readFileSync`
 * 会把刚省下来的内存又花回去（内层 xlsx 对大会话是几十 MB）。
 *
 * @param filePath - 要读的文件。
 * @param chunkSize - 每块字节数。
 */
export declare function fileChunks(filePath: string, chunkSize?: number): AsyncGenerator<Buffer>;
/**
 * 把一串分块**逐块**写进临时文件，全部写完后 rename 覆盖目标。
 *
 * 判据（与 `writeFileAtomicSync` 相同的两条）：
 *  ① 原子性：中途失败/取消 ⇒ 目标文件不存在，目录里也不留 `.partial-` 残留；
 *  ② 字节：chunk 按 UTF-8 顺序写入，拼起来与「先 join 成一整份再写」完全相同
 *     ⇒ 落盘文件的字节与改造前一致。
 *
 * 与 `writeFileAtomicSync` 的区别只有峰值内存：那里要求整份内容已经在内存里，
 * 这里只要求「一块」在内存里。
 *
 * @param filePath - 最终目标路径。
 * @param chunks - 分块源（字符串按 UTF-8，或字节）。
 * @param ctrl - 可选的进度/取消（每块检查一次）。
 */
export declare function writeChunksAtomic(filePath: string, chunks: Iterable<string | Uint8Array> | AsyncIterable<string | Uint8Array>, ctrl?: StreamControl): Promise<void>;
