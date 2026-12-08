export interface CopyImageMeta {
  format?: string | null
  byteSize?: number | null
  width?: number | null
  height?: number | null
}

export const COPY_LOADING_DELAY_MS = 120

const LARGE_COPY_BYTES = 3 * 1024 * 1024
const LARGE_COPY_PIXELS = 4_000_000
const HEAVY_FORMATS = new Set(['WEBP', 'AVIF', 'HEIC', 'BMP', 'RAW', 'TIFF', 'TIF'])

function normalizedFormat(meta?: CopyImageMeta | null): string {
  return meta?.format?.trim().toUpperCase() ?? ''
}

export function isLargeCopyImage(meta?: CopyImageMeta | null): boolean {
  if (!meta) return false
  if ((meta.byteSize ?? 0) >= LARGE_COPY_BYTES) return true
  return (meta.width ?? 0) * (meta.height ?? 0) >= LARGE_COPY_PIXELS
}

export function formatCopyLoadingText(meta?: CopyImageMeta | null): string {
  const fmt = normalizedFormat(meta)
  if (fmt === 'GIF') return '正在复制动图…'
  if (isLargeCopyImage(meta)) {
    return HEAVY_FORMATS.has(fmt) ? `正在复制该大图片（${fmt}）…` : '正在复制该大图片…'
  }
  if (HEAVY_FORMATS.has(fmt)) return `正在复制 ${fmt} 图片…`
  return '正在复制图片…'
}

export function shouldShowCopyLoadingImmediately(meta?: CopyImageMeta | null): boolean {
  const fmt = normalizedFormat(meta)
  return fmt === 'GIF' || isLargeCopyImage(meta) || HEAVY_FORMATS.has(fmt)
}
