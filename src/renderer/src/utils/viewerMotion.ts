export type RectBox = {
  left: number
  top: number
  width: number
  height: number
}

export type FlipTransform = {
  dx: number
  dy: number
  scale: number
  valid: boolean
}

export interface RectElementLike {
  getBoundingClientRect: () => {
    left: number
    top: number
    right: number
    bottom: number
    width: number
    height: number
  }
}

type WindowLike = {
  innerWidth?: number
  innerHeight?: number
  matchMedia?: (query: string) => { matches: boolean }
}

type DocumentLike = {
  querySelector?: (selector: string) => RectElementLike | null
}

function getWin(): WindowLike | undefined {
  return (globalThis as { window?: WindowLike }).window
}

function getDoc(): DocumentLike | undefined {
  return (globalThis as { document?: DocumentLike }).document
}

const INVALID_FLIP: FlipTransform = { dx: 0, dy: 0, scale: 1, valid: false }

function isValidRect(rect: RectBox | null | undefined): rect is RectBox {
  return Boolean(
    rect &&
      Number.isFinite(rect.left) &&
      Number.isFinite(rect.top) &&
      rect.width > 0 &&
      rect.height > 0 &&
      Number.isFinite(rect.width) &&
      Number.isFinite(rect.height)
  )
}

/** 计算从缩略图起点到目标弹框的中心偏移与缩放比（FLIP 变换）。 */
export function computeViewerFlip(
  origin: RectBox | null,
  target: RectBox | null,
  opts?: { minScale?: number; maxScale?: number }
): FlipTransform {
  if (!isValidRect(origin) || !isValidRect(target)) {
    return { ...INVALID_FLIP }
  }
  const dx = origin.left + origin.width / 2 - (target.left + target.width / 2)
  const dy = origin.top + origin.height / 2 - (target.top + target.height / 2)
  const minScale = opts?.minScale ?? 0.22
  const maxScale = opts?.maxScale ?? 0.96
  const raw = Math.min(origin.width / target.width, origin.height / target.height)
  const scale = Math.max(minScale, Math.min(maxScale, raw))
  return { dx, dy, scale, valid: true }
}

/** 读取元素在视口内的边界框；不可见或完全在视口外返回 null。 */
export function rectOfElement(el: RectElementLike | null | undefined): RectBox | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') {
    return null
  }
  const r = el.getBoundingClientRect()
  if (!(r.width > 0 && r.height > 0)) {
    return null
  }
  const win = getWin()
  if (r.right <= 0 || r.bottom <= 0) {
    return null
  }
  if (typeof win?.innerWidth === 'number' && r.left >= win.innerWidth) {
    return null
  }
  if (typeof win?.innerHeight === 'number' && r.top >= win.innerHeight) {
    return null
  }
  return { left: r.left, top: r.top, width: r.width, height: r.height }
}

/** 按图库网格、助手结果图、详情预览的顺序查找对应图片的可见缩略图位置。 */
export function findThumbnailRect(imageId: number | null | undefined): RectBox | null {
  if (imageId == null) {
    return null
  }
  const doc = getDoc()
  if (!doc?.querySelector) {
    return null
  }
  const selectors = [
    `.image-grid .tile[data-id="${imageId}"] .tile__img`,
    `.assistant__pic[data-image-id="${imageId}"]`,
    '.detail-panel__preview'
  ]
  for (const sel of selectors) {
    const rect = rectOfElement(doc.querySelector(sel))
    if (rect) {
      return rect
    }
  }
  return null
}

/** 安全检测系统是否开启了“减少动态效果”。 */
export function prefersReducedMotion(): boolean {
  return Boolean(getWin()?.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}
