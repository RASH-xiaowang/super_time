/**
 * 触发记录「行读取」口径：JSON 列解析、列表取列清单、身份解析的本页 memo。
 *
 * 为什么单独一个文件（2026-11-24）：`query/task-center.ts` 已贴着 M21 的 1000 行上限，
 * 而这里几段都是**纯读**（读一列 JSON、逐项校验形状、坏项丢弃；或是把取列口径/身份缓存
 * 收成常量与纯函数），与 CRUD/校验无关。搬出来之后主文件回到上限以内，规则也集中在一处 ——
 * 图片与文本的容错口径本来就该并排看（两者都是「坏一条不影响其余」）。
 *
 * 解析函数都**不抛错**：任务配置坏掉不等于整个任务不可用，坏项直接丢。
 *
 * @module query/task-center-trigger-parse
 */
import { canonicalChatReference, type CanonicalChatReference } from './message-identity.ts'
import { contactMeta } from './meta.ts'
import type { TaskTriggerFile, TaskTriggerImage, TaskTriggerText } from '../types.ts'

/**
 * 触发记录**列表**只取 `rowToTrigger` 真正读的列（BQ-9：不再 `SELECT *`）。
 *
 * 为什么砍得动：派发租约三列（`callback_lease_owner` / `callback_lease_until` /
 * `callback_lease_fence`）只属于投递队列，列表与弹窗一个都不读，带上只是白搬字节。
 *
 * 为什么 `images` / `texts` **必须留**：记录弹窗的内容就是直接从这份列表快照取的
 * （按 `localId` 批量解码图片、按 `texts` 展示附带文本），砍掉会变成「列表能看、
 * 点开没图」；所以这里保留 JSON 列，只把明确没人读的列摘掉。
 */
export const TRIGGER_LIST_COLUMNS = 'id, task_id, task_name, chat_username, chat_name, '
  + 'target_username, target_name, keyword, text, images, texts, files, message_local_id, '
  + 'message_sort_seq, triggered_at, callback_status, callback_at, callback_error, external_task_id'

/**
 * `task_info` 列表列：与 `SELECT *` 只差 `last_scan_seq` 一列。
 *
 * 为什么只差一列也要写死：`last_scan_seq` 是扫描内部水位（`rowToTask` 明确不读、
 * `TaskInfo` 契约里也没这个字段），唯一的读者是扫描与状态切换 —— 它们各自按 id
 * 单行读（见 `task-center-scan.ts` / `updateTaskStatus`），列表用不上。
 */
export const TASK_INFO_LIST_COLUMNS = 'id, name, chat_username, chat_name, chat_type, '
  + 'target_username, target_name, keywords, photo_limit, text_limit, file_limit, mention_me_only, '
  + 'greeting_enabled, greeting_text, trigger_method, bazhuayu_flow_id, bazhuayu_api_key, '
  + 'callback_url, trigger_config, trigger_secret, trigger_vendor_version, status, created_at, '
  + 'updated_at, last_triggered_at, trigger_count'

/**
 * 一页内的身份解析缓存（`username` → 解析结果）。
 *
 * 为什么要它（BQ-9）：`canonicalChatReference` 单次约 0.04ms（内部 `contactMeta` +
 * `sessionDisplayNames` 各命中一次缓存），但一页 200 条记录要解析 2 次/条 ≈ 400 次
 * ≈ 16ms，是取数那条 SQL（约 0.40ms）的 40 倍。同一页里同一 `username` 会反复出现
 * （同一会话的几十条记录），按 `username` memo 一次就够。
 *
 * **只在一次查询内复用**（调用点每页新建一个）：身份索引会随同步/改备注变化，
 * 跨请求缓存就得处理失效，那是另一个语义，这里刻意不做。
 */
export type ChatRefMemo = Map<string, CanonicalChatReference>

/**
 * 取一次身份解析；`memo` 命中就复用。
 *
 * `label` 只进错误文案（`触发记录会话` / `触发对象`），不写进记录字段，所以同一个
 * `username` 命中别处的缓存不算串味。
 * @param memo - 本页缓存（省略 = 不缓存，逐次解析）。
 * @param decryptedDir - 解密数据根。
 * @param value - 行里的 username（可能是旧表 hash）。
 * @param label - 错误文案里的角色名。
 * @returns 归一后的身份引用。
 */
export function chatRef(
  memo: ChatRefMemo | undefined,
  decryptedDir: string,
  value: string,
  label: string,
): CanonicalChatReference {
  const cached = memo?.get(value)
  if (cached !== undefined) return cached
  const resolved = canonicalChatReference(decryptedDir, value, label)
  memo?.set(value, resolved)
  return resolved
}

