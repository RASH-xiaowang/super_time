/** 已配置微信账号的本机目录档案。密钥只由正式配置接口交给后端保存。 */
export interface AccountProfile {
  wxid: string
  dbDir: string
  updatedAt: string
}

export const ACCOUNT_PROFILES_KEY = 'super-time-account-profiles-v1'

/** 数据库目录形如 `...\wxid_xxx\db_storage`，账号 id 取 db_storage 的上一级。 */
export function wxidFromDbDir(dbDir: string): string {
  const parts = dbDir.trim().replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean)
  const last = parts.at(-1) ?? ''
  return last.toLowerCase() === 'db_storage' ? parts.at(-2) ?? '' : last
}

export function dbDirIdentity(value: string): string {
  return value.trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

type ProfileRow = Record<string, unknown>

function asRow(item: unknown): ProfileRow | undefined {
  return item && typeof item === 'object' && !Array.isArray(item) ? item as ProfileRow : undefined
}

function profileOf(item: unknown): AccountProfile | undefined {
  const row = asRow(item)
  if (!row || typeof row.wxid !== 'string' || !row.wxid.trim() || typeof row.dbDir !== 'string' || !dbDirIdentity(row.dbDir)) return
  return { wxid: row.wxid.trim(), dbDir: row.dbDir, updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '' }
}

function listProfiles(rows: unknown[]): AccountProfile[] {
  return rows.map(profileOf).filter((row): row is AccountProfile => row !== undefined)
}

function writeRows(rows: unknown[]): void {
  try { localStorage.setItem(ACCOUNT_PROFILES_KEY, JSON.stringify(rows)) } catch { /* 正式配置仍以后端保存为准 */ }
}

/**
 * 旧向导曾把密钥混在档案行里。本地首次读取时仅移除这三个旧字段，保留其它字段和行；
 * 不读写正式配置，也不迁移这些旧密钥。写入失败时也不会把旧密钥交给调用方。
 */
function readRows(): unknown[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ACCOUNT_PROFILES_KEY) ?? '[]')
    if (!Array.isArray(parsed)) return []
    let changed = false
    for (const item of parsed) {
      const row = asRow(item)
      if (!row) continue
      for (const key of ['dbKey', 'imgAes', 'imgXor']) {
        if (Object.hasOwn(row, key)) { delete row[key]; changed = true }
      }
    }
    if (changed) writeRows(parsed)
    return parsed
  } catch {
    return []
  }
}

export function loadAccountProfiles(): AccountProfile[] {
  return listProfiles(readRows())
}

/** 同一个 wxid 可能有两份本机数据库，按目录更新；仅写入已知的非密钥字段。 */
export function rememberAccountProfile(profile: AccountProfile): AccountProfile[] {
  const rows = readRows()
  const entry = profileOf(profile)
  if (!entry) return listProfiles(rows)
  const identity = dbDirIdentity(entry.dbDir)
  const at = rows.findIndex((item) => {
    const old = profileOf(item)
    return old !== undefined && dbDirIdentity(old.dbDir) === identity
  })
  const [previous] = at === -1 ? [] : rows.splice(at, 1)
  rows.push({ ...asRow(previous), ...entry })
  writeRows(rows)
  return listProfiles(rows)
}
