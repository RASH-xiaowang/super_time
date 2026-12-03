/**
 * 公开查询：保存时卡住地址，调用时只发出声明过的参数。
 * @vitest-environment node
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateCustomTool } from '../src/query/custom-tools.ts'
import { deleteCustomTool, readToolConfig } from '../src/query/tool-config-store.ts'
import { executeHttpLookup, loadEnabledHttpLookups } from '../src/query/http-lookup-tools.ts'
import type { HttpLookupTool } from '../src/query/http-lookup-tools.ts'

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function dataRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'wx-http-lookup-'))
  scratch.push(root)
  const decrypted = join(root, 'wechat-data', 'decrypted')
  mkdirSync(decrypted, { recursive: true })
  return decrypted
}

function etcInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'city_lookup',
    title: '城市查询',
    description: '用户明确要查这个城市接口时调用，只传城市名。',
    kind: 'http',
    httpUrl: 'https://example.com/lookup',
    httpParams: [{ name: 'city', description: '城市名', required: true }],
    httpResultPath: 'data.name',
    httpResultLabels: { '*': '未识别' },
    ...overrides,
  }
}

describe('公开查询的保存边界', () => {
  it('拒绝内网、明文和自带查询串', () => {
    expect(validateCustomTool({ ...etcInput({ httpUrl: 'http://example.com/lookup' }) } as never).error).toContain('HTTPS')
    expect(validateCustomTool({ ...etcInput({ httpUrl: 'https://127.0.0.1/lookup' }) } as never).error).toContain('内网')
    expect(validateCustomTool({ ...etcInput({ httpUrl: 'https://example.com/lookup?token=1' }) } as never).error).toContain('查询串')
    expect(validateCustomTool({ ...etcInput({ httpUrl: 'https://user:pass@example.com/lookup' }) } as never).error).toContain('账号')
  })

  it('湖南高速 ETC 只安装一次，删掉后不会自动回来', () => {
    const dir = dataRoot()
    const first = loadEnabledHttpLookups(dir)
    expect(first.map((tool) => tool.name)).toEqual(['hunan_etc'])
    expect(first[0]?.url).toBe('https://etc.hnjt.com.cn/issue-v3/etc-issue-order/certify')
    expect(loadEnabledHttpLookups(dir)).toHaveLength(1)
    expect(deleteCustomTool(dir, 'hunan_etc')).toBe(true)
    expect(loadEnabledHttpLookups(dir)).toEqual([])
    expect(readToolConfig(dir).custom).toEqual([])
  })
})

describe('公开查询的执行', () => {
  it('只把声明的参数发到固定地址，并把 result 译成中文', async () => {
    const dir = dataRoot()
    const tool = loadEnabledHttpLookups(dir)[0] as HttpLookupTool
    let seen = ''
    const result = await executeHttpLookup(tool, {
      vehiclePlate: '湘A12345',
      vehiclePlateColor: 'BLUE',
    }, new AbortController().signal, async (url) => {
      seen = url
      return {
        text: JSON.stringify({ success: true, data: { result: '0', info: '湘A12345未办理' } }),
        contentType: 'application/json',
      }
    })
    expect(seen).toBe('https://etc.hnjt.com.cn/issue-v3/etc-issue-order/certify?vehiclePlate=%E6%B9%98A12345&vehiclePlateColor=BLUE')
    expect(result.ok).toBe(true)
    expect(result.data).toMatchObject({
      value: '0',
      label: '可办理（具备开通ETC资格）',
      info: '湘A12345未办理',
    })
  })

  it('颜色不在枚举里时不发请求', async () => {
    const dir = dataRoot()
    const tool = loadEnabledHttpLookups(dir)[0] as HttpLookupTool
    let called = false
    const result = await executeHttpLookup(tool, {
      vehiclePlate: '湘A12345',
      vehiclePlateColor: 'GREEN',
    }, new AbortController().signal, async () => {
      called = true
      return { text: '{}', contentType: 'application/json' }
    })
    expect(called).toBe(false)
    expect(result.ok).toBe(false)
    expect(result.code).toBe('invalid_tool_arguments')
  })
})
