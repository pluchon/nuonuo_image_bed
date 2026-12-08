import {
  FILTER_MAX,
  type DirKeyDTO,
  type GalleryItemVO,
  type GalleryQueryDTO,
  type MoreFilterDTO
} from '@shared/api'
import { SORT_KEYS } from '@shared/settings'
import { BizError } from '../common/bizError'
import { normalizeRelDir } from '../common/pathUtil'
import type { GalleryFilter } from '../repositories/galleryRepository'
import { findActiveRootById, findActiveRootsByKind } from '../repositories/libraryRootRepository'

// “最近导入”的天数（和侧栏计数一致）
export const RECENT_DAYS = 30

const VIEWS = ['all', 'untagged', 'recent', 'r18', 'ai', 'inbox', 'source', 'category'] as const
// 搜索词最长多少字
const MAX_QUERY = 100

// 名称排序：和资源管理器一样，数字和英文开头的在前、中文在后；中文按拼音，数字按大小
const nameCollator = new Intl.Collator('zh', { numeric: true, sensitivity: 'base' })

// 名字是不是 ASCII 字符开头（数字、英文、符号）
function asciiFirst(name: string): number {
  return name.charCodeAt(0) < 128 ? 0 : 1
}

// 按名字比较
export function compareNames(a: string, b: string): number {
  return asciiFirst(a) - asciiFirst(b) || nameCollator.compare(a, b)
}

// 标签筛选：最多 5 个整数 id
function checkTagIds(raw: unknown): number[] | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (!Array.isArray(raw) || raw.length > FILTER_MAX || raw.some((v) => !Number.isInteger(v))) {
    throw new BizError('BAD_REQUEST', `标签最多选 ${FILTER_MAX} 个`)
  }
  return raw.length > 0 ? (raw as number[]) : undefined
}

// 目录筛选：最多 5 个；源目录按 id，类目录换成类目录根下的前缀
async function resolveDirs(raw: unknown): Promise<GalleryFilter['dirs']> {
  if (raw === undefined) {
    return undefined
  }
  if (!Array.isArray(raw) || raw.length > FILTER_MAX) {
    throw new BizError('BAD_REQUEST', `目录最多选 ${FILTER_MAX} 个`)
  }
  if (raw.length === 0) {
    return undefined
  }
  const [catRoot] = await findActiveRootsByKind('CATEGORY')
  return (raw as DirKeyDTO[]).map((d) => {
    if (d?.kind === 'source' && Number.isInteger(d.id)) {
      return { rootId: d.id, prefix: '' }
    }
    if (d?.kind === 'category' && typeof d.name === 'string' && d.name && !/[\\/]/.test(d.name)) {
      return { rootId: catRoot?.id ?? -1, prefix: d.name }
    }
    throw new BizError('BAD_REQUEST', '目录筛选不对')
  })
}

// 校验并规范化查询条件，转成仓库层的过滤条件
export async function toFilter(q: GalleryQueryDTO, now: Date = new Date()): Promise<GalleryFilter> {
  if (!q || !VIEWS.includes(q.view) || !SORT_KEYS.includes(q.sort)) {
    throw new BizError('BAD_REQUEST', '查询条件不对')
  }
  const text = typeof q.q === 'string' ? q.q.trim().toLowerCase().slice(0, MAX_QUERY) : ''
  const more = q.view === 'all' || q.view === 'r18' || q.view === 'category' ? q.more : undefined
  const filter: GalleryFilter = { scope: 'dir', recentDays: RECENT_DAYS, q: text || undefined, sort: q.sort, now }
  if (q.view === 'source') {
    const root = Number.isInteger(q.sourceId) ? await findActiveRootById(q.sourceId as number) : undefined
    if (!root || root.kind !== 'SOURCE') {
      throw new BizError('NOT_FOUND', '这个源目录已经不在图库里了')
    }
    const sub = normalizeRelDir(q.sub)
    if (sub === null) {
      throw new BizError('BAD_REQUEST', '子文件夹路径不对')
    }
    // 源目录只按图片名搜
    return { ...filter, rootId: root.id, prefix: sub, onlyHere: q.onlyHere === true }
  }
  if (q.view === 'inbox') {
    const [inboxRoot] = await findActiveRootsByKind('INBOX')
    return { ...filter, rootId: inboxRoot?.id ?? -1 }
  }
  if (q.view === 'category') {
    const name = normalizeRelDir(q.category)
    if (!name) {
      throw new BizError('BAD_REQUEST', '类目录名不对')
    }
    const [catRoot] = await findActiveRootsByKind('CATEGORY')
    if (!catRoot) {
      return { ...filter, rootId: -1, more }
    }
    return {
      ...filter,
      rootId: catRoot.id,
      prefix: name,
      onlyHere: q.onlyHere === true,
      byTag: true,
      onlyR18: q.onlyR18 === true,
      tagIds: checkTagIds(q.tagIds),
      more
    }
  }
  // 还没打标签、最近导入只按图片名搜；全部图片、R-18 图还按标签名，并能按标签筛选
  const byTag = q.view === 'all' || q.view === 'r18'
  return {
    ...filter,
    scope: q.view,
    byTag,
    onlyR18: q.view === 'all' && q.onlyR18 === true,
    tagIds: byTag ? checkTagIds(q.tagIds) : undefined,
    dirs: q.view === 'recent' ? undefined : await resolveDirs(q.dirs),
    more
  }
}

