import { beforeEach, describe, expect, it } from 'vitest'
import type {
  AiUsageStatsVO,
  DirCountVO,
  GalleryListVO,
  ImageDetailVO,
  LibraryOverviewVO,
  TagCatalogVO
} from '../../src/shared/api'
import {
  GALLERY_CACHE_MAX_ENTRIES,
  IMAGE_DETAIL_CACHE_MAX_ENTRIES,
  ORIGINAL_PATH_CACHE_MAX_ENTRIES,
  OVERVIEW_CACHE_TTL_MS,
  PROFILE_SNAPSHOT_CACHE_MAX_ENTRIES,
  bumpLibraryVersion,
  bumpUsageStatsVersion,
  getCachedGallery,
  getCachedImageDetail,
  getCachedOriginalPath,
  getCachedOverview,
  getCachedProfileSnapshot,
  getCachedTagCatalog,
  getCachedUntaggedDirs,
  getCachedUsageStats,
  getLibraryVersion,
  getUsageStatsVersion,
  invalidateProfileSnapshotCache,
  invalidateRootDependentCaches,
  setCachedGallery,
  setCachedImageDetail,
  setCachedOriginalPath,
  setCachedOverview,
  setCachedProfileSnapshot,
  setCachedTagCatalog,
  setCachedUntaggedDirs,
  setCachedUsageStats,
  stableQueryKey
} from '../../src/main/common/readCache'

function makeGallery(id: number): GalleryListVO {
  return {
    items: [
      {
        imageId: id,
        fileId: id,
        name: `img-${id}.jpg`,
        format: 'JPG',
        width: 100,
        height: 100,
        byteSize: 1024,
        hash: `hash-${id}`,
        thumb: 'READY',
        missing: false,
        offline: false,
        isR18: false,
        tagged: true,
        importedAt: '2026-11-26T00:00:00.000Z',
        takenAt: null
      }
    ]
  }
}

function makeOverview(total: number): LibraryOverviewVO {
  return {
    counts: { total, tagged: total, untagged: 0, recent: total, r18: 0, tags: 1, aiSuggest: 0, inbox: 0 },
    sources: [],
    categories: [],
    lastScanAt: null
  }
}

function makeDetail(id: number): ImageDetailVO {
  return {
    ...makeGallery(id).items[0],
    r18ByModel: false,
    exif: null,
    displayName: null,
    tags: [{ id: 1, name: '猫', categoryId: 1 }],
    locations: [
      {
        fileId: id,
        rootKind: 'SOURCE',
        rootName: 'pics',
        relPath: `img-${id}.jpg`,
        path: `D:\\pics\\img-${id}.jpg`,
        missing: false,
        offline: false
      }
    ],
    hasLooked: false
  }
}

function makeUsageStats(localHits: number): AiUsageStatsVO {
  return {
    summary: {
      totalTokens: 0,
      inputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      imageTokens: 0,
      totalCalls: 0,
      successCalls: 0,
      errorCalls: 0,
      batchCalls: 0,
      searchCalls: 0,
      estCostYuan: 0,
      savedCostYuan: 0,
      cloudHitRate: 0,
      localHits
    },
    heatmap: [],
    availableYears: [2026],
    heatmapByYear: { 2026: [] },
    series: { d7: [], d15: [], d30: [], m6: [], m12: [] },
    byKind: [],
    radar: []
  }
}

beforeEach(() => {
  bumpLibraryVersion()
  bumpUsageStatsVersion()
})

