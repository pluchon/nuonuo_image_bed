import type { AiUsageStatsVO, DirCountVO, GalleryListVO, ImageDetailVO, LibraryOverviewVO, TagCatalogVO } from '@shared/api'

export const GALLERY_CACHE_MAX_ENTRIES = 24
export const OVERVIEW_CACHE_TTL_MS = 2000
export const IMAGE_DETAIL_CACHE_MAX_ENTRIES = 64
export const ORIGINAL_PATH_CACHE_MAX_ENTRIES = 256
export const PROFILE_SNAPSHOT_CACHE_MAX_ENTRIES = 16
export const USAGE_STATS_CACHE_MAX_ENTRIES = 8

export interface ReadCacheOptions {
  bypassVitest?: boolean
  now?: number
}

export interface ProfileSnapshotCacheValue {
  text: string
  includedTags: Set<string>
}

class VersionedLru<V> {
  private readonly map = new Map<string, V>()

  constructor(private readonly maxEntries: number) {}

  get(key: string): V | undefined {
    if (!this.map.has(key)) return undefined
    const hit = this.map.get(key) as V
    this.map.delete(key)
    this.map.set(key, hit)
    return hit
  }

  set(key: string, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key)
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey)
      }
    }
    this.map.set(key, value)
  }

  delete(key: string): void {
    this.map.delete(key)
  }

  clear(): void {
    this.map.clear()
  }
}

let libraryVersion = 1
let usageStatsVersion = 1
const galleryCache = new VersionedLru<GalleryListVO>(GALLERY_CACHE_MAX_ENTRIES)
let overviewCache: { version: number; cachedAt: number; value: LibraryOverviewVO } | null = null
const dictionaryCache = new Map<'category' | 'organized', unknown>()
const imageDetailCache = new VersionedLru<{ version: number; cachedAt: number; value: ImageDetailVO }>(
  IMAGE_DETAIL_CACHE_MAX_ENTRIES
)
const originalPathCache = new VersionedLru<string | null>(ORIGINAL_PATH_CACHE_MAX_ENTRIES)
let untaggedDirsCache: { version: number; value: DirCountVO[] } | null = null
let tagCatalogCache: { version: number; value: TagCatalogVO } | null = null
const profileSnapshotCache = new VersionedLru<ProfileSnapshotCacheValue>(PROFILE_SNAPSHOT_CACHE_MAX_ENTRIES)
const usageStatsCache = new VersionedLru<AiUsageStatsVO>(USAGE_STATS_CACHE_MAX_ENTRIES)

function isDisabled(options?: ReadCacheOptions): boolean {
  return Boolean(process.env.VITEST) && !options?.bypassVitest
}

/** 构造键顺序无关的稳定查询键。 */
export function stableQueryKey(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableQueryKey(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableQueryKey(v)}`).join(',')}}`
}

/** 返回当前图库版本号，用于校验只读缓存是否仍与数据库写入同步。 */
export function getLibraryVersion(): number {
  return libraryVersion
}

/** 写入发生后递增图库版本号并清空所有图库相关只读缓存（不影响 AI 用量统计缓存）。 */
export function bumpLibraryVersion(): number {
  libraryVersion += 1
  galleryCache.clear()
  overviewCache = null
  dictionaryCache.clear()
  imageDetailCache.clear()
  originalPathCache.clear()
  untaggedDirsCache = null
  tagCatalogCache = null
  profileSnapshotCache.clear()
  return libraryVersion
}

/** 仅清理依赖根目录在线状态的列表、概况与详情缓存。 */
export function invalidateRootDependentCaches(): void {
  galleryCache.clear()
  overviewCache = null
  imageDetailCache.clear()
}

/** 单独失效 AI 核心档案快照缓存。 */
export function invalidateProfileSnapshotCache(): void {
  profileSnapshotCache.clear()
}

export const invalidateProfileCache = invalidateProfileSnapshotCache

/** 返回当前 AI 用量统计缓存版本号。 */
export function getUsageStatsVersion(): number {
  return usageStatsVersion
}

/** AI 用量或本地命中变化后递增统计版本号并清空用量统计缓存。 */
export function bumpUsageStatsVersion(): number {
  usageStatsVersion += 1
  usageStatsCache.clear()
  return usageStatsVersion
}

function galleryEntryKey(key: string): string {
  return `${libraryVersion}:${key}`
}

/** 读取图库列表只读缓存；命中时将条目刷新到 LRU 队尾。 */
export function getCachedGallery(key: string, options?: ReadCacheOptions): GalleryListVO | undefined {
  if (isDisabled(options)) return undefined
  return galleryCache.get(galleryEntryKey(key))
}

/** 写入图库列表只读缓存（最多保留 24 条，按 LRU 淘汰）。 */
export function setCachedGallery(key: string, value: GalleryListVO, options?: ReadCacheOptions): void {
  if (isDisabled(options)) return
  galleryCache.set(galleryEntryKey(key), value)
}

/** 读取侧栏概况只读缓存（随版本和 2 秒离线根目录检查 TTL 自动失效）。 */
export function getCachedOverview(options?: ReadCacheOptions): LibraryOverviewVO | undefined {
  if (isDisabled(options) || !overviewCache) return undefined
  const now = options?.now ?? Date.now()
  if (overviewCache.version !== libraryVersion || now - overviewCache.cachedAt >= OVERVIEW_CACHE_TTL_MS) {
    overviewCache = null
    return undefined
  }
  return overviewCache.value
}

