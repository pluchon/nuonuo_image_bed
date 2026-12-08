import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { DirNodeVO, FolderRefDTO } from '@shared/api'

const mockApi = vi.hoisted(() => ({
  fetchDirChildren: vi.fn()
}))

vi.mock('@/api/folders', () => ({
  createFolder: vi.fn(),
  deleteFolder: vi.fn(),
  fetchDirChildren: mockApi.fetchDirChildren,
  openFolder: vi.fn(),
  removeSource: vi.fn(),
  renameFolder: vi.fn()
}))

vi.mock('@/api/files', () => ({
  cleanupArchivedSources: vi.fn(),
  summarizeArchivedSources: vi.fn(),
  undoDelete: vi.fn(),
  copyImageToClipboard: vi.fn(),
  deleteImages: vi.fn(),
  moveImages: vi.fn(),
  copyImages: vi.fn(),
  fetchTransferRoots: vi.fn(),
  undoTransfer: vi.fn()
}))

vi.mock('@/api/scan', () => ({
  fetchScanState: vi.fn(),
  startScan: vi.fn(),
  stopScan: vi.fn(),
  subscribeScanState: vi.fn()
}))

vi.mock('@/api/gallery', () => ({
  fetchGallery: vi.fn(),
  fetchImageDetail: vi.fn()
}))

