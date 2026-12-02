/** HTTPS GET with DNS pinning: validation and connect use the SAME public IP.
 * The attachment helper's hostname/IP deny rules are reused, not its re-resolving fetch.
 * No cookies, proxy credentials, custom model-provided headers, or write methods.
 */
import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { isIP } from 'node:net'
import { isBlockedAttachmentHost } from '../message-list-attachments.ts'

export interface PublicAddress { address: string; family: number }
export type ReplyLookup = (host: string) => Promise<PublicAddress[]>
/** 整次读取的上限。原先 6.5 秒会在 Windows 上和「地址不通」叠在一起，界面只看到约 8 秒超时。 */
const TOTAL_MS = 15000
/** 单个地址迟迟建不起连接就换下一个，避免死地址吃掉整段时间。 */
const CONNECT_MS = 4000
/**
 * 先只要 IPv4。Windows 的 getaddrinfo 会等 AAAA，DNS 不答时一次就能卡满大约 8 秒，
 * 工具在这之前就被掐掉，天气、热榜、节假日会一起表现为超时。
 */
const defaultLookup: ReplyLookup = async host => {
  const v4 = await lookup(host, { all: true, family: 4, verbatim: true }).catch(() => [] as PublicAddress[])
  if (v4.length > 0) return v4
  return lookup(host, { all: true, family: 6, verbatim: true })
}
function preferReachable(list: readonly PublicAddress[]): PublicAddress[] {
  const v4 = list.filter(item => item.family === 4)
  const v6 = list.filter(item => item.family === 6)
  return [...v4, ...v6].slice(0, 4)
}
function connectFailed(error: unknown): boolean {
  if (error instanceof Error && error.message.startsWith('public_')) return false
  const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : ''
  return /^(?:ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|ECONNABORTED|EPIPE|ABORT_ERR)$/.test(code)
}
/** Node 有时用两个参数调用 lookup，开启 Happy Eyeballs 时还会要地址数组。两种都接住。 */
function pinLookup(address: PublicAddress) {
  return (_host: string, opts: unknown, done?: (err: NodeJS.ErrnoException | null, address: string | PublicAddress[], family?: number) => void): void => {
    const callback = typeof opts === 'function'
      ? opts as (err: NodeJS.ErrnoException | null, address: string | PublicAddress[], family?: number) => void
      : done
    if (callback === undefined) return
    const all = typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all === true
    if (all) callback(null, [{ address: address.address, family: address.family }])
    else callback(null, address.address, address.family)
  }
}
export function throwIfReplyAborted(signal: AbortSignal): void {
  if (signal.aborted) throw Object.assign(new Error('回复生成已取消或超时'), { code: 'reply_aborted' })
}
export function abortableReply<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // Work may have synchronously triggered cancellation before this wrapper runs.
  work.catch(() => undefined)
  throwIfReplyAborted(signal)
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(Object.assign(new Error('回复生成已取消或超时'), { code: 'reply_aborted' }))
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort)).catch(() => undefined)
  })
}
/** Exported pure boundary for contract tests; no runtime option can disable it. */
export async function resolveReplyPublicUrl(raw: string, resolve: ReplyLookup = defaultLookup): Promise<{ url: URL; address: PublicAddress; addresses: PublicAddress[] }> {
  const url = new URL(raw)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (raw.length > 2048 || url.protocol !== 'https:' || url.username || url.password
    || (url.port !== '' && url.port !== '443') || isBlockedAttachmentHost(host)) {
    throw new Error('public_url_blocked')
  }
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host)
  if (!addresses.length || addresses.some(a => !isIP(a.address) || isBlockedAttachmentHost(a.address))) throw new Error('public_dns_blocked')
  const ordered = preferReachable(addresses)
  if (ordered.length === 0) throw new Error('public_dns_blocked')
  return { url, address: ordered[0]!, addresses: ordered }
}

function openPinnedGet(
  url: URL,
  address: PublicAddress,
  signal: AbortSignal,
  headers: Record<string, string> | undefined,
  hop: number,
  redirects: number,
): Promise<{ text: string; contentType: string; location?: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'GET', signal, agent: false, family: address.family,
      servername: url.hostname,
      lookup: pinLookup(address),
      headers: { 'user-agent': 'SuperTime-ReplyTools/1.0', accept: 'application/json,text/html,text/plain;q=0.8', 'accept-encoding': 'identity', ...headers },
    }, res => {
      if (typeof req.setTimeout === 'function') req.setTimeout(0)
      const status = res.statusCode ?? 0
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = res.headers.location
        res.destroy()
        if (!location || hop >= redirects) { reject(new Error('public_redirect_limit')); return }
        const next = new URL(location, url)
        // Never forward provider credentials across an origin boundary.
        if (next.origin !== url.origin && (headers || url.searchParams.has('apikey'))) { reject(new Error('public_redirect_credentials')); return }
        resolve({ text: '', contentType: '', location: next.toString() }); return
      }
      if (status < 200 || status >= 300) { res.destroy(); reject(new Error('public_http_' + String(status))); return }
      const contentType = String(res.headers['content-type'] ?? '').toLowerCase()
      if (!/^(application\/(?:json|[^;]+\+json|xhtml\+xml)|text\/(?:plain|html))(?:;|$)/.test(contentType)) {
        res.destroy(); reject(new Error('public_content_type')); return
      }
      if (Number(res.headers['content-length'] ?? 0) > 65536 || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
        res.destroy(); reject(new Error('public_body_limit')); return
      }
      const chunks: Buffer[] = []; let bytes = 0
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > 65536) { res.destroy(new Error('public_body_limit')); return }
        chunks.push(chunk)
      })
      res.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), contentType }))
      res.on('error', reject)
    })
    // 模拟请求没有 setTimeout；真连接上用来丢掉迟迟建不起来的那一个地址。
    if (typeof req.setTimeout === 'function') {
      req.setTimeout(CONNECT_MS, () => { req.destroy(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })) })
    }
    req.on('error', reject)
    req.end()
  })
}

export async function readReplyPublicHttps(raw: string, options: {
  signal: AbortSignal; headers?: Record<string, string>; maxRedirects?: number
}): Promise<{ text: string; contentType: string }> {
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  options.signal.addEventListener('abort', abort, { once: true })
  if (options.signal.aborted) abort()
  const timer = setTimeout(abort, TOTAL_MS)
  const signal = controller.signal
  try {
    let current = raw
    const redirects = Math.min(3, Math.max(0, options.maxRedirects ?? 3))
    for (let hop = 0; ; hop++) {
      throwIfReplyAborted(signal)
      const { url, addresses } = await abortableReply(resolveReplyPublicUrl(current), signal)
      throwIfReplyAborted(signal)
      let failure: unknown
      for (const address of addresses) {
        throwIfReplyAborted(signal)
        try {
          const response = await openPinnedGet(url, address, signal, options.headers, hop, redirects)
          if (!response.location) return response
          current = response.location
          failure = undefined
          break
        } catch (error) {
          failure = error
          if (!connectFailed(error) || signal.aborted) throw error
        }
      }
      if (failure !== undefined) throw failure
    }
  } finally {
    clearTimeout(timer); options.signal.removeEventListener('abort', abort)
  }
}
