export type CommandGroup = '视图' | '目录' | '标签' | '对话' | '操作'

export const COMMAND_GROUPS: readonly CommandGroup[] = ['视图', '目录', '标签', '对话', '操作']

export interface CommandItem {
  id: string
  group: CommandGroup
  label: string
  keywords?: string[]
  icon?: string
  run: () => void | Promise<void>
}

const GROUP_RANK = new Map<CommandGroup, number>(COMMAND_GROUPS.map((g, i) => [g, i]))

// 按单串匹配程度打分：精确 > 前缀 > 连续子串 > 离散字符顺序；未命中返回 0
function scoreText(query: string, rawText: string): number {
  const text = rawText.trim().toLowerCase()
  if (!text || !query) return 0

  if (text === query) {
    return 10000
  }
  if (text.startsWith(query)) {
    const extra = Math.min(400, text.length - query.length)
    return 8000 - extra
  }

  const subIdx = text.indexOf(query)
  if (subIdx > 0) {
    const posPenalty = Math.min(400, subIdx * 4)
    const extraPenalty = Math.min(400, text.length - query.length)
    return 5000 - posPenalty - extraPenalty
  }

  // 离散字符顺序匹配：记录相邻命中与跨度，约束在 [200, 2000] 内避免越级
  let qi = 0
  let first = -1
  let prev = -1
  let consecutive = 0
  for (let i = 0; i < text.length && qi < query.length; i++) {
    if (text[i] === query[qi]) {
      if (first === -1) first = i
      if (prev !== -1 && i === prev + 1) consecutive++
      prev = i
      qi++
    }
  }
  if (qi < query.length) return 0

  const span = prev - first + 1
  const compactness = Math.max(0, 600 - (span - query.length) * 18)
  const startBonus = Math.max(0, 300 - first * 12)
  const seqBonus = Math.min(800, consecutive * 90)
  return Math.min(2000, Math.max(200, 300 + compactness + startBonus + seqBonus))
}

/**
 * 计算命令项与查询词的匹配分（大小写不敏感，支持同时匹配 label 与 keywords）。
 * 评分严格满足：精确/前缀 > 连续子串 > 离散字符顺序；同级下 label 命中优先于 keywords。
 */
export function scoreCommand(query: string, item: Pick<CommandItem, 'label' | 'keywords'>): number {
  const q = query.trim().toLowerCase()
  if (!q) return 0

  const labelScore = scoreText(q, item.label)
  // 同级内让 label 命中高于 keyword 命中，同时不越过上一档门槛
  const weightedLabel = labelScore > 0 ? labelScore + (labelScore >= 10000 ? 500 : labelScore >= 7600 ? 500 : labelScore >= 4200 ? 900 : 1000) : 0

  let bestKw = 0
  if (item.keywords?.length) {
    for (const kw of item.keywords) {
      const s = scoreText(q, kw)
      if (s > bestKw) bestKw = s
    }
  }

  return Math.max(weightedLabel, bestKw)
}

/**
 * 过滤并排序命令列表；空查询时按分组顺序返回常用项前 limit 条。
 */
export function filterCommands(items: readonly CommandItem[], query: string, limit = 24): CommandItem[] {
  if (limit <= 0 || items.length === 0) return []
  const q = query.trim()

  if (!q) {
    const grouped = items
      .map((item, index) => ({ item, index, rank: GROUP_RANK.get(item.group) ?? COMMAND_GROUPS.length }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .slice(0, limit)
    return grouped.map((entry) => entry.item)
  }

  const scored: Array<{ item: CommandItem; score: number; rank: number; index: number }> = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const score = scoreCommand(q, item)
    if (score > 0) {
      scored.push({
        item,
        score,
        rank: GROUP_RANK.get(item.group) ?? COMMAND_GROUPS.length,
        index: i
      })
    }
  }

  scored.sort((a, b) => b.score - a.score || a.rank - b.rank || a.index - b.index)
  return scored.slice(0, limit).map((entry) => entry.item)
}
