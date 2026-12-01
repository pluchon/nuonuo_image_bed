// 按这句话找最相关的几条记忆（第④层）：有向量时用 pgvector 余弦相似度与字面重合度加权，否则按相邻两字重合度降级
import { findMemorySimilarities, findValidMemories, type AiMemoryEntity } from '../../repositories/aiMemoryRepository'
import { queryVector } from './embeddingService'

// 一次最多带几条
const TOP = 5
const QUERY_VECTOR_LRU_LIMIT = 64

const queryVectorCache = new Map<string, number[]>()

const MEMORY_OR_SEARCH_INTENT_RE =
  /(?:记得|记忆|偏好|习惯|喜欢|讨厌|爱吃|不吃|名字|叫什么|忘掉|别记|找|搜|翻|壁纸|头像|立绘|插画|图库|目录|标签|相似|代码|翻译|联网|查一下|搜一下|为什么|怎么|什么)/u

const PURE_CHATTER_RE =
  /^(?:你好|您好|哈喽|嗨|早|早安|早上好|中午好|下午好|晚上好|晚安|在吗|在不在|拜拜|再见|谢谢(?:诺诺)?|多谢|感谢|辛苦了|加油|抱抱|摸摸头|贴贴|哈哈+|嘿嘿+|呵呵+|嗯+|哦+|好[的呀哒吧]?|行[吧好]?|是[吗啊呀]?|对[呀啊]?|没[事问题]|可以|收到|明白|了解|知道|杂鱼|臭杂鱼|笨蛋|小鬼|诺诺|啊这|(?:今天)?好累|累死了|(?:最|好)?喜欢你了?|真可爱|好可爱|超可爱|你真棒|你最好了|不许笑|别搞|真不错|太棒了?|笑死(?:我了?)?|无聊(?:死了)?|好无聊|不理你了?|吃了吗|睡了吗|在干嘛|干嘛呢|怎么了|没事吧|挺好的|还可以|一般般|hi|hello|hey|ok|okay|thanks|thx|good\s*(?:morning|night))$/iu

const HAS_WORD_CHAR_RE = /[\p{L}\p{N}]/u
const ONLY_DIGITS_RE = /^\d+$/
const TRAILING_PARTICLE_RE = /[啊呀啦呢吧哦嘛哈喵~～]+$/gu

/** 判定本轮发言是否需要发起云端向量检索；短寒暄、纯语气词/表情与无实体/偏好意图的短闲聊跳过云端检索 */
export function shouldQueryMemoryVector(question: string): boolean {
  const trimmed = question.trim()
  if (!trimmed) return false
  const stripped = trimmed.replace(/[\s\p{P}\p{S}]+/gu, '')
  if (!stripped || !HAS_WORD_CHAR_RE.test(stripped) || ONLY_DIGITS_RE.test(stripped)) {
    return false
  }
  const normalized = stripped.replace(TRAILING_PARTICLE_RE, '')
  if (!normalized || ONLY_DIGITS_RE.test(normalized)) {
    return false
  }
  const chars = Array.from(normalized)
  if (chars.length <= 1) {
    return false
  }
  if (PURE_CHATTER_RE.test(normalized)) {
    return false
  }
  if (chars.length <= 6 && !MEMORY_OR_SEARCH_INTENT_RE.test(trimmed)) {
    // 含实体/话题词（如“海边”“甘雨”）仍允许向量召回；仅对明确口语短句/感叹（如“最喜欢你了”“谢谢诺诺”）放行跳过
    if (/^(?:最喜欢|好喜欢|喜欢你|谢谢|多谢|你真|你好|晚安|早上|中午|下午|晚上|怎么|干嘛|没事)/u.test(normalized)) {
      return false
    }
  }
  return true
}

async function cachedQueryVector(question: string): Promise<number[] | null> {
  const key = question.trim()
  const hit = queryVectorCache.get(key)
  if (hit) {
    queryVectorCache.delete(key)
    queryVectorCache.set(key, hit)
    return hit
  }
  const vec = await queryVector(key).catch(() => null)
  if (!vec) return null
  if (queryVectorCache.size >= QUERY_VECTOR_LRU_LIMIT) {
    const oldestKey = queryVectorCache.keys().next().value
    if (oldestKey !== undefined) queryVectorCache.delete(oldestKey)
  }
  queryVectorCache.set(key, vec)
  return vec
}

// 相邻两字切词（中文按字，英文按小写）
function bigrams(s: string): Set<string> {
  const chars = Array.from(s.toLowerCase().replace(/\s+/g, ''))
  const out = new Set<string>()
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(chars[i] + chars[i + 1])
  }
  return out
}

// 和这句话最相关的记忆；明说的偏好（preference）即使不相关也优先带上几条
export async function relevantMemories(question: string): Promise<AiMemoryEntity[]> {
  const all = await findValidMemories()
  const hasEmbeddings = all.some((m) => Array.isArray(m.embedding) && m.embedding.length > 0)
  let sims = new Map<number, number>()
  if (hasEmbeddings && shouldQueryMemoryVector(question)) {
    const qVec = await cachedQueryVector(question)
    if (qVec) {
      sims = await findMemorySimilarities(qVec).catch(() => new Map<number, number>())
    }
  }
  const q = bigrams(question)
  const scored = all.map((m) => {
    const mb = bigrams(m.content)
    let hit = 0
    for (const g of mb) {
      if (q.has(g)) {
        hit++
      }
    }
    const overlap = mb.size > 0 ? hit / mb.size : 0
    const vecSim = sims.get(m.id)
    const hasVecSim = vecSim !== undefined && Number.isFinite(vecSim)
    const base = hasVecSim ? 0.65 * Math.max(0, vecSim) + 0.35 * overlap : overlap
    return { m, score: (base + (m.kind === 'preference' ? 0.2 : 0)) * m.confidence }
  })
  // 旧记录可能重复。相同内容只附带一次，取可信度和关联度最高的那条。
  const selected = new Map<string, AiMemoryEntity>()
  for (const { m, score } of scored.sort((a, b) => b.score - a.score)) {
    if (score <= 0 || selected.size >= TOP) break
    if (!selected.has(m.content)) selected.set(m.content, m)
  }
  return [...selected.values()]
}
