/** 启动页与桌面端账号切换共用：选择数据目录、提供密钥、通过正式配置接口保存。 */
import { useEffect, useState } from 'react'
import type { WechatAccount, WechatConfigFull } from '@deepseek-ai/dsh-wechat-data/types'
import { applyDataIdentityAfterSave } from './cache.ts'
import {
  apiAutoGetDbKey,
  apiAutoGetImageKey,
  apiDetectWechatAccounts,
  apiGetWechatConfigFull,
  apiSaveWechatConfig,
  pickDirectory,
  runtimeCapabilities,
} from './api.ts'
import { dbDirIdentity, loadAccountProfiles, rememberAccountProfile, wxidFromDbDir } from './account-profiles.ts'
import { readDetectCache, writeDetectCache } from './detect-cache.ts'
import css from './account-setup.module.css'

export interface AccountSetupProps {
  /** 首启不自动选择账号；切换时预选当前正在使用的账号。 */
  fresh?: boolean
  submitLabel?: string
  /** 保存成功且已切换数据身份。 */
  onFinished: () => void
  /** 放弃本次编辑，不写当前配置。 */
  onCancel?: () => void
}

function accountDirOf(dbDir: string): string {
  const norm = dbDir.replace(/\\/g, '/').replace(/\/+$/, '')
  return norm.toLowerCase().endsWith('/db_storage') ? norm.slice(0, -'/db_storage'.length) : norm
}

function configured(cfg: WechatConfigFull | null): boolean {
  return !!cfg?.db_enc_key?.trim() && !!cfg.image_aes_key?.trim()
}

