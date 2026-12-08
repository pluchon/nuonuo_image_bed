import { fitScale } from './viewerMath'

export const COMPARE_PAGE_SIZE = 4

export interface QualityComparable {
  imageId?: number
  fileId?: number
  width: number | null
  height: number | null
  format: string
  byteSize: number
  recommended?: boolean
}

export interface ImageQualityScore {
  area: number
  formatTier: number
  byteSize: number
  recommended: 0 | 1
}

const LOSSLESS_FORMATS = new Set(['RAW', 'PNG', 'TIFF', 'TIF', 'BMP'])
const MODERN_FORMATS = new Set(['WEBP', 'AVIF', 'HEIC', 'HEIF'])
const LOSSY_PHOTO_FORMATS = new Set(['JPG', 'JPEG'])
const GIF_FORMATS = new Set(['GIF'])

function nonNegFinite(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** 将图片格式映射为保真度等级：无损/原始 (4) > 现代高压缩 (3) > JPEG (2) > GIF (1) > 未知 (0)。 */
export function formatFidelityTier(format: string): number {
  const norm = format.trim().replace(/^\./, '').toUpperCase()
  if (LOSSLESS_FORMATS.has(norm)) return 4
  if (MODERN_FORMATS.has(norm)) return 3
  if (LOSSY_PHOTO_FORMATS.has(norm)) return 2
  if (GIF_FORMATS.has(norm)) return 1
  return 0
}

/** 计算用于多图质量排序的可比评分元组。 */
export function scoreImageQuality(item: QualityComparable): ImageQualityScore {
  return {
    area: nonNegFinite(item.width) * nonNegFinite(item.height),
    formatTier: formatFidelityTier(item.format),
    byteSize: nonNegFinite(item.byteSize),
    recommended: item.recommended === true ? 1 : 0
  }
}

/** 按画质降序比较两张图片（分辨率 > 格式保真度 > 文件字节 > 推荐标记 > 稳定标识）。 */
export function compareImageQuality(a: QualityComparable, b: QualityComparable): number {
  const sa = scoreImageQuality(a)
  const sb = scoreImageQuality(b)

  if (sa.area !== sb.area) return sb.area - sa.area
  if (sa.formatTier !== sb.formatTier) return sb.formatTier - sa.formatTier
  if (sa.byteSize !== sb.byteSize) return sb.byteSize - sa.byteSize
  if (sa.recommended !== sb.recommended) return sb.recommended - sa.recommended

  const fileDiff = (a.fileId ?? Number.MAX_SAFE_INTEGER) - (b.fileId ?? Number.MAX_SAFE_INTEGER)
  if (fileDiff !== 0) return fileDiff

  return (a.imageId ?? Number.MAX_SAFE_INTEGER) - (b.imageId ?? Number.MAX_SAFE_INTEGER)
}

/** 返回按画质从高到低排序的新数组（不修改原数组）。 */
export function sortByImageQuality<T extends QualityComparable>(items: readonly T[]): T[] {
  return [...items].sort(compareImageQuality)
}

/** 根据对比窗格数量返回网格行列数（1 -> 1x1，2 -> 2x1，3 -> 3x1，4+ -> 2x2）。 */
export function compareLayoutOf(paneCount: number): { cols: number; rows: number } {
  if (!Number.isFinite(paneCount) || paneCount <= 1) {
    return { cols: 1, rows: 1 }
  }
  const count = Math.floor(paneCount)
  if (count <= 1) return { cols: 1, rows: 1 }
  if (count === 2) return { cols: 2, rows: 1 }
  if (count === 3) return { cols: 3, rows: 1 }
  return { cols: 2, rows: 2 }
}

/** 计算多格对比舞台中单个窗格的可用尺寸（扣除分隔线后均分，不小于 0）。 */
export function comparePaneSize(
  stageW: number,
  stageH: number,
  paneCount = 2,
  dividerPx = 1
): { width: number; height: number } {
  const { cols, rows } = compareLayoutOf(paneCount)
  const safeDivider = Number.isFinite(dividerPx) && dividerPx > 0 ? dividerPx : 0
  const safeW = Number.isFinite(stageW) ? stageW : 0
  const safeH = Number.isFinite(stageH) ? stageH : 0
  return {
    width: Math.max(0, (safeW - (cols - 1) * safeDivider) / cols),
    height: Math.max(0, (safeH - (rows - 1) * safeDivider) / rows)
  }
}

/** 计算多格对比中各图片的适应窗口缩放比例及共用最小基准比例。 */
export function compareFitScales(
  sizes: ReadonlyArray<{ width: number; height: number }>,
  paneW: number,
  paneH: number,
  rot = 0
): { fits: number[]; shared: number } {
  const fits = sizes.map((s) => fitScale(s.width, s.height, paneW, paneH, rot))
  return {
    fits,
    shared: fits.length > 0 ? Math.min(...fits) : 1
  }
}

/** 对多图对比列表按页切分，页码自动收敛到 [1, totalPages]。 */
export function paginateCompareItems<T>(
  items: readonly T[],
  page: number,
  pageSize = COMPARE_PAGE_SIZE
): { page: number; totalPages: number; startIndex: number; items: T[] } {
  const safeSize = Number.isFinite(pageSize) && pageSize >= 1 ? Math.floor(pageSize) : COMPARE_PAGE_SIZE
  const totalPages = Math.max(1, Math.ceil(items.length / safeSize))
  const requested = Number.isFinite(page) ? Math.floor(page) : 1
  const clampedPage = Math.max(1, Math.min(totalPages, requested))
  const startIndex = (clampedPage - 1) * safeSize
  return {
    page: clampedPage,
    totalPages,
    startIndex,
    items: items.slice(startIndex, startIndex + safeSize)
  }
}