// 更多筛选：同一组内满足任一项，所有组都要满足（全部图片、R-18 图、类目录）
export function matchMore(item: GalleryItemVO, more: MoreFilterDTO | undefined, now: Date = new Date()): boolean {
  if (!more) {
    return true
  }
  const w = item.width ?? 0
  const h = item.height ?? 0
  const long = Math.max(w, h)
  const r = h > 0 ? w / h : 1
  const mb = item.byteSize / (1024 * 1024)
  const taken = item.takenAt ? new Date(item.takenAt) : null
  const tests: { [K in keyof Required<MoreFilterDTO>]: (v: NonNullable<MoreFilterDTO[K]>[number]) => boolean } = {
    fmt: (v) => item.format === v,
    ori: (v) => (w > 0 && h > 0 ? (v === 'h' ? r > 1.05 : v === 'v' ? r < 0.95 : r >= 0.95 && r <= 1.05) : false),
    res: (v) => (long > 0 ? (v === '4k' ? long >= 3840 : v === 'fhd' ? long >= 1920 : long < 1000) : false),
    size: (v) => (v === 's' ? mb < 1 : v === 'm' ? mb >= 1 && mb <= 10 : mb > 10),
    date: (v) => {
      if (v === 'none') {
        return taken === null
      }
      if (!taken) {
        return false
      }
      if (v === '30d') {
        return now.getTime() - taken.getTime() <= 30 * 24 * 3600 * 1000
      }
      return taken.getFullYear() === now.getFullYear() - (v === 'ly' ? 1 : 0)
    },
    color: (v) => Boolean(item.dominantColors?.includes(v))
  }
  return (Object.keys(tests) as Array<keyof MoreFilterDTO>).every((k) => {
    const picked = more[k] as Array<never> | undefined
    return !picked || picked.length === 0 || picked.some((v) => (tests[k] as (x: never) => boolean)(v))
  })
}

// 排序：时间相同时按图片 id 保证顺序稳定
export function sortItems(items: GalleryItemVO[], sort: GalleryQueryDTO['sort']): GalleryItemVO[] {
  const timeCache = new Map<string, number>()
  const t = (iso: string | null): number => {
    if (!iso) return 0
    let ms = timeCache.get(iso)
    if (ms === undefined) {
      ms = Date.parse(iso)
      timeCache.set(iso, ms)
    }
    return ms
  }
  const byNew = (a: GalleryItemVO, b: GalleryItemVO): number => t(b.importedAt) - t(a.importedAt) || b.imageId - a.imageId
  const compare: Record<GalleryQueryDTO['sort'], (a: GalleryItemVO, b: GalleryItemVO) => number> = {
    new: byNew,
    old: (a, b) => -byNew(a, b),
    // 没有拍摄时间的排在最后
    taken: (a, b) => (b.takenAt ? 1 : 0) - (a.takenAt ? 1 : 0) || t(b.takenAt) - t(a.takenAt) || byNew(a, b),
    size: (a, b) => b.byteSize - a.byteSize || byNew(a, b),
    name: (a, b) => compareNames(a.name, b.name) || byNew(a, b)
  }
  return items.sort(compare[sort])
}
