import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DuplicateGroupVO, DuplicateScanVO, LibraryOverviewVO, TagCatalogVO } from '@shared/api'
import { bumpLibraryVersion } from '../../src/main/common/readCache'
import { EMBEDDING_CONFIG } from '../../src/main/config/cloudConfig'
import { closeDatabase, getDatabase, openDatabase } from '../../src/main/db/client'
import { saveEmbedding } from '../../src/main/repositories/aiSearchRepository'
import { findDuplicates, invalidateDuplicateCache, pruneDuplicateCache } from '../../src/main/services/duplicateService'

const mockApi = vi.hoisted(() => ({
  findDuplicates: vi.fn(),
  deleteImageFiles: vi.fn(),
  undoDelete: vi.fn(),
  fetchGallery: vi.fn(),
  fetchImageDetail: vi.fn(),
  fetchLibraryOverview: vi.fn(),
  fetchTagCatalog: vi.fn(),
  fetchCommonTags: vi.fn()
}))

vi.mock('@/api/gallery', () => ({
  findDuplicates: mockApi.findDuplicates,
  deleteImageFiles: mockApi.deleteImageFiles,
  fetchGallery: mockApi.fetchGallery,
  fetchImageDetail: mockApi.fetchImageDetail
}))

vi.mock('@/api/files', () => ({
  deleteImages: vi.fn(),
  undoDelete: mockApi.undoDelete,
  copyImageToClipboard: vi.fn(),
  moveImages: vi.fn(),
  copyImages: vi.fn(),
  fetchTransferRoots: vi.fn(),
  undoTransfer: vi.fn(),
  summarizeArchivedSources: vi.fn(),
  cleanupArchivedSources: vi.fn()
}))

vi.mock('@/api/edit', () => ({
  renameImage: vi.fn(),
  setImagesR18: vi.fn(),
  addImageTag: vi.fn(),
  removeImageTag: vi.fn(),
  fetchCommonTags: mockApi.fetchCommonTags,
  fetchTagCatalog: mockApi.fetchTagCatalog
}))

vi.mock('@/api/library', () => ({
  fetchLibraryOverview: mockApi.fetchLibraryOverview,
  importSourceRoot: vi.fn(),
  relocateSourceRoot: vi.fn()
}))

vi.mock('@/api/tags', () => ({
  createCategory: vi.fn(),
  createTag: vi.fn(),
  deleteTag: vi.fn(),
  removeCategory: vi.fn(),
  renameCategory: vi.fn(),
  saveTag: vi.fn(),
  setCategoryColor: vi.fn()
}))

vi.mock('@/api/settings', () => ({
  fetchSettings: vi.fn(),
  saveSettings: vi.fn(),
  pickBackground: vi.fn()
}))

vi.mock('@/api/system', () => ({
  pickFolder: vi.fn()
}))

vi.mock('@/utils/gridLayout', () => ({
  DEFAULT_ZOOM: 2,
  ROW_HEIGHTS: [110, 140, 180, 230, 300]
}))

vi.mock('@/theme/tagPalette', () => ({
  tagColor: () => ({ bg: '', ink: '', line: '', dot: '' })
}))

const storePaths = {
  duplicates: '../../src/renderer/src/stores/duplicates.ts',
  toast: '../../src/renderer/src/stores/toast.ts'
}

type DuplicatesStoreModule = {
  formatDuplicateBytes: (n: number) => string
  useDuplicatesStore: () => {
    open: boolean
    loaded: boolean
    loading: boolean
    busy: boolean
    error: string
    groups: DuplicateGroupVO[]
    selected: Set<number>
    selectedIds: number[]
    selectedBytes: number
    allReclaimableIds: number[]
    totalReclaimableBytes: number
    isSelected: (fileId: number) => boolean
    isGroupSelected: (g: DuplicateGroupVO) => boolean
    scan: (force?: boolean) => Promise<void>
    openDialog: () => Promise<void>
    closeDialog: () => void
    rescan: () => Promise<void>
    toggleGroup: (g: DuplicateGroupVO) => void
    toggleItem: (g: DuplicateGroupVO, item: DuplicateGroupVO['items'][number]) => void
    cleanSelected: () => Promise<void>
    cleanAll: () => Promise<void>
  }
}

