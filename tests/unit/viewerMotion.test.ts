import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { GalleryItemVO } from '@shared/api'
import {
  computeViewerFlip,
  findThumbnailRect,
  prefersReducedMotion,
  rectOfElement,
  type RectBox,
  type RectElementLike
} from '../../src/renderer/src/utils/viewerMotion'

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

const selectionModule = '../../src/renderer/src/utils/gallerySelection.ts'
vi.mock('@/utils/gallerySelection', async () => await import(selectionModule))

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
  }
}

type ViewerStoreModule = {
  useViewerStore: () => {
    open: boolean
    originRect: RectBox | null
    lastClosedId: number | null
    lastClosedMode: 'single' | 'compare' | 'attachment'
    show: (imageId?: number, originRect?: RectBox | null) => void
    showList: (items: GalleryItemVO[], imageId: number, originRect?: RectBox | null) => void
    showAttachment: (name: string, dataUrl: string, preview?: string) => void
    close: () => void
    step: (dir: -1 | 1) => void
  }
}

const { useGalleryStore } = (await import(storeModules.gallery)) as GalleryStoreModule
const { useViewerStore } = (await import(storeModules.viewer)) as ViewerStoreModule

function makeEl(rect: { left: number; top: number; width: number; height: number }): RectElementLike {
  return {
    getBoundingClientRect: () => ({
      ...rect,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height
    })
  }
}

function makeItem(id: number): GalleryItemVO {
  return {
    imageId: id,
    fileId: id * 10,
    name: `pic_${id}.jpg`,
    format: 'JPG',
    width: 1920,
    height: 1080,
    byteSize: 1024,
    hash: `h_${id}`,
    thumb: 'READY',
    missing: false,
    offline: false,
    isR18: false,
    tagged: true,
    importedAt: '2026-12-01T00:00:00.000Z',
    takenAt: null
  }
}

describe('computeViewerFlip', () => {
  it('计算正常的中心偏移与较小边缩放比例', () => {
    const origin: RectBox = { left: 100, top: 80, width: 200, height: 150 }
    const target: RectBox = { left: 200, top: 100, width: 800, height: 600 }
    // origin 中心 (200, 155)，target 中心 (600, 400)，缩放 min(200/800, 150/600) = 0.25
    expect(computeViewerFlip(origin, target)).toEqual({
      dx: -400,
      dy: -245,
      scale: 0.25,
      valid: true
    })

    // 宽高比不一致时取较小的缩放比，保持弹框落入缩略图区域内
    const wideOrigin: RectBox = { left: 50, top: 50, width: 400, height: 180 }
    const tallTarget: RectBox = { left: 100, top: 50, width: 500, height: 600 }
    // min(400/500=0.8, 180/600=0.3) = 0.3
    const res = computeViewerFlip(wideOrigin, tallTarget)
    expect(res.valid).toBe(true)
    expect(res.scale).toBeCloseTo(0.3)
    expect(res.dx).toBe(-100)
    expect(res.dy).toBe(-210)
  })

  it('按默认及自定义 minScale / maxScale 夹紧缩放比例', () => {
    const tinyOrigin: RectBox = { left: 0, top: 0, width: 40, height: 40 }
    const hugeTarget: RectBox = { left: 100, top: 100, width: 1000, height: 1000 }
    expect(computeViewerFlip(tinyOrigin, hugeTarget).scale).toBe(0.22)
    expect(computeViewerFlip(tinyOrigin, hugeTarget, { minScale: 0.1 }).scale).toBe(0.1)

    const largeOrigin: RectBox = { left: 0, top: 0, width: 990, height: 990 }
    const smallTarget: RectBox = { left: 0, top: 0, width: 500, height: 500 }
    expect(computeViewerFlip(largeOrigin, smallTarget).scale).toBe(0.96)
    expect(computeViewerFlip(largeOrigin, smallTarget, { maxScale: 0.9 }).scale).toBe(0.9)
  })

  it('任一矩形为空或宽高无效时返回 valid: false', () => {
    const valid: RectBox = { left: 0, top: 0, width: 100, height: 100 }
    const invalid = { dx: 0, dy: 0, scale: 1, valid: false }
    expect(computeViewerFlip(null, valid)).toEqual(invalid)
    expect(computeViewerFlip(valid, null)).toEqual(invalid)
    expect(computeViewerFlip({ left: 0, top: 0, width: 0, height: 100 }, valid)).toEqual(invalid)
    expect(computeViewerFlip(valid, { left: 0, top: 0, width: 100, height: -5 })).toEqual(invalid)
    expect(computeViewerFlip({ left: 0, top: 0, width: Number.NaN, height: 100 }, valid)).toEqual(invalid)
  })

  it('中心重合时 dx === 0 且 dy === 0', () => {
    const origin: RectBox = { left: 450, top: 250, width: 100, height: 100 }
    const target: RectBox = { left: 250, top: 100, width: 500, height: 400 }
    const res = computeViewerFlip(origin, target)
    expect(res.valid).toBe(true)
    expect(res.dx).toBe(0)
    expect(res.dy).toBe(0)
    expect(res.scale).toBe(0.22)
  })
})

