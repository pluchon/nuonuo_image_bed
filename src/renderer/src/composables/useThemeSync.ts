import { onBeforeUnmount, watch } from 'vue'
import type { ThemeMode } from '@shared/api'
import type { AppSettings } from '@shared/settings'
import { backgroundUrl } from '@/api/settings'
import { setWindowTheme } from '@/api/window'
import { useSettingsStore } from '@/stores/settings'
import { themeVars, type Backdrop } from '@/theme/palette'
import { sceneOf } from '@/theme/scenes'
import { consumeQueuedThemeTransition, runThemeTransition } from '@/utils/themeTransition'

// 设置里的背景换成整窗背景：主题背景是图加纸色；自定义图片铺满；自定义还没有图时按默认
export function backdropOf(values: AppSettings, isDark: boolean): Backdrop {
  const bg = values.background
  if (bg === 'halftone' || bg === 'plotter' || bg === 'paper') {
    const scene = sceneOf(bg, isDark)
    return { kind: 'image', layers: `url("${scene.url}") center / cover no-repeat, ${scene.paper}`, glass: scene.glass, dim: values.backgroundDim }
  }
  if (bg === 'custom' && values.customBackground) {
    const base = isDark ? '#1C1926' : '#F7F5FC'
    return { kind: 'image', layers: `url("${backgroundUrl(values.customBackground)}") center / cover no-repeat, ${base}`, glass: null, dim: values.backgroundDim }
  }
  return { kind: 'none' }
}

export function backdropPreloadUrl(values: AppSettings, isDark: boolean): string | null {
  const bg = values.background
  if (bg === 'halftone' || bg === 'plotter' || bg === 'paper') {
    return sceneOf(bg, isDark).url
  }
  if (bg === 'custom' && values.customBackground) {
    return backgroundUrl(values.customBackground)
  }
  return null
}

function applyThemeVars(values: AppSettings, theme: ThemeMode): void {
  const isDark = theme === 'dark'
  const root = document.documentElement
  const { accent, panelClarity, glass, glassBlur } = values
  const vars = themeVars(accent, isDark, { panelClarity, glass, glassBlur }, backdropOf(values, isDark))
  for (const [name, value] of Object.entries(vars)) {
    root.style.setProperty(name, value)
  }
  root.classList.toggle('dark', isDark)
}

// 把设置里的主题色、明暗、背景同步到页面：根节点 CSS 变量、html.dark（Element Plus 深色变量）、窗口底色
export function useThemeSync(): void {
  const settings = useSettingsStore()
  const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
  const onMedia = (e: MediaQueryListEvent): void => settings.setSystemDark(e.matches)
  media?.addEventListener('change', onMedia)
  onBeforeUnmount(() => media?.removeEventListener('change', onMedia))

  // 首次挂载直接同步写入 CSS 变量（零闪动）
  applyThemeVars(settings.values, settings.theme)
  setWindowTheme(settings.theme).catch(() => undefined)

  let wasLoaded = settings.loaded

  watch(
    () =>
      [
        settings.theme,
        settings.values.accent,
        settings.values.background,
        settings.values.customBackground,
        settings.values.backgroundDim,
        settings.values.panelClarity,
        settings.values.glass,
        settings.values.glassBlur
      ] as const,
    (next, prev) => {
      const [theme, accent, background, customBackground] = next
      const [prevTheme, prevAccent, prevBackground, prevCustomBackground] = prev

      const isInitialHydration = !wasLoaded && settings.loaded
      wasLoaded = settings.loaded

      const themeChanged = theme !== prevTheme
      const accentChanged = accent !== prevAccent
      const bgChanged = background !== prevBackground || customBackground !== prevCustomBackground
      const structuralChanged = themeChanged || accentChanged || bgChanged

      if (isInitialHydration || !structuralChanged) {
        if (!structuralChanged) {
          consumeQueuedThemeTransition()
        }
        applyThemeVars(settings.values, settings.theme)
        if (isInitialHydration) {
          setWindowTheme(settings.theme).catch(() => undefined)
        }
        return
      }

      const queued = consumeQueuedThemeTransition()
      const kind =
        queued?.kind ??
        (themeChanged ? 'day-night' : accentChanged && !bgChanged ? 'accent-ripple' : 'canvas-sweep')
      const preloadUrl =
        queued?.preloadUrl ??
        (bgChanged || (themeChanged && background !== 'none')
          ? backdropPreloadUrl(settings.values, theme === 'dark')
          : null)

      void runThemeTransition({
        ...queued,
        kind,
        preloadUrl,
        update: () => {
          applyThemeVars(settings.values, settings.theme)
        },
        onAfter: () => {
          // 窗口底色只影响缩放时露出的边缘，过渡收尾后延迟同步且失败不打扰用户
          setWindowTheme(settings.theme).catch(() => undefined)
        }
      })
    }
  )
}