type ToastStoreModule = {
  useToastStore: () => {
    text: string
    kind: 'ok' | 'error'
    undoable: boolean
    undo: () => Promise<void>
    close: () => void
  }
}

const { formatDuplicateBytes, useDuplicatesStore } = (await import(storePaths.duplicates)) as DuplicatesStoreModule
const { useToastStore } = (await import(storePaths.toast)) as ToastStoreModule

function unitVec(a: number, b: number): number[] {
  const v = new Array<number>(1024).fill(0)
  v[0] = a
  v[1] = b
  return v
}

function makeGroup(
  id: string,
  kind: 'exact' | 'similar',
  items: Array<{ fileId: number; byteSize: number; recommended: boolean; imageId?: number }>
): DuplicateGroupVO {
  return {
    id,
    kind,
    items: items.map((item, idx) => ({
      imageId: item.imageId ?? (kind === 'exact' ? 1 : idx + 10),
      fileId: item.fileId,
      name: `img-${item.fileId}.jpg`,
      path: `D:\\pics\\img-${item.fileId}.jpg`,
      format: 'JPG',
      width: 1920,
      height: 1080,
      byteSize: item.byteSize,
      hash: `hash-${item.fileId}`,
      thumb: 'READY',
      recommended: item.recommended
    }))
  }
}

