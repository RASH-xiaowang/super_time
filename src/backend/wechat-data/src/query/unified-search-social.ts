/**
 * 全局搜索的**社交类资源域**：朋友圈、收藏。
 *
 * 从 `unified-search.ts` 拆出（2026-11-29）。每个域都是 best-effort：
 * 失败只往 `sink` 记一笔，绝不阻断其它域（与拆分前逐字一致）。
 *
 * @module query/unified-search-social
 */
import { fmtDateTimeSec } from '../format.ts'
import type { UnifiedSearchFavorite, UnifiedSearchMoment } from '../types.ts'
import { withDb } from './db-open.ts'
import { favTypeLabel, parseFavContent, parseFavParts } from './favorites.ts'
import { displayNameForUsername, resolveChatIdentity } from './message-identity.ts'
import { contactMeta } from './meta.ts'
import { parseSnsXml } from './moments.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { cellString, like, noteFailure, storedChatAliases, tableColumns } from './unified-search-shared.ts'
import type { DomainFailure, TimeRange, UnifiedSearchOptions } from './unified-search-shared.ts'

export function searchMoments(
  sink: DomainFailure[],
  decryptedDir: string,
  q: string,
  cap: number,
  range?: TimeRange,
  username?: string,
  opts?: UnifiedSearchOptions,
): UnifiedSearchMoment[] {
  const dbPathCandidates = [join(decryptedDir, 'sns', 'db_sns', 'sns.db'), join(decryptedDir, 'sns', 'sns.db')]
  const hasQuery = q.trim() !== ''
  const dir = opts?.order === 'oldest' ? 'ASC' : 'DESC'
  let sawDb = false
  let sawTable = false
  let readFailed = false
  for (const p of dbPathCandidates) {
    if (!existsSync(p)) continue
    sawDb = true
    try {
      // `null` = 这个路径里没有可用的 SnsTimeLine 表 → 换下一个候选路径；数组（含空数组）= 命中这个库。
      const hits = withDb(p, (db): UnifiedSearchMoment[] | null => {
        const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='SnsTimeLine'").get() !== undefined
        if (!has) return null
        const cols = tableColumns(db, 'SnsTimeLine')
        const uname = cols.has('user_name') ? 'user_name' : cols.has('userName') ? 'userName' : ''
        const content = cols.has('content') ? 'content' : cols.has('Content') ? 'Content' : ''
        if (!uname || !content) return null
        sawTable = true
        const idCol = cols.has('tid') ? 'tid' : cols.has('Id') ? 'Id' : 'rowid'
        const idExpr = idCol === 'rowid' ? 'rowid' : `CAST(${idCol} AS TEXT)`
        const timeCol = cols.has('createTime') ? 'createTime' : cols.has('create_time') ? 'create_time' : ''
        // 作者显示名也要能搜：朋友圈面板内是按 `m.author`（解析后的显示名）过滤的，
        // 而这里原先只比正文 ⇒ 同一个词「面板内筛得出 57 条、全局搜索 0 条」。
        // 显示名存在通讯录里，做法是先把匹配的用户名算出来，再用 IN 精确命中。
        const meta = contactMeta(decryptedDir)
        const names = meta.names
        const enterpriseNames = meta.enterpriseNames
        const lower = q.trim().toLowerCase()
        const matchedAuthors = new Set<string>()
        if (hasQuery) {
          for (const [authorUsername, name] of names) {
            if (String(name).toLowerCase().includes(lower)) matchedAuthors.add(authorUsername)
          }
          for (const [authorUsername, enterpriseName] of enterpriseNames) {
            if (enterpriseName.toLowerCase().includes(lower)) matchedAuthors.add(authorUsername)
          }
        }
        const authorUsers = [...matchedAuthors].slice(0, 50)
        const inSql = authorUsers.length > 0 ? ' OR ' + uname + ' IN (' + authorUsers.map(() => '?').join(', ') + ')' : ''
        if (range && timeCol === '') {
          // 老库没有时间列：无法执行范围过滤，必须明确报错，不能静默扩大范围。
          sink.push({
            domain: '朋友圈',
            key: 'moments',
            reason: 'unsupported_scope: 该朋友圈库没有时间列，无法应用日期范围',
          })
          return []
        }
        const conditions: string[] = []
        const params: Array<string | number> = []
        if (hasQuery) {
          conditions.push(`(${content} LIKE ? OR ${uname} LIKE ?${inSql})`)
          params.push(like(q), like(q), ...authorUsers)
        }
        if (username) {
          conditions.push(`${uname} = ?`)
          params.push(username)
        }
        if (range && timeCol !== '') {
          if (range.fromSec > 0) {
            conditions.push(`${timeCol} >= ?`)
            params.push(range.fromSec)
          }
          if (range.toSec > 0) {
            conditions.push(`${timeCol} <= ?`)
            params.push(range.toSec)
          }
        }
        const whereSql = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''
        // 默认最新在前；时间列缺失的老库保持原顺序（无法安全排序）。
        const orderSql = timeCol !== '' ? ` ORDER BY ${timeCol} ${dir}` : ''
        const rows = db.prepare(`SELECT ${idExpr} AS i, ${uname} AS u, ${content} AS c${timeCol ? `, ${timeCol} AS t` : ''} FROM SnsTimeLine${whereSql}${orderSql} LIMIT ?`)
          .all(...params, cap) as Array<{ i: unknown; u: unknown; c: unknown; t?: unknown }>
        return rows.map((r) => {
          const authorUsername = cellString(r.u)
          const xml = cellString(r.c)
          const parsed = parseSnsXml(xml)
          const firstImage = parsed.images[0]
          const firstVideo = parsed.videos[0]
          const media = firstImage ?? firstVideo
          const time = Number(r.t ?? 0) > 0
            ? fmtDateTimeSec(Number(r.t))
            : fmtDateTimeSec(parsed.createTime)
          const enterpriseName = enterpriseNames.get(authorUsername)?.trim()
          return {
            username: authorUsername,
            name: displayNameForUsername(authorUsername, names, parsed.nickname),
            ...(enterpriseName ? { enterpriseName } : {}),
            snippet: (parsed.text || xml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 200),
            tid: cellString(r.i),
            time,
            ...(media?.id ? { mediaId: media.id } : {}),
            ...(media ? { mediaKind: firstVideo ? 'video' as const : 'image' as const } : {}),
            ...(media?.md5 ? { md5: media.md5 } : {}),
            ...(media?.url ? { url: media.url } : {}),
            ...(firstImage?.token ? { token: firstImage.token } : {}),
            ...(firstImage?.key ? { seed: firstImage.key } : {}),
          }
        })
      })
      if (hits) return hits
    } catch (e) { /* 两个候选路径都读不到才算这个域失败（中间那次成功会先 return） */
      readFailed = true
      noteFailure(sink, '朋友圈', 'moments', e) }
  }
  if (opts?.reportMissing && !readFailed) {
    if (!sawDb) {
      sink.push({
        domain: '朋友圈',
        key: 'moments',
        reason: 'not_configured: 还没有朋友圈数据（sns.db 不存在）：请先完成解密，或在微信里打开朋友圈让该库生成',
      })
    } else if (!sawTable) {
      sink.push({
        domain: '朋友圈',
        key: 'moments',
        reason: 'not_configured: 朋友圈库里没有 SnsTimeLine 表，无法列出动态',
      })
    }
  }
  return []
}