describe('readCache 版本化只读缓存', () => {
  it('Vitest 环境默认绕过自动缓存，显式 bypassVitest 后生效', () => {
    const key = stableQueryKey({ view: 'all', sort: 'new' })
    const val = makeGallery(1)
    setCachedGallery(key, val)
    expect(getCachedGallery(key)).toBeUndefined()

    setCachedGallery(key, val, { bypassVitest: true })
    expect(getCachedGallery(key)).toBeUndefined()
    expect(getCachedGallery(key, { bypassVitest: true })).toEqual(val)

    const ov = makeOverview(3)
    setCachedOverview(ov)
    expect(getCachedOverview()).toBeUndefined()

    setCachedOverview(ov, { bypassVitest: true, now: 1000 })
    expect(getCachedOverview({ bypassVitest: true, now: 1500 })).toEqual(ov)
  })

  it('stableQueryKey 对键顺序和 undefined 字段保持稳定', () => {
    const k1 = stableQueryKey({ view: 'all', sort: 'new', q: undefined, more: { fmt: ['JPG'], ori: ['h'] } })
    const k2 = stableQueryKey({ more: { ori: ['h'], fmt: ['JPG'] }, sort: 'new', view: 'all' })
    expect(k1).toBe(k2)
  })

  it('图库列表缓存支持 24 条 LRU 淘汰与命中刷新', () => {
    expect(GALLERY_CACHE_MAX_ENTRIES).toBe(24)
    const opts = { bypassVitest: true }
    for (let i = 1; i <= GALLERY_CACHE_MAX_ENTRIES; i++) {
      setCachedGallery(`q-${i}`, makeGallery(i), opts)
    }
    // 命中 q-1，将其刷新为最近使用；随后写入第 25 条应淘汰最久未用的 q-2
    expect(getCachedGallery('q-1', opts)?.items[0].imageId).toBe(1)
    const extraKey = `q-${GALLERY_CACHE_MAX_ENTRIES + 1}`
    setCachedGallery(extraKey, makeGallery(GALLERY_CACHE_MAX_ENTRIES + 1), opts)

    expect(getCachedGallery('q-2', opts)).toBeUndefined()
    expect(getCachedGallery('q-1', opts)?.items[0].imageId).toBe(1)
    expect(getCachedGallery(extraKey, opts)?.items[0].imageId).toBe(GALLERY_CACHE_MAX_ENTRIES + 1)
  })

  it('bumpLibraryVersion 递增版本号并清空全部图库只读缓存', () => {
    const opts = { bypassVitest: true, now: 10_000 }
    const v1 = getLibraryVersion()
    setCachedGallery('k1', makeGallery(1), opts)
    setCachedOverview(makeOverview(5), opts)
    setCachedImageDetail(1, makeDetail(1), opts)
    setCachedOriginalPath(10, 'D:\\pics\\a.jpg', opts)
    setCachedUntaggedDirs([{ dir: { kind: 'source', id: 1 }, label: 'pics', count: 2 }], opts)
    setCachedTagCatalog({ categories: [], tags: [] }, opts)
    setCachedProfileSnapshot('1:1:*', { text: '档案', includedTags: new Set(['猫']) }, opts)

    expect(getCachedGallery('k1', opts)?.items[0].imageId).toBe(1)
    expect(getCachedOverview(opts)?.counts.total).toBe(5)
    expect(getCachedImageDetail(1, opts)?.imageId).toBe(1)
    expect(getCachedOriginalPath(10, opts)).toBe('D:\\pics\\a.jpg')
    expect(getCachedUntaggedDirs(opts)).toHaveLength(1)
    expect(getCachedTagCatalog(opts)).toEqual({ categories: [], tags: [] })
    expect(getCachedProfileSnapshot('1:1:*', opts)?.text).toBe('档案')

    const v2 = bumpLibraryVersion()
    expect(v2).toBe(v1 + 1)
    expect(getLibraryVersion()).toBe(v2)
    expect(getCachedGallery('k1', opts)).toBeUndefined()
    expect(getCachedOverview(opts)).toBeUndefined()
    expect(getCachedImageDetail(1, opts)).toBeUndefined()
    expect(getCachedOriginalPath(10, opts)).toBeUndefined()
    expect(getCachedUntaggedDirs(opts)).toBeUndefined()
    expect(getCachedTagCatalog(opts)).toBeUndefined()
    expect(getCachedProfileSnapshot('1:1:*', opts)).toBeUndefined()
  })

  it('侧栏概况缓存按 2 秒 TTL 过期', () => {
    const t0 = 50_000
    setCachedOverview(makeOverview(8), { bypassVitest: true, now: t0 })

    expect(getCachedOverview({ bypassVitest: true, now: t0 + OVERVIEW_CACHE_TTL_MS - 1 })?.counts.total).toBe(8)
    expect(getCachedOverview({ bypassVitest: true, now: t0 + OVERVIEW_CACHE_TTL_MS })).toBeUndefined()
  })

  it('imageDetailCache 支持 64 条 LRU、2 秒 TTL 与目录状态联动失效', () => {
    expect(IMAGE_DETAIL_CACHE_MAX_ENTRIES).toBe(64)
    const t0 = 100_000
    for (let i = 1; i <= IMAGE_DETAIL_CACHE_MAX_ENTRIES; i++) {
      setCachedImageDetail(i, makeDetail(i), { bypassVitest: true, now: t0 })
    }
    expect(getCachedImageDetail(1, { bypassVitest: true, now: t0 + 500 })?.imageId).toBe(1)
    setCachedImageDetail(65, makeDetail(65), { bypassVitest: true, now: t0 })
    expect(getCachedImageDetail(2, { bypassVitest: true, now: t0 + 500 })).toBeUndefined()
    expect(getCachedImageDetail(1, { bypassVitest: true, now: t0 + OVERVIEW_CACHE_TTL_MS - 1 })?.imageId).toBe(1)
    expect(getCachedImageDetail(1, { bypassVitest: true, now: t0 + OVERVIEW_CACHE_TTL_MS })).toBeUndefined()

    setCachedImageDetail(10, makeDetail(10), { bypassVitest: true, now: t0 })
    setCachedOverview(makeOverview(10), { bypassVitest: true, now: t0 })
    invalidateRootDependentCaches()
    expect(getCachedImageDetail(10, { bypassVitest: true, now: t0 })).toBeUndefined()
    expect(getCachedOverview({ bypassVitest: true, now: t0 })).toBeUndefined()
  })

  it('originalPathCache 支持 256 条 LRU 且兼容缓存 null 缺失结果', () => {
    expect(ORIGINAL_PATH_CACHE_MAX_ENTRIES).toBe(256)
    const opts = { bypassVitest: true }
    setCachedOriginalPath(9999, null, opts)
    expect(getCachedOriginalPath(9999, opts)).toBeNull()

    for (let i = 1; i <= ORIGINAL_PATH_CACHE_MAX_ENTRIES; i++) {
      setCachedOriginalPath(i, `D:\\pics\\${i}.jpg`, opts)
    }
    expect(getCachedOriginalPath(9999, opts)).toBeUndefined()
    expect(getCachedOriginalPath(1, opts)).toBe('D:\\pics\\1.jpg')
    setCachedOriginalPath(300, 'D:\\pics\\300.jpg', opts)
    expect(getCachedOriginalPath(2, opts)).toBeUndefined()
    expect(getCachedOriginalPath(1, opts)).toBe('D:\\pics\\1.jpg')
  })

  it('tagCatalogCache 与 untaggedDirsCache 返回浅拷贝，防止调用方原地修改污染缓存', () => {
    const opts = { bypassVitest: true }
    const catalog: TagCatalogVO = {
      categories: [{ id: 1, name: '角色', colorIndex: 0, sortOrder: 1 }],
      tags: [{ id: 1, name: '甘雨', categoryId: 1, aliases: ['椰羊'], count: 3 }]
    }
    setCachedTagCatalog(catalog, opts)
    const hitCatalog = getCachedTagCatalog(opts)!
    hitCatalog.tags.push({ id: 99, name: '脏数据', categoryId: 1, aliases: [], count: 0 })
    expect(getCachedTagCatalog(opts)?.tags).toHaveLength(1)

    const dirs: DirCountVO[] = [{ dir: { kind: 'source', id: 1 }, label: 'pics', count: 5 }]
    setCachedUntaggedDirs(dirs, opts)
    const hitDirs = getCachedUntaggedDirs(opts)!
    hitDirs.push({ dir: { kind: 'category', name: '其他' }, label: '其他', count: 1 })
    expect(getCachedUntaggedDirs(opts)).toHaveLength(1)
  })

  it('profileSnapshotCache 支持 16 条 LRU、Set 隔离与独立失效函数', () => {
    expect(PROFILE_SNAPSHOT_CACHE_MAX_ENTRIES).toBe(16)
    const opts = { bypassVitest: true }
    for (let i = 1; i <= PROFILE_SNAPSHOT_CACHE_MAX_ENTRIES; i++) {
      setCachedProfileSnapshot(`k-${i}`, { text: `p-${i}`, includedTags: new Set([`tag-${i}`]) }, opts)
    }
    const hit1 = getCachedProfileSnapshot('k-1', opts)!
    hit1.includedTags.add('mutated')
    expect(getCachedProfileSnapshot('k-1', opts)?.includedTags.has('mutated')).toBe(false)

    setCachedProfileSnapshot('k-17', { text: 'p-17', includedTags: new Set(['tag-17']) }, opts)
    expect(getCachedProfileSnapshot('k-2', opts)).toBeUndefined()
    expect(getCachedProfileSnapshot('k-1', opts)?.text).toBe('p-1')

    invalidateProfileSnapshotCache()
    expect(getCachedProfileSnapshot('k-1', opts)).toBeUndefined()
  })

  it('usageStatsCache 按独立版本号与日期键命中，不随 bumpLibraryVersion 误清', () => {
    const opts = { bypassVitest: true }
    const u1 = getUsageStatsVersion()
    setCachedUsageStats('2026-12-02', makeUsageStats(7), opts)

    bumpLibraryVersion()
    expect(getCachedUsageStats('2026-12-02', opts)?.summary.localHits).toBe(7)
    expect(getCachedUsageStats('2026-12-03', opts)).toBeUndefined()

    const u2 = bumpUsageStatsVersion()
    expect(u2).toBe(u1 + 1)
    expect(getUsageStatsVersion()).toBe(u2)
    expect(getCachedUsageStats('2026-12-02', opts)).toBeUndefined()
  })
})
