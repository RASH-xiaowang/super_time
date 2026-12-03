/**
 * 群成员名单：聊天室表里的人，和只出现在 ext_buffer 快照里的人，都要带回昵称。
 * 快照成员用一次 IN 查询，不再每人单独查联系人。
 *
 * @vitest-environment node
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { queryGroupInfo } from '../src/query/group-info.ts'

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function snapshot(username: string): Buffer {
  const name = Buffer.from(username, 'utf8')
  const inner = Buffer.concat([Buffer.from([0x0a, name.length]), name])
  return Buffer.concat([Buffer.from([0x0a, inner.length]), inner])
}

describe('queryGroupInfo 成员', () => {
  it('ext_buffer 里多出来的成员一次带回昵称，不丢掉聊天室表里的人', () => {
    const root = mkdtempSync(join(tmpdir(), 'wx-group-info-'))
    scratch.push(root)
    const dec = join(root, 'decrypted')
    const dbPath = join(dec, 'contact', 'contact.db')
    mkdirSync(dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    db.exec(
      'CREATE TABLE contact (id INTEGER PRIMARY KEY, username TEXT, nick_name TEXT, remark TEXT, ' +
      'chat_room_notify INTEGER DEFAULT 1, flag INTEGER DEFAULT 0, ' +
      'small_head_url TEXT, big_head_url TEXT, extra_buffer BLOB)',
    )
    db.prepare('INSERT INTO contact (id, username, nick_name) VALUES (?, ?, ?)').run(1, 'room@chatroom', '项目群')
    db.prepare('INSERT INTO contact (id, username, nick_name, small_head_url) VALUES (?, ?, ?, ?)').run(2, 'wxid_a', '张三', '')
    db.prepare('INSERT INTO contact (id, username, nick_name) VALUES (?, ?, ?)').run(3, 'wxid_snap', '王国宁')
    db.exec('CREATE TABLE chat_room (id INTEGER PRIMARY KEY, username TEXT, owner TEXT, ext_buffer BLOB)')
    db.prepare('INSERT INTO chat_room (id, username, owner, ext_buffer) VALUES (?, ?, ?, ?)').run(
      10, 'room@chatroom', 'wxid_a', snapshot('wxid_snap'),
    )
    db.exec('CREATE TABLE chatroom_member (room_id INTEGER, member_id INTEGER)')
    db.prepare('INSERT INTO chatroom_member VALUES (?, ?)').run(10, 2)
    db.close()

    const members = queryGroupInfo(dec, 'room@chatroom').group?.members ?? []
    expect(members.map((member) => member.name).sort()).toEqual(['张三', '王国宁'])
    expect(members.find((member) => member.username === 'wxid_snap')?.name).toBe('王国宁')
  })
})
