import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { GalleryItemVO } from '@shared/api'
import { actualZoom, canShowOriginal, clampZoom, fitScale, isSideways, zoomCeil } from '../../src/renderer/src/utils/viewerMath'

vi.mock('@/api/gallery', () => ({
  fetchGallery: vi.fn(),
  fetchImageDetail: vi.fn().mockResolvedValue(null)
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

vi.mock('@/theme/tagPalette', () => ({
  tagColor: () => ({ bg: '', ink: '', line: '', dot: '' })
}))

const storeModules = {
  gallery: '../../src/renderer/src/stores/gallery.ts',
  viewer: '../../src/renderer/src/stores/viewer.ts'
}

type GalleryStoreModule = {
  useGalleryStore: () => {
    items: GalleryItemVO[]
    primary: number | null
    setMany: (ids: number[], primary?: number) => void
    removeItemsLocally: (ids: number[]) => void
  }
}

type CompareReconcileResult =
  | { mode: 'compare'; compareIds: [number, number] }
  | { mode: 'single'; survivorId: number }
  | { mode: 'close' }

type ViewerStoreModule = {
  comparePaneSize: (stageW: number, stageH: number, dividerPx?: number) => { width: number; height: number }
  compareFitScales: (
    left: { width: number; height: number },
    right: { width: number; height: number },
    paneW: number,
    paneH: number,
    rot?: number
  ) => { left: number; right: number; shared: number }
  reconcileCompareIds: (
    compareIds: readonly [number, number],
    items: ReadonlyArray<Pick<GalleryItemVO, 'imageId'>>
  ) => CompareReconcileResult
  useViewerStore: () => {
    open: boolean
    seq: number
    compareIds: [number, number] | null
    comparing: boolean
    compareItems: [GalleryItemVO, GalleryItemVO] | null
    items: GalleryItemVO[]
    currentId: number | null
    show: (imageId?: number) => void
    showList: (items: GalleryItemVO[], imageId: number) => void
    showAttachment: (name: string, dataUrl: string, preview?: string) => void
    close: () => void
    step: (dir: -1 | 1) => void
    reconcileCompare: () => void
  }
}

const { useGalleryStore } = (await import(storeModules.gallery)) as GalleryStoreModule
const { compareFitScales, comparePaneSize, reconcileCompareIds, useViewerStore } = (await import(
  storeModules.viewer
)) as ViewerStoreModule

function makeItem(id: number, overrides: Partial<GalleryItemVO> = {}): GalleryItemVO {
  return {
    imageId: id,
    fileId: id * 10,
    name: `pic_${id}.jpg`,
    format: 'JPG',
    width: 1920,
    height: 1080,
    byteSize: 1024 * 512,
    hash: `h_${id}`,
    thumb: 'READY',
    missing: false,
    offline: false,
    isR18: false,
    tagged: true,
    importedAt: '2026-11-27T00:00:00.000Z',
    takenAt: null,
    ...overrides
  }
}

describe('大图缩放计算', () => {
  it('适应窗口：整张放得下，小图不放大', () => {
    // 全景图按宽度缩，长图按高度缩
    expect(fitScale(4000, 500, 1000, 500, 0)).toBeCloseTo(0.25)
    expect(fitScale(400, 3000, 1000, 600, 0)).toBeCloseTo(0.2)
    expect(fitScale(200, 100, 1000, 600, 0)).toBe(1)
    // 量不到尺寸时按 1 倍
    expect(fitScale(0, 0, 1000, 600, 0)).toBe(1)
  })

  it('转 90° 时宽高对调', () => {
    expect(isSideways(90)).toBe(true)
    expect(isSideways(-90)).toBe(true)
    expect(isSideways(180)).toBe(false)
    expect(isSideways(-270)).toBe(true)
    expect(fitScale(4000, 500, 1000, 500, 90)).toBeCloseTo(0.125)
  })

  it('原始大小和缩放范围', () => {
    expect(actualZoom(0.25)).toBe(400)
    expect(actualZoom(1)).toBe(100)
    // 原始大小超过 400% 的大图放宽上限
    expect(zoomCeil(0.1)).toBe(1000)
    expect(zoomCeil(0.5)).toBe(400)
    expect(clampZoom(10, 0.5)).toBe(25)
    expect(clampZoom(900, 0.5)).toBe(400)
    expect(clampZoom(900, 0.1)).toBe(900)
  })

  it('浏览器能直接显示的格式', () => {
    expect(canShowOriginal('JPG')).toBe(true)
    expect(canShowOriginal('AVIF')).toBe(true)
    expect(canShowOriginal('HEIC')).toBe(false)
    expect(canShowOriginal('RAW')).toBe(false)
  })
})

describe('双图并排对比计算与状态收敛', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {})
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('计算左右栏尺寸与两侧适应比例（共享基准取较小值）', () => {
    expect(comparePaneSize(1001, 600)).toEqual({ width: 500, height: 600 })
    expect(comparePaneSize(0, 0)).toEqual({ width: 0, height: 0 })

    const fits = compareFitScales({ width: 4000, height: 1000 }, { width: 1000, height: 1000 }, 500, 600)
    expect(fits.left).toBeCloseTo(0.125)
    expect(fits.right).toBeCloseTo(0.5)
    expect(fits.shared).toBeCloseTo(0.125)
    expect(actualZoom(fits.shared)).toBe(800)
    expect(clampZoom(750, fits.shared)).toBe(750)
  })

  it('reconcileCompareIds：两张都在保持对比，仅剩一张回落单图，都不在则关闭', () => {
    expect(reconcileCompareIds([1, 2], [makeItem(1), makeItem(2), makeItem(3)])).toEqual({
      mode: 'compare',
      compareIds: [1, 2]
    })
    expect(reconcileCompareIds([1, 2], [makeItem(2), makeItem(3)])).toEqual({
      mode: 'single',
      survivorId: 2
    })
    expect(reconcileCompareIds([1, 2], [makeItem(1)])).toEqual({
      mode: 'single',
      survivorId: 1
    })
    expect(reconcileCompareIds([1, 2], [makeItem(3)])).toEqual({
      mode: 'close'
    })
  })

  it('useViewerStore：选中 2 张且未传 imageId 时进入对比，传 id 或非 2 张保持单图', () => {
    const gallery = useGalleryStore()
    const viewer = useViewerStore()
    gallery.items = [makeItem(1), makeItem(2), makeItem(3)]
    gallery.setMany([1, 2], 1)

    viewer.show()
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(true)
    expect(viewer.compareIds).toEqual([1, 2])
    expect(viewer.compareItems?.map((i) => i.imageId)).toEqual([1, 2])
    expect(viewer.items).toEqual([])
    expect(viewer.currentId).toBeNull()

    // 对比模式下 step 不生效
    const seqBeforeStep = viewer.seq
    viewer.step(1)
    expect(viewer.seq).toBe(seqBeforeStep)

    // 传入明确 imageId 时退回单图
    viewer.show(2)
    expect(viewer.comparing).toBe(false)
    expect(viewer.compareIds).toBeNull()
    expect(viewer.currentId).toBe(2)

    // 选中 3 张且未传 imageId 时不进入对比
    gallery.setMany([1, 2, 3], 3)
    viewer.show()
    expect(viewer.comparing).toBe(false)
    expect(viewer.currentId).toBe(3)

    // showList / showAttachment / close 均清空 compareIds
    gallery.setMany([1, 2], 1)
    viewer.show()
    expect(viewer.comparing).toBe(true)
    viewer.showList([makeItem(9)], 9)
    expect(viewer.comparing).toBe(false)

    viewer.showAttachment('clip.png', 'data:image/png;base64,AA==')
    expect(viewer.comparing).toBe(false)

    gallery.setMany([1, 2], 1)
    viewer.show()
    expect(viewer.comparing).toBe(true)
    viewer.close()
    expect(viewer.open).toBe(false)
    expect(viewer.comparing).toBe(false)
    expect(viewer.compareIds).toBeNull()
  })

  it('对比中删除其中一张回落单图并选中剩余那张，两张都不在时关闭', () => {
    const gallery = useGalleryStore()
    const viewer = useViewerStore()
    gallery.items = [makeItem(1), makeItem(2), makeItem(3)]
    gallery.setMany([1, 2], 1)
    viewer.show()
    const seqOpen = viewer.seq

    // 删掉第 1 张，只剩第 2 张在列表里
    gallery.removeItemsLocally([1])
    viewer.reconcileCompare()
    expect(viewer.open).toBe(true)
    expect(viewer.comparing).toBe(false)
    expect(viewer.compareIds).toBeNull()
    expect(gallery.primary).toBe(2)
    expect(viewer.currentId).toBe(2)
    expect(viewer.seq).toBe(seqOpen + 1)

    // 再试两张都被移除的情况：直接关闭
    gallery.items = [makeItem(1), makeItem(2), makeItem(3)]
    gallery.setMany([1, 2], 1)
    viewer.show()
    gallery.removeItemsLocally([1, 2])
    viewer.reconcileCompare()
    expect(viewer.open).toBe(false)
    expect(viewer.comparing).toBe(false)
    expect(viewer.compareIds).toBeNull()
  })
})
