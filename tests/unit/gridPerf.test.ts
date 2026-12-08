import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref, watch, type ComputedRef, type Ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import type { GalleryItemVO, ImageDetailVO } from '@shared/api'
import type { SortKey } from '@shared/settings'

const mockApi = vi.hoisted(() => ({
  fetchGallery: vi.fn(),
  fetchImageDetail: vi.fn(),
  renameImage: vi.fn(),
  setImagesR18: vi.fn(),
  addImageTag: vi.fn(),
  removeImageTag: vi.fn(),
  fetchCommonTags: vi.fn(),
  fetchTagCatalog: vi.fn(),
  deleteImages: vi.fn(),
  undoDelete: vi.fn(),
  fetchLibraryOverview: vi.fn()
}))

const rendererPaths = {
  gridLayout: '../../src/renderer/src/utils/gridLayout.ts',
  gallerySelection: '../../src/renderer/src/utils/gallerySelection.ts',
  galleryStore: '../../src/renderer/src/stores/gallery.ts',
  settingsStore: '../../src/renderer/src/stores/settings.ts',
  viewStore: '../../src/renderer/src/stores/view.ts',
  toastStore: '../../src/renderer/src/stores/toast.ts',
  libraryStore: '../../src/renderer/src/stores/library.ts',
  tagsStore: '../../src/renderer/src/stores/tags.ts',
  transferStore: '../../src/renderer/src/stores/transfer.ts',
  imageGrid: '../../src/renderer/src/components/gallery/ImageGrid.ts'
}

vi.mock('@/utils/gridLayout', async () => await import(rendererPaths.gridLayout))
vi.mock('@/utils/gallerySelection', async () => await import(rendererPaths.gallerySelection))
vi.mock('@/stores/gallery', async () => await import(rendererPaths.galleryStore))
vi.mock('@/stores/settings', async () => await import(rendererPaths.settingsStore))
vi.mock('@/stores/view', async () => await import(rendererPaths.viewStore))
vi.mock('@/stores/toast', async () => await import(rendererPaths.toastStore))
vi.mock('@/stores/library', async () => await import(rendererPaths.libraryStore))
vi.mock('@/stores/tags', async () => await import(rendererPaths.tagsStore))
vi.mock('@/stores/transfer', async () => await import(rendererPaths.transferStore))
vi.mock('@/stores/look', () => ({ useLookStore: () => ({ isActive: () => false }) }))
vi.mock('@/stores/viewer', () => ({ useViewerStore: () => ({ open: false, show: vi.fn() }) }))
vi.mock('@/stores/suggest', () => ({ useSuggestStore: () => ({ busy: false, decide: vi.fn() }) }))
vi.mock('@/components/dialogs/modal', () => ({ hasInteractiveModal: () => false }))
vi.mock('@/utils/viewerMotion', () => ({ findThumbnailRect: () => null, rectOfElement: () => null }))
vi.mock('@/theme/tagPalette', () => ({ tagColor: () => ({ bg: '', ink: '', line: '', dot: '' }) }))

vi.mock('../../src/renderer/src/components/gallery/GridScrollbar.vue', () => ({ default: {} }))
vi.mock('../../src/renderer/src/components/gallery/GridRow.vue', () => ({ default: {} }))
vi.mock('../../src/renderer/src/components/gallery/CategoryDirPicker.vue', () => ({ default: {} }))

vi.mock('@/api/folders', () => ({
  fetchDirChildren: vi.fn(),
  createFolder: vi.fn(),
  renameFolder: vi.fn(),
  deleteFolder: vi.fn(),
  openFolder: vi.fn(),
  fetchCategoryPaths: vi.fn().mockResolvedValue([]),
  removeSource: vi.fn()
}))

vi.mock('@/api/gallery', () => ({
  fetchGallery: mockApi.fetchGallery,
  fetchImageDetail: mockApi.fetchImageDetail,
  thumbUrl: (hash: string) => `ltm://thumb/${hash}`
}))

vi.mock('@/api/edit', () => ({
  renameImage: mockApi.renameImage,
  setImagesR18: mockApi.setImagesR18,
  addImageTag: mockApi.addImageTag,
  removeImageTag: mockApi.removeImageTag,
  fetchCommonTags: mockApi.fetchCommonTags,
  fetchTagCatalog: mockApi.fetchTagCatalog
}))

