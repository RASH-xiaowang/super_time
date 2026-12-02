// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { ACCOUNT_PROFILES_KEY, dbDirIdentity, loadAccountProfiles, rememberAccountProfile, wxidFromDbDir, type AccountProfile } from './account-profiles.ts'

const sample = (instance: string): AccountProfile => ({
  wxid: 'fixture-account',
  dbDir: `C:/fixture/${instance}/db_storage`,
  updatedAt: '2026-12-02T00:00:00.000Z',
})

afterEach(() => { localStorage.removeItem(ACCOUNT_PROFILES_KEY) })

describe('账号档案', () => {
  it('从 db_storage 取目录名；Windows 路径的大小写、分隔符和尾斜杠不产生新档案', () => {
    expect(wxidFromDbDir('C:\\fixture\\acct_fixture\\db_storage\\')).toBe('acct_fixture')
    expect(wxidFromDbDir('')).toBe('')
    expect(dbDirIdentity('C:\\FIXTURE\\one\\db_storage\\')).toBe(dbDirIdentity(sample('one').dbDir))
    rememberAccountProfile(sample('one'))
    rememberAccountProfile(sample('two'))
    const next = rememberAccountProfile({ ...sample('one'), dbDir: 'C:\\FIXTURE\\one\\db_storage\\' })
    expect(next.map((row) => dbDirIdentity(row.dbDir))).toEqual([dbDirIdentity(sample('two').dbDir), dbDirIdentity(sample('one').dbDir)])
  })

  it('只清理旧版档案的三个密钥字段，不丢目录、账号、时间和其它元数据', () => {
    const first = { ...sample('one'), userLabel: 'synthetic label' }
    const second = sample('two')
    localStorage.setItem(ACCOUNT_PROFILES_KEY, JSON.stringify([
      { ...first, dbKey: 'obsolete-fixture-1', imgAes: 'obsolete-fixture-2', imgXor: '7' }, second,
    ]))
    expect(loadAccountProfiles()).toEqual([sample('one'), second])
    expect(JSON.parse(localStorage.getItem(ACCOUNT_PROFILES_KEY)!)).toEqual([first, second])
    expect(loadAccountProfiles()).toEqual([sample('one'), second])
  })

  it('写档案只许落目录元数据，即使调用方无意多传了密钥', () => {
    const retained = { ...sample('one'), userLabel: 'synthetic label' }
    localStorage.setItem(ACCOUNT_PROFILES_KEY, JSON.stringify([retained, sample('two')]))
    const withExtra = { ...sample('one'), updatedAt: 'updated', dbKey: 'must-not-persist' }
    rememberAccountProfile(withExtra)
    expect(JSON.parse(localStorage.getItem(ACCOUNT_PROFILES_KEY)!)).toEqual([sample('two'), { ...retained, updatedAt: 'updated' }])
  })
})
