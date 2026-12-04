import { describe, expect, it } from 'vitest'
import { previewLocalTool } from '../src/query/local-tool-preview.ts'

const httpInput = {
  kind: 'http' as const,
  httpUrl: 'https://etc.hnjt.com.cn/issue-v3/etc-issue-order/certify',
  httpResultPath: 'data.result',
  httpResultLabels: { '0': '可办理（具备开通ETC资格）', '*': '未办理' },
  httpParams: [
    { name: 'vehiclePlate', description: '车牌', required: true },
    { name: 'vehiclePlateColor', description: '颜色', required: true, enumValues: ['BLUE'] },
  ],
}

describe('自建工具试运行', () => {
  it('公开查询按手填参数打一次，并带上结果说明', async () => {
    const seen: string[] = []
    const result = await previewLocalTool('', {
      ...httpInput,
      args: { vehiclePlate: '湘A12345', vehiclePlateColor: 'BLUE' },
    }, async (url) => {
      seen.push(url)
      return {
        text: JSON.stringify({ data: { result: '0', info: '湘A12345未办理' } }),
        contentType: 'application/json',
      }
    })
    expect(seen[0]).toContain('vehiclePlate=%E6%B9%98A12345')
    expect(seen[0]).toContain('vehiclePlateColor=BLUE')
    expect(result.ok).toBe(true)
    expect(result.text).toContain('可办理（具备开通ETC资格）')
    expect(result.text).toContain('湘A12345未办理')
  })

  it('参数没填全时不发出请求', async () => {
    const result = await previewLocalTool('', httpInput, async () => {
      throw new Error('不应发出请求')
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('参数没填全')
  })

  it('固定回答直接返回那段文字', async () => {
    const result = await previewLocalTool('', { kind: 'answer', answer: '回款是已确认付款。' })
    expect(result).toEqual({ ok: true, text: '回款是已确认付款。' })
  })
})
