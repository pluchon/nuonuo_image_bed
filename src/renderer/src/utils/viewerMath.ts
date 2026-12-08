import type { ScanFormat } from '@shared/settings'

// 缩放范围（相对“适应窗口”的百分比）
export const ZOOM_MIN = 25
export const ZOOM_MAX = 400
export const ZOOM_HARD_MAX = 1600
export const ZOOM_STEP = 25
export const WHEEL_STEP = 10
export const WHEEL_ZOOM_FACTOR = 1.28
export const KEY_ZOOM_FACTOR = 1.35
export const WHEEL_MIN_DELTA = 15
export const KEY_MIN_DELTA = 25

// 浏览器能直接显示的格式；HEIC、RAW 只能看缩略图
const BROWSER_FORMATS: readonly ScanFormat[] = ['JPG', 'PNG', 'GIF', 'WEBP', 'BMP', 'AVIF']

export function canShowOriginal(format: ScanFormat): boolean {
  return BROWSER_FORMATS.includes(format)
}

// 旋转了 90° 或 270° 时宽高对调
export function isSideways(rot: number): boolean {
  return Math.abs(Math.round(rot / 90)) % 2 === 1
}

// “适应窗口”（100%）时原图要缩成多少倍：整张都放得下，小图不放大
export function fitScale(natW: number, natH: number, stageW: number, stageH: number, rot: number): number {
  if (natW <= 0 || natH <= 0 || stageW <= 0 || stageH <= 0) {
    return 1
  }
  const [w, h] = isSideways(rot) ? [natH, natW] : [natW, natH]
  return Math.min(1, stageW / w, stageH / h)
}

// “原始大小”对应的缩放百分比（一个原图像素对一个屏幕像素）
export function actualZoom(fit: number): number {
  if (fit <= 0) return 100
  return Math.round(100 / fit)
}

// 缩放上限：平时 400%，原始大小超过 400% 的大图放宽到原始大小（严格封顶 1600%）
export function zoomCeil(fit: number): number {
  return Math.min(ZOOM_HARD_MAX, Math.max(ZOOM_MAX, actualZoom(fit)))
}

// 把缩放限制在范围内
export function clampZoom(z: number, fit: number): number {
  return Math.max(ZOOM_MIN, Math.min(zoomCeil(fit), Math.round(z)))
}

// 按比例步进缩放：低倍率跟手、高倍率也顺畅，经过 100% 时吸附到精确适应窗口，严格受限于 [ZOOM_MIN, zoomCeil(fit)]
export function stepZoom(
  currentZoom: number,
  dir: -1 | 1,
  fit: number,
  mode: 'wheel' | 'button' = 'wheel',
  steps = 1
): number {
  const ceil = zoomCeil(fit)
  const count = Math.max(1, Math.min(3, Math.round(steps)))
  const factor = mode === 'button' ? KEY_ZOOM_FACTOR : WHEEL_ZOOM_FACTOR
  const minDelta = mode === 'button' ? KEY_MIN_DELTA : WHEEL_MIN_DELTA
  let z = clampZoom(currentZoom, fit)

  for (let i = 0; i < count; i++) {
    const raw = dir > 0 ? Math.max(z + minDelta, z * factor) : Math.min(z - minDelta, z / factor)
    let next = Math.round(raw / 5) * 5
    if (dir > 0 && next <= z) next = z + 5
    if (dir < 0 && next >= z) next = z - 5
    if ((z < 100 && next > 100) || (z > 100 && next < 100)) {
      next = 100
    }
    const clamped = Math.max(ZOOM_MIN, Math.min(ceil, Math.round(next)))
    if (clamped === z) break
    z = clamped
  }

  return z
}
