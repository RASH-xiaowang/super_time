import type { GNode } from './graph-model.ts'

interface ContactSuggestion {
  id: string
  label: string
  reason: string
}

export interface GraphContactRanking {
  /** 亲密度最高的节点（不含群组与「我」）。 */
  topFriends: readonly GNode[]
  topSuggestions: { inactive: readonly ContactSuggestion[]; important: readonly ContactSuggestion[] }
}

const RANK_LIMIT = 5
const intimacy = (node: GNode): number => node.intimacy ?? 0
const mostActiveFirst = (a: GNode, b: GNode): number => intimacy(b) - intimacy(a)

/** 按互动量生成图谱侧栏的联系人排行和经营建议；不改动图谱的节点顺序。 */
export function rankGraphContacts(nodes: readonly GNode[]): GraphContactRanking {
  const contacts = nodes.filter(node => node.kind === 'person')
  const suggestion = ({ id, label }: GNode, reason: string): ContactSuggestion => ({ id, label, reason })
  return {
    topFriends: contacts.slice().sort(mostActiveFirst).slice(0, RANK_LIMIT),
    topSuggestions: {
      // 待破冰：有互动，但亲密度低；从互动最少的人开始。
      inactive: contacts.filter(node => intimacy(node) > 0 && intimacy(node) < 50)
        .sort((a, b) => mostActiveFirst(b, a)).slice(0, RANK_LIMIT)
        .map(node => suggestion(node, '互动较少，建议破冰')),
      // 高优先级：亲密度至少 100；从互动最多的人开始。
      important: contacts.filter(node => intimacy(node) >= 100)
        .sort(mostActiveFirst).slice(0, RANK_LIMIT)
        .map(node => suggestion(node, '核心客户，重点维护')),
    },
  }
}
