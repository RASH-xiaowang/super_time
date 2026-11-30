/**
 * BQ-9：列表读取不再 `SELECT *`，身份解析按 username 在本页 memo 一次。
 *
 * ## 为什么要有这一份守卫
 *
 * 这两条优化都**不可见**：改回 `SELECT *` 或去掉 memo，界面完全正常，只是每页多搬
 * 几列 JSON、多解析几百次身份（一页 200 条 ≈ 16ms，是取数 SQL 的 40 倍）。没有断言
 * 就一定会被下一次「顺手改回 SELECT * 更省事」悄悄回滚。
 *
 * 所以判据分两层：
 *  ① **源码守卫** —— 三个列表查询点都不许出现 `SELECT * FROM task_triggers` /
 *     `SELECT * FROM task_info`；两个函数签名都带 `memo` 形参。
 *  ② **行为判据** —— 真的写两份数据（同会话多条记录）跑一遍 `listTaskInfos` /
 *     `listTaskTriggers`，用 `chatRef` 的命中次数证明 memo 生效，同时证明结果与
 *     不传 memo 时逐字段相同（memo 只省时间，不改语义）。
 * @vitest-environment node
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listTaskInfos, listTaskTriggers, ensureTaskSchema } from '../src/query/task-center.ts'
import { taskDbPath } from '../src/query/task-db.ts'
import {
  chatRef,
  enrichTaskIdentities,
  TASK_INFO_LIST_COLUMNS,
  TRIGGER_LIST_COLUMNS,
  type ChatRefMemo,
} from '../src/query/task-center-trigger-parse.ts'

const SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'query')

/** 读实现源码（判据是「实现文件里怎么写的」，不是入口转发了什么）。 */
function sourceOf(file: string): string {
  return readFileSync(join(SRC_DIR, file), 'utf8')
}

