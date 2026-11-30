import type sharp from 'sharp'
import type { ColorBucket } from '@shared/api'

type SharpImage = ReturnType<typeof sharp>

const SAMPLE_SIZE = 24
const MIN_BUCKET_SHARE = 0.12
const MAX_DOMINANT_COLORS = 3
const DARK_LIGHTNESS_MAX = 0.18
const DARK_GRAY_LIGHTNESS_MAX = 0.30
const WHITE_LIGHTNESS_MIN = 0.95
const LIGHT_GRAY_LIGHTNESS_MIN = 0.80
const NEUTRAL_SATURATION_MAX = 0.14
const PINK_LIGHT_RED_MIN = 0.72

/**
 * 将单个 RGB 像素归入 10 个色桶之一，或在中性中灰时返回 null（同时返回明度供全灰图回退）。
 */
function classifyRgbPixel(rByte: number, gByte: number, bByte: number): { bucket: ColorBucket | null; lightness: number } {
  const r = rByte / 255
  const g = gByte / 255
  const b = bByte / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  const l = (max + min) / 2

  if (l <= DARK_LIGHTNESS_MAX) return { bucket: 'dark', lightness: l }
  if (l >= WHITE_LIGHTNESS_MIN) return { bucket: 'white', lightness: l }

  const denom = 1 - Math.abs(2 * l - 1)
  const s = d === 0 || denom === 0 ? 0 : d / denom

  if (s < NEUTRAL_SATURATION_MAX) {
    if (l <= DARK_GRAY_LIGHTNESS_MAX) return { bucket: 'dark', lightness: l }
    if (l >= LIGHT_GRAY_LIGHTNESS_MIN) return { bucket: 'white', lightness: l }
    return { bucket: null, lightness: l }
  }

  let h = 0
  if (max === r) {
    h = 60 * (((g - b) / d) % 6)
    if (h < 0) h += 360
  } else if (max === g) {
    h = 60 * ((b - r) / d + 2)
  } else {
    h = 60 * ((r - g) / d + 4)
  }

  if (h >= 346 || h < 15) {
    return { bucket: l >= PINK_LIGHT_RED_MIN ? 'pink' : 'red', lightness: l }
  }
  if (h < 42) return { bucket: 'orange', lightness: l }
  if (h < 72) return { bucket: 'yellow', lightness: l }
  if (h < 160) return { bucket: 'green', lightness: l }
  if (h < 200) return { bucket: 'cyan', lightness: l }
  if (h < 250) return { bucket: 'blue', lightness: l }
  if (h < 295) return { bucket: 'purple', lightness: l }
  return { bucket: 'pink', lightness: l }
}

/**
 * 从紧凑 RGB 像素缓冲区提取前 1–3 个主色调色桶（忽略中性中灰干扰；全为中性灰时回退占比最高的暗/白桶）。
 */
export function extractDominantColorsFromRgb(rgb: Uint8Array | Buffer, pixelCount: number): ColorBucket[] {
  const usablePixels = Math.min(pixelCount, Math.floor(rgb.length / 3))
  if (usablePixels <= 0) return []

  const counts = new Map<ColorBucket, number>()
  const fallbackCounts = new Map<ColorBucket, number>()
  let activeCount = 0

  for (let i = 0; i < usablePixels; i++) {
    const offset = i * 3
    const { bucket, lightness } = classifyRgbPixel(rgb[offset], rgb[offset + 1], rgb[offset + 2])
    const fallbackBucket: ColorBucket = bucket ?? (lightness >= 0.5 ? 'white' : 'dark')
    fallbackCounts.set(fallbackBucket, (fallbackCounts.get(fallbackBucket) ?? 0) + 1)
    if (bucket !== null) {
      activeCount++
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
    }
  }

  const target = activeCount > 0 ? counts : fallbackCounts
  const total = activeCount > 0 ? activeCount : usablePixels
  const sorted = [...target.entries()].sort((a, b) => b[1] - a[1])
  if (sorted.length === 0) return []

  const picked = sorted
    .filter(([, count]) => count / total >= MIN_BUCKET_SHARE)
    .slice(0, MAX_DOMINANT_COLORS)
    .map(([bucket]) => bucket)

  return picked.length > 0 ? picked : [sorted[0][0]]
}

/**
 * 使用 sharp 将图片缩放到 24×24 RGB 并提取主色调；解码失败时安全返回空数组。
 */
export async function extractDominantColors(input: SharpImage): Promise<ColorBucket[]> {
  try {
    const { data, info } = await input
      .clone()
      .rotate()
      .resize(SAMPLE_SIZE, SAMPLE_SIZE, { fit: 'fill' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    return extractDominantColorsFromRgb(data, info.width * info.height)
  } catch {
    return []
  }
}
