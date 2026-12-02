/**
 * 只读查询。每个线程自己打开只读 SQLite 连接，读完就关。
 * 不碰会写库的路径（索引、向量、知识库、任务、解密替换、密钥库）。
 */
import { getDailyCounts } from './query/calendar.ts'
import { queryContact360 } from './query/contact360.ts'
import { queryContacts } from './query/contacts.ts'
import { listEditedMessages } from './query/edit.ts'
import { queryFavorites } from './query/favorites.ts'
import { queryGroupInfo } from './query/group-info.ts'
import { queryGroupInsights } from './query/group-insights.ts'
import { queryMediaAssets } from './query/media-assets.ts'
import { queryMessages, queryNewMessages } from './query/messages.ts'
import { queryRecords } from './query/records.ts'
import { querySelfProfile } from './query/self-profile.ts'

/** No archive refresh, contact FTS rebuild, or mutation may be registered here. */
export const READ_LANES = {
  getMessages: 'interactive', getNewMessages: 'interactive', getSelfProfile: 'interactive', getContacts: 'interactive',
  getRecords: 'analysis', getFavorites: 'analysis', getGroupInfo: 'analysis',
  getDailyCounts: 'analysis', listEditedMessages: 'analysis', getContact360: 'analysis',
  getGroupInsights: 'analysis', getMediaAssets: 'analysis',
} as const
export type ReadJobName = keyof typeof READ_LANES

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}

/** 在当前线程执行一个只读查询。 */
export function executeRead(name: string, args: unknown): unknown {
  const payload = (args ?? {}) as Record<string, unknown>
  const decrypted = str(payload.decrypted)
  const self = str(payload.self)
  const options = (payload.options ?? {}) as Record<string, unknown>
  if (name === 'getContacts') return queryContacts(decrypted, options as never)
  if (name === 'getRecords') {
    return queryRecords(
      decrypted,
      str(options.kind),
      num(options.limit),
      num(options.offset),
      typeof options.q === 'string' ? options.q : undefined,
      { ...options, selfUsername: self } as never,
    )
  }
  if (name === 'getSelfProfile') return querySelfProfile(decrypted)
  if (name === 'getFavorites') {
    return queryFavorites(
      decrypted,
      num(payload.limit),
      num(payload.offset),
      typeof payload.q === 'string' ? payload.q : undefined,
      typeof payload.base === 'string' ? payload.base : undefined,
    )
  }
  if (name === 'getMessages') {
    return queryMessages(
      decrypted,
      str(payload.talker),
      num(payload.limit),
      num(payload.cursor),
      self,
      num(payload.cursorLocalId),
      num(payload.beforeLocalId),
    )
  }
  if (name === 'getNewMessages') {
    return queryNewMessages(
      decrypted,
      str(payload.talker),
      typeof payload.after === 'number' ? payload.after : 0,
      num(payload.limit),
      self,
      num(payload.afterLocalId),
    )
  }
  if (name === 'getGroupInfo') return queryGroupInfo(decrypted, str(payload.username), self)
  if (name === 'getDailyCounts') {
    return getDailyCounts(decrypted, str(payload.username), typeof payload.year === 'number' ? payload.year : 0, typeof payload.month === 'number' ? payload.month : 0)
  }
  if (name === 'listEditedMessages') {
    return listEditedMessages(decrypted, typeof payload.sessionId === 'string' ? payload.sessionId : undefined)
  }
  if (name === 'getContact360') return queryContact360(decrypted, str(payload.username))
  if (name === 'getGroupInsights') return queryGroupInsights(decrypted, str(payload.username))
  if (name === 'getMediaAssets') return queryMediaAssets(decrypted)
  throw new Error('未知只读任务: ' + name)
}