vi.mock('@/api/files', () => ({
  deleteImages: mockApi.deleteImages,
  undoDelete: mockApi.undoDelete,
  copyImageToClipboard: vi.fn(),
  moveImages: vi.fn(),
  copyImages: vi.fn(),
  fetchTransferRoots: vi.fn(),
  undoTransfer: vi.fn(),
  startNativeDrag: vi.fn(),
  summarizeArchivedSources: vi.fn(),
  cleanupArchivedSources: vi.fn()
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

type GalleryStore = {
  sort: SortKey
  nameOnly: boolean
  rowHeight: number
  items: GalleryItemVO[]
  byIdMap: ReadonlyMap<number, GalleryItemVO>
  selected: number[]
  selectedSet: ReadonlySet<number>
  multi: boolean
  primary: number | null
  primaryItem: GalleryItemVO | undefined
  detail: ImageDetailVO | null
  selectOne: (id: number | null) => void
  toggle: (id: number) => void
  selectRange: (id: number) => void
  setMany: (ids: number[], primary?: number) => void
  toggleGroup: (ids: number[]) => void
  collapse: () => void
  patchItem: (imageId: number, patch: Partial<GalleryItemVO>) => void
  removeImagesLocal: (imageIds: number[]) => void
}

type SettingsStore = {
  values: { groupByMonth: boolean }
  preview: (patch: { groupByMonth?: boolean }) => void
}

type ViewStore = {
  page: string
  view: string
  show: (view: 'all' | 'untagged' | 'recent' | 'r18' | 'ai') => void
}

type TransitionPreview = {
  offsets: readonly number[]
  scrollTop: number
}

type GridLayoutBindings = {
  items: () => GalleryItemVO[]
  sort: () => SortKey
  nameOnly: () => boolean
  rowHeight: () => number
  aiView: () => boolean
  groupByMonth: () => boolean
  collapsedKeys?: Ref<ReadonlySet<string>>
  transitionPreview?: Ref<TransitionPreview | null>
  galleryWidth: Ref<number>
  gridContentWidth: Ref<number>
  viewportHeight: Ref<number>
  scrollTop: Ref<number>
  canvasOffsets: Ref<number[]>
}

type FlatRowLike = { firstId: number; top: number; height: number }

type ImageGridModule = {
  areAllGroupIdsSelected: (ids: readonly number[], selectedSet: ReadonlySet<number>, multi: boolean) => boolean
  createImageGridLayout: (deps: GridLayoutBindings) => {
    partitions: ComputedRef<Array<{ key: string; ids: number[] }>>
    fluidGroups: ComputedRef<Array<{ key: string }>>
    groups: ComputedRef<Array<{ key: string; ids: number[]; collapsed: boolean; rows: unknown[]; canvasHeightPx: number }>>
    flatLayout: ComputedRef<{
      flat: FlatRowLike[]
      byTileId: { get: (id: number) => FlatRowLike | undefined }
    }>
    visibleRowsByGroup: ComputedRef<FlatRowLike[][]>
  }
}

const { useGalleryStore } = (await import(rendererPaths.galleryStore)) as { useGalleryStore: () => GalleryStore }
const { useSettingsStore } = (await import(rendererPaths.settingsStore)) as { useSettingsStore: () => SettingsStore }
const { useViewStore } = (await import(rendererPaths.viewStore)) as { useViewStore: () => ViewStore }
const { binarySearchVisibleRows } = (await import(rendererPaths.gridLayout)) as {
  binarySearchVisibleRows: (
    items: ReadonlyArray<{ top: number; height: number }>,
    scrollTop: number,
    viewportHeight: number,
    overscan?: number
  ) => { start: number; end: number }
}
const { areAllGroupIdsSelected, createImageGridLayout } = (await import(rendererPaths.imageGrid)) as ImageGridModule

const ITEM_COUNT = 10_000
const ASPECT_SAMPLES: ReadonlyArray<[number, number]> = [
  [1600, 1200],
  [1200, 1600],
  [1920, 1080],
  [1000, 1000],
  [2400, 960],
  [900, 1600]
]

function buildMockGalleryItems(count: number): GalleryItemVO[] {
  const items: GalleryItemVO[] = new Array(count)
  for (let i = 0; i < count; i++) {
    const id = i + 1
    const month = 12 - Math.floor((i * 12) / count)
    const day = (i % 28) + 1
    const [width, height] = ASPECT_SAMPLES[i % ASPECT_SAMPLES.length]
    const mm = String(month).padStart(2, '0')
    const dd = String(day).padStart(2, '0')
    items[i] = {
      imageId: id,
      fileId: id * 10,
      name: `pic_${id}.jpg`,
      format: 'JPG',
      width,
      height,
      byteSize: 256_000 + (i % 1024),
      hash: `hash_${id}`,
      thumb: 'READY',
      missing: false,
      offline: false,
      isR18: i % 10 === 0,
      tagged: i % 5 !== 0,
      importedAt: `2026-${mm}-${dd}T10:00:00.000Z`,
      takenAt: null
    }
  }
  return items
}

function makeDetail(item: GalleryItemVO): ImageDetailVO {
  return {
    ...item,
    r18ByModel: false,
    exif: null,
    displayName: null,
    tags: [{ id: 1, name: '风景', categoryId: 1 }],
    locations: [
      {
        fileId: item.fileId,
        rootKind: 'SOURCE',
        rootName: 'pics',
        relPath: item.name,
        path: `D:\\pics\\${item.name}`,
        missing: false,
        offline: false
      }
    ],
    hasLooked: false
  }
}

describe('万图网格渲染与交互性能基准（10,000 张图片）', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {})
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockApi.fetchImageDetail.mockImplementation(async (id: number) =>
      makeDetail({
        imageId: id,
        fileId: id * 10,
        name: `pic_${id}.jpg`,
        format: 'JPG',
        width: 1600,
        height: 1200,
        byteSize: 1024,
        hash: `hash_${id}`,
        thumb: 'READY',
        missing: false,
        offline: false,
        isR18: false,
        tagged: true,
        importedAt: '2026-11-01T00:00:00.000Z',
        takenAt: null
      })
    )
    mockApi.fetchCommonTags.mockResolvedValue([])
    mockApi.fetchLibraryOverview.mockResolvedValue({
      counts: { total: ITEM_COUNT, tagged: 8000, untagged: 2000, recent: 100, r18: 1000, tags: 20, aiSuggest: 0 },
      sources: [],
      categories: [],
      lastScanAt: null
    })
    mockApi.fetchTagCatalog.mockResolvedValue({ categories: [], tags: [] })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('10,000 图初始化分区与流式虚拟布局在合理耗时内完成，且多选操作零重算（recompute === 0）与 < 2ms', async () => {
    const items = buildMockGalleryItems(ITEM_COUNT)
    const gallery = useGalleryStore()
    const settings = useSettingsStore()
    const viewStore = useViewStore()
    viewStore.show('all')
    settings.preview({ groupByMonth: true })

    const galleryWidth = ref(1440)
    const gridContentWidth = ref(1120)
    const viewportHeight = ref(900)
    const scrollTop = ref(0)
    const collapsedKeys = ref<ReadonlySet<string>>(new Set())
    const canvasOffsets = ref<number[]>(Array.from({ length: 12 }, (_, i) => i * 10_000))

    const scope = effectScope()
    const layout = scope.run(() =>
      createImageGridLayout({
        items: () => gallery.items,
        sort: () => gallery.sort,
        nameOnly: () => gallery.nameOnly,
        rowHeight: () => gallery.rowHeight,
        aiView: () => viewStore.page === 'gallery' && viewStore.view === 'ai',
        groupByMonth: () => settings.values.groupByMonth,
        collapsedKeys,
        galleryWidth,
        gridContentWidth,
        viewportHeight,
        scrollTop,
        canvasOffsets
      })
    )!

    try {
      gallery.items = items
      const initStart = performance.now()
      const parts = layout.partitions.value
      const grps = layout.groups.value
      const flat = layout.flatLayout.value
      const visible = layout.visibleRowsByGroup.value
      const initElapsed = performance.now() - initStart

      expect(parts).toHaveLength(12)
      expect(grps).toHaveLength(12)
      expect(flat.flat.length).toBeGreaterThan(1000)
      expect(flat.byTileId.get(1)?.firstId).toBe(1)
      expect(flat.byTileId.get(ITEM_COUNT)).toBeDefined()
      expect(visible[0].length).toBeGreaterThan(0)
      expect(initElapsed).toBeLessThan(300)

      let partitionRuns = 0
      let fluidRuns = 0
      let groupRuns = 0
      let flatRuns = 0
      let visibleRuns = 0

      watch(layout.partitions, () => { partitionRuns += 1 }, { flush: 'sync' })
      watch(layout.fluidGroups, () => { fluidRuns += 1 }, { flush: 'sync' })
      watch(layout.groups, () => { groupRuns += 1 }, { flush: 'sync' })
      watch(layout.flatLayout, () => { flatRuns += 1 }, { flush: 'sync' })
      watch(layout.visibleRowsByGroup, () => { visibleRuns += 1 }, { flush: 'sync' })

      // 验证多选增减、单选、范围连选、分组全选/取消、Esc 折叠时，布局链零重算
      gallery.selectOne(1)
      const toggleStart = performance.now()
      gallery.toggle(2)
      const singleToggleElapsed = performance.now() - toggleStart
      expect(singleToggleElapsed).toBeLessThan(2)

      for (let id = 3; id <= 50; id++) {
        const t0 = performance.now()
        gallery.toggle(id)
        expect(performance.now() - t0).toBeLessThan(2)
      }

      gallery.selectRange(120)
      gallery.setMany([10, 20, 30, 40], 20)
      gallery.toggleGroup(grps[0].ids.slice(0, 50))
      gallery.collapse()

      expect(partitionRuns).toBe(0)
      expect(fluidRuns).toBe(0)
      expect(groupRuns).toBe(0)
      expect(flatRuns).toBe(0)
      expect(visibleRuns).toBe(0)

      // 验证标题栏纯 helper 判断全选的正确性
      const smallGroupIds = [101, 102, 103]
      gallery.selectOne(101)
      expect(areAllGroupIdsSelected(smallGroupIds, gallery.selectedSet, gallery.multi)).toBe(false)
      gallery.toggle(102)
      expect(areAllGroupIdsSelected(smallGroupIds, gallery.selectedSet, gallery.multi)).toBe(false)
      gallery.toggle(103)
      expect(areAllGroupIdsSelected(smallGroupIds, gallery.selectedSet, gallery.multi)).toBe(true)

      // 验证开合右栏（仅 gridContentWidth 变化）时，partitions 与 fluidGroups 零重算
      gridContentWidth.value = 1400
      void layout.visibleRowsByGroup.value
      expect(partitionRuns).toBe(0)
      expect(fluidRuns).toBe(0)
      expect(groupRuns).toBe(1)
      expect(flatRuns).toBe(1)

      // 验证折叠/展开分组时，partitions 与 fluidGroups 零重算，仅收起组 rows 置空且保留 ids
      const firstGroupKey = grps[0].key
      const firstGroupIds = grps[0].ids
      collapsedKeys.value = new Set([firstGroupKey])
      const collapsedGroups = layout.groups.value
      expect(partitionRuns).toBe(0)
      expect(fluidRuns).toBe(0)
      expect(collapsedGroups[0].collapsed).toBe(true)
      expect(collapsedGroups[0].rows).toEqual([])
      expect(collapsedGroups[0].canvasHeightPx).toBe(0)
      expect(collapsedGroups[0].ids).toEqual(firstGroupIds)

      collapsedKeys.value = new Set()
      expect(layout.groups.value[0].collapsed).toBe(false)
      expect(layout.groups.value[0].rows.length).toBeGreaterThan(0)
      expect(partitionRuns).toBe(0)
      expect(fluidRuns).toBe(0)

      console.info(
        `[gridPerf] init(10k)=${initElapsed.toFixed(2)}ms, singleToggle=${singleToggleElapsed.toFixed(3)}ms, rows=${flat.flat.length}`
      )
    } finally {
      scope.stop()
    }
  })

  it('视口二分查找可见行与 patchItem / removeImagesLocal 在 10,000 图下保持正确且耗时 < 10ms', async () => {
    const items = buildMockGalleryItems(ITEM_COUNT)
    const gallery = useGalleryStore()
    gallery.items = items
    gallery.selectOne(5000)
    gallery.detail = makeDetail(items[4999])

    // 构造 10,000 图布局并测试视口二分查找可见行
    const scope = effectScope()
    const galleryWidth = ref(1440)
    const gridContentWidth = ref(1120)
    const viewportHeight = ref(900)
    const scrollTop = ref(0)
    const canvasOffsets = ref<number[]>([0])
    const layout = scope.run(() =>
      createImageGridLayout({
        items: () => gallery.items,
        sort: () => 'size',
        nameOnly: () => false,
        rowHeight: () => gallery.rowHeight,
        aiView: () => false,
        groupByMonth: () => false,
        galleryWidth,
        gridContentWidth,
        viewportHeight,
        scrollTop,
        canvasOffsets
      })
    )!

    try {
      const flat = layout.flatLayout.value.flat
      expect(flat.length).toBeGreaterThan(1000)
      const midRow = flat[Math.floor(flat.length / 2)]

      const searchStart = performance.now()
      const range = binarySearchVisibleRows(flat, midRow.top, 900, 600)
      const searchElapsed = performance.now() - searchStart

      expect(searchElapsed).toBeLessThan(10)
      expect(range.start).toBeLessThan(range.end)
      expect(flat[range.start].top + flat[range.start].height).toBeGreaterThan(midRow.top - 600)
      expect(flat[range.end - 1].top).toBeLessThan(midRow.top + 900 + 600)

      // 验证 O(1) byIdMap 与 patchItem 局部更新（同步 items 与 detail）
      expect(gallery.byIdMap.get(5000)?.name).toBe('pic_5000.jpg')
      expect(gallery.primaryItem?.imageId).toBe(5000)

      const patchStart = performance.now()
      gallery.patchItem(5000, { name: 'renamed_5000.jpg', isR18: true })
      const patchElapsed = performance.now() - patchStart

      expect(patchElapsed).toBeLessThan(10)
      expect(gallery.byIdMap.get(5000)?.name).toBe('renamed_5000.jpg')
      expect(gallery.byIdMap.get(5000)?.isR18).toBe(true)
      expect(gallery.primaryItem?.name).toBe('renamed_5000.jpg')
      expect(gallery.detail?.name).toBe('renamed_5000.jpg')
      expect(gallery.detail?.isR18).toBe(true)

      // 验证 removeImagesLocal 局部移除并更新 selected / primary
      const removeStart = performance.now()
      gallery.removeImagesLocal([5000])
      const removeElapsed = performance.now() - removeStart

      expect(removeElapsed).toBeLessThan(10)
      expect(gallery.items).toHaveLength(ITEM_COUNT - 1)
      expect(gallery.byIdMap.get(5000)).toBeUndefined()
      expect(gallery.primary).toBe(5001)
      expect(gallery.selected).toEqual([5001])

      console.info(
        `[gridPerf] binarySearch=${searchElapsed.toFixed(3)}ms, patchItem=${patchElapsed.toFixed(3)}ms, removeImagesLocal=${removeElapsed.toFixed(3)}ms`
      )
    } finally {
      scope.stop()
    }
  })

  it('非单调分组偏移与折叠预测视口下，相邻分组可见行保持挂载且零重排', () => {
    const items = buildMockGalleryItems(1200)
    const gallery = useGalleryStore()
    const settings = useSettingsStore()
    const viewStore = useViewStore()
    viewStore.show('all')
    settings.preview({ groupByMonth: true })
    gallery.items = items

    const galleryWidth = ref(1440)
    const gridContentWidth = ref(1120)
    const viewportHeight = ref(900)
    const scrollTop = ref(0)
    const transitionPreview = ref<TransitionPreview | null>(null)
    const canvasOffsets = ref<number[]>(Array.from({ length: 12 }, (_, i) => (i === 0 ? 40 : 90 + (i - 1) * 2000)))

    const scope = effectScope()
    const layout = scope.run(() =>
      createImageGridLayout({
        items: () => gallery.items,
        sort: () => gallery.sort,
        nameOnly: () => gallery.nameOnly,
        rowHeight: () => gallery.rowHeight,
        aiView: () => false,
        groupByMonth: () => settings.values.groupByMonth,
        transitionPreview,
        galleryWidth,
        gridContentWidth,
        viewportHeight,
        scrollTop,
        canvasOffsets
      })
    )!

    try {
      let partitionRuns = 0
      let fluidRuns = 0
      watch(layout.partitions, () => { partitionRuns += 1 }, { flush: 'sync' })
      watch(layout.fluidGroups, () => { fluidRuns += 1 }, { flush: 'sync' })

      // 场景 1：组 0 已扩展出大 canvasHeightPx，组 1 仍在 canvasOffsets[1] = 90（展开瞬间非单调偏移）
      expect(layout.groups.value[0].canvasHeightPx).toBeGreaterThan(2000)
      const nonMonoVisible = layout.visibleRowsByGroup.value
      expect(nonMonoVisible[0].length).toBeGreaterThan(0)
      expect(nonMonoVisible[1].length).toBeGreaterThan(0)

      // 场景 2：组 1 原本在视口外（50,000），设置 transitionPreview 将其预测偏移拉入视口
      canvasOffsets.value = Array.from({ length: 12 }, (_, i) => (i === 0 ? 40 : 50_000 + i * 2000))
      expect(layout.visibleRowsByGroup.value[0].length).toBeGreaterThan(0)
      expect(layout.visibleRowsByGroup.value[1]).toHaveLength(0)

      transitionPreview.value = {
        offsets: Array.from({ length: 12 }, (_, i) => (i === 0 ? 40 : 90 + (i - 1) * 2000)),
        scrollTop: 0
      }
      const previewVisible = layout.visibleRowsByGroup.value
      expect(previewVisible[0].length).toBeGreaterThan(0)
      expect(previewVisible[1].length).toBeGreaterThan(0)
      expect(partitionRuns).toBe(0)
      expect(fluidRuns).toBe(0)
    } finally {
      scope.stop()
    }
  })
})
