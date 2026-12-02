// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountSetup } from './account-setup.tsx'
import { ACCOUNT_PROFILES_KEY } from './account-profiles.ts'

const io = vi.hoisted(() => ({ config: vi.fn(), detect: vi.fn(), save: vi.fn(), identity: vi.fn(), db: vi.fn(), img: vi.fn() }))
vi.mock('./api.ts', () => ({
  apiAutoGetDbKey: io.db, apiAutoGetImageKey: io.img, apiDetectWechatAccounts: io.detect,
  apiGetWechatConfigFull: io.config, apiSaveWechatConfig: io.save,
  pickDirectory: vi.fn(), runtimeCapabilities: () => ({ dirPicker: false }),
}))
vi.mock('./cache.ts', () => ({ applyDataIdentityAfterSave: io.identity }))
vi.mock('./detect-cache.ts', () => ({ readDetectCache: () => null, writeDetectCache: () => undefined }))

const activeDir = 'C:/fixture/active/db_storage'
const alternateDir = 'C:/fixture/alternate/db_storage'
const active = { db_dir: activeDir, db_enc_key: 'fixture-current-db', image_aes_key: 'fixture-current-image', image_xor_key: 0 }
let container: HTMLDivElement
let root: Root
const cancel = vi.fn()
const done = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  io.config.mockResolvedValue(active)
  // Empty detection must not remove the active account or previously configured directories.
  io.detect.mockResolvedValue({ accounts: [], total: 0 })
  localStorage.setItem(ACCOUNT_PROFILES_KEY, JSON.stringify([{ wxid: 'alternate', dbDir: alternateDir, updatedAt: 'fixture' }]))
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.removeItem(ACCOUNT_PROFILES_KEY)
})

const render = async (): Promise<void> => {
  await act(async () => { root.render(createElement(AccountSetup, { fresh: false, onFinished: done, onCancel: cancel })) })
}
function button(name: string): HTMLButtonElement {
  return [...container.querySelectorAll('button')].find((element) => element.textContent?.trim() === name)!
}
const click = async (name: string): Promise<void> => { await act(async () => { button(name).click() }) }
const input = (label: string): HTMLInputElement => container.querySelector(`input[aria-label="${label}"]`)!
const change = async (label: string, value: string): Promise<void> => {
  const el = input(label)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('桌面账号配置行为', () => {
  it('检测不到时仍保留当前与历史目录，只从正式配置预填当前账号的密钥', async () => {
    await render()
    expect(container.textContent).toContain('曾配置')
    expect(container.textContent).toContain(activeDir)
    expect(container.textContent).toContain(alternateDir)
    expect(input('数据库密钥').value).toBe(active.db_enc_key)
    expect(input('图片 XOR 字节').value).toBe('0')
    await click('使用此账号')
    expect(input('数据库密钥').value).toBe('')
    expect(input('图片 AES 密钥').value).toBe('')
    expect(button('完成并切换到此账号').disabled).toBe(true)
    await click('取消配置')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(io.save).not.toHaveBeenCalled()
    expect(io.identity).not.toHaveBeenCalled()
  })

  it('只在正式接口保存成功后切换身份；错误可重试，XOR 零值不被当成默认值', async () => {
    io.save.mockResolvedValueOnce({ ok: false, error: 'fixture save denied' }).mockResolvedValueOnce({ ok: true })
    await render()
    await click('使用此账号')
    await change('数据库密钥', 'fixture-alternate-db')
    await change('图片 AES 密钥', 'fixture-alternate-image')
    await change('图片 XOR 字节', '256')
    expect(button('完成并切换到此账号').disabled).toBe(true)
    await change('图片 XOR 字节', '0')
    expect(button('完成并切换到此账号').disabled).toBe(false)
    await click('完成并切换到此账号')
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('fixture save denied')
    expect(done).not.toHaveBeenCalled()
    expect(io.identity).not.toHaveBeenCalled()
    await click('完成并切换到此账号')
    const patch = { db_dir: alternateDir, db_enc_key: 'fixture-alternate-db', image_aes_key: 'fixture-alternate-image', image_xor_key: 0 }
    expect(io.save).toHaveBeenLastCalledWith({ patch })
    expect(io.identity).toHaveBeenCalledExactlyOnceWith(patch)
    expect(done).toHaveBeenCalledTimes(1)
    const stored = localStorage.getItem(ACCOUNT_PROFILES_KEY)!
    expect(JSON.parse(stored).map((row: { dbDir: string }) => row.dbDir)).toEqual([activeDir, alternateDir])
    expect(stored).not.toContain('fixture-alternate-db')
    expect(stored).not.toContain('fixture-current-db')
  })
})
