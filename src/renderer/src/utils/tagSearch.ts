import { match } from 'pinyin-pro'

const PINYIN_MATCH_OPTIONS = {
  v: true,
  insensitive: true
} as const

type MatchTier = 0 | 1 | 2

/**
 * 计算标签名称与查询词的匹配等级；不匹配返回 null。
 * 0: 原文前缀匹配，1: 原文子串/去空格匹配，2: 拼音/首字母/多音字匹配。
 */
function tagMatchTier(name: string, normalizedQuery: string, compactQuery: string): MatchTier | null {
  const lower = name.toLowerCase()
  if (lower.startsWith(normalizedQuery)) return 0
  if (lower.includes(normalizedQuery)) return 1
  if (compactQuery && lower.replace(/\s+/g, '').includes(compactQuery)) return 1
  const matched = match(name, normalizedQuery, PINYIN_MATCH_OPTIONS)
  if (Array.isArray(matched) && matched.length > 0) return 2
  return null
}

/**
 * 判断单个标签名称是否匹配查询词（支持原文与拼音/简拼）。
 */
export function matchesTagQuery(name: string, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  return tagMatchTier(name, q, q.replace(/\s+/g, '')) !== null
}

/**
 * 按查询词过滤标签并按匹配优先级分桶排序（保持各桶内原有顺序）。
 */
export function filterTagsByQuery<T extends { readonly name: string }>(tags: readonly T[], rawQuery: string): T[] {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return [...tags]
  const compact = q.replace(/\s+/g, '')
  const buckets: [T[], T[], T[]] = [[], [], []]
  for (const tag of tags) {
    const tier = tagMatchTier(tag.name, q, compact)
    if (tier !== null) {
      buckets[tier].push(tag)
    }
  }
  return [...buckets[0], ...buckets[1], ...buckets[2]]
}
