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

import { createReadStream, createWriteStream, renameSync, rmSync } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { partialPath, reportProgress, throwIfCancelled, type StreamControl } from './zip.ts'

/** 让出一次事件循环（宏任务；微任务永远不让定时器与其它请求插进来）。 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve) })
}

/** 每产出这么多块就让出一次（与 `WRITE_YIELD_EVERY_ROWS` 同一量级）。 */
const YIELD_EVERY_CHUNKS = 128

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
export async function* paced<T>(
  chunks: Iterable<T>,
  ctrl?: StreamControl,
  every = YIELD_EVERY_CHUNKS,
): AsyncGenerator<T> {
  let since = 0
  for (const chunk of chunks) {
    throwIfCancelled(ctrl?.signal)
    yield chunk
    since += 1
    if (since < every) continue
    since = 0
    throwIfCancelled(ctrl?.signal)
    await yieldToEventLoop()
  }
}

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
export async function* fileChunks(filePath: string, chunkSize = 256 * 1024): AsyncGenerator<Buffer> {
  for await (const chunk of createReadStream(filePath, { highWaterMark: chunkSize }) as AsyncIterable<Buffer>) {
    yield chunk
  }
}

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
export async function writeChunksAtomic(
  filePath: string,
  chunks: Iterable<string | Uint8Array> | AsyncIterable<string | Uint8Array>,
  ctrl?: StreamControl,
): Promise<void> {
  const tmp = partialPath(filePath)
  /**
   * **不上报进度**（2026-11-30）。
   *
   * 进度契约是「`done` 单调递增、末项等于消息条数」（`export-progress-job.spec.ts`
   * 的 `dones[i] >= dones[i-1]` 与 `dones[末] == TOTAL`）。而这一层只知道**块数**：
   *
   * - 报块数 ⇒ `done` 与「条数」不同量纲，末项对不上；
   * - 在调用方已报 `(msgs.length, msgs.length)` 之后再报 `(1, 0)` ⇒ `done` **倒退**，同样红。
   *
   * 所以写盘阶段只做两件有契约意义的事：**响应取消**（每块检查）与**不产生无效读数**。
   * 「已收集 N 条」由调用方 `exportSessionMessages` 用 `reportProgress(ctrl, 'collect', …)`
   * 上报 —— 那才是这条 spec 断言的来源。
   */
  let blocks = 0
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback): void {
      try {
        if ((blocks & 0x3f) === 0) throwIfCancelled(ctrl?.signal)
        blocks += 1
        callback(null, chunk)
      } catch (e) {
        callback(e as Error)
      }
    },
  })
  try {
    await pipeline(Readable.from(chunks, { objectMode: false }), meter, createWriteStream(tmp))
    throwIfCancelled(ctrl?.signal)
    renameSync(tmp, filePath)
  } catch (e) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* 清理失败不掩盖原错误 */
    }
    throw e
  }
}
