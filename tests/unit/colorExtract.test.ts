import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import { COLOR_BUCKET_META, COLOR_BUCKETS, type ColorBucket } from '../../src/shared/api'
import { extractDominantColors, extractDominantColorsFromRgb } from '../../src/main/services/scan/colorExtract'
import { specFromArgs } from '../../src/main/services/ai/search/hybridSearch'

vi.mock('electron', () => ({ clipboard: {}, ClipboardItem: class {}, nativeImage: {}, shell: {} }))

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '')
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16)
  ]
}

function buildRgbBlocks(segments: Array<{ rgb: [number, number, number]; count: number }>): { buf: Uint8Array; total: number } {
  const total = segments.reduce((sum, s) => sum + s.count, 0)
  const buf = new Uint8Array(total * 3)
  let offset = 0
  for (const seg of segments) {
    for (let i = 0; i < seg.count; i++) {
      buf[offset++] = seg.rgb[0]
      buf[offset++] = seg.rgb[1]
      buf[offset++] = seg.rgb[2]
    }
  }
  return { buf, total }
}

describe('主色调提取 colorExtract', () => {
  it('覆盖 10 个色桶的纯色 RGB 缓冲提取与面板色标一致', () => {
    for (const bucket of COLOR_BUCKETS) {
      const { buf, total } = buildRgbBlocks([{ rgb: hexToRgb(COLOR_BUCKET_META[bucket].hex), count: 100 }])
      expect(extractDominantColorsFromRgb(buf, total)).toEqual([bucket])
    }

    const pureCases: Array<{ rgb: [number, number, number]; expected: ColorBucket }> = [
      { rgb: [235, 30, 30], expected: 'red' },
      { rgb: [245, 130, 30], expected: 'orange' },
      { rgb: [245, 225, 40], expected: 'yellow' },
      { rgb: [40, 195, 70], expected: 'green' },
      { rgb: [30, 210, 220], expected: 'cyan' },
      { rgb: [40, 95, 235], expected: 'blue' },
      { rgb: [145, 55, 220], expected: 'purple' },
      { rgb: [245, 135, 185], expected: 'pink' },
      { rgb: [255, 255, 255], expected: 'white' },
      { rgb: [18, 18, 22], expected: 'dark' }
    ]
    for (const c of pureCases) {
      const { buf, total } = buildRgbBlocks([{ rgb: c.rgb, count: 64 }])
      expect(extractDominantColorsFromRgb(buf, total)).toEqual([c.expected])
    }
  })

  it('双拼色按占比降序输出并过滤低于 12% 的杂色', () => {
    const { buf, total } = buildRgbBlocks([
      { rgb: [40, 95, 235], count: 55 },
      { rgb: [245, 135, 185], count: 35 },
      { rgb: [40, 195, 70], count: 10 }
    ])
    expect(extractDominantColorsFromRgb(buf, total)).toEqual(['blue', 'pink'])
  })

  it('白底配主体色与暗色主调均能稳定识别', () => {
    const whiteBg = buildRgbBlocks([
      { rgb: [255, 255, 255], count: 76 },
      { rgb: [30, 210, 220], count: 20 },
      { rgb: [235, 30, 30], count: 4 }
    ])
    expect(extractDominantColorsFromRgb(whiteBg.buf, whiteBg.total)).toEqual(['white', 'cyan'])

    const darkScene = buildRgbBlocks([
      { rgb: [20, 20, 26], count: 80 },
      { rgb: [145, 55, 220], count: 20 }
    ])
    expect(extractDominantColorsFromRgb(darkScene.buf, darkScene.total)).toEqual(['dark', 'purple'])
  })

  it('忽略中性中灰干扰；全为中性灰时稳定回退 1 个色桶；空缓冲返回空数组', () => {
    const grayWithAccent = buildRgbBlocks([
      { rgb: [128, 128, 128], count: 75 },
      { rgb: [245, 130, 30], count: 25 }
    ])
    expect(extractDominantColorsFromRgb(grayWithAccent.buf, grayWithAccent.total)).toEqual(['orange'])

    const allMidGray = buildRgbBlocks([{ rgb: [140, 140, 140], count: 100 }])
    const res = extractDominantColorsFromRgb(allMidGray.buf, allMidGray.total)
    expect(res).toHaveLength(1)
    expect(['white', 'dark']).toContain(res[0])

    expect(extractDominantColorsFromRgb(new Uint8Array(0), 0)).toEqual([])
  })

  it('渐变 RGB 缓冲稳定提取 1–3 个合法色桶', () => {
    const width = 48
    const buf = new Uint8Array(width * 3)
    for (let i = 0; i < width; i++) {
      const t = i / (width - 1)
      buf[i * 3] = Math.round(255 * (1 - t))
      buf[i * 3 + 1] = Math.round(220 * (1 - Math.abs(2 * t - 1)))
      buf[i * 3 + 2] = Math.round(255 * t)
    }
    const colors = extractDominantColorsFromRgb(buf, width)
    expect(colors.length).toBeGreaterThanOrEqual(1)
    expect(colors.length).toBeLessThanOrEqual(3)
    for (const c of colors) {
      expect(COLOR_BUCKETS).toContain(c)
    }
  })

  it('extractDominantColors 通过 sharp 解码并处理异常输入', async () => {
    const left = await sharp({ create: { width: 24, height: 24, channels: 3, background: { r: 220, g: 50, b: 60 } } }).raw().toBuffer()
    const right = await sharp({ create: { width: 24, height: 24, channels: 3, background: { r: 50, g: 110, b: 220 } } }).raw().toBuffer()
    const combined = Buffer.alloc(48 * 24 * 3)
    for (let y = 0; y < 24; y++) {
      left.copy(combined, y * 48 * 3, y * 24 * 3, (y + 1) * 24 * 3)
      right.copy(combined, y * 48 * 3 + 24 * 3, y * 24 * 3, (y + 1) * 24 * 3)
    }
    const png = await sharp(combined, { raw: { width: 48, height: 24, channels: 3 } }).png().toBuffer()
    const extracted = await extractDominantColors(sharp(png))
    expect(extracted).toHaveLength(2)
    expect(new Set(extracted)).toEqual(new Set(['red', 'blue']))

    expect(await extractDominantColors(sharp(Buffer.from('not-an-image')))).toEqual([])
  })

  it('specFromArgs 解析 colors 并兼容未传 colors 的旧调用', () => {
    const tags = [{ id: 1, name: '甘雨', aliases: [], category: '角色' }]
    const plain = specFromArgs({ character: '甘雨' }, tags, '甘雨')
    expect(plain.spec.colors).toBeUndefined()
    expect(plain.conds).toEqual([['角色', '甘雨']])

    const colored = specFromArgs({ colors: ['blue', 'white', 'blue', 'invalid'] }, tags, '蓝白')
    expect(colored.spec.colors).toEqual(['blue', 'white'])
    expect(colored.conds).toEqual([['色调', '蓝色、白色']])
  })
})