vi.mock('@/api/edit', () => ({
  renameImage: vi.fn(),
  setImagesR18: vi.fn(),
  addImageTag: vi.fn(),
  removeImageTag: vi.fn(),
  fetchCommonTags: vi.fn(),
  fetchTagCatalog: vi.fn()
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

vi.mock('@/utils/gridLayout', () => ({
  DEFAULT_ZOOM: 2,
  ROW_HEIGHTS: [110, 140, 180, 230, 300]
}))

const selectionModule = '../../src/renderer/src/utils/gallerySelection.ts'
vi.mock('@/utils/gallerySelection', async () => await import(selectionModule))

vi.mock('@/theme/tagPalette', () => ({
  tagColor: () => ({ bg: '', ink: '', line: '', dot: '' })
}))

const foldersModulePath = '../../src/renderer/src/stores/folders.ts'
const toastModulePath = '../../src/renderer/src/stores/toast.ts'

type FoldersStoreModule = {
  EXPAND_STEP_DEPTH: number
  MAX_TREE_RENDER_DEPTH: number
  REFRESH_CONCURRENCY: number
  folderKey: (ref: FolderRefDTO) => string
  isDescendantOpenVisible: (openMap: Record<string, FolderRefDTO>, ref: FolderRefDTO) => boolean
  useFoldersStore: () => {
    open: Record<string, FolderRefDTO>
    kids: Record<string, DirNodeVO[]>
    isOpen: (ref: FolderRefDTO) => boolean
    childrenOf: (ref: FolderRefDTO) => DirNodeVO[]
    load: (ref: FolderRefDTO) => Promise<void>
    toggle: (ref: FolderRefDTO) => Promise<void>
    expand: (ref: FolderRefDTO) => Promise<void>
    collapseSubtree: (ref: FolderRefDTO) => void
    refresh: () => Promise<void>
  }
}

type ToastStoreModule = {
  useToastStore: () => {
    close: () => void
  }
}

const {
  EXPAND_STEP_DEPTH,
  MAX_TREE_RENDER_DEPTH,
  REFRESH_CONCURRENCY,
  folderKey,
  isDescendantOpenVisible,
  useFoldersStore
} = (await import(foldersModulePath)) as FoldersStoreModule

const { useToastStore } = (await import(toastModulePath)) as ToastStoreModule

describe('useFoldersStore (bounded tree expansion & refresh concurrency)', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {})
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockApi.fetchDirChildren.mockResolvedValue([])
  })

  afterEach(() => {
    useToastStore().close()
    vi.unstubAllGlobals()
  })

  it('exports bounded tree constants', () => {
    expect(EXPAND_STEP_DEPTH).toBe(1)
    expect(MAX_TREE_RENDER_DEPTH).toBe(6)
    expect(REFRESH_CONCURRENCY).toBe(4)
  })

  it('collapsing a parent prunes open descendant keys so re-expanding only reveals 1 level', async () => {
    const folders = useFoldersStore()

    const srcRoot: FolderRefDTO = { kind: 'source', id: 1, sub: '' }
    const srcA: FolderRefDTO = { kind: 'source', id: 1, sub: 'a' }
    const srcAB: FolderRefDTO = { kind: 'source', id: 1, sub: 'a\\b' }
    const srcSiblingAB: FolderRefDTO = { kind: 'source', id: 1, sub: 'ab' }
    const srcOtherRoot: FolderRefDTO = { kind: 'source', id: 2, sub: '' }

    const catRoot: FolderRefDTO = { kind: 'category', path: '插画' }
    const catChild: FolderRefDTO = { kind: 'category', path: '插画\\日系' }
    const catSibling: FolderRefDTO = { kind: 'category', path: '插画2' }

    await folders.expand(srcRoot)
    await folders.expand(srcA)
    await folders.expand(srcAB)
    await folders.expand(srcSiblingAB)
    await folders.expand(srcOtherRoot)
    await folders.expand(catRoot)
    await folders.expand(catChild)
    await folders.expand(catSibling)

    // 收起 srcA：仅 srcA 与 srcAB 被剪除，srcSiblingAB 与 srcOtherRoot 保持展开
    await folders.toggle(srcA)
    expect(folders.isOpen(srcRoot)).toBe(true)
    expect(folders.isOpen(srcA)).toBe(false)
    expect(folders.isOpen(srcAB)).toBe(false)
    expect(folders.isOpen(srcSiblingAB)).toBe(true)
    expect(folders.isOpen(srcOtherRoot)).toBe(true)

    // 重新展开 srcA：只展开 1 层，子孙 srcAB 保持收起
    mockApi.fetchDirChildren.mockClear()
    await folders.toggle(srcA)
    expect(folders.isOpen(srcA)).toBe(true)
    expect(folders.isOpen(srcAB)).toBe(false)
    expect(mockApi.fetchDirChildren).toHaveBeenCalledTimes(1)
    expect(mockApi.fetchDirChildren).toHaveBeenCalledWith(srcA)

    // 收起整个源目录根：清理该源目录下全部子孙
    await folders.toggle(srcRoot)
    expect(folders.isOpen(srcRoot)).toBe(false)
    expect(folders.isOpen(srcA)).toBe(false)
    expect(folders.isOpen(srcSiblingAB)).toBe(false)
    expect(folders.isOpen(srcOtherRoot)).toBe(true)

    // 收起类目录插画：清理插画\\日系，但保留前缀相近的插画2
    await folders.toggle(catRoot)
    expect(folders.isOpen(catRoot)).toBe(false)
    expect(folders.isOpen(catChild)).toBe(false)
    expect(folders.isOpen(catSibling)).toBe(true)
  })

  it('isDescendantOpenVisible validates full ancestor chain', () => {
    const openMap: Record<string, FolderRefDTO> = {}
    const root: FolderRefDTO = { kind: 'source', id: 1, sub: '' }
    const child: FolderRefDTO = { kind: 'source', id: 1, sub: 'a' }
    const grand: FolderRefDTO = { kind: 'source', id: 1, sub: 'a\\b' }
    openMap[folderKey(root)] = root
    openMap[folderKey(grand)] = grand

    expect(isDescendantOpenVisible(openMap, root)).toBe(true)
    expect(isDescendantOpenVisible(openMap, grand)).toBe(false)

    openMap[folderKey(child)] = child
    expect(isDescendantOpenVisible(openMap, grand)).toBe(true)

    const catChild: FolderRefDTO = { kind: 'category', path: '角色\\初音' }
    openMap[folderKey(catChild)] = catChild
    expect(isDescendantOpenVisible(openMap, catChild)).toBe(false)

    const catRoot: FolderRefDTO = { kind: 'category', path: '角色' }
    openMap[folderKey(catRoot)] = catRoot
    expect(isDescendantOpenVisible(openMap, catChild)).toBe(true)
  })

  it('refresh() skips non-visible orphan descendants and caps concurrent loads at REFRESH_CONCURRENCY', async () => {
    const folders = useFoldersStore()

    // 放入 10 个可见展开目录，外加 2 个父级未展开的孤立子孙
    for (let i = 1; i <= 10; i++) {
      const ref: FolderRefDTO = { kind: 'category', path: `cat-${i}` }
      folders.open[folderKey(ref)] = ref
    }
    const orphanSrc: FolderRefDTO = { kind: 'source', id: 9, sub: 'a\\b' }
    const orphanCat: FolderRefDTO = { kind: 'category', path: 'closed\\deep' }
    folders.open[folderKey(orphanSrc)] = orphanSrc
    folders.open[folderKey(orphanCat)] = orphanCat

    let inFlight = 0
    let maxInFlight = 0
    const seenKeys: string[] = []
    mockApi.fetchDirChildren.mockImplementation(async (ref: FolderRefDTO) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      seenKeys.push(folderKey(ref))
      await new Promise((resolve) => setTimeout(resolve, 10))
      inFlight -= 1
      return []
    })

    await folders.refresh()

    expect(seenKeys).toHaveLength(10)
    expect(seenKeys).not.toContain(folderKey(orphanSrc))
    expect(seenKeys).not.toContain(folderKey(orphanCat))
    expect(maxInFlight).toBeLessThanOrEqual(REFRESH_CONCURRENCY)
    expect(maxInFlight).toBeGreaterThan(1)
  })
})
