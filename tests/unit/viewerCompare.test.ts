import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { DuplicateGroupVO, DuplicateItemVO, GalleryItemVO } from '@shared/api'

vi.mock('@/api/gallery', () => ({
  fetchGallery: vi.fn(),
  fetchImageDetail: vi.fn().mockResolvedValue(null),
  deleteImageFiles: vi.fn(),
  findDuplicates: vi.fn()
}))

vi.mock('@/api/edit', () => ({
  renameImage: vi.fn(),
  setImagesR18: vi.fn(),
  addImageTag: vi.fn(),
  removeImageTag: vi.fn(),
  fetchCommonTags: vi.fn().mockResolvedValue([]),
  fetchTagCatalog: vi.fn()
}))

vi.mock('@/api/files', () => ({
  deleteImages: vi.fn(),
  undoDelete: vi.fn(),
  copyImageToClipboard: vi.fn(),
  moveImages: vi.fn(),
  copyImages: vi.fn(),
  fetchTransferRoots: vi.fn(),
  undoTransfer: vi.fn(),
  summarizeArchivedSources: vi.fn(),
  cleanupArchivedSources: vi.fn()
}))

vi.mock('@/api/library', () => ({
  fetchLibraryOverview: vi.fn(),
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

const selectionModule = '../../src/renderer/src/utils/gallerySelection.ts'
vi.mock('@/utils/gallerySelection', async () => await import(selectionModule))

vi.mock('@/theme/tagPalette', () => ({
  tagColor: () => ({ bg: '', ink: '', line: '', dot: '' })
}))

const storeModules = {
  duplicates: '../../src/renderer/src/stores/duplicates.ts',
  gallery: '../../src/renderer/src/stores/gallery.ts',
  viewer: '../../src/renderer/src/stores/viewer.ts'
}

type ViewerListSource = 'assistant' | 'duplicate' | null

type ViewerActionId =
  | 'aiAcceptAll'
  | 'aiRejectAll'
  | 'archive'
  | 'copy'
  | 'r18'
  | 'unr18'
  | 'locate'
  | 'delete'

type ViewerActionDescriptor = {
  id: ViewerActionId
  label: string
  tone?: 'accent' | 'mint' | 'pink' | 'danger'
  active?: boolean
  disabled?: boolean
}

type ViewerActionContextInput = {
  comparing: boolean
  hasAttachment: boolean
  listSource: ViewerListSource
  page: 'gallery' | 'tags' | 'assistant'
  view: 'all' | 'untagged' | 'recent' | 'r18' | 'ai' | 'inbox' | 'dir'
  dirKind?: 'source' | 'category' | null
  item: Pick<GalleryItemVO, 'isR18' | 'missing' | 'offline'> | null
  duplicateDeletable?: boolean
}

type ExternalCompareReconcileResult =
  | { mode: 'compare'; pair: [GalleryItemVO, GalleryItemVO] }
  | { mode: 'single'; survivor: GalleryItemVO }
  | { mode: 'close' }

type ExternalItemsReconcileResult =
  | { mode: 'compare'; items: GalleryItemVO[] }
  | { mode: 'single'; survivor: GalleryItemVO }
  | { mode: 'close' }

type ViewerModule = {
  duplicateItemToGalleryItem: (item: DuplicateItemVO) => GalleryItemVO
  pickDuplicateComparePair: (items: readonly DuplicateItemVO[], focusFileId?: number) => [DuplicateItemVO, DuplicateItemVO] | null
  reconcileExternalComparePair: (
    pair: readonly [GalleryItemVO, GalleryItemVO],
    deletedFileIds: ReadonlySet<number>
  ) => ExternalCompareReconcileResult
  reconcileExternalCompareItems: (
    items: readonly GalleryItemVO[],
    deletedFileIds: ReadonlySet<number>
  ) => ExternalItemsReconcileResult
  resolveViewerBarActions: (ctx: ViewerActionContextInput) => ViewerActionDescriptor[]
  useViewerStore: () => {
    open: boolean
    seq: number
    comparing: boolean
    listSource: ViewerListSource
    externalCompareSource: 'duplicate' | null
    duplicateGroupId: string | null
    canPrevGroup: boolean
    canNextGroup: boolean
    comparePage: number
    compareTotalPages: number
    comparePagination: { page: number; totalPages: number; startIndex: number; items: GalleryItemVO[] } | null
    allCompareItems: GalleryItemVO[]
    currentFileId: number | null
    currentItem: GalleryItemVO | null
    compareItems: GalleryItemVO[] | null
    show: (imageId?: number) => void
    showDuplicateList: (items: GalleryItemVO[], fileId: number) => void
    showCompareItems: (items: readonly GalleryItemVO[], source?: 'duplicate' | null) => void
    showDuplicateCompare: (groupId: string, items: readonly GalleryItemVO[]) => void
    setComparePage: (page: number) => void
    stepComparePage: (delta: -1 | 1) => void
    stepDuplicateGroup: (dir: -1 | 1) => void
    reconcileCompare: () => void
    reconcileDeletedFile: (fileId: number) => void
    step: (dir: -1 | 1) => void
  }
}

type GalleryModule = {
  useGalleryStore: () => {
    items: GalleryItemVO[]
    primary: number | null
    setMany: (ids: number[], primary?: number) => void
    removeItemsLocally: (ids: number[]) => void
  }
}

type DuplicatesModule = {
  useDuplicatesStore: () => {
    groups: DuplicateGroupVO[]
  }
}

const {
  duplicateItemToGalleryItem,
  pickDuplicateComparePair,
  reconcileExternalComparePair,
  reconcileExternalCompareItems,
  resolveViewerBarActions,
  useViewerStore
} = (await import(storeModules.viewer)) as ViewerModule

const { useGalleryStore } = (await import(storeModules.gallery)) as GalleryModule
const { useDuplicatesStore } = (await import(storeModules.duplicates)) as DuplicatesModule

function makeDuplicateItem(fileId: number, imageId: number, overrides: Partial<DuplicateItemVO> = {}): DuplicateItemVO {
  return {
    imageId,
    fileId,
    name: `dup_${fileId}.png`,
    path: `D:\\pics\\dup_${fileId}.png`,
    format: 'PNG',
    width: 1200,
    height: 900,
    byteSize: 204800,
    hash: `hash_${imageId}`,
    thumb: 'READY',
    recommended: false,
    ...overrides
  }
}

function makeGalleryItem(imageId: number, fileId = imageId * 10, overrides: Partial<GalleryItemVO> = {}): GalleryItemVO {
  return {
    imageId,
    fileId,
    name: `img_${imageId}_${fileId}.jpg`,
    format: 'JPG',
    width: 1920,
    height: 1080,
    byteSize: 512000,
    hash: `h_${imageId}`,
    thumb: 'READY',
    missing: false,
    offline: false,
    isR18: false,
    tagged: true,
    importedAt: '2026-12-01T00:00:00.000Z',
    takenAt: null,
    ...overrides
  }
}

describe('resolveViewerBarActions', () => {
  const normalItem = { isR18: false, missing: false, offline: false }

  it('在对比模式、纯附件或空条目时左侧留空', () => {
    expect(
      resolveViewerBarActions({
        comparing: true,
        hasAttachment: false,
        listSource: null,
        page: 'gallery',
        view: 'all',
        item: normalItem
      })
    ).toEqual([])

    expect(
      resolveViewerBarActions({
        comparing: false,
        hasAttachment: true,
        listSource: null,
        page: 'assistant',
        view: 'all',
        item: normalItem
      })
    ).toEqual([])

    expect(
      resolveViewerBarActions({
        comparing: false,
        hasAttachment: false,
        listSource: null,
        page: 'gallery',
        view: 'all',
        item: null
      })
    ).toEqual([])
  })

  it('AI 建议视图映射全部采用、全部不要与 R-18（无原始符号字符）', () => {
    expect(
      resolveViewerBarActions({
        comparing: false,
        hasAttachment: false,
        listSource: null,
        page: 'gallery',
        view: 'ai',
        item: { ...normalItem, isR18: true }
      })
    ).toEqual([
      { id: 'aiAcceptAll', label: '全部采用', tone: 'mint' },
      { id: 'aiRejectAll', label: '全部不要' },
      { id: 'r18', label: 'R-18', tone: 'pink', active: true }
    ])
  })

  it('暂存箱与源目录视图映射归入类目录、R-18，并将复制与删除固定在最右侧', () => {
    for (const ctx of [
      { view: 'inbox' as const, dirKind: null },
      { view: 'dir' as const, dirKind: 'source' as const }
    ]) {
      expect(
        resolveViewerBarActions({
          comparing: false,
          hasAttachment: false,
          listSource: null,
          page: 'gallery',
          view: ctx.view,
          dirKind: ctx.dirKind,
          item: normalItem
        }).map((a) => ({ id: a.id, label: a.label }))
      ).toEqual([
        { id: 'archive', label: '归入类目录…' },
        { id: 'r18', label: 'R-18' },
        { id: 'copy', label: '复制' },
        { id: 'delete', label: '删除' }
      ])
    }
  })

  it('全部图片、类目录、最近导入、未打标签将复制与删除固定在最右侧', () => {
    for (const ctx of [
      { view: 'all' as const, dirKind: null },
      { view: 'dir' as const, dirKind: 'category' as const },
      { view: 'recent' as const, dirKind: null },
      { view: 'untagged' as const, dirKind: null }
    ]) {
      expect(
        resolveViewerBarActions({
          comparing: false,
          hasAttachment: false,
          listSource: null,
          page: 'gallery',
          view: ctx.view,
          dirKind: ctx.dirKind,
          item: normalItem
        }).map((a) => ({ id: a.id, label: a.label }))
      ).toEqual([
        { id: 'r18', label: 'R-18' },
        { id: 'locate', label: '定位文件' },
        { id: 'copy', label: '复制' },
        { id: 'delete', label: '删除' }
      ])
    }
  })

  it('R-18 视图保持开关文案为 R-18 并把复制与删除固定在最右侧', () => {
    expect(
      resolveViewerBarActions({
        comparing: false,
        hasAttachment: false,
        listSource: null,
        page: 'gallery',
        view: 'r18',
        item: { ...normalItem, isR18: true }
      })
    ).toEqual([
      { id: 'unr18', label: 'R-18', tone: 'pink', active: true },
      { id: 'locate', label: '定位文件', disabled: false },
      { id: 'copy', label: '复制', disabled: false },
      { id: 'delete', label: '删除', tone: 'danger', disabled: false }
    ])
  })

  it('诺诺助手引用列表仅提供定位文件与复制，不提供删除；重复图片视图支持安全删除态控制', () => {
    expect(
      resolveViewerBarActions({
        comparing: false,
        hasAttachment: false,
        listSource: 'assistant',
        page: 'assistant',
        view: 'all',
        item: normalItem
      })
    ).toEqual([
      { id: 'locate', label: '定位文件', disabled: false },
      { id: 'copy', label: '复制', disabled: false }
    ])

    expect(
      resolveViewerBarActions({
        comparing: false,
        hasAttachment: false,
        listSource: 'duplicate',
        page: 'gallery',
        view: 'all',
        item: normalItem,
        duplicateDeletable: false
      })
    ).toEqual([
      { id: 'locate', label: '定位文件', disabled: false },
      { id: 'copy', label: '复制', disabled: false },
      { id: 'delete', label: '删除', tone: 'danger', disabled: true }
    ])
  })

  it('文件缺失或离线时正确禁用对应文件操作', () => {
    const missingActions = resolveViewerBarActions({
      comparing: false,
      hasAttachment: false,
      listSource: null,
      page: 'gallery',
      view: 'inbox',
      item: { isR18: false, missing: true, offline: false }
    })
    expect(missingActions.find((a) => a.id === 'archive')?.disabled).toBe(true)
    expect(missingActions.find((a) => a.id === 'copy')?.disabled).toBe(true)
    expect(missingActions.find((a) => a.id === 'delete')?.disabled).toBe(false)

    const offlineActions = resolveViewerBarActions({
      comparing: false,
      hasAttachment: false,
      listSource: null,
      page: 'gallery',
      view: 'all',
      item: { isR18: false, missing: false, offline: true }
    })
    expect(offlineActions.find((a) => a.id === 'copy')?.disabled).toBe(true)
    expect(offlineActions.find((a) => a.id === 'locate')?.disabled).toBe(true)
    expect(offlineActions.find((a) => a.id === 'delete')?.disabled).toBe(true)
  })
})

describe('多图对比、画质排序、分页、重复组切换与删除收敛', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {})
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('duplicateItemToGalleryItem 与 pickDuplicateComparePair 正确转换并优先把推荐项放左侧', () => {
    const a = makeDuplicateItem(101, 10, { recommended: false, name: 'copy.png' })
    const b = makeDuplicateItem(102, 10, { recommended: true, name: 'keep.png' })
    const c = makeDuplicateItem(103, 10, { recommended: false, name: 'copy2.png' })

    expect(pickDuplicateComparePair([a])).toBeNull()
    expect(pickDuplicateComparePair([a, b, c])?.map((x) => x.fileId)).toEqual([102, 101])
    expect(pickDuplicateComparePair([a, b, c], 103)?.map((x) => x.fileId)).toEqual([102, 103])

    const converted = duplicateItemToGalleryItem(b)
    expect(converted).toMatchObject({
      imageId: 10,
      fileId: 102,
      name: 'keep.png',
      format: 'PNG',
      width: 1200,
      height: 900,
      byteSize: 204800,
      hash: 'hash_10',
      thumb: 'READY',
      missing: false,
      offline: false
    })
  })

  it('reconcileExternalComparePair 与 reconcileExternalCompareItems 按 fileId 收敛', () => {
    const exactA = makeGalleryItem(10, 101)
    const exactB = makeGalleryItem(10, 102)
    const exactC = makeGalleryItem(10, 103)

    expect(reconcileExternalComparePair([exactA, exactB], new Set())).toEqual({
      mode: 'compare',
      pair: [exactA, exactB]
    })
    expect(reconcileExternalComparePair([exactA, exactB], new Set([101]))).toEqual({
      mode: 'single',
      survivor: exactB
    })
    expect(reconcileExternalComparePair([exactA, exactB], new Set([101, 102]))).toEqual({
      mode: 'close'
    })

    expect(reconcileExternalCompareItems([exactA, exactB, exactC], new Set([102]))).toEqual({
      mode: 'compare',
      items: [exactA, exactC]
    })
    expect(reconcileExternalCompareItems([exactA, exactB, exactC], new Set([101, 103]))).toEqual({
      mode: 'single',
      survivor: exactB
    })
    expect(reconcileExternalCompareItems([exactA, exactB], new Set([101, 102]))).toEqual({
      mode: 'close'
    })
  })

  it('图库多选 >= 2 进入多图对比，按画质降序排列并支持 4 格分页与删除收敛', () => {
    const gallery = useGalleryStore()
    const viewer = useViewerStore()

    // 5 张图：3000x2000 PNG 应排第一，同分下 PNG > WEBP > JPG，再按字节大小
    const lowJpg = makeGalleryItem(1, 10, { format: 'JPG', width: 1280, height: 720, byteSize: 300_000 })
    const midWebp = makeGalleryItem(2, 20, { format: 'WEBP', width: 1920, height: 1080, byteSize: 400_000 })
    const midPngSmall = makeGalleryItem(3, 30, { format: 'PNG', width: 1920, height: 1080, byteSize: 800_000 })
    const midPngLarge = makeGalleryItem(4, 40, { format: 'PNG', width: 1920, height: 1080, byteSize: 1_500_000 })
    const best4k = makeGalleryItem(5, 50, { format: 'PNG', width: 3840, height: 2160, byteSize: 4_000_000 })

    gallery.items = [lowJpg, midWebp, midPngSmall, midPngLarge, best4k]
    gallery.setMany([1, 2, 3, 4, 5], 1)

    viewer.show()
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(true)
    expect(viewer.allCompareItems.map((i) => i.imageId)).toEqual([5, 4, 3, 2, 1])
    expect(viewer.compareTotalPages).toBe(2)
    expect(viewer.comparePage).toBe(1)
    expect(viewer.compareItems?.map((i) => i.imageId)).toEqual([5, 4, 3, 2])
    expect(viewer.comparePagination).toMatchObject({ page: 1, totalPages: 2, startIndex: 0 })

    // 边界向左翻页无效（不递增 seq）
    const seqAtP1 = viewer.seq
    viewer.stepComparePage(-1)
    expect(viewer.comparePage).toBe(1)
    expect(viewer.seq).toBe(seqAtP1)

    // 翻到第 2 页：仅第 5 名
    viewer.stepComparePage(1)
    expect(viewer.comparePage).toBe(2)
    expect(viewer.compareItems?.map((i) => i.imageId)).toEqual([1])
    expect(viewer.comparePagination).toMatchObject({ page: 2, totalPages: 2, startIndex: 4 })
    expect(viewer.seq).toBe(seqAtP1 + 1)

    // 页码越界自动夹紧
    viewer.setComparePage(99)
    expect(viewer.comparePage).toBe(2)

    // 删除第 2 页那 1 张图后，总页数缩回 1，页码自动收敛到 1
    gallery.removeItemsLocally([1])
    viewer.reconcileCompare()
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(true)
    expect(viewer.compareTotalPages).toBe(1)
    expect(viewer.comparePage).toBe(1)
    expect(viewer.compareItems?.map((i) => i.imageId)).toEqual([5, 4, 3, 2])

    // 删到只剩 1 张时回落单图查看
    gallery.removeItemsLocally([5, 4, 3])
    viewer.reconcileCompare()
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(false)
    expect(gallery.primary).toBe(2)

    // 全部移除后关闭
    gallery.setMany([2], 2)
    gallery.items = [lowJpg, midWebp, best4k]
    gallery.setMany([1, 5], 1)
    viewer.show()
    gallery.removeItemsLocally([1, 5])
    viewer.reconcileCompare()
    expect(viewer.open).toBe(false)
  })

  it('重复图片组支持 N 格对比、分页、上一组/下一组无提示切换及组内/组消散删除收敛', () => {
    const duplicates = useDuplicatesStore()
    const viewer = useViewerStore()

    const g1Items = [
      makeDuplicateItem(101, 10, { width: 1000, height: 1000, format: 'JPG', byteSize: 100_000 }),
      makeDuplicateItem(102, 10, { width: 2000, height: 2000, format: 'PNG', byteSize: 900_000, recommended: true }),
      makeDuplicateItem(103, 10, { width: 1500, height: 1500, format: 'WEBP', byteSize: 300_000 }),
      makeDuplicateItem(104, 10, { width: 1500, height: 1500, format: 'PNG', byteSize: 500_000 }),
      makeDuplicateItem(105, 10, { width: 1200, height: 1200, format: 'JPG', byteSize: 200_000 })
    ]
    const g2Items = [
      makeDuplicateItem(201, 20, { recommended: false, byteSize: 150_000 }),
      makeDuplicateItem(202, 20, { recommended: true, byteSize: 150_000 })
    ]
    const g3Items = [
      makeDuplicateItem(301, 30, { width: 1600, height: 1200, format: 'PNG', byteSize: 700_000, recommended: true }),
      makeDuplicateItem(302, 30, { width: 1600, height: 1200, format: 'JPG', byteSize: 400_000 }),
      makeDuplicateItem(303, 30, { width: 800, height: 600, format: 'JPG', byteSize: 120_000 })
    ]

    duplicates.groups = [
      { id: 'g1', kind: 'similar', items: g1Items },
      { id: 'g2', kind: 'exact', items: g2Items },
      { id: 'g3', kind: 'similar', items: g3Items }
    ]

    viewer.showDuplicateCompare('g1', g1Items.map(duplicateItemToGalleryItem))
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(true)
    expect(viewer.externalCompareSource).toBe('duplicate')
    expect(viewer.duplicateGroupId).toBe('g1')
    expect(viewer.canPrevGroup).toBe(false)
    expect(viewer.canNextGroup).toBe(true)
    expect(viewer.compareTotalPages).toBe(2)
    expect(viewer.allCompareItems.map((i) => i.fileId)).toEqual([102, 104, 103, 105, 101])

    // 首组向左切组静默忽略
    const seqBeforeNoop = viewer.seq
    viewer.stepDuplicateGroup(-1)
    expect(viewer.duplicateGroupId).toBe('g1')
    expect(viewer.seq).toBe(seqBeforeNoop)

    // 切到第 2 页后再切下一组，页码重置为 1
    viewer.stepComparePage(1)
    expect(viewer.comparePage).toBe(2)
    viewer.stepDuplicateGroup(1)
    expect(viewer.duplicateGroupId).toBe('g2')
    expect(viewer.comparePage).toBe(1)
    expect(viewer.canPrevGroup).toBe(true)
    expect(viewer.canNextGroup).toBe(true)
    // 同尺寸同格式同字节，recommended=true 的 202 排第一位
    expect(viewer.compareItems?.map((i) => i.fileId)).toEqual([202, 201])

    // 切到第 3 组，末组向右切组静默忽略
    viewer.stepDuplicateGroup(1)
    expect(viewer.duplicateGroupId).toBe('g3')
    expect(viewer.canNextGroup).toBe(false)
    const seqAtLast = viewer.seq
    viewer.stepDuplicateGroup(1)
    expect(viewer.duplicateGroupId).toBe('g3')
    expect(viewer.seq).toBe(seqAtLast)

    // 3 项组 g3 删除 1 份后仍留 2 份，继续留在 g3 对比
    duplicates.groups = [
      duplicates.groups[0],
      duplicates.groups[1],
      { id: 'g3', kind: 'similar', items: g3Items.filter((i) => i.fileId !== 303) }
    ]
    viewer.reconcileDeletedFile(303)
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(true)
    expect(viewer.duplicateGroupId).toBe('g3')
    expect(viewer.compareItems?.map((i) => i.fileId)).toEqual([301, 302])

    // 回到 2 项组 g2，删掉 1 份后 g2 消散，自动顺延到同索引位置的下一可用组 g3
    viewer.stepDuplicateGroup(-1)
    expect(viewer.duplicateGroupId).toBe('g2')
    duplicates.groups = [duplicates.groups[0], duplicates.groups[2]]
    viewer.reconcileDeletedFile(201)
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(true)
    expect(viewer.duplicateGroupId).toBe('g3')
    expect(viewer.comparePage).toBe(1)

    // 所有重复组都清理完后自动关闭
    duplicates.groups = []
    viewer.reconcileDeletedFile(302)
    expect(viewer.open).toBe(false)
  })

  it('showCompareItems 与 reconcileDeletedFile 在无重复组上下文中按 fileId 正常收敛', () => {
    const gallery = useGalleryStore()
    const viewer = useViewerStore()
    gallery.items = []

    const exactA = duplicateItemToGalleryItem(makeDuplicateItem(201, 20, { recommended: true }))
    const exactB = duplicateItemToGalleryItem(makeDuplicateItem(202, 20, { recommended: false }))

    viewer.showCompareItems([exactA, exactB], 'duplicate')
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(true)
    expect(viewer.externalCompareSource).toBe('duplicate')
    expect(viewer.compareItems?.map((i) => i.fileId)).toEqual([201, 202])

    viewer.reconcileCompare()
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(true)

    // 删除右侧副本 202，即使 imageId 相同也只收敛为幸存者 201 的单图查看
    viewer.reconcileDeletedFile(202)
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(false)
    expect(viewer.listSource).toBe('duplicate')
    expect(viewer.currentFileId).toBe(201)
    expect(viewer.currentItem?.fileId).toBe(201)

    // 再删除 201 则关闭
    viewer.reconcileDeletedFile(201)
    expect(viewer.open).toBe(false)

    // 重复图片单图列表按 fileId 步进（同 imageId 多文件也能准确切换）
    const exactC = duplicateItemToGalleryItem(makeDuplicateItem(203, 20))
    viewer.showDuplicateList([exactA, exactB, exactC], 201)
    expect(viewer.currentItem?.fileId).toBe(201)
    viewer.step(1)
    expect(viewer.currentItem?.fileId).toBe(202)
    viewer.step(1)
    expect(viewer.currentItem?.fileId).toBe(203)
    viewer.reconcileDeletedFile(203)
    expect(viewer.open).toBe(true)
    expect(viewer.currentItem?.fileId).toBe(202)
  })
})
