import type { CategoryProposalVO } from '@shared/api'

export type ProposalVariant = 'plan' | 'create' | 'move' | 'copy'
export type ProposalEntry = CategoryProposalVO['entries'][number]

export interface ProposalRow {
  entry: ProposalEntry
  parts: string[]
  label: string
  isMove: boolean
  isCopy: boolean
}

export interface ProposalGroup {
  parent: string
  rows: ProposalRow[]
}

export function resolveProposalVariant(plan: CategoryProposalVO): ProposalVariant {
  if (plan.analysisCount > 0) return 'plan'
  const firstKind = plan.entries[0]?.kind
  if (firstKind === 'copy') return 'copy'
  if (firstKind === 'move') return 'move'
  return 'create'
}

export function proposalTitle(variant: ProposalVariant): string {
  switch (variant) {
    case 'plan':
      return '按标签规划类目录'
    case 'copy':
      return '复制图片到类目录'
    case 'move':
      return '迁移类目录'
    case 'create':
      return '创建类目录'
  }
}

function splitPath(path: string): string[] {
  const parts = path.split(/[\\/]+/u).filter(Boolean)
  return parts.length ? parts : [path]
}

export function groupProposalEntries(plan: CategoryProposalVO): ProposalGroup[] {
  const grouped = new Map<string, ProposalRow[]>()
  for (const entry of plan.entries) {
    const parts = splitPath(entry.path)
    const leaf = parts[parts.length - 1] ?? entry.path
    const isMove = entry.kind === 'move' || Boolean(entry.from)
    const isCopy = entry.kind === 'copy'
    const parent = plan.analysisCount > 0 ? parts.slice(0, -1).join(' / ') : ''
    const row: ProposalRow = isMove
      ? {
          entry,
          parts: [entry.from ? `${entry.from} → ${entry.path}` : entry.path],
          label: entry.from ? `${entry.from} → ${entry.path}` : entry.path,
          isMove: true,
          isCopy: false
        }
      : plan.analysisCount > 0
        ? { entry, parts: [leaf], label: leaf, isMove: false, isCopy: false }
        : { entry, parts, label: entry.path, isMove: false, isCopy }
    const rows = grouped.get(parent) ?? []
    rows.push(row)
    grouped.set(parent, rows)
  }
  return [...grouped]
    .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
    .map(([parent, rows]) => ({ parent, rows }))
}
