/**
 * 可以离开网关线程的纯任务：扫磁盘、扫进程内存、校验一把密钥。
 * 不打开网关正在用的数据库连接，也不写 keys.json。
 */
import { detectWechatAccounts, weixinInstallPath, weixinVersion } from '../config/detect.ts'
import { recoverDbKeyV4 } from './db-key-v4.ts'
import { verifyDatabaseKey } from './db-key-verify.ts'
import { scanImageKeyOnce } from './image-key-memory-scan.ts'
import { scanV2Templates, trustedXorForVerifiedAesKey } from './image-key-resolver.ts'
import { findWechatPid, scanDllInternalKey } from './wechat-process.ts'
import type { DbKeyResult } from './types.ts'

export interface DetectAccountsJob {
  accounts: ReturnType<typeof detectWechatAccounts>
  total: number
  install_dir?: string
  version?: string
}

export interface ScanImageKeyJob {
  ok: true
  aesKey: string
  xorKey: number
  templatePath: string
}

function detectJob(): DetectAccountsJob {
  const accounts = detectWechatAccounts()
  const installDir = weixinInstallPath()
  const version = installDir ? weixinVersion(installDir) : ''
  const value: DetectAccountsJob = { accounts, total: accounts.length }
  if (installDir) value.install_dir = installDir
  if (version) value.version = version
  return value
}

async function recoverJob(args: { dbFilePath?: string; wechatInstallDir?: string }): Promise<DbKeyResult> {
  const pid = findWechatPid()
  if (pid === null) return { ok: false, error: '未检测到运行中的微信进程（Weixin.exe/WeChat.exe）' }
  const internal = scanDllInternalKey(args.wechatInstallDir)
  return recoverDbKeyV4(pid, args.dbFilePath ?? '', internal)
}

async function imageJob(args: { pid?: number; accountDir?: string }): Promise<ScanImageKeyJob | { ok: false; error: string }> {
  const accountDir = args.accountDir ?? ''
  const templateScan = scanV2Templates(accountDir)
  if (templateScan.templates.length === 0) {
    return { ok: false, error: '未找到 V2 图片模板（_t.dat），无法验证图片密钥' }
  }
  const pid = args.pid ?? 0
  const match = await scanImageKeyOnce(pid, templateScan)
  if (match === null) return { ok: false, error: '进程内存中未找到通过 V2 验证的图片 AES 密钥' }
  const xorKey = trustedXorForVerifiedAesKey(match.aesKey, templateScan) ?? 0
  return { ok: true, aesKey: match.aesKey, xorKey, templatePath: match.templatePath }
}

function verifyJob(args: { dbPath?: string; encKeyHex?: string }) {
  return verifyDatabaseKey(args.dbPath ?? '', args.encKeyHex ?? '')
}

/** 在当前线程执行一个扫描任务。测试和线程起不来时走这里。 */
export async function executeScan(name: string, args: unknown): Promise<unknown> {
  const payload = (args ?? {}) as Record<string, unknown>
  if (name === 'detectWechatAccounts') return detectJob()
  if (name === 'recoverDbKey') {
    return recoverJob({
      dbFilePath: typeof payload.dbFilePath === 'string' ? payload.dbFilePath : '',
      wechatInstallDir: typeof payload.wechatInstallDir === 'string' ? payload.wechatInstallDir : '',
    })
  }
  if (name === 'scanImageKey') {
    return imageJob({
      pid: typeof payload.pid === 'number' ? payload.pid : 0,
      accountDir: typeof payload.accountDir === 'string' ? payload.accountDir : '',
    })
  }
  if (name === 'verifyDatabaseKey') {
    return verifyJob({
      dbPath: typeof payload.dbPath === 'string' ? payload.dbPath : '',
      encKeyHex: typeof payload.encKeyHex === 'string' ? payload.encKeyHex : '',
    })
  }
  throw new Error('未知线程任务: ' + name)
}
