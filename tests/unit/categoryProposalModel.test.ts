import { describe, expect, it } from 'vitest'
import type { CategoryProposalVO } from '@shared/api'
import { groupProposalEntries, proposalTitle, resolveProposalVariant } from '../../src/renderer/src/utils/categoryProposalModel'

function makePlan(partial: Partial<CategoryProposalVO>): CategoryProposalVO {
  return {
    id: 1,
    status: 'pending',
    started: false,
    analysisCount: 0,
    scope: null,
    entries: [],
    ...partial
  }
}

describe('categoryProposalModel', () => {
  it('按标签规划类目录：正确分组且保留计数与叶子名', () => {
    const plan = makePlan({
      analysisCount: 10,
      entries: [
        { kind: 'create', path: '作品\\蔚蓝档案', count: 5 },
        { kind: 'create', path: '角色\\阿罗娜', count: 1 },
        { kind: 'create', path: '作品\\原神', count: 1 }
      ]
    })
    const variant = resolveProposalVariant(plan)
    expect(variant).toBe('plan')
    expect(proposalTitle(variant)).toBe('按标签规划类目录')
    expect(groupProposalEntries(plan)).toEqual([
      {
        parent: '角色',
        rows: [{ entry: { kind: 'create', path: '角色\\阿罗娜', count: 1 }, parts: ['阿罗娜'], label: '阿罗娜', isMove: false, isCopy: false }]
      },
      {
        parent: '作品',
        rows: [
          { entry: { kind: 'create', path: '作品\\蔚蓝档案', count: 5 }, parts: ['蔚蓝档案'], label: '蔚蓝档案', isMove: false, isCopy: false },
          { entry: { kind: 'create', path: '作品\\原神', count: 1 }, parts: ['原神'], label: '原神', isMove: false, isCopy: false }
        ]
      }
    ])
  })

  it('创建类目录：拆分多级路径用于书签面包屑展示', () => {
    const plan = makePlan({
      entries: [{ kind: 'create', path: '角色\\符玄' }]
    })
    const variant = resolveProposalVariant(plan)
    expect(variant).toBe('create')
    expect(proposalTitle(variant)).toBe('创建类目录')
    expect(groupProposalEntries(plan)).toEqual([
      {
        parent: '',
        rows: [{ entry: { kind: 'create', path: '角色\\符玄' }, parts: ['角色', '符玄'], label: '角色\\符玄', isMove: false, isCopy: false }]
      }
    ])
  })

  it('迁移类目录：保留原始源路径与目标路径文案', () => {
    const plan = makePlan({
      entries: [{ kind: 'move', from: 'A\\B', path: 'C\\D\\B' }]
    })
    const variant = resolveProposalVariant(plan)
    expect(variant).toBe('move')
    expect(proposalTitle(variant)).toBe('迁移类目录')
    expect(groupProposalEntries(plan)).toEqual([
      {
        parent: '',
        rows: [{ entry: { kind: 'move', from: 'A\\B', path: 'C\\D\\B' }, parts: ['A\\B → C\\D\\B'], label: 'A\\B → C\\D\\B', isMove: true, isCopy: false }]
      }
    ])
  })

  it('复制图片到类目录：标记 isCopy 并拆分目标路径分段', () => {
    const plan = makePlan({
      entries: [{ kind: 'copy', path: '主题\\风景', count: 8 }]
    })
    const variant = resolveProposalVariant(plan)
    expect(variant).toBe('copy')
    expect(proposalTitle(variant)).toBe('复制图片到类目录')
    expect(groupProposalEntries(plan)).toEqual([
      {
        parent: '',
        rows: [{ entry: { kind: 'copy', path: '主题\\风景', count: 8 }, parts: ['主题', '风景'], label: '主题\\风景', isMove: false, isCopy: true }]
      }
    ])
  })
})
