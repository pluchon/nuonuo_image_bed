import { describe, expect, it } from 'vitest'
import {
  COMPARE_PAGE_SIZE,
  compareFitScales,
  compareImageQuality,
  compareLayoutOf,
  comparePaneSize,
  formatFidelityTier,
  paginateCompareItems,
  scoreImageQuality,
  sortByImageQuality,
  type QualityComparable
} from '../../src/renderer/src/utils/imageQuality'

function makeComparable(overrides: Partial<QualityComparable> = {}): QualityComparable {
  return {
    imageId: 1,
    fileId: 1,
    width: 1920,
    height: 1080,
    format: 'JPG',
    byteSize: 500_000,
    recommended: false,
    ...overrides
  }
}

describe('imageQuality 多图质量排序与评分', () => {
  it('按像素总面积降序排列，高分辨率优先且缺失宽高按 0 处理', () => {
    const low = makeComparable({ fileId: 1, width: 1280, height: 720, format: 'PNG', byteSize: 9_000_000 })
    const high = makeComparable({ fileId: 2, width: 3840, height: 2160, format: 'JPG', byteSize: 400_000 })
    const mid = makeComparable({ fileId: 3, width: 1920, height: 1080, format: 'WEBP', byteSize: 600_000 })
    const unknownDims = makeComparable({ fileId: 4, width: null, height: null, format: 'RAW', byteSize: 20_000_000 })

    const input = [unknownDims, low, mid, high]
    const sorted = sortByImageQuality(input)

    expect(sorted.map((item) => item.fileId)).toEqual([2, 3, 1, 4])
    // 不修改原数组
    expect(input.map((item) => item.fileId)).toEqual([4, 1, 3, 2])
  })

  it('同分辨率下按格式保真度等级排序：RAW/PNG/TIFF/BMP > WEBP/AVIF/HEIC > JPG/JPEG > GIF > 未知', () => {
    expect(formatFidelityTier('raw')).toBe(4)
    expect(formatFidelityTier('.PNG')).toBe(4)
    expect(formatFidelityTier('tiff')).toBe(4)
    expect(formatFidelityTier('bmp')).toBe(4)
    expect(formatFidelityTier('webp')).toBe(3)
    expect(formatFidelityTier('avif')).toBe(3)
    expect(formatFidelityTier('heic')).toBe(3)
    expect(formatFidelityTier('jpg')).toBe(2)
    expect(formatFidelityTier('JPEG')).toBe(2)
    expect(formatFidelityTier('gif')).toBe(1)
    expect(formatFidelityTier('unknown')).toBe(0)

    const items = [
      makeComparable({ fileId: 1, format: 'unknown', byteSize: 999_999 }),
      makeComparable({ fileId: 2, format: 'GIF', byteSize: 999_999 }),
      makeComparable({ fileId: 3, format: 'JPG', byteSize: 999_999 }),
      makeComparable({ fileId: 4, format: 'WEBP', byteSize: 100_000 }),
      makeComparable({ fileId: 5, format: 'PNG', byteSize: 50_000 }),
      makeComparable({ fileId: 6, format: 'RAW', byteSize: 10_000 })
    ]

    const sorted = sortByImageQuality(items)
    // 同为 tier 4 时 RAW(10_000) 与 PNG(50_000) 由 byteSize 决定，但全部 tier 4 都排在 tier 3/2/1/0 之前
    expect(sorted.map((item) => item.fileId)).toEqual([5, 6, 4, 3, 2, 1])
  })

  it('同分辨率与格式等级下按文件字节数降序排列', () => {
    const small = makeComparable({ fileId: 10, format: 'JPEG', byteSize: 200_000 })
    const large = makeComparable({ fileId: 11, format: 'JPG', byteSize: 1_800_000 })
    const medium = makeComparable({ fileId: 12, format: 'JPG', byteSize: 900_000 })

    expect(sortByImageQuality([small, medium, large]).map((i) => i.fileId)).toEqual([11, 12, 10])
  })

  it('分辨率、格式与字节数一致时 recommended === true 优先', () => {
    const plain = makeComparable({ fileId: 1, recommended: false })
    const rec = makeComparable({ fileId: 99, recommended: true })

    expect(sortByImageQuality([plain, rec]).map((i) => i.fileId)).toEqual([99, 1])
    expect(scoreImageQuality(rec).recommended).toBe(1)
    expect(scoreImageQuality(plain).recommended).toBe(0)
  })

  it('完全相同的副本按 fileId 升序、再按 imageId 升序给出确定性首位赢家', () => {
    const a = makeComparable({ fileId: 20, imageId: 5 })
    const b = makeComparable({ fileId: 10, imageId: 8 })
    const c = makeComparable({ fileId: 10, imageId: 3 })
    const noIds = makeComparable({ fileId: undefined, imageId: undefined })

    expect(sortByImageQuality([noIds, a, b, c])).toEqual([c, b, a, noIds])
    expect(compareImageQuality(c, b)).toBeLessThan(0)
    expect(compareImageQuality(a, noIds)).toBeLessThan(0)
  })
})

