// 核心档案：每次对话、看图都带上的第②层前缀；词表变化后立即生成新版（不冻结旧词表），对话仍锁定开始时的版本以维持缓存
import { PROFILE_CATEGORY_PREVIEW_MAX, PROFILE_VOCAB_PREVIEW_MAX } from '../../config/runtimePolicy'
import { findLatestProfile, findProfileByVersion, insertProfile } from '../../repositories/aiProfileRepository'
import { findVocabulary } from '../../repositories/aiSearchRepository'
import { findCategories, findTagsWithCount } from '../../repositories/tagRepository'
import { profileText, type TagVocab } from './assistantPrompt'
import { stableStringify } from './promptPrefix'

// 档案快照里每个分类最多保留的已确认标签数（用于版本对比与增量差集计算，常驻前缀仅输出精简轮廓）
const PER_CATEGORY_MAX = 80

// 当前图库的标签词表：按使用频次降序排列，覆盖类目录与已整理图片中已确认（无待审 AI 建议）且用在非 R-18 图上的标签
export async function currentVocab(): Promise<TagVocab> {
  const [tags, counts, categories] = await Promise.all([
    findVocabulary(true, undefined, false, true),
    findTagsWithCount(),
    findCategories()
  ])
  const countById = new Map(counts.map((c) => [c.id, c.count]))
  const catName = new Map(categories.map((c) => [c.id, c.name]))
  const grouped = new Map<string, Array<{ id: number; name: string; count: number }>>()
  for (const t of tags) {
    if (!t.general) {
      continue
    }
    const name = catName.get(t.categoryId) ?? '其他'
    const list = grouped.get(name) ?? []
    list.push({ id: t.id, name: t.name, count: countById.get(t.id) ?? 0 })
    grouped.set(name, list)
  }
  const vocab: TagVocab = {}
  for (const [category, list] of grouped) {
    list.sort((a, b) => b.count - a.count || a.id - b.id)
    vocab[category] = list.slice(0, PER_CATEGORY_MAX).map((item) => item.name)
  }
  return vocab
}

// 拿到最新的档案；还没有就建第 1 版；词表一旦变化立即生成新版本（新对话立刻感知）
export async function ensureProfile(_now: Date = new Date()): Promise<{ version: number }> {
  const [latest, vocab] = await Promise.all([findLatestProfile(), currentVocab()])
  if (!latest) {
    return insertProfile(1, '', vocab)
  }
  const changed = stableStringify(latest.tagVocab) !== stableStringify(vocab)
  if (changed) {
    return insertProfile(latest.version + 1, latest.content, vocab)
  }
  return latest
}

// 轮询公平截取各分类 Top-K 高频代表标签，保证每个分类都有露出且总量不超过 PROFILE_VOCAB_PREVIEW_MAX
function buildVocabContour(
  filtered: TagVocab,
  perCategoryMax = PROFILE_CATEGORY_PREVIEW_MAX,
  totalMax = PROFILE_VOCAB_PREVIEW_MAX
): TagVocab {
  const categories = Object.keys(filtered).sort()
  const preview: TagVocab = {}
  for (const cat of categories) {
    preview[cat] = []
  }
  let used = 0
  for (let round = 0; round < perCategoryMax && used < totalMax; round++) {
    for (const cat of categories) {
      if (used >= totalMax) break
      const names = filtered[cat]
      if (round < names.length) {
        preview[cat].push(names[round])
        used++
      }
    }
  }
  return preview
}

// 读取某版档案正文及其中包含的标签名集合（供进行中对话计算第④层实时增量，前缀仅渲染精简轮廓）
export async function profileSnapshotForConversation(
  version: number | null,
  includeVocabulary = true,
  allowedTags?: ReadonlySet<string>
): Promise<{ text: string; includedTags: Set<string> }> {
  const row = version !== null ? await findProfileByVersion(version) : await findLatestProfile()
  if (!row) {
    return { text: '', includedTags: new Set() }
  }
  const vocab = includeVocabulary ? (row.tagVocab as TagVocab) : {}
  const includedTags = new Set<string>()
  const filtered: TagVocab = {}
  for (const [category, names] of Object.entries(vocab)) {
    const nextNames = allowedTags ? names.filter((name) => allowedTags.has(name)) : names
    filtered[category] = nextNames
    for (const name of nextNames) includedTags.add(name)
  }
  const preview = includeVocabulary ? buildVocabContour(filtered) : {}
  return { text: profileText(row.version, row.content, preview, includedTags.size), includedTags }
}

// 对话锁定的那一版档案的文字；老对话没有锁定版本时用最新的
export async function profileOfConversation(
  version: number | null,
  includeVocabulary = true,
  allowedTags?: ReadonlySet<string>
): Promise<string> {
  return (await profileSnapshotForConversation(version, includeVocabulary, allowedTags)).text
}
