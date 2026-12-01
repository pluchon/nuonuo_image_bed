import { beforeAll, describe, expect, it } from 'vitest'

interface GlassLook {
  panelClarity: number
  glass: boolean
  glassBlur: number
}

type Backdrop =
  | { kind: 'none' }
  | { kind: 'image'; layers: string; glass: readonly [number, number, number] | null; dim: number }

type ThemeVarsFn = (accent: string, isDark: boolean, look: GlassLook, backdrop?: Backdrop) => Record<string, string>

const paletteModule = '../../src/renderer/src/theme/palette.ts'

const ACCENT = '#7A63C9'
const DEFAULT_LOOK: GlassLook = { panelClarity: 40, glass: true, glassBlur: 22 }

// 与 src/renderer/src/theme/scenes.ts 中 3 套主题背景的纸色 RGB 保持一致
const SCENES: Record<'halftone' | 'plotter' | 'paper', { light: readonly [number, number, number]; dark: readonly [number, number, number] }> = {
  halftone: { light: [246, 234, 217], dark: [31, 35, 54] },
  plotter: { light: [244, 239, 228], dark: [20, 26, 39] },
  paper: { light: [251, 246, 236], dark: [53, 49, 42] }
}

function sceneBackdrop(glass: readonly [number, number, number]): Backdrop {
  return { kind: 'image', layers: 'url("scene.svg") center / cover no-repeat', glass, dim: 35 }
}

describe('themeVars 主题背景对比度与浮层令牌', () => {
  let themeVars: ThemeVarsFn

  beforeAll(async () => {
    const mod = (await import(/* @vite-ignore */ paletteModule)) as { themeVars: ThemeVarsFn }
    themeVars = mod.themeVars
  })

  it('默认背景在浅/深模式下生成预期描边、分割线与高可读浮层令牌', () => {
    const light = themeVars(ACCENT, false, DEFAULT_LOOK, { kind: 'none' })
    const dark = themeVars(ACCENT, true, DEFAULT_LOOK, { kind: 'none' })

    expect(light['--look-edge']).toBe('rgba(122, 99, 201, 0.16)')
    expect(light['--look-rule']).toBe('rgba(122, 99, 201, 0.16)')
    expect(light['--look-pop-bg']).toBe('rgba(255, 255, 255, 0.63)')
    expect(light['--look-pop-blur']).toBe('blur(22px) saturate(1.5)')
    expect(light['--look-dlg-bg']).toBe('rgba(250, 248, 255, 0.97)')

    expect(dark['--look-edge']).toBe('rgba(122, 99, 201, 0.16)')
    expect(dark['--look-rule']).toBe('rgba(122, 99, 201, 0.16)')
    expect(dark['--look-pop-bg']).toBe('rgba(36, 31, 48, 0.63)')
    expect(dark['--look-pop-blur']).toBe('blur(22px) saturate(1.5)')
    expect(dark['--look-dlg-bg']).toBe('rgba(34, 30, 44, 0.97)')
  })

  it.each(['halftone', 'plotter', 'paper'] as const)('%s 主题背景在浅/深模式下使用高对比描边与对应纸色浮层', (key) => {
    const lightGlass = SCENES[key].light
    const darkGlass = SCENES[key].dark

    const light = themeVars(ACCENT, false, DEFAULT_LOOK, sceneBackdrop(lightGlass))
    expect(light['--look-edge']).toBe('rgba(59, 48, 71, 0.14)')
    expect(light['--look-rule']).toBe('rgba(59, 48, 71, 0.12)')
    expect(light['--look-edge']).not.toContain('var(--w)')
    expect(light['--look-rule']).not.toContain('var(--w)')
    expect(light['--look-pop-bg']).toBe(`rgba(${lightGlass.join(', ')}, 0.63)`)
    expect(light['--look-pop-blur']).toBe('blur(22px) saturate(1.5)')
    expect(light['--look-dlg-bg']).toBe('rgba(250, 248, 255, 0.97)')

    const dark = themeVars(ACCENT, true, DEFAULT_LOOK, sceneBackdrop(darkGlass))
    expect(dark['--look-edge']).toBe('rgba(255, 255, 255, 0.16)')
    expect(dark['--look-rule']).toBe('rgba(255, 255, 255, 0.12)')
    expect(dark['--look-edge']).not.toContain('var(--w)')
    expect(dark['--look-rule']).not.toContain('var(--w)')
    expect(dark['--look-pop-bg']).toBe(`rgba(${darkGlass.join(', ')}, 0.63)`)
    expect(dark['--look-pop-blur']).toBe('blur(22px) saturate(1.5)')
    expect(dark['--look-dlg-bg']).toBe('rgba(34, 30, 44, 0.97)')
  })

  it('极端透明度或关闭面板磨砂时仍保持浮层与弹窗高可读性', () => {
    const extremeLook: GlassLook = { panelClarity: 80, glass: false, glassBlur: 4 }
    const light = themeVars(ACCENT, false, extremeLook, sceneBackdrop(SCENES.paper.light))
    const dark = themeVars(ACCENT, true, extremeLook, sceneBackdrop(SCENES.paper.dark))

    expect(light['--look-pop-bg']).toBe(`rgba(${SCENES.paper.light.join(', ')}, 0.26)`)
    expect(light['--look-pop-blur']).toBe('blur(12px) saturate(1.5)')
    expect(light['--look-dlg-bg']).toBe('rgba(250, 248, 255, 0.97)')

    expect(dark['--look-pop-bg']).toBe(`rgba(${SCENES.paper.dark.join(', ')}, 0.26)`)
    expect(dark['--look-pop-blur']).toBe('blur(12px) saturate(1.5)')
    expect(dark['--look-dlg-bg']).toBe('rgba(34, 30, 44, 0.97)')
  })
})
