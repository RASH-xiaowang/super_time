// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsPanel, type SettingsPanelProps } from './Settings.tsx'

const io = vi.hoisted(() => ({ readConfig: vi.fn(), writeConfig: vi.fn(), runtime: vi.fn() }))
vi.mock('../api.ts', () => ({
  apiGetWechatConfigFull: io.readConfig,
  apiSaveWechatConfig: io.writeConfig,
  apiGetWechatKeysInfo: async () => ({ keyCount: 0, loaded: false }),
  apiGetWechatPathConfig: async () => '',
  apiDiagLogInfo: async () => ({ ok: false }),
  apiGetOriginalHarvestStatus: async () => ({}),
  readRenderCache: () => null,
  writeRenderCache: () => undefined,
  runtimeCapabilities: io.runtime,
}))
// Only render Settings, its real state hook, and its browser fallback. No unrelated panel effects.
vi.mock('../cache.ts', () => ({ rememberDataIdentity: () => undefined }))
vi.mock('../image-cache.ts', () => ({}))
vi.mock('./AiModelConfig.tsx', () => ({ AiModelConfig: () => null }))
vi.mock('./PrivacyTrust.tsx', () => ({ PrivacyTrustPanel: () => '数据边界夹具' }))
vi.mock('./Privacy.tsx', () => ({ PrivacyPanel: () => null }))
vi.mock('./Backup.tsx', () => ({ BackupPanel: () => null }))
vi.mock('./Health.tsx', () => ({ HealthPanel: () => null }))
vi.mock('./Hook.tsx', () => ({ HookPanel: () => null }))
vi.mock('./settings-sections.tsx', () => ({ LicenseSection: () => null, UpdateSection: () => null }))
vi.mock('./settings-remote-access.tsx', () => ({ SettingsRemoteAccess: () => null }))
vi.mock('./settings-steps.tsx', () => ({ SettingsImgDecodeSection: () => null, SettingsVoiceSection: () => null }))

const pending = { pending: true, fields: ['db_enc_key', 'image_aes_key'] }
const makeConfig = (secretMigration?: typeof pending) => ({
  db_dir: '', db_enc_key: '', image_aes_key: '', image_xor_key: 136,
  whisper_device: 'cpu', whisper_model: 'medium', whisper_threads: 0, whisper_models_dir: '',
  ...(secretMigration === undefined ? {} : { secret_migration: secretMigration }),
})

let container: HTMLDivElement
let root: Root
const notice = (): HTMLElement | null => container.querySelector('[role="status"]')
const ack = (): HTMLButtonElement => [...container.querySelectorAll('button')].find((b) => b.textContent === '知道了')!
const render = async (initialSection?: string): Promise<void> => {
  await act(async () => { root.render(createElement<SettingsPanelProps>(SettingsPanel, { inDialog: true, initialSection })) })
}

beforeEach(() => {
  vi.resetAllMocks()
  io.runtime.mockReturnValue({ isBrowser: false, isDesktop: true, desktopEquivalent: false })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  // Idle work is unrelated to the notice. Do not run scans or other timers in this fixture.
  vi.stubGlobal('requestIdleCallback', vi.fn())
  Object.defineProperties(HTMLElement.prototype, {
    scrollTo: { value: vi.fn(), configurable: true },
    scrollBy: { value: vi.fn(), configurable: true },
  })
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollBy')
  vi.unstubAllGlobals()
})

describe('设置里的密钥迁移提示', () => {
  it.each([undefined, { pending: false, fields: pending.fields }])('不显示缺失或已确认的提示 (%j)', async (snapshot) => {
    io.readConfig.mockResolvedValue(makeConfig(snapshot))
    await render()
    expect(ack()).toBeUndefined()
  })

  it('显示后台列出的字段；只在确认写入后读取配置，按新的 pending 状态关闭', async () => {
    io.readConfig.mockResolvedValueOnce(makeConfig(pending)).mockResolvedValueOnce(makeConfig({ ...pending, pending: false }))
    let resolveWrite!: (r: { ok: boolean }) => void
    io.writeConfig.mockReturnValue(new Promise((resolve) => { resolveWrite = resolve }))
    await render('dbkey')
    expect(container.querySelector('[data-settings-section="account"]')?.closest('[hidden]')).toBeNull()
    expect(notice()?.textContent).toContain('密钥已改存到 secrets.json')
    expect(notice()?.textContent).toContain('db_enc_key、image_aes_key')
    expect(notice()?.textContent).toContain('从 config.json 删除')
    expect(notice()?.textContent).toContain('要手工查看或修改请编辑 secrets.json')
    await act(async () => { ack().click() })
    expect(io.writeConfig).toHaveBeenCalledExactlyOnceWith({ patch: { secret_migration_notice_ack: true } })
    expect(io.readConfig).toHaveBeenCalledTimes(1)
    expect(ack()).toBeDefined()
    await act(async () => { resolveWrite({ ok: true }) })
    expect(io.readConfig).toHaveBeenCalledTimes(2)
    expect(ack()).toBeUndefined()
  })

  it('保存成功后若后台仍报告 pending，继续显示提示', async () => {
    io.readConfig.mockResolvedValue(makeConfig(pending))
    io.writeConfig.mockResolvedValue({ ok: true })
    await render()
    await act(async () => { ack().click() })
    expect(io.readConfig).toHaveBeenCalledTimes(2)
    expect(ack()).toBeDefined()
  })

  it('保存失败时不假装关闭，也不发起重新读取', async () => {
    io.readConfig.mockResolvedValue(makeConfig(pending))
    io.writeConfig.mockResolvedValue({ ok: false, error: 'fixture write rejected' })
    await render()
    await act(async () => { ack().click() })
    expect(container.textContent).toContain('提示关不掉：fixture write rejected')
    expect(io.readConfig).toHaveBeenCalledTimes(1)
    expect(ack()).toBeDefined()
  })

  it('普通浏览器只看到降级与数据边界，不读桌面配置', async () => {
    io.runtime.mockReturnValue({ isBrowser: true, isDesktop: false, desktopEquivalent: false })
    await render()
    expect(container.querySelector('[data-settings-scope="browser"]')).not.toBeNull()
    expect(container.querySelector('[data-desktop-only="list"] [data-settings-section="setup"]')).not.toBeNull()
    expect(container.textContent).toContain('数据边界夹具')
    expect(container.querySelector('[data-settings-section="account"]')).toBeNull()
    expect(io.readConfig).not.toHaveBeenCalled()
    expect(io.writeConfig).not.toHaveBeenCalled()
  })
})