/**
 * 给任务/触发记录补只用于展示的企业名称，不修改持久化快照。
 *
 * 放在这里而不是主文件：它同样属于「列表行怎么读成契约」这一族，且主文件贴着
 * M21 行数上限（搬出来是为了给 BQ-9 的取列/身份 memo 腾位置）。
 * @param decryptedDir - 解密数据根。
 * @param items - 已转换好的记录（就地补 `chatEnterpriseName` / `targetEnterpriseName`）。
 */
export function enrichTaskIdentities(
  decryptedDir: string,
  items: Array<{ chatUsername: string; targetUsername: string; chatEnterpriseName?: string; targetEnterpriseName?: string }>,
): void {
  if (items.length === 0) return
  const enterpriseNames = contactMeta(decryptedDir).enterpriseNames
  for (const item of items) {
    const chatEnterpriseName = enterpriseNames.get(item.chatUsername)?.trim()
    const targetEnterpriseName = enterpriseNames.get(item.targetUsername)?.trim()
    if (chatEnterpriseName) item.chatEnterpriseName = chatEnterpriseName
    if (targetEnterpriseName) item.targetEnterpriseName = targetEnterpriseName
  }
}

/** 单元格 → 字符串（null/undefined → 空串）。 */
function textOf(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (raw === null || raw === undefined) return ''
  if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint') return String(raw)
  return ''
}

/** 单元格 → 非负整数（非法值归 0）。 */
function numOf(raw: unknown): number {
  const n = Number(raw)
  return Number.isFinite(n) ? Math.trunc(n) : 0
}

/** 触发图片数组解析（逐项校验形状，坏项丢弃）。 */
export function parseTriggerImages(raw: unknown): TaskTriggerImage[] {
  const text = textOf(raw)
  if (text === '') return []
  try {
    const value = JSON.parse(text) as unknown
    if (!Array.isArray(value)) return []
    const out: TaskTriggerImage[] = []
    for (const item of value) {
      if (typeof item !== 'object' || item === null) continue
      const row = item as Record<string, unknown>
      const localId = numOf(row['localId'])
      if (localId <= 0) continue
      const image: TaskTriggerImage = {
        localId,
        createTime: numOf(row['createTime']),
        sender: textOf(row['sender']),
      }
      const senderUsername = textOf(row['senderUsername'])
      if (senderUsername !== '') image.senderUsername = senderUsername
      const senderEnterpriseName = textOf(row['senderEnterpriseName'])
      if (senderEnterpriseName !== '') image.senderEnterpriseName = senderEnterpriseName
      const md5 = textOf(row['md5'])
      if (md5 !== '') image.md5 = md5
      const url = textOf(row['url'])
      if (url.startsWith('http://') || url.startsWith('https://')) image.url = url
      out.push(image)
    }
    return out
  } catch {
    return []
  }
}

/** 触发文件数组解析（逐项校验形状，坏项丢弃）。只接受有文件名的条目。 */
export function parseTriggerFiles(raw: unknown): TaskTriggerFile[] {
  const text = textOf(raw)
  if (text === '') return []
  try {
    const value = JSON.parse(text) as unknown
    if (!Array.isArray(value)) return []
    const out: TaskTriggerFile[] = []
    for (const item of value) {
      if (typeof item !== 'object' || item === null) continue
      const row = item as Record<string, unknown>
      const name = textOf(row['name']).trim()
      const localId = numOf(row['localId'])
      if (name === '' || localId <= 0) continue
      const file: TaskTriggerFile = {
        localId,
        createTime: numOf(row['createTime']),
        sender: textOf(row['sender']),
        name,
      }
      const path = textOf(row['path']).trim()
      if (path !== '') file.path = path
      const url = textOf(row['url']).trim()
      if (url.startsWith('http://') || url.startsWith('https://')) file.url = url
      const fileMd5 = textOf(row['fileMd5']).trim()
      if (fileMd5 !== '') file.fileMd5 = fileMd5
      const fileSize = numOf(row['fileSize'])
      if (fileSize > 0) file.fileSize = fileSize
      const error = textOf(row['error']).trim()
      if (error !== '') file.error = error
      out.push(file)
    }
    return out
  } catch {
    return []
  }
}

/** 触发文本数组解析（逐项校验形状，坏项丢弃）。只接受有正文的条目。 */
export function parseTriggerTexts(raw: unknown): TaskTriggerText[] {
  const text = textOf(raw)
  if (text === '') return []
  try {
    const value = JSON.parse(text) as unknown
    if (!Array.isArray(value)) return []
    const out: TaskTriggerText[] = []
    for (const item of value) {
      if (typeof item !== 'object' || item === null) continue
      const row = item as Record<string, unknown>
      const body = textOf(row['text']).trim()
      if (body === '') continue
      out.push({
        localId: numOf(row['localId']),
        createTime: numOf(row['createTime']),
        sender: textOf(row['sender']),
        text: body,
      })
    }
    return out
  } catch {
    return []
  }
}
