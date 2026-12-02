import { describe, expect, it } from 'vitest'
import { parseReleaseNotes } from './update-release-notes.ts'

describe('更新说明解析', () => {
  it('HTML 标题和列表不再把标签留在正文里', () => {
    const view = parseReleaseNotes([
      '<h2>新增</h2>',
      '<ul><li>新消息先由任务队列领取。</li><li>没有任务领取时才交给 AI 回复。</li></ul>',
      '<h2>改进</h2>',
      '<ul><li>大约 20 个字就可以分成下一条。</li></ul>',
      '<p>安装包：<code>Super-Time-Setup-1.4.6.exe</code>（Windows 10/11 x64）</p>',
    ].join(''))
    expect(view.sections).toEqual([
      {
        title: '新增',
        items: ['新消息先由任务队列领取。', '没有任务领取时才交给 AI 回复。'],
      },
      {
        title: '改进',
        items: ['大约 20 个字就可以分成下一条。'],
      },
    ])
    expect(view.notes).toEqual(['安装包：Super-Time-Setup-1.4.6.exe（Windows 10/11 x64）'])
    expect(JSON.stringify(view)).not.toContain('<h2>')
    expect(JSON.stringify(view)).not.toContain('<li>')
  })

  it('Markdown 说明同样收成标题和条目', () => {
    const view = parseReleaseNotes('## 新增\n- 第一条\n\n普通附注')
    expect(view.sections[0]).toEqual({ title: '新增', items: ['第一条'] })
    expect(view.notes).toEqual(['普通附注'])
  })
})
