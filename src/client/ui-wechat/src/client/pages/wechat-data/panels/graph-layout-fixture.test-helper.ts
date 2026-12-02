import type { BuiltGraph, GNode } from './graph-model.ts'

export function graphFixture(count: number): BuiltGraph {
  const nodes: GNode[] = Array.from({ length: count }, (_, i) => ({
    id: `n:${i}`, label: `Fixture ${i}`, kind: 'note', weight: 1, radius: 8, community: 0,
    x: 0, y: 0, vx: 0, vy: 0, fx: null, fy: null,
  }))
  return {
    nodes, communityCount: 1, kindCounts: { note: count },
    edges: Array.from({ length: count - 1 }, (_, i) => ({
      source: `n:${i}`, target: `n:${i + 1}`, weight: 1, dist: 100, kind: 'common',
    })),
  }
}
