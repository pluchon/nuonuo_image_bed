import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { GalleryItemVO, ImageDetailVO, LibraryOverviewVO, TagCatalogVO } from '@shared/api'
import {
  areAllGroupIdsSelected,
  computeGroupToggle,
  getGroupSelectionState,
  MAX_SELECTION
} from '../../src/renderer/src/utils/gallerySelection'

const mockApi = vi.hoisted(() => ({
  fetchGallery: vi.fn(),
  fetchImageDetail: vi.fn(),
  fetchCommonTags: vi.fn(),
  fetchTagCatalog: vi.fn(),
  fetchLibraryOverview: vi.fn()
}))

vi.mock('@/api/gallery', () => ({
  fetchGallery: mockApi.fetchGallery,
  fetchImageDetail: mockApi.fetchImageDetail
}))

vi.mock('@/api/edit', () => ({
  renameImage: vi.fn(),
  setImagesR18: vi.fn(),
  addImageTag: vi.fn(),
  removeImageTag: vi.fn(),
  fetchCommonTags: mockApi.fetchCommonTags,
  fetchTagCatalog: mockApi.fetchTagCatalog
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

const storeModules = {
  gallerySelection: '../../src/renderer/src/utils/gallerySelection.ts',
  gallery: '../../src/renderer/src/stores/gallery.ts',
  view: '../../src/renderer/src/stores/view.ts',
  toast: '../../src/renderer/src/stores/toast.ts'
}

vi.mock('@/utils/gallerySelection', async () => await import(storeModules.gallerySelection))

vi.mock('@/theme/tagPalette', () => ({
  tagColor: () => ({ bg: '', ink: '', line: '', dot: '' })
}))

const { useGalleryStore } = (await import(storeModules.gallery)) as {
  useGalleryStore: () => {
    selected: number[]
    selectedSet: ReadonlySet<number>
    multi: boolean
    primary: number | null
    load: () => Promise<void>
    selectOne: (id: number | null) => void
    toggle: (id: number) => void
    setMany: (ids: number[], primary?: number) => void
    toggleGroup: (ids: number[]) => void
  }
}

const { useViewStore } = (await import(storeModules.view)) as {
  useViewStore: () => {
    show: (view: 'all' | 'untagged' | 'recent' | 'r18' | 'ai') => void
    showDir: (dir: { kind: 'source'; id: number; sub?: string } | { kind: 'category'; name: string }) => void
  }
}

const { useToastStore } = (await import(storeModules.toast)) as {
  useToastStore: () => {
    text: string
    kind: string
    close: () => void
  }
}

function makeRange(start: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => start + i)
}

function makeItem(id: number): GalleryItemVO {
  return {
    imageId: id,
    fileId: id * 10,
    name: `pic_${id}.jpg`,
    format: 'JPG',
    width: 1200,
    height: 800,
    byteSize: 1024,
    hash: `hash_${id}`,
    thumb: 'READY',
    missing: false,
    offline: false,
    isR18: false,
    tagged: false,
    importedAt: '2026-11-01T00:00:00.000Z',
    takenAt: null
  }
}

function makeDetail(item: GalleryItemVO): ImageDetailVO {
  return {
    ...item,
    r18ByModel: false,
    exif: null,
    displayName: null,
    tags: [],
    locations: [],
    hasLooked: false
  }
}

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

describe('gallerySelection helpers', () => {
  it('returns none in single-select mode or when group has no selected items', () => {
    const ids = [1, 2, 3]
    expect(getGroupSelectionState(ids, new Set([1]), false)).toBe('none')
    expect(getGroupSelectionState(ids, new Set(), true)).toBe('none')
    expect(getGroupSelectionState([], new Set([1, 2]), true)).toBe('none')
    expect(areAllGroupIdsSelected(ids, new Set([1]), false)).toBe(false)
  })

  it('distinguishes none, partial, and all for regular groups (<= MAX_SELECTION)', () => {
    const ids = [10, 11, 12, 13]
    expect(getGroupSelectionState(ids, new Set([99, 100]), true)).toBe('none')
    expect(getGroupSelectionState(ids, new Set([10, 99]), true)).toBe('partial')
    expect(getGroupSelectionState(ids, new Set([10, 11, 12]), true)).toBe('partial')
    expect(getGroupSelectionState(ids, new Set([10, 11, 12, 13]), true)).toBe('all')
    expect(areAllGroupIdsSelected(ids, new Set([10, 11, 12, 13]), true)).toBe(true)
  })

  it('treats oversized groups (> MAX_SELECTION, e.g. 3385 items) as partial below 200 and all at 200', () => {
    const bigGroup = makeRange(1, 3385)
    const partial50 = new Set(bigGroup.slice(0, 50))
    const partial199 = new Set(bigGroup.slice(0, 199))
    const capped200 = new Set(bigGroup.slice(0, MAX_SELECTION))

    expect(getGroupSelectionState(bigGroup, partial50, true)).toBe('partial')
    expect(areAllGroupIdsSelected(bigGroup, partial50, true)).toBe(false)

    expect(getGroupSelectionState(bigGroup, partial199, true)).toBe('partial')
    expect(areAllGroupIdsSelected(bigGroup, partial199, true)).toBe(false)

    expect(getGroupSelectionState(bigGroup, capped200, true)).toBe('all')
    expect(areAllGroupIdsSelected(bigGroup, capped200, true)).toBe(true)
  })

  it('computes group toggle forward and backward even for oversized groups and cross-group selections', () => {
    const bigGroup = makeRange(1, 3385)
    const selectRes = computeGroupToggle(bigGroup, [1], 1, false)
    expect(selectRes).not.toBeNull()
    expect(selectRes?.mode).toBe('select')
    expect(selectRes?.exceededLimit).toBe(true)
    expect(selectRes?.selected).toHaveLength(MAX_SELECTION)
    expect(selectRes?.primary).toBe(1)

    const deselectRes = computeGroupToggle(bigGroup, selectRes!.selected, selectRes!.primary, true)
    expect(deselectRes).toEqual({
      selected: [1],
      primary: 1,
      exceededLimit: false,
      mode: 'deselect'
    })

    // 跨月多选：A 组 10 张全选，B 组 10 张选 3 张
    const groupA = makeRange(1, 10)
    const groupB = makeRange(101, 10)
    const crossSelected = [...groupA, 101, 102, 103]
    const crossSet = new Set(crossSelected)
    expect(getGroupSelectionState(groupA, crossSet, true)).toBe('all')
    expect(getGroupSelectionState(groupB, crossSet, true)).toBe('partial')

    const toggleAOff = computeGroupToggle(groupA, crossSelected, 5, true)
    expect(toggleAOff).toEqual({
      selected: [101, 102, 103],
      primary: 101,
      exceededLimit: false,
      mode: 'deselect'
    })

    // 跨月达到上限时：A 组 150 张 + B 组 50 张，各自只占一部分且都不超过 300 张组规模
    const largeA = makeRange(1, 300)
    const largeB = makeRange(1001, 300)
    const cappedCross = [...largeA.slice(0, 150), ...largeB.slice(0, 50)]
    expect(getGroupSelectionState(largeA, new Set(cappedCross), true)).toBe('partial')
    expect(getGroupSelectionState(largeB, new Set(cappedCross), true)).toBe('partial')

    const tryAddMoreB = computeGroupToggle(largeB, cappedCross, 1, true)
    expect(tryAddMoreB?.mode).toBe('select')
    expect(tryAddMoreB?.exceededLimit).toBe(true)
    expect(tryAddMoreB?.selected).toHaveLength(MAX_SELECTION)
  })
})

describe('useGalleryStore toggleGroup across views', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {})
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockApi.fetchLibraryOverview.mockResolvedValue(emptyOverview)
    mockApi.fetchTagCatalog.mockResolvedValue(emptyCatalog)
    mockApi.fetchCommonTags.mockResolvedValue([])
  })

  afterEach(() => {
    useToastStore().close()
    vi.unstubAllGlobals()
  })

  it('tracks partial and all states and toggles oversized group cleanly in untagged view', async () => {
    const items = makeRange(1, 300).map(makeItem)
    mockApi.fetchGallery.mockResolvedValue({ items })
    mockApi.fetchImageDetail.mockImplementation(async (id: number) => makeDetail(makeItem(id)))

    useViewStore().show('untagged')
    const gallery = useGalleryStore()
    await gallery.load()

    const groupIds = items.map((i) => i.imageId)
    expect(getGroupSelectionState(groupIds, gallery.selectedSet, gallery.multi)).toBe('none')

    gallery.toggle(2)
    gallery.toggle(3)
    expect(getGroupSelectionState(groupIds, gallery.selectedSet, gallery.multi)).toBe('partial')

    gallery.toggleGroup(groupIds)
    expect(gallery.selected).toHaveLength(MAX_SELECTION)
    expect(useToastStore().text).toContain(`${MAX_SELECTION}`)
    expect(getGroupSelectionState(groupIds, gallery.selectedSet, gallery.multi)).toBe('all')

    gallery.toggleGroup(groupIds)
    expect(gallery.selected).toEqual([1])
    expect(gallery.multi).toBe(false)
    expect(getGroupSelectionState(groupIds, gallery.selectedSet, gallery.multi)).toBe('none')
  })

  it('works uniformly in all, recent, r18, and dir views', async () => {
    const items = makeRange(1, 5).map(makeItem)
    mockApi.fetchGallery.mockResolvedValue({ items })
    mockApi.fetchImageDetail.mockImplementation(async (id: number) => makeDetail(makeItem(id)))

    const viewStore = useViewStore()
    const gallery = useGalleryStore()
    const groupIds = items.map((i) => i.imageId)

    const views: Array<() => void> = [
      () => viewStore.show('all'),
      () => viewStore.show('recent'),
      () => viewStore.show('r18'),
      () => viewStore.showDir({ kind: 'category', name: '插画' })
    ]

    for (const enterView of views) {
      enterView()
      await gallery.load()
      gallery.toggle(2)
      expect(getGroupSelectionState(groupIds, gallery.selectedSet, gallery.multi)).toBe('partial')
      gallery.toggleGroup(groupIds)
      expect(getGroupSelectionState(groupIds, gallery.selectedSet, gallery.multi)).toBe('all')
      gallery.toggleGroup(groupIds)
      expect(getGroupSelectionState(groupIds, gallery.selectedSet, gallery.multi)).toBe('none')
    }
  })
})