/** 写入侧栏概况只读缓存。 */
export function setCachedOverview(value: LibraryOverviewVO, options?: ReadCacheOptions): void {
  if (isDisabled(options)) return
  overviewCache = {
    version: libraryVersion,
    cachedAt: options?.now ?? Date.now(),
    value
  }
}

/** 读取版本化检索词典缓存。 */
export function getCachedDictionary<T>(includeOrganized: boolean, options?: ReadCacheOptions): T | undefined {
  if (isDisabled(options)) return undefined
  return dictionaryCache.get(includeOrganized ? 'organized' : 'category') as T | undefined
}

/** 写入版本化检索词典缓存。 */
export function setCachedDictionary<T>(includeOrganized: boolean, value: T, options?: ReadCacheOptions): void {
  if (isDisabled(options)) return
  dictionaryCache.set(includeOrganized ? 'organized' : 'category', value)
}

/** 读取单图详情只读缓存（LRU 上限 64，对齐 2 秒目录离线探测 TTL）。 */
export function getCachedImageDetail(imageId: number, options?: ReadCacheOptions): ImageDetailVO | undefined {
  if (isDisabled(options)) return undefined
  const fullKey = `${libraryVersion}:${imageId}`
  const hit = imageDetailCache.get(fullKey)
  if (!hit) return undefined
  const now = options?.now ?? Date.now()
  if (hit.version !== libraryVersion || now - hit.cachedAt >= OVERVIEW_CACHE_TTL_MS) {
    imageDetailCache.delete(fullKey)
    return undefined
  }
  return hit.value
}

/** 写入单图详情只读缓存。 */
export function setCachedImageDetail(imageId: number, value: ImageDetailVO, options?: ReadCacheOptions): void {
  if (isDisabled(options)) return
  imageDetailCache.set(`${libraryVersion}:${imageId}`, {
    version: libraryVersion,
    cachedAt: options?.now ?? Date.now(),
    value
  })
}

/** 读取原图路径只读缓存（LRU 上限 256）。 */
export function getCachedOriginalPath(fileId: number, options?: ReadCacheOptions): string | null | undefined {
  if (isDisabled(options)) return undefined
  return originalPathCache.get(`${libraryVersion}:${fileId}`)
}

/** 写入原图路径只读缓存。 */
export function setCachedOriginalPath(fileId: number, path: string | null, options?: ReadCacheOptions): void {
  if (isDisabled(options)) return
  originalPathCache.set(`${libraryVersion}:${fileId}`, path)
}

/** 读取未打标签目录筛选缓存（返回浅拷贝，避免调用方原地修改数组）。 */
export function getCachedUntaggedDirs(options?: ReadCacheOptions): DirCountVO[] | undefined {
  if (isDisabled(options) || !untaggedDirsCache || untaggedDirsCache.version !== libraryVersion) {
    return undefined
  }
  return untaggedDirsCache.value.map((item) => ({ ...item, dir: { ...item.dir } }))
}

/** 写入未打标签目录筛选缓存。 */
export function setCachedUntaggedDirs(value: DirCountVO[], options?: ReadCacheOptions): void {
  if (isDisabled(options)) return
  untaggedDirsCache = {
    version: libraryVersion,
    value: value.map((item) => ({ ...item, dir: { ...item.dir } }))
  }
}

/** 读取标签字典只读缓存（返回浅拷贝数组，避免调用方原地修改）。 */
export function getCachedTagCatalog(options?: ReadCacheOptions): TagCatalogVO | undefined {
  if (isDisabled(options) || !tagCatalogCache || tagCatalogCache.version !== libraryVersion) {
    return undefined
  }
  return {
    categories: [...tagCatalogCache.value.categories],
    tags: [...tagCatalogCache.value.tags]
  }
}

/** 写入标签字典只读缓存。 */
export function setCachedTagCatalog(value: TagCatalogVO, options?: ReadCacheOptions): void {
  if (isDisabled(options)) return
  tagCatalogCache = {
    version: libraryVersion,
    value: {
      categories: [...value.categories],
      tags: [...value.tags]
    }
  }
}

/** 读取核心档案快照只读缓存（LRU 上限 16，返回独立 includedTags 集合）。 */
export function getCachedProfileSnapshot(key: string, options?: ReadCacheOptions): ProfileSnapshotCacheValue | undefined {
  if (isDisabled(options)) return undefined
  const hit = profileSnapshotCache.get(`${libraryVersion}:${key}`)
  if (!hit) return undefined
  return { text: hit.text, includedTags: new Set(hit.includedTags) }
}

/** 写入核心档案快照只读缓存。 */
export function setCachedProfileSnapshot(key: string, value: ProfileSnapshotCacheValue, options?: ReadCacheOptions): void {
  if (isDisabled(options)) return
  profileSnapshotCache.set(`${libraryVersion}:${key}`, {
    text: value.text,
    includedTags: new Set(value.includedTags)
  })
}

/** 按 (usageStatsVersion, dateKey) 读取 AI 用量统计聚合缓存。 */
export function getCachedUsageStats(dateKey: string, options?: ReadCacheOptions): AiUsageStatsVO | undefined {
  if (isDisabled(options)) return undefined
  return usageStatsCache.get(`${usageStatsVersion}:${dateKey}`)
}

/** 写入 AI 用量统计聚合缓存。 */
export function setCachedUsageStats(dateKey: string, value: AiUsageStatsVO, options?: ReadCacheOptions): void {
  if (isDisabled(options)) return
  usageStatsCache.set(`${usageStatsVersion}:${dateKey}`, value)
}
