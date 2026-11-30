/**
 * Overview extras: trend deltas, a 90-day activity heatmap, and data
 * freshness, computed over the same decrypted shards the overview reads.
 * Cached by file signature so it stays cheap on the live dashboard.
 */
import { DatabaseSync, withDb } from './db-open.ts'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { shardCatalogDirs, shardCatalogSig, fileSigOf, cachedBySig, dataGenerationSig, stableFileSigOf, stableShardCatalogSig } from './meta.ts'
import { messageIdentityIndex } from './message-identity.ts'
import type { OverviewExtras } from '../types.ts'
import { queryTraceBegin, queryTraceMark } from './query-trace.ts'
import { loadSigCached, saveSigCached } from './sig-disk-cache.ts'
import { rollupTalkerDays, type TalkerDayCounts } from './overview-activity.ts'

/**
 * 「签名 + 结果」磁盘缓存的位置：`<数据根>/cache/overview-extras.v1.json`。
 *
 * 冷算实测 ~120ms（每分片全部 Msg_ 表一次 GROUP BY），而结果只有几 KB；
 * 同一份解密数据第二次启动还要再算一遍纯属浪费 —— 存盘后按签名失效。
 */
function extrasCachePath(dec: string): string {
  return join(dirname(dec), 'cache', 'overview-extras.v1.json')
}

function dayKey(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(0, 10)
}

/** Recursively enumerate .db / -wal sizes under a directory. */
function walkDb(dir: string, depth: number, out: { files: number; bytes: number; wal: boolean }): void {
  if (depth > 4 || !existsSync(dir)) return
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      walkDb(p, depth + 1, out)
    } else if (e.name.endsWith('.db') && !e.name.includes('-wal') && !e.name.includes('-shm')) {
      try { out.files += 1; out.bytes += statSync(p).size } catch { /* skip */ }
    } else if (e.name.endsWith('-wal') || e.name.endsWith('.db-wal')) {
      out.wal = true
    }
  }
}

export function queryOverviewExtras(decryptedDir: string, talkerDays?: TalkerDayCounts): OverviewExtras {
  const dec = decryptedDir
  // ── 进程内签名：保持原样（含 `dataGenerationSig()`）──────────────────────────
  // `walkDb` 统计的是**整棵** decrypted 树（712MB / 27 个库），没法用某个文件的签名
  // 表达「哪棵树变了」，所以进程内这一层用单调计数器兜底是对的：进程内只要有任何
  // 同步回调落地（`gateway-core.ts:249` 每个都 bump），就该重算。
  const sig = [
    shardCatalogSig(dec, ['message', 'bizchat']),
    fileSigOf(join(dec, 'message', 'message_resource.db')),
    // loader 真正读了却没进签名的三处（原先靠「事件后整表清空」兜住，M8 去掉那层兜底后补齐）：
    // contact.db、session.db，以及整树 `walkDb` —— 后者没法用文件签名表达，用数据世代签名。
    fileSigOf(join(dec, 'contact', 'contact.db')),
    fileSigOf(join(dec, 'session', 'session.db')),
    dataGenerationSig(),
  ].join('|')
  // ── 磁盘签名：另一份，跨启动稳定（2026-11-30 W1）────────────────────────────
  // 这里**故意不含** `dataGenerationSig()`。那个计数器只在进程内存在、从 `datagen:0`
  // 起算且不落盘（`meta.ts:533-543`），把它写进磁盘签名在数学上就等于「永不命中」——
  // 本机盘上存的正是 `datagen:9`，下次启动却是 `datagen:0`。实测这条白付约 120ms/次。
  //
  // 换成「整棵树的稳定指纹」：`stableShardCatalogSig` 给出 message/bizchat 的
  // `size + change counter` 清单，`stableFileSigOf` 覆盖 resource / contact 两个库。
  // 再加上 `walkDb` 自己的产物（文件数与字节数）已经写在**结果里**，所以命中时不需要重扫。
  //
  // 2026-11-30 W2：**去掉 `session.db`**。它只被 `messageIdentityIndex` 用来把分片表名
  // 映射回 username（见 `message-identity.ts`），而这张映射表的内容（会话与分片的对应）
  // 在两次启动之间不会变；反过来 `session.db` 的 change counter 每次启动都被 WAL
  // checkpoint 自增一次（本机实测 `.tmp/perf/w2-ov-bump.mjs`：`1862183606 → 1862183607`），
  // 留着就等于「每次启动必失效」，把整份 extras 缓存也变成一次性。真新增会话时
  // 分片目录/`contact.db` 的签名仍会变（`messages.ts` 会给新会话建 Msg_ 表），不会漏检。
  //
  // 陈旧窗口：若某个库被重写但 `size` 与 change counter 都没变（对 SQLite 不可能，任何
  // 修改都自增计数器），这条会漏检。代价上界是「总览趋势块显示上一次的数」——
  // 它本身就是 30 秒 TTL 的聚合面板，不是写路径。
  const diskSig = [
    stableShardCatalogSig(dec, ['message', 'bizchat']),
    stableFileSigOf(join(dec, 'message', 'message_resource.db')),
    stableFileSigOf(join(dec, 'contact', 'contact.db')),
  ].join('|')
  return cachedBySig('overview-extras:' + dec, sig, () => computeOverviewExtras(dec, diskSig, talkerDays), 30_000)
}