describe('duplicateService 版本化缓存与增量裁剪', () => {
  let dir: string

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ltm-dup-cache-'))
    const sourceA = join(dir, 'sourceA')
    const sourceB = join(dir, 'sourceB')
    const sourceC = join(dir, 'sourceC')
    mkdirSync(sourceA, { recursive: true })
    mkdirSync(sourceB, { recursive: true })
    mkdirSync(sourceC, { recursive: true })

    await openDatabase(join(dir, 'pgdata'), resolve('drizzle'))
    const { pg } = getDatabase()
    await pg.query(
      `INSERT INTO library_root (kind, name, path) VALUES
        ('SOURCE', 'sourceA', $1),
        ('SOURCE', 'sourceB', $2),
        ('SOURCE', 'sourceC', $3)`,
      [sourceA, sourceB, sourceC]
    )
    await pg.exec(`
      INSERT INTO image (content_hash, format, width, height, byte_size, thumb_ready) VALUES
        ('hash-exact-1', 'JPG', 1600, 1200, 5000, 1),
        ('hash-sim-2', 'PNG', 2000, 1500, 8000, 1),
        ('hash-sim-3', 'JPG', 1000, 750, 3000, 1);
      INSERT INTO image_file (image_id, root_id, rel_path, mtime, create_time) VALUES
        (1, 1, 'dup-1.jpg', now(), '2026-11-01T00:00:00Z'),
        (1, 2, 'dup-2.jpg', now(), '2026-11-02T00:00:00Z'),
        (1, 3, 'dup-3.jpg', now(), '2026-11-03T00:00:00Z'),
        (2, 1, 'sim-hi.png', now(), '2026-11-01T00:00:00Z'),
        (3, 2, 'sim-lo.jpg', now(), '2026-11-01T00:00:00Z');
    `)
    await saveEmbedding(2, EMBEDDING_CONFIG.model, unitVec(1, 0))
    await saveEmbedding(3, EMBEDDING_CONFIG.model, unitVec(0.98, 0.15))
  })

  beforeEach(() => {
    invalidateDuplicateCache()
    bumpLibraryVersion()
  })

  afterAll(async () => {
    invalidateDuplicateCache()
    await closeDatabase()
    rmSync(dir, { recursive: true, force: true })
  })

  it('findDuplicates 命中版本化缓存并返回克隆结果，{ force: true } 强制重查', async () => {
    const { pg } = getDatabase()
    const first = await findDuplicates()
    expect(first.groups.map((g) => g.id)).toEqual(['exact-1', 'similar-2'])
    expect(first.reclaimableBytes).toBe(5000 + 5000 + 3000)

    // 篡改返回对象不应污染缓存
    first.reclaimableBytes = 999_999
    first.groups[0].items.pop()

    // 直接改库但不 bumpLibraryVersion：无参调用应命中缓存，仍返回原始完整数据
    await pg.exec(`UPDATE image_file SET status = 'MISSING' WHERE id = 3`)
    const cached = await findDuplicates()
    expect(cached.groups.find((g) => g.id === 'exact-1')?.items.map((i) => i.fileId)).toEqual([1, 2, 3])
    expect(cached.reclaimableBytes).toBe(13_000)

    // { force: true } 必须穿透缓存重新查库
    const forced = await findDuplicates({ force: true })
    expect(forced.groups.find((g) => g.id === 'exact-1')?.items.map((i) => i.fileId)).toEqual([1, 2])
    expect(forced.reclaimableBytes).toBe(8000)

    // 恢复数据供后续用例使用
    await pg.exec(`UPDATE image_file SET status = 'NORMAL' WHERE id = 3`)
  })

  it('pruneDuplicateCache 增量剔除 fileId、顺延推荐项、移除不足 2 项的组并同步 libVer', async () => {
    const initial = await findDuplicates()
    expect(initial.groups.find((g) => g.id === 'exact-1')?.items.map((i) => ({ fileId: i.fileId, recommended: i.recommended }))).toEqual([
      { fileId: 1, recommended: true },
      { fileId: 2, recommended: false },
      { fileId: 3, recommended: false }
    ])

    // 模拟删除 exact-1 原推荐项 fileId=1，以及 similar-2 的 fileId=5（使其仅剩 1 项而被移除）
    bumpLibraryVersion()
    pruneDuplicateCache([1, 5])

    const afterPrune = await findDuplicates()
    expect(afterPrune.groups.map((g) => g.id)).toEqual(['exact-1'])
    expect(afterPrune.groups[0].items.map((i) => ({ fileId: i.fileId, recommended: i.recommended }))).toEqual([
      { fileId: 2, recommended: true },
      { fileId: 3, recommended: false }
    ])
    expect(afterPrune.reclaimableBytes).toBe(5000)
  })

  it('invalidateDuplicateCache 与 embedding 版本变化使缓存失效', async () => {
    const { pg } = getDatabase()
    await findDuplicates()

    // 改库但不改版本号，先 invalidateDuplicateCache()
    await pg.exec(`UPDATE image_file SET status = 'MISSING' WHERE id = 3`)
    invalidateDuplicateCache()
    const afterInvalidate = await findDuplicates()
    expect(afterInvalidate.groups.find((g) => g.id === 'exact-1')?.items.map((i) => i.fileId)).toEqual([1, 2])

    // 恢复 fileId=3 并通过新增 embedding 改变 embedding 签名
    await pg.exec(`UPDATE image_file SET status = 'NORMAL' WHERE id = 3`)
    // 直接删掉 similar-2 的一条 embedding 使其 (cnt, max_id) 变化，验证不用 force 也会重扫
    await pg.exec(`UPDATE image_embedding SET delete_state = 1 WHERE image_id = 3`)
    const afterEmbChange = await findDuplicates()
    expect(afterEmbChange.groups.map((g) => g.id)).toEqual(['exact-1'])
    expect(afterEmbChange.groups[0].items.map((i) => i.fileId)).toEqual([1, 2, 3])

    await pg.exec(`UPDATE image_embedding SET delete_state = 0 WHERE image_id = 3`)
  })
})

const emptyOverview: LibraryOverviewVO = {
  counts: { total: 0, tagged: 0, untagged: 0, recent: 0, r18: 0, tags: 0, aiSuggest: 0, inbox: 0 },
  sources: [],
  categories: [],
  lastScanAt: null
}

const emptyCatalog: TagCatalogVO = {
  categories: [],
  tags: []
}