/** 收藏类型 → fav_db_item.type 取值（未列出的类型归 other）。 */
function favoriteTypeSql(type: NonNullable<UnifiedSearchOptions['favoriteType']>, typeCol: string): string | undefined {
  const known = [1, 2, 4, 5, 8].join(', ')
  switch (type) {
    case 'text': return `${typeCol} = 1`
    case 'image': return `${typeCol} = 2`
    case 'video': return `${typeCol} = 4`
    case 'link': return `${typeCol} = 5`
    case 'file': return `${typeCol} = 8`
    // 语音/位置/音乐/聊天记录/商品/笔记/小程序/视频号以及未知 type 值都归 other。
    case 'other': return `(${typeCol} IS NULL OR ${typeCol} NOT IN (${known}))`
    default: return undefined
  }
}

/** Favorites by content LIKE (fav_db_item in favorite.db); empty query = recent list. */
export function searchFavorites(
  sink: DomainFailure[],
  decryptedDir: string,
  q: string,
  cap: number,
  range?: TimeRange,
  username?: string,
  opts?: UnifiedSearchOptions,
): UnifiedSearchFavorite[] {
  const p = join(decryptedDir, 'favorite', 'favorite.db')
  const hasQuery = q.trim() !== ''
  if (!existsSync(p)) {
    if (opts?.reportMissing) {
      sink.push({
        domain: '收藏',
        key: 'favorites',
        reason: 'not_configured: 还没有收藏数据（favorite.db 不存在）：请先完成解密，或在微信里打开收藏让该库生成',
      })
    }
    return []
  }
  try {
    return withDb(p, (db) => {
      const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fav_db_item'").get() !== undefined
      if (!has) {
        if (opts?.reportMissing) {
          sink.push({ domain: '收藏', key: 'favorites', reason: 'not_configured: 收藏库里没有 fav_db_item 表，无法列出收藏' })
        }
        return []
      }
      const cols = tableColumns(db, 'fav_db_item')
      const idCol = cols.has('local_id') ? 'local_id' : cols.has('Id') ? 'Id' : '0'
      const contentCol = cols.has('content') ? 'content' : cols.has('Content') ? 'Content' : ''
      if (!contentCol) {
        if (opts?.reportMissing) {
          sink.push({ domain: '收藏', key: 'favorites', reason: 'not_configured: 收藏表缺少 content 列，无法解析收藏条目' })
        }
        return []
      }
      // content 是收藏条目 XML（标题/描述就在里面），另加来源人 / 来源会话名，
      // 与「我的收藏」面板的搜索面（标题/描述/来源/正文/来源人/会话名）对齐。
      const cols2 = tableColumns(db, 'fav_db_item')
      const fromCol = cols2.has('fromusr') ? 'fromusr' : ''
      const chatCol = cols2.has('realchatname') ? 'realchatname' : ''
      const typeCol = cols2.has('type') ? 'type' : ''
      const timeCol = cols2.has('update_time') ? 'update_time' : ''
      const serverCol = cols2.has('server_id') ? 'CAST(server_id AS TEXT)' : "''"
      const sourceCol = cols2.has('source_id') ? 'CAST(source_id AS TEXT)' : "''"
      const fromExpr = fromCol || "''"
      const chatExpr = chatCol || "''"
      const conditions: string[] = []
      const params: Array<string | number> = []
      if (hasQuery) {
        const extraSql = [fromCol, chatCol].filter(Boolean).map(c => ' OR ' + c + ' LIKE ?').join('')
        conditions.push(`(${contentCol} LIKE ?${extraSql})`)
        params.push(like(q))
        for (const col of [fromCol, chatCol]) {
          if (col) params.push(like(q))
        }
      }
      if (username && fromCol === '' && chatCol === '') {
        sink.push({
          domain: '收藏',
          key: 'favorites',
          reason: 'unsupported_scope: 该收藏库没有来源用户/会话列，无法按会话过滤',
        })
        return []
      }
      const meta = contactMeta(decryptedDir)
      const scopeAliases = username
        ? storedChatAliases(username, meta.names.get(username))
        : []
      if (username) {
        conditions.push(`(${[fromCol, chatCol].filter(Boolean).flatMap(col =>
          scopeAliases.map(() => `${col} = ?`),
        ).join(' OR ')})`)
        params.push(...[fromCol, chatCol].filter(Boolean).flatMap(() => scopeAliases))
      }
      const favoriteType = opts?.favoriteType ?? 'all'
      if (favoriteType !== 'all') {
        if (typeCol === '') {
          sink.push({
            domain: '收藏',
            key: 'favorites',
            reason: 'unsupported_scope: 该收藏库没有 type 列，无法按收藏类型过滤',
          })
          return []
        }
        const typeSql = favoriteTypeSql(favoriteType, typeCol)
        if (typeSql !== undefined) conditions.push(typeSql)
      }
      if (range && timeCol === '') {
        sink.push({
          domain: '收藏',
          key: 'favorites',
          reason: 'unsupported_scope: 该收藏库没有 update_time 列，无法应用日期范围',
        })
        return []
      }
      if (range && timeCol !== '') {
        if (range.fromSec > 0) {
          conditions.push(`${timeCol} >= ?`)
          params.push(range.fromSec)
        }
        if (range.toSec > 0) {
          conditions.push(`${timeCol} <= ?`)
          params.push(range.toSec)
        }
      }
      const whereSql = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''
      const dir = opts?.order === 'oldest' ? 'ASC' : 'DESC'
      const orderSql = timeCol !== '' ? ` ORDER BY ${timeCol} ${dir}` : ''
      const rows = db.prepare(`SELECT ${idCol} AS id, ${contentCol} AS c, ${typeCol || '0'} AS ty, ${timeCol || '0'} AS t, ${serverCol} AS sid, ${sourceCol} AS src, ${fromExpr} AS fu, ${chatExpr} AS cn FROM fav_db_item${whereSql}${orderSql} LIMIT ?`)
        .all(...params, cap) as Array<{ id: unknown; c: unknown; ty: unknown; t: unknown; sid: unknown; src: unknown; fu: unknown; cn: unknown }>
      return rows.map((r) => {
        const xml = cellString(r.c)
        const type = Number(r.ty ?? 0)
        const parsed = parseFavContent(type, xml)
        const parts = parseFavParts(xml)
        const media = parts.find(part => part.kind !== 'text' && (part.fullMd5 || part.md5 || part.name || part.url))
        const contentMd5 = media?.md5 || media?.fullMd5 || media?.thumbMd5 || ''
        const storedFromUsr = cellString(r.fu).trim()
        const storedChatName = cellString(r.cn).trim()
        const fromIdentity = storedFromUsr ? resolveChatIdentity(decryptedDir, storedFromUsr) : undefined
        const chatIdentity = storedChatName ? resolveChatIdentity(decryptedDir, storedChatName) : undefined
        const source = chatIdentity?.resolved
          ? chatIdentity.displayName
          : (fromIdentity?.resolved ? fromIdentity.displayName : '')
        const sourceEnterpriseName = (
          (chatIdentity?.username ? meta.enterpriseNames.get(chatIdentity.username) : undefined)
          || (fromIdentity?.username ? meta.enterpriseNames.get(fromIdentity.username) : undefined)
          || ''
        ).trim()
        return {
          id: Number(r.id ?? 0),
          snippet: parsed.desc || parsed.title || xml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100),
          title: parsed.title,
          time: fmtDateTimeSec(Number(r.t ?? 0)),
          updateTime: Number(r.t ?? 0),
          type,
          typeLabel: favTypeLabel(type),
          ...(cellString(r.sid) ? { serverId: cellString(r.sid) } : {}),
          ...(cellString(r.src) ? { sourceId: cellString(r.src) } : {}),
          ...(source ? { source } : {}),
          ...(sourceEnterpriseName ? { sourceEnterpriseName } : {}),
          ...(media ? {
            resourceKind: media.kind,
            ...(media.name ? { fileName: media.name } : {}),
            ...(media.size !== undefined ? { size: media.size } : {}),
            ...(contentMd5 ? { md5: contentMd5 } : {}),
            ...(media.thumbMd5 ? { thumbMd5: media.thumbMd5 } : {}),
            ...(media.fullMd5 ? { fullMd5: media.fullMd5 } : {}),
            ...(media.url ? { url: media.url } : {}),
          } : {}),
        }
      })
    })
  } catch (e) {
    noteFailure(sink, '收藏', 'favorites', e)
    return []
  }
}

/** Files by file_name LIKE across hardlink tables (empty query = recent files). */