export function AccountSetup({ fresh = true, submitLabel = '完成并切换到此账号', onFinished, onCancel }: AccountSetupProps): React.JSX.Element {
  const [profiles, setProfiles] = useState(loadAccountProfiles)
  const [accounts, setAccounts] = useState<readonly WechatAccount[]>(() => readDetectCache()?.accounts ?? [])
  const [installDir, setInstallDir] = useState(() => readDetectCache()?.info.install_dir ?? '')
  const [current, setCurrent] = useState<WechatConfigFull | null>(null)
  const [loading, setLoading] = useState(true)
  const [detecting, setDetecting] = useState(false)
  const [dbDir, setDbDir] = useState('')
  const [dbKey, setDbKey] = useState('')
  const [imgAes, setImgAes] = useState('')
  const [imgXor, setImgXor] = useState('136')
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  function fillFromCurrent(cfg: WechatConfigFull | null): void {
    setDbKey(cfg?.db_enc_key ?? '')
    setImgAes(cfg?.image_aes_key ?? '')
    setImgXor(String(cfg?.image_xor_key ?? 136))
  }

  async function detect(force = false, isCurrent = (): boolean => true): Promise<void> {
    const cached = force ? null : readDetectCache()
    if (cached) {
      setAccounts(cached.accounts)
      setInstallDir(cached.info.install_dir ?? '')
      return
    }
    setDetecting(true)
    try {
      const snap = await apiDetectWechatAccounts()
      if (!isCurrent()) return
      const info = { ...(snap.version ? { version: snap.version } : {}), ...(snap.install_dir ? { install_dir: snap.install_dir } : {}) }
      writeDetectCache({ accounts: snap.accounts, info, total: snap.total })
      setAccounts(snap.accounts)
      setInstallDir(snap.install_dir ?? '')
    } catch (err) {
      if (isCurrent()) setMsg({ kind: 'err', text: (err as Error).message })
    } finally {
      if (isCurrent()) setDetecting(false)
    }
  }

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const cfg = await apiGetWechatConfigFull()
        if (!active) return
        setCurrent(cfg)
        if (!fresh && cfg.db_dir?.trim()) {
          setDbDir(cfg.db_dir)
          fillFromCurrent(cfg)
        }
      } catch (err) {
        if (active) setMsg({ kind: 'err', text: (err as Error).message })
      } finally {
        if (active) setLoading(false)
      }
      if (active) void detect(false, () => active)
    })()
    return () => { active = false }
  }, [fresh])

  // 检测结果是快照，不是账号清单的唯一来源；检测不到当前账号或旧目录时仍可选择它们。
  const currentDir = dbDirIdentity(current?.db_dir ?? '')
  const selectedDir = dbDirIdentity(dbDir)
  const profilesByDir = new Map(profiles.map((profile) => [dbDirIdentity(profile.dbDir), profile]))
  const choices = new Map(accounts.map((account) => [dbDirIdentity(account.db_dir), account]))
  for (const [dir, profile] of profilesByDir) {
    if (!choices.has(dir)) choices.set(dir, { wxid: profile.wxid, db_dir: profile.dbDir })
  }
  if (current?.db_dir && currentDir && !choices.has(currentDir)) {
    choices.set(currentDir, { wxid: wxidFromDbDir(current.db_dir), db_dir: current.db_dir })
  }
  if (selectedDir && !choices.has(selectedDir)) choices.set(selectedDir, { wxid: wxidFromDbDir(dbDir), db_dir: dbDir })

  const pickAccount = (dir: string): void => {
    const isActive = dbDirIdentity(dir) === currentDir
    setDbDir(isActive && current ? current.db_dir : dir)
    fillFromCurrent(isActive ? current : null)
    setMsg(null)
  }

  const chooseDirectory = async (): Promise<void> => {
    setBusy('directory')
    try {
      const dir = await pickDirectory()
      if (dir && dbDirIdentity(dir) !== selectedDir) pickAccount(dir)
    } catch (err) {
      setMsg({ kind: 'err', text: (err as Error).message })
    } finally {
      setBusy('')
    }
  }

  const getDbKey = async (): Promise<void> => {
    setBusy('db')
    setMsg(null)
    try {
      const opts: { dbPath?: string; wechatInstallDir?: string } = { dbPath: dbDir.replace(/[/\\]+$/, '') + '/session/session.db' }
      if (installDir) opts.wechatInstallDir = installDir
      const result = await apiAutoGetDbKey(opts)
      if (!result.ok || !result.key) {
        setMsg({ kind: 'err', text: result.error ?? '没有获取到数据库密钥' })
        return
      }
      setDbKey(result.key)
      setMsg({ kind: 'ok', text: '已获取数据库密钥' })
    } catch (err) {
      setMsg({ kind: 'err', text: (err as Error).message })
    } finally {
      setBusy('')
    }
  }

  const getImgKey = async (): Promise<void> => {
    setBusy('img')
    setMsg(null)
    try {
      const result = await apiAutoGetImageKey({ accountDir: accountDirOf(dbDir) })
      if (!result.ok || !result.aesKey) {
        setMsg({ kind: 'err', text: result.error ?? '没有获取到图片密钥' })
        return
      }
      setImgAes(result.aesKey)
      if (typeof result.xorKey === 'number') setImgXor(String(result.xorKey))
      setMsg({ kind: 'ok', text: '已获取图片密钥' })
    } catch (err) {
      setMsg({ kind: 'err', text: (err as Error).message })
    } finally {
      setBusy('')
    }
  }

  const xor = imgXor.trim() === '' ? 136 : Number(imgXor)
  const xorValid = Number.isInteger(xor) && xor >= 0 && xor <= 255
  const ready = wxidFromDbDir(dbDir) !== '' && dbKey.trim() !== '' && imgAes.trim() !== '' && xorValid
  const locked = loading || busy !== ''
  const finish = async (): Promise<void> => {
    if (locked || !ready) return
    setBusy('save')
    setMsg(null)
    const patch = { db_dir: dbDir, db_enc_key: dbKey.trim(), image_aes_key: imgAes.trim(), image_xor_key: xor }
    try {
      const saved = await apiSaveWechatConfig({ patch })
      if (!saved.ok) {
        setMsg({ kind: 'err', text: saved.error ?? '保存失败' })
        return
      }
      if (current?.db_dir && configured(current) && currentDir !== selectedDir) {
        rememberAccountProfile({ wxid: choices.get(currentDir)?.wxid || wxidFromDbDir(current.db_dir), dbDir: current.db_dir, updatedAt: new Date().toISOString() })
      }
      setProfiles(rememberAccountProfile({ wxid: choices.get(selectedDir)?.wxid || wxidFromDbDir(dbDir), dbDir, updatedAt: new Date().toISOString() }))
      applyDataIdentityAfterSave(patch)
      onFinished()
    } catch (err) {
      setMsg({ kind: 'err', text: (err as Error).message })
    } finally {
      setBusy('')
    }
  }

  return (
    <div className={css.page}>
      <p className={css.lead}>选择要使用的微信账号，并配置数据库密钥和图片密钥。配置过的账号会保留在列表中；只会预填当前账号的密钥。</p>
      <section className={css.card}>
        <h2 className={css.cardTitle}>检测账号</h2>
        <div className={css.row}>
          <button type="button" className={css.btn} onClick={() => { void detect(true) }} disabled={locked || detecting}>
            {detecting ? '检测中…' : '检测本机微信账号'}
          </button>
          {runtimeCapabilities().dirPicker && <button type="button" className={css.btn} onClick={() => { void chooseDirectory() }} disabled={locked}>选择数据库目录…</button>}
          {installDir ? <span className={css.msg}>{installDir}</span> : null}
        </div>
        <div className={css.accounts}>
          {choices.size === 0 && <p className={css.msg}>{loading ? '正在读取当前配置…' : '还没有检测到账号。'}</p>}
          {[...choices].map(([dir, account]) => {
            const selected = dir === selectedDir
            const isActive = dir === currentDir
            return (
              <div key={dir} className={`${css.acct}${selected ? ` ${css.acctCurrent}` : ''}`}>
                <div className={css.acctMain}>
                  <span className={css.acctName}>{account.wxid}</span>
                  <span className={css.acctMeta}>{account.db_files !== undefined ? `${String(account.db_files)} 个库文件` : '库文件未知'}</span>
                  <span className={css.acctPath} title={account.db_dir}>{account.db_dir}</span>
                </div>
                <div className={css.side}>
                  {isActive && configured(current) ? <span className={css.tag}>已配置</span>
                    : profilesByDir.has(dir) ? <span className={css.tag}>曾配置</span> : null}
                  <button type="button" className={css.btn} onClick={() => { pickAccount(account.db_dir) }} disabled={selected || locked}>
                    {selected ? '当前选择' : '使用此账号'}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </section>
      <section className={css.card}>
        <h2 className={css.cardTitle}>数据库密钥</h2>
        <div className={css.row}>
          <input aria-label="数据库密钥" type="password" autoComplete="off" className={css.input} value={dbKey} onChange={(event) => { setDbKey(event.target.value) }} placeholder="64 位 hex，或点右侧自动获取" spellCheck={false} disabled={locked || !selectedDir} />
          <button type="button" className={css.btn} onClick={() => { void getDbKey() }} disabled={locked || !selectedDir}>
            {busy === 'db' ? '获取中…' : '自动获取'}
          </button>
        </div>
      </section>
      <section className={css.card}>
        <h2 className={css.cardTitle}>图片密钥</h2>
        <div className={css.row}>
          <input aria-label="图片 AES 密钥" type="password" autoComplete="off" className={css.input} value={imgAes} onChange={(event) => { setImgAes(event.target.value) }} placeholder="图片 AES 密钥" spellCheck={false} disabled={locked || !selectedDir} />
          <input aria-label="图片 XOR 字节" aria-invalid={!xorValid} className={css.input} style={{ flex: '0 0 88px' }} value={imgXor} onChange={(event) => { setImgXor(event.target.value) }} placeholder="XOR" spellCheck={false} disabled={locked || !selectedDir} />
          <button type="button" className={css.btn} onClick={() => { void getImgKey() }} disabled={locked || !selectedDir}>
            {busy === 'img' ? '获取中…' : '自动获取'}
          </button>
        </div>
        {!xorValid && <p className={css.msgErr}>XOR 须为 0 到 255 的整数。</p>}
      </section>
      {msg ? <p role={msg.kind === 'err' ? 'alert' : 'status'} className={`${css.msg}${msg.kind === 'err' ? ` ${css.msgErr}` : ''}`}>{msg.text}</p> : null}
      <div className={css.actions}>
        {onCancel && <button type="button" className={css.btn} onClick={onCancel} disabled={busy !== ''}>取消配置</button>}
        <button type="button" className={`${css.btn} ${css.btnPrimary}`} onClick={() => { void finish() }} disabled={!ready || locked}>
          {busy === 'save' ? '正在保存…' : submitLabel}
        </button>
      </div>
    </div>
  )
}
