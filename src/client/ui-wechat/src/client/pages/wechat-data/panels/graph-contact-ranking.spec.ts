import { describe, expect, it } from 'vitest'
import { rankGraphContacts } from './graph-contact-ranking.ts'
import type { GNode } from './graph-model.ts'

function node(id: string, intimacy?: number, kind: GNode['kind'] = 'person'): GNode {
  return { id, label: id, kind, intimacy, weight: 1, radius: 1, community: -1, x: 0, y: 0, vx: 0, vy: 0, fx: null, fy: null }
}

const ids = (items: readonly { id: string }[]): string[] => items.map(item => item.id)

describe('图谱侧栏的联系人排行', () => {
  it('只排行联系人，按互动量降序取前五，不重排原图节点', () => {
    const nodes = Object.freeze([
      node('低', 2), node('中', 50), node('高', 100), node('很高', 120), node('较高', 99), node('最高', 200),
      node('没有互动记录'), node('我', 900, 'self'), node('群', 800, 'group'), node('笔记', 700, 'note'),
    ])
    const before = ids(nodes)
    expect(ids(rankGraphContacts(nodes).topFriends)).toEqual(['最高', '很高', '高', '较高', '中'])
    expect(ids(nodes)).toEqual(before)
  })

  it('待破冰限 1–49 且互动少的优先，高优先级从 100 起且互动多的优先，各最多五位', () => {
    const weaker = [49, 40, 30, 20, 10, 1]
    const stronger = [100, 101, 102, 103, 104, 105]
    const nodes = [
      ...weaker.map(n => node(String(n), n)), ...stronger.map(n => node(String(n), n)),
      node('零', 0), node('冷', 50), node('温', 99), node('群', 500, 'group'), node('没有互动记录'),
    ]
    const { topSuggestions } = rankGraphContacts(nodes)
    expect(ids(topSuggestions.inactive)).toEqual(['1', '10', '20', '30', '40'])
    expect(ids(topSuggestions.important)).toEqual(['105', '104', '103', '102', '101'])
    const boundary = [node('0', 0), node('49', 49), node('50', 50), node('99', 99), node('100', 100)]
    expect(rankGraphContacts(boundary).topSuggestions).toEqual({
      inactive: [{ id: '49', label: '49', reason: '互动较少，建议破冰' }],
      important: [{ id: '100', label: '100', reason: '核心客户，重点维护' }],
    })
  })
})