describe('imageQuality 多格对比布局与分页', () => {
  it('compareLayoutOf 根据窗格数映射行列数', () => {
    expect(compareLayoutOf(0)).toEqual({ cols: 1, rows: 1 })
    expect(compareLayoutOf(1)).toEqual({ cols: 1, rows: 1 })
    expect(compareLayoutOf(2)).toEqual({ cols: 2, rows: 1 })
    expect(compareLayoutOf(3)).toEqual({ cols: 3, rows: 1 })
    expect(compareLayoutOf(4)).toEqual({ cols: 2, rows: 2 })
    expect(compareLayoutOf(7)).toEqual({ cols: 2, rows: 2 })
  })

  it('comparePaneSize 正确计算 1/2/3/4 格尺寸并钳制非负', () => {
    expect(comparePaneSize(1000, 600, 1, 1)).toEqual({ width: 1000, height: 600 })
    expect(comparePaneSize(1001, 600, 2, 1)).toEqual({ width: 500, height: 600 })
    expect(comparePaneSize(902, 600, 3, 1)).toEqual({ width: 300, height: 600 })
    expect(comparePaneSize(1002, 602, 4, 2)).toEqual({ width: 500, height: 300 })
    expect(comparePaneSize(1, 0, 4, 4)).toEqual({ width: 0, height: 0 })
  })

  it('compareFitScales 计算各窗格适应缩放与共用最小基准，支持旋转与空列表', () => {
    const res = compareFitScales(
      [
        { width: 2000, height: 1000 },
        { width: 4000, height: 2000 },
        { width: 200, height: 100 }
      ],
      500,
      500
    )
    expect(res.fits).toEqual([0.25, 0.125, 1])
    expect(res.shared).toBe(0.125)

    // 旋转 90 度时宽高对调
    const rotated = compareFitScales([{ width: 1000, height: 2000 }], 500, 1000, 90)
    expect(rotated.fits).toEqual([0.25])
    expect(rotated.shared).toBe(0.25)

    expect(compareFitScales([], 500, 500)).toEqual({ fits: [], shared: 1 })
  })

  it('paginateCompareItems 按每页 4 项分页并安全钳制越界页码', () => {
    expect(COMPARE_PAGE_SIZE).toBe(4)

    const five = ['a', 'b', 'c', 'd', 'e']
    expect(paginateCompareItems(five, 1)).toEqual({
      page: 1,
      totalPages: 2,
      startIndex: 0,
      items: ['a', 'b', 'c', 'd']
    })
    expect(paginateCompareItems(five, 2)).toEqual({
      page: 2,
      totalPages: 2,
      startIndex: 4,
      items: ['e']
    })

    // 越界页码钳制到 [1, totalPages]
    expect(paginateCompareItems(five, 0)).toEqual({
      page: 1,
      totalPages: 2,
      startIndex: 0,
      items: ['a', 'b', 'c', 'd']
    })
    expect(paginateCompareItems(five, -5)).toEqual({
      page: 1,
      totalPages: 2,
      startIndex: 0,
      items: ['a', 'b', 'c', 'd']
    })
    expect(paginateCompareItems(five, 99)).toEqual({
      page: 2,
      totalPages: 2,
      startIndex: 4,
      items: ['e']
    })

    // 0 或 1 项时 totalPages 始终为 1
    expect(paginateCompareItems([], 3)).toEqual({
      page: 1,
      totalPages: 1,
      startIndex: 0,
      items: []
    })
    expect(paginateCompareItems(['only'], 2)).toEqual({
      page: 1,
      totalPages: 1,
      startIndex: 0,
      items: ['only']
    })
  })
})