describe('useDuplicatesStore 与 formatDuplicateBytes', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {})
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockApi.fetchLibraryOverview.mockResolvedValue(emptyOverview)
    mockApi.fetchTagCatalog.mockResolvedValue(emptyCatalog)
    mockApi.fetchCommonTags.mockResolvedValue([])
    mockApi.fetchGallery.mockResolvedValue({ items: [] })
  })

  afterEach(() => {
    useToastStore().close()
    vi.unstubAllGlobals()
  })

  it('formatDuplicateBytes 正确格式化 B / KB / MB / GB', () => {
    expect(formatDuplicateBytes(0)).toBe('0 B')
    expect(formatDuplicateBytes(512)).toBe('512 B')
    expect(formatDuplicateBytes(1023)).toBe('1023 B')
    expect(formatDuplicateBytes(1024)).toBe('1 KB')
    expect(formatDuplicateBytes(1.5 * 1024 * 1024)).toBe('1.5 MB')
    expect(formatDuplicateBytes(2 * 1024 * 1024 * 1024)).toBe('2.0 GB')
  })

  it('初始无预选、关闭不丢缓存、二次打开秒开、rescan 强制重查', async () => {
    const g1 = makeGroup('exact-1', 'exact', [
      { fileId: 11, byteSize: 1000, recommended: true },
      { fileId: 12, byteSize: 1000, recommended: false }
    ])
    mockApi.findDuplicates.mockResolvedValue({ groups: [g1], reclaimableBytes: 1000 } satisfies DuplicateScanVO)

    const store = useDuplicatesStore()
    await store.openDialog()
    expect(store.open).toBe(true)
    expect(store.loaded).toBe(true)
    expect(store.selected.size).toBe(0)
    expect(store.selectedIds).toEqual([])
    expect(store.selectedBytes).toBe(0)
    expect(store.totalReclaimableBytes).toBe(1000)
    expect(mockApi.findDuplicates).toHaveBeenCalledTimes(1)

    // 勾选后关闭再打开，不丢缓存且不再调用 findDuplicates
    store.toggleGroup(g1)
    expect(store.selectedIds).toEqual([12])
    store.closeDialog()
    expect(store.open).toBe(false)
    expect(store.groups).toHaveLength(1)
    expect(store.selectedIds).toEqual([12])

    await store.openDialog()
    expect(store.open).toBe(true)
    expect(mockApi.findDuplicates).toHaveBeenCalledTimes(1)

    // rescan 强制重查并清空已选
    await store.rescan()
    expect(mockApi.findDuplicates).toHaveBeenCalledTimes(2)
    expect(mockApi.findDuplicates).toHaveBeenLastCalledWith({ force: true })
    expect(store.selected.size).toBe(0)
  })

  it('组级勾选、单卡防全选删光、双统计与定制勾选的清理全部一致性', async () => {
    const g1 = makeGroup('exact-1', 'exact', [
      { fileId: 101, byteSize: 2048, recommended: true },
      { fileId: 102, byteSize: 2048, recommended: false }
    ])
    const g2 = makeGroup('similar-2', 'similar', [
      { fileId: 201, byteSize: 5000, recommended: false },
      { fileId: 202, byteSize: 3000, recommended: false }
    ])
    mockApi.findDuplicates.mockResolvedValue({ groups: [g1, g2], reclaimableBytes: 5048 } satisfies DuplicateScanVO)

    const store = useDuplicatesStore()
    await store.openDialog()

    // g2 全无 recommended，组选时应保留首项 201、选中 202
    expect(store.isGroupSelected(g2)).toBe(false)
    store.toggleGroup(g2)
    expect(store.isGroupSelected(g2)).toBe(true)
    expect(store.selectedIds).toEqual([202])
    expect(store.selectedBytes).toBe(3000)

    // 尝试把 g2 剩下的 201 也勾选掉：必须被拦截以保证至少留 1 项
    store.toggleItem(g2, g2.items[0])
    expect(store.selectedIds).toEqual([202])

    // 再次点击 g2 组勾选：清空 g2
    store.toggleGroup(g2)
    expect(store.isGroupSelected(g2)).toBe(false)
    expect(store.selectedIds).toEqual([])

    // 用户手动把 g2 的首项 201 标为删除（定制勾选），g1 未动：
    // allReclaimableIds 应沿用 g2 的 [201] + g1 的默认 [102]，totalReclaimableBytes = 5000 + 2048
    store.toggleItem(g2, g2.items[0])
    expect(store.selectedIds).toEqual([201])
    expect(store.selectedBytes).toBe(5000)
    expect(store.allReclaimableIds).toEqual([201, 102])
    expect(store.totalReclaimableBytes).toBe(7048)
  })

  it('cleanSelected 与 cleanAll 本地增量裁剪组、支持撤销 toast、无剩余组自动关闭', async () => {
    const g1 = makeGroup('exact-1', 'exact', [
      { fileId: 1, byteSize: 4000, recommended: true },
      { fileId: 2, byteSize: 4000, recommended: false },
      { fileId: 3, byteSize: 4000, recommended: false }
    ])
    const g2 = makeGroup('similar-10', 'similar', [
      { fileId: 10, byteSize: 6000, recommended: true },
      { fileId: 11, byteSize: 3000, recommended: false }
    ])
    mockApi.findDuplicates.mockResolvedValue({ groups: [g1, g2], reclaimableBytes: 11_000 } satisfies DuplicateScanVO)
    mockApi.deleteImageFiles.mockResolvedValue({ batchId: 42, images: 1, skipped: 0 })
    mockApi.undoDelete.mockResolvedValue(undefined)

    const store = useDuplicatesStore()
    await store.openDialog()

    // 仅选 g1 的推荐项 1 并点 cleanSelected：本地应保留 [2, 3] 并提升 2 为 recommended
    store.toggleItem(g1, g1.items[0])
    await store.cleanSelected()
    expect(mockApi.deleteImageFiles).toHaveBeenCalledWith([1])
    expect(store.open).toBe(true)
    expect(store.groups.find((g) => g.id === 'exact-1')?.items.map((i) => ({ fileId: i.fileId, recommended: i.recommended }))).toEqual([
      { fileId: 2, recommended: true },
      { fileId: 3, recommended: false }
    ])
    expect(store.selected.size).toBe(0)
    expect(store.allReclaimableIds).toEqual([3, 11])
    expect(store.totalReclaimableBytes).toBe(7000)

    // 点 cleanAll 清理剩余两组（[3, 11]）：两组都仅剩 1 项被移除，弹窗自动关闭
    mockApi.deleteImageFiles.mockResolvedValue({ batchId: 43, images: 2, skipped: 0 })
    await store.cleanAll()
    expect(mockApi.deleteImageFiles).toHaveBeenLastCalledWith([3, 11])
    expect(store.groups).toEqual([])
    expect(store.open).toBe(false)

    // 触发撤销 toast：恢复后 loaded 应置为 false；弹窗关闭时不立刻重扫
    const toast = useToastStore()
    expect(toast.undoable).toBe(true)
    await toast.undo()
    expect(mockApi.undoDelete).toHaveBeenCalledWith(43)
    expect(store.loaded).toBe(false)
    expect(mockApi.findDuplicates).toHaveBeenCalledTimes(1)

    // 弹窗打开状态下触发撤销 toast：恢复后 loaded 置 false 并立即重查
    await store.openDialog()
    expect(mockApi.findDuplicates).toHaveBeenCalledTimes(2)
    store.toggleItem(g1, g1.items[0])
    mockApi.deleteImageFiles.mockResolvedValue({ batchId: 44, images: 1, skipped: 0 })
    await store.cleanSelected()
    expect(store.open).toBe(true)
    await toast.undo()
    expect(mockApi.undoDelete).toHaveBeenCalledWith(44)
    expect(mockApi.findDuplicates).toHaveBeenCalledTimes(3)
  })
})
