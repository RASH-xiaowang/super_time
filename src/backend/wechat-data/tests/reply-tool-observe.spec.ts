/**
 * 工具调用留痕只保留可读的参数和结果摘要。
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest'
import { toolCallArgumentsText, toolCallResultText } from '../src/query/reply-tools/observe.ts'

describe('工具调用留痕摘要', () => {
  it('参数按字段展开，结果优先取办理资格字段', () => {
    expect(toolCallArgumentsText('{"vehiclePlate":"湘A12345","vehiclePlateColor":"BLUE"}')).toBe(
      'vehiclePlate: 湘A12345\nvehiclePlateColor: BLUE',
    )
    expect(toolCallResultText({
      value: '0',
      label: '可办理（具备开通ETC资格）',
      info: '湘A12345未办理',
      body: '{"success":true}',
    })).toBe('value: 0\nlabel: 可办理（具备开通ETC资格）\ninfo: 湘A12345未办理')
  })

  it('空参数不记', () => {
    expect(toolCallArgumentsText('{}')).toBe('')
    expect(toolCallArgumentsText('')).toBe('')
  })
})