describe('DOM 坐标查询与减少动态效果检测', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('rectOfElement 过滤无效尺寸与视口外元素', () => {
    vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 800 })
    expect(rectOfElement(null)).toBeNull()
    expect(rectOfElement(makeEl({ left: 0, top: 0, width: 0, height: 100 }))).toBeNull()
    expect(rectOfElement(makeEl({ left: -200, top: 10, width: 150, height: 100 }))).toBeNull()
    expect(rectOfElement(makeEl({ left: 10, top: -120, width: 100, height: 120 }))).toBeNull()
    expect(rectOfElement(makeEl({ left: 1280, top: 10, width: 100, height: 100 }))).toBeNull()
    expect(rectOfElement(makeEl({ left: 10, top: 800, width: 100, height: 100 }))).toBeNull()
    expect(rectOfElement(makeEl({ left: 20, top: 30, width: 160, height: 90 }))).toEqual({
      left: 20,
      top: 30,
      width: 160,
      height: 90
    })
  })

  it('findThumbnailRect 按图库网格 > 助手结果 > 详情预览优先级查找', () => {
    vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 800 })
    const map = new Map<string, RectElementLike>([
      ['.image-grid .tile[data-id="7"] .tile__img', makeEl({ left: 10, top: 20, width: 120, height: 80 })],
      ['.assistant__pic[data-image-id="7"]', makeEl({ left: 30, top: 40, width: 130, height: 90 })],
      ['.detail-panel__preview', makeEl({ left: 900, top: 80, width: 200, height: 140 })]
    ])
    vi.stubGlobal('document', {
      querySelector: (sel: string) => map.get(sel) ?? null
    })

    expect(findThumbnailRect(null)).toBeNull()
    expect(findThumbnailRect(undefined)).toBeNull()
    expect(findThumbnailRect(7)).toEqual({ left: 10, top: 20, width: 120, height: 80 })

    // 网格卡片滚出视口时自动降级到助手结果图
    map.set('.image-grid .tile[data-id="7"] .tile__img', makeEl({ left: 10, top: -200, width: 120, height: 80 }))
    expect(findThumbnailRect(7)).toEqual({ left: 30, top: 40, width: 130, height: 90 })

    // 仅详情面板有可见预览时回落到详情预览
    expect(findThumbnailRect(99)).toEqual({ left: 900, top: 80, width: 200, height: 140 })
  })

  it('prefersReducedMotion 在无 window 或无 matchMedia 时安全返回 false', () => {
    expect(prefersReducedMotion()).toBe(false)
    vi.stubGlobal('window', {})
    expect(prefersReducedMotion()).toBe(false)
    vi.stubGlobal('window', {
      matchMedia: (q: string) => ({ matches: q === '(prefers-reduced-motion: reduce)' })
    })
    expect(prefersReducedMotion()).toBe(true)
  })
})

describe('useViewerStore 运镜起点与关闭记录', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {})
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('单图 show / showList 记录 originRect，对比与附件模式置空，close 先记模式与 id 再清空', () => {
    const gallery = useGalleryStore()
    const viewer = useViewerStore()
    gallery.items = [makeItem(1), makeItem(2), makeItem(3)]
    const rect: RectBox = { left: 12, top: 34, width: 120, height: 90 }

    viewer.show(1, rect)
    expect(viewer.originRect).toEqual(rect)
    viewer.step(1)
    viewer.close()
    expect(viewer.open).toBe(false)
    expect(viewer.originRect).toBeNull()
    expect(viewer.lastClosedMode).toBe('single')
    expect(viewer.lastClosedId).toBe(2)

    // 双图对比不保留 originRect，关闭记录 mode === 'compare' 且 id 为 null
    gallery.setMany([1, 2], 1)
    viewer.show(undefined, rect)
    expect(viewer.originRect).toBeNull()
    viewer.close()
    expect(viewer.lastClosedMode).toBe('compare')
    expect(viewer.lastClosedId).toBeNull()

    // 助手结果列表传 originRect，关闭记录最后查看 id
    viewer.showList([makeItem(8), makeItem(9)], 8, rect)
    expect(viewer.originRect).toEqual(rect)
    viewer.step(1)
    viewer.close()
    expect(viewer.lastClosedMode).toBe('single')
    expect(viewer.lastClosedId).toBe(9)

    // 附件模式清空 originRect，关闭记录 mode === 'attachment' 且 id 为 null
    viewer.showAttachment('a.png', 'data:image/png;base64,AA==')
    expect(viewer.originRect).toBeNull()
    viewer.close()
    expect(viewer.lastClosedMode).toBe('attachment')
    expect(viewer.lastClosedId).toBeNull()
  })
})