function computeOverviewExtras(dec: string, sig: string, talkerDays?: TalkerDayCounts): OverviewExtras {
  queryTraceBegin('extras')
  // 跨启动复用：签名一致就直接返回上次算好的结果（跳过下面全部扫描）。
  // `sig` 是**磁盘**签名（不含 `datagen`），见 `queryOverviewExtras` 的注释。
  const diskHit = loadSigCached<OverviewExtras>(extrasCachePath(dec), sig)
  if (diskHit !== null) {
    queryTraceMark('extras', 'disk-hit')
    return diskHit
  }
  const now = Math.floor(Date.now() / 1000)
  const day7 = now - 7 * 86400
  const day30 = now - 30 * 86400
  const day60 = now - 60 * 86400
  const day14 = now - 14 * 86400
  const day90 = now - 90 * 86400

  let dayCounts = new Map<string, number>()
  let m7 = 0; let m30 = 0; let m60 = 0; let prev7 = 0; let prev30 = 0
  let contactActive7 = new Set<string>()
  let contactActive30 = new Set<string>()
  let groupActive7 = new Set<string>()
  let groupActive30 = new Set<string>()
  let lastSync = 0

  if (talkerDays) {
    const rolled = rollupTalkerDays(talkerDays, now)
    dayCounts = rolled.dayCounts
    m7 = rolled.m7
    m30 = rolled.m30
    m60 = rolled.m60
    prev7 = rolled.prev7
    prev30 = rolled.prev30
    contactActive7 = rolled.contactActive7
    contactActive30 = rolled.contactActive30
    groupActive7 = rolled.groupActive7
    groupActive30 = rolled.groupActive30
    lastSync = rolled.lastSync
  } else {
  const identity = messageIdentityIndex(dec, ['message', 'bizchat'])
  const tableToUser = identity.tableToUsername
  queryTraceMark('extras', 'contacts', tableToUser.size)
  for (const sh of shardCatalogDirs(dec, ['message', 'bizchat'])) {
    try {
      const db = new DatabaseSync(sh.file, { readOnly: true })
      try {
        for (const [table, meta] of sh.tables) {
          if (!meta.cols.has('create_time')) continue
          const rows = db.prepare(
            'SELECT create_time / 86400 AS d, COUNT(*) AS n FROM ' + table + ' WHERE create_time >= ? GROUP BY d',
          ).all(day90) as Array<{ d: number; n: number }>
          if (rows.length === 0) continue
          // Skip unowned tables instead of classifying an md5 suffix as a
          // contact. A false contact here also feeds the 7/30-day KPI cards.
          const talker = tableToUser.get(table)
          if (!talker) continue
          const isGroup = talker.includes('@chatroom')
          for (const r of rows) {
            const day = r.d * 86400
            const k = dayKey(day)
            dayCounts.set(k, (dayCounts.get(k) ?? 0) + r.n)
            if (day >= day7) { m7 += r.n; if (!isGroup) contactActive7.add(talker); else groupActive7.add(talker) }
            if (day >= day30) { m30 += r.n; if (!isGroup) contactActive30.add(talker); else groupActive30.add(talker) }
            if (day >= day60) m60 += r.n
            if (day >= day14 && day < day7) prev7 += r.n
            if (day >= day60 && day < day30) prev30 += r.n
            if (day > lastSync) lastSync = day + 86399
          }
        }
      } finally {
        db.close()
      }
    } catch { /* skip shard */ }
  }
  }
  queryTraceMark('extras', 'shards')

  // 90-day heatmap, one entry per day ascending.
  const heatmap: Array<{ d: string; count: number }> = []
  for (let i = 89; i >= 0; i--) {
    const d = new Date((now - i * 86400) * 1000).toISOString().slice(0, 10)
    heatmap.push({ d, count: dayCounts.get(d) ?? 0 })
  }

  // Storage bytes added in the last 30 days.
  let storageBytes30 = 0
  const rp = join(dec, 'message', 'message_resource.db')
  if (existsSync(rp)) {
    try {
      withDb(rp, (db) => {
        if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='MessageResourceDetail'").get() !== undefined) {
          const cols = new Set((db.prepare('PRAGMA table_info(MessageResourceDetail)').all() as Array<{ name: string }>).map(r => r.name))
          if (cols.has('create_time')) {
            const r = db.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM MessageResourceDetail WHERE create_time >= ?').get(day30) as { s: number } | undefined
            storageBytes30 = r?.s ?? 0
          }
        }
      })
    } catch { /* ignore */ }
  }
  queryTraceMark('extras', 'resource', storageBytes30)

  const dbState = { files: 0, bytes: 0, wal: false }
  walkDb(dec, 0, dbState)
  queryTraceMark('extras', 'db-walk', dbState.files)

  const result: OverviewExtras = {
    trends: {
      messages7: m7,
      messages30: m30,
      messages60: m60,
      messages7Delta: m7 - prev7,
      messages30Delta: m30 - prev30,
      activeContacts7: contactActive7.size,
      activeContacts30: contactActive30.size,
      activeGroups7: groupActive7.size,
      activeGroups30: groupActive30.size,
      storageBytes30,
    },
    heatmap,
    freshness: {
      dbFiles: dbState.files,
      dbBytes: dbState.bytes,
      walPending: dbState.wal,
      ok: m60 > 0 || contactActive30.size > 0,
      lastSync: lastSync ? new Date(lastSync * 1000).toLocaleString('zh-CN') : '',
    },
  }
  queryTraceMark('extras', 'done')
  // 落盘纯缓存：签名一致时下次启动直接命中（写失败只影响下次重算）。
  saveSigCached(extrasCachePath(dec), sig, result)
  return result
}