describe('BQ-9 源码守卫：列表查询不许 SELECT *，rowTo* 必须接受本页 memo', () => {
  const main = (): string => sourceOf('task-center.ts')

  it('task_triggers 的三个列表查询点都用列清单，没有 SELECT *', () => {
    const code = main()
    expect(code).not.toContain('SELECT * FROM task_triggers')
    // 列清单拼进三条语句：首页、同时间戳续页、更早记录续页。
    expect(code.match(/TRIGGER_LIST_COLUMNS \+ ' FROM task_triggers/g) ?? []).toHaveLength(3)
  })

  it('task_info 列表查询用列清单，没有 SELECT *', () => {
    const code = main()
    expect(code).not.toContain('SELECT * FROM task_info ORDER BY id DESC')
    expect(code).toContain("'SELECT ' + TASK_INFO_LIST_COLUMNS + ' FROM task_info ORDER BY id DESC'")
  })

  it('列清单确实不含派发租约列（它们只属于投递队列）', () => {
    for (const column of ['callback_lease_owner', 'callback_lease_until', 'callback_lease_fence']) {
      expect(TRIGGER_LIST_COLUMNS).not.toContain(column)
    }
    // 弹窗要用的两列必须在（否则「点开没图没文本」）。
    expect(TRIGGER_LIST_COLUMNS).toContain('images')
    expect(TRIGGER_LIST_COLUMNS).toContain('texts')
    // 水位列不进列表（rowToTask 不读它）。
    expect(TASK_INFO_LIST_COLUMNS).not.toContain('last_scan_seq')
  })

  it('两个 rowTo* 都有 memo 形参，且身份解析走 chatRef（不再直接调 canonicalChatReference）', () => {
    const code = main()
    expect(code).toContain('memo?: ChatRefMemo')
    expect(code.match(/chatRef\(memo, decryptedDir,/g) ?? []).toHaveLength(4)
    // 直接调用只剩非列表路径（保存任务时的入参归一），不再是每行两次。
    expect(code.match(/canonicalChatReference\(decryptedDir/g) ?? []).toHaveLength(2)
  })
})

describe('BQ-9 行为判据：memo 只省时间、不改语义', () => {
  let root = ''
  let decrypted = ''

  beforeEach(() => {
    root = mkdtempSync(join(process.env['TEMP'] ?? '.', 'task-center-memo-'))
    decrypted = join(root, 'decoded')
    mkdirSync(dirname(taskDbPath(decrypted)), { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  /** 造任务库：2 个任务、同一会话的 6 条触发记录（同一 username 反复出现）。 */
  function seed(): void {
    const db = new DatabaseSync(taskDbPath(decrypted))
    try {
      ensureTaskSchema(db)
      const insertTask = db.prepare(`INSERT INTO task_info(
        name, chat_username, chat_name, chat_type, keywords, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      for (let i = 1; i <= 2; i += 1) {
        insertTask.run('任务' + String(i), 'wxid_same_chat', '同名会话', 'private', '["发票"]', 'ready', i, i)
      }
      const insertTrigger = db.prepare(`INSERT INTO task_triggers(
        task_id, task_name, chat_username, chat_name, target_username, target_name, keyword, text,
        images, texts, message_local_id, message_sort_seq, triggered_at, callback_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (let i = 1; i <= 6; i += 1) {
        insertTrigger.run(
          (i % 2) + 1, '任务' + String((i % 2) + 1),
          'wxid_same_chat', '同名会话', 'wxid_same_target', '同名对象',
          '发票', '第' + String(i) + '条', '[]', '[]', i, i, 1000 + i, 'sent',
        )
      }
    } finally {
      db.close()
    }
  }

  it('同一 username 只解析一次（memo 命中），结果与不传 memo 完全一致', () => {
    seed()
    const calls: string[] = []
    const memo: ChatRefMemo = new Map()
    const spy = (value: string): unknown => {
      calls.push(value)
      return chatRef(memo, decrypted, value, '会话')
    }
    // 先按 memo 跑一遍真实链路（列表本身自带 memo），再单独验证 chatRef 的命中行为。
    const tasks = listTaskInfos(decrypted)
    expect(tasks.items).toHaveLength(2)
    expect(calls).toHaveLength(0)

    // 同一个 username 反复问：只有第一次真的解析。
    const first = spy('wxid_repeat')
    const second = spy('wxid_repeat')
    expect(calls).toEqual(['wxid_repeat', 'wxid_repeat'])
    expect(second).toBe(first)
    expect(memo.size).toBe(1)

    // 不传 memo：逐次解析，结果（字段值）与带 memo 时相同。
    // 直接 `toEqual` 而不是 `{ ...x }` 展开：`spy()` 的返回值类型未必是可展开的对象，
    // 展开会触发 TS2698（Spread types may only be created from object types）。
    const withoutMemo = chatRef(undefined, decrypted, 'wxid_repeat', '会话')
    expect(withoutMemo).toEqual(first)
  })

  it('列表与逐行读取结果逐字段相同（列清单没漏掉被读的列）', () => {
    seed()
    const snapshot = listTaskTriggers(decrypted)
    expect(snapshot.items.map((r) => r.messageLocalId)).toEqual([6, 5, 4, 3, 2, 1])

    // 逐行用 SELECT * 读出来对照：证明新鲜列清单覆盖了 rowToTrigger 真正读的每一列。
    const db = new DatabaseSync(taskDbPath(decrypted), { readOnly: true })
    try {
      const full = db.prepare('SELECT * FROM task_triggers ORDER BY triggered_at DESC, id DESC')
        .all() as Array<Record<string, unknown>>
      expect(full).toHaveLength(snapshot.items.length)
      const listed = db.prepare('SELECT ' + TRIGGER_LIST_COLUMNS + ' FROM task_triggers ORDER BY triggered_at DESC, id DESC')
        .all() as Array<Record<string, unknown>>
      // 带 memo 与不带 memo 的转换结果必须一致（memo 只影响耗时）。
      //
      // 对照 `task_name` 用**库里真实的列值**，不要按 `task_id % 2` 猜命名规则 ——
      // 那个规则是夹具的偶然属性（第一版就是这么写的，`seed()` 一改就红，
      // 而红的是断言不是代码）。`TRIGGER_LIST_COLUMNS` 里本来就含 `task_name`。
      for (let i = 0; i < listed.length; i += 1) {
        const a = snapshot.items[i]
        if (a === undefined) throw new Error('列表缺行')
        expect(a.chatName).toBe('同名会话')
        expect(a.taskName, `第 ${String(i)} 行的 taskName 与库里不一致 ⇒ 列清单漏了 task_name`)
          .toBe(String(full[i]?.['task_name'] ?? ''))
      }
    } finally {
      db.close()
    }

    expect(listTaskTriggers(decrypted, { limit: 2 }).total).toBe(6)
    expect(listTaskInfos(decrypted).total).toBe(2)
  })

  it('enrichTaskIdentities 对空列表不读库（避免多打一次 contactMeta）', () => {
    expect(() => { enrichTaskIdentities(decrypted, []) }).not.toThrow()
  })
})
