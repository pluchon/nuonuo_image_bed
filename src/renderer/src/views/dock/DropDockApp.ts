import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { InboxIngestStateVO } from '@shared/api'
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/settings'
import { pathOfDropped } from '@/api/files'
import {
  dockConfirmReveal,
  dockDragEnd,
  dockDragMove,
  dockDragStart,
  dockOpenInbox,
  dockReady,
  fetchInboxState,
  inboxIngestFiles,
  inboxIngestUrl,
  onDockFlashDone,
  onDockPrepareReveal,
  onDockSyncTheme,
  onInboxState
} from '@/api/inbox'
import { fetchSettings } from '@/api/settings'
import dockInboxArt from '@/assets/nono/dock-inbox.webp'
import { themeVars } from '@/theme/palette'
import { extractDroppedImageUrl, hasWebImageDrag } from '@/utils/webImageDrop'

type DockPhase = 'idle' | 'drag' | 'ingesting' | 'done'

const ARC_RADIUS = 8.5
const ARC_CIRCUMFERENCE = 2 * Math.PI * ARC_RADIUS
const SETTLE_IDLE_MS = 1100
const DRAG_THRESHOLD_PX = 4

let lastThemeSig = ''

function applyDockTheme(values: AppSettings, systemDark: boolean): void {
  const isDark = values.appearance === 'system' ? systemDark : values.appearance === 'dark'
  const sig = `${values.accent}|${isDark ? 1 : 0}|${values.panelClarity}|${values.glass ? 1 : 0}|${values.glassBlur}`
  if (sig === lastThemeSig) {
    return
  }
  lastThemeSig = sig
  const root = document.documentElement
  const vars = themeVars(
    values.accent,
    isDark,
    { panelClarity: values.panelClarity, glass: values.glass, glassBlur: values.glassBlur },
    { kind: 'none' }
  )
  for (const [name, value] of Object.entries(vars)) {
    root.style.setProperty(name, value)
  }
  root.classList.toggle('dark', isDark)
}

function preloadImage(src: string): Promise<void> {
  return new Promise((resolve) => {
    const img = new Image()
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    img.onload = () => {
      if (typeof img.decode === 'function') {
        void img.decode().catch(() => undefined).finally(finish)
      } else {
        finish()
      }
    }
    img.onerror = finish
    img.src = src
    if (img.complete) {
      if (typeof img.decode === 'function') {
        void img.decode().catch(() => undefined).finally(finish)
      } else {
        finish()
      }
    }
  })
}

function waitPaintedFrames(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve())
    })
  })
}

function hasDropPayload(e: DragEvent): boolean {
  const dt = e.dataTransfer
  if (!dt) {
    return false
  }
  if ([...(dt.items ?? [])].some((item) => item.kind === 'file') || dt.types?.includes('Files')) {
    return true
  }
  return hasWebImageDrag(dt)
}

// 120x90 桌面随手存浮窗：支持自由拖动停靠、拖入文件/网页图片，单击直达暂存箱
export default defineComponent({
  name: 'DropDockApp',
  setup() {
    const phase = ref<DockPhase>('idle')
    const isMoving = ref(false)
    const themeReady = ref(false)
    const inboxState = ref<InboxIngestStateVO>({
      active: false,
      total: 0,
      done: 0,
      skipped: 0,
      recent: []
    })

    let dragDepth = 0
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    let leaveTimer: ReturnType<typeof setTimeout> | null = null
    let latestSettings: AppSettings = { ...DEFAULT_SETTINGS, scanFormats: [...DEFAULT_SETTINGS.scanFormats] }

    let activePointerId: number | null = null
    let startScreenX = 0
    let startScreenY = 0
    let didMove = false
    let rafMoveId: number | null = null

    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    const systemDark = ref(Boolean(media?.matches))

    const syncSettingsTheme = async (): Promise<void> => {
      try {
        latestSettings = await fetchSettings()
      } catch {
        // 数据库未就绪或读取失败时沿用默认外观令牌
      }
      applyDockTheme(latestSettings, systemDark.value)
    }

    const onMediaChange = (e: MediaQueryListEvent): void => {
      systemDark.value = e.matches
      applyDockTheme(latestSettings, systemDark.value)
    }

    const clearTimers = (): void => {
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
      if (leaveTimer) {
        clearTimeout(leaveTimer)
        leaveTimer = null
      }
    }

    const flashDone = (): void => {
      clearTimers()
      phase.value = 'done'
      settleTimer = setTimeout(() => {
        settleTimer = null
        if (phase.value === 'done') {
          phase.value = 'idle'
        }
      }, SETTLE_IDLE_MS)
    }

    const resetDrag = (): void => {
      clearTimers()
      dragDepth = 0
      if (phase.value === 'drag') {
        phase.value = 'idle'
      }
    }

    const onDragEnter = (e: DragEvent): void => {
      if (!hasDropPayload(e)) {
        return
      }
      e.preventDefault()
      clearTimers()
      dragDepth += 1
      phase.value = 'drag'
    }

    const onDragOver = (e: DragEvent): void => {
      if (!hasDropPayload(e)) {
        return
      }
      e.preventDefault()
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy'
      }
      if (leaveTimer) {
        clearTimeout(leaveTimer)
        leaveTimer = null
      }
      if (phase.value !== 'drag') {
        phase.value = 'drag'
      }
    }

    const onDragLeave = (e: DragEvent): void => {
      if (phase.value !== 'drag') {
        return
      }
      dragDepth = Math.max(0, dragDepth - 1)
      const leftViewport =
        e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight
      if (dragDepth === 0 || leftViewport) {
        if (leaveTimer) {
          clearTimeout(leaveTimer)
        }
        leaveTimer = setTimeout(() => {
          leaveTimer = null
          if (phase.value === 'drag') {
            resetDrag()
          }
        }, 70)
      }
    }

    const onDrop = async (e: DragEvent): Promise<void> => {
      e.preventDefault()
      clearTimers()
      dragDepth = 0
      const files = [...(e.dataTransfer?.files ?? [])]
      const paths = files.map((file) => pathOfDropped(file)).filter((p) => Boolean(p))
      const webUrl = paths.length === 0 ? extractDroppedImageUrl(e.dataTransfer) : null

      if (paths.length === 0 && !webUrl) {
        phase.value = 'idle'
        return
      }

      phase.value = 'ingesting'
      try {
        const res = paths.length > 0 ? await inboxIngestFiles(paths) : await inboxIngestUrl(webUrl!)
        if (res.added > 0 || res.duplicates > 0) {
          flashDone()
        } else {
          phase.value = 'idle'
        }
      } catch {
        phase.value = 'idle'
      }
    }

    const onPointerDown = (e: PointerEvent): void => {
      if (e.button !== 0 || phase.value === 'drag') {
        return
      }
      activePointerId = e.pointerId
      startScreenX = e.screenX
      startScreenY = e.screenY
      didMove = false
      const el = e.currentTarget as HTMLElement | null
      el?.setPointerCapture?.(e.pointerId)
    }

    const onPointerMove = (e: PointerEvent): void => {
      if (activePointerId !== e.pointerId) {
        return
      }
      if (!didMove) {
        if (Math.hypot(e.screenX - startScreenX, e.screenY - startScreenY) < DRAG_THRESHOLD_PX) {
          return
        }
        didMove = true
        isMoving.value = true
        void dockDragStart().catch(() => undefined)
      }
      if (rafMoveId === null) {
        rafMoveId = requestAnimationFrame(() => {
          rafMoveId = null
          if (didMove) {
            void dockDragMove().catch(() => undefined)
          }
        })
      }
    }

    const finishPointer = (e: PointerEvent, triggerClick: boolean): void => {
      if (activePointerId !== e.pointerId) {
        return
      }
      const el = e.currentTarget as HTMLElement | null
      if (el?.hasPointerCapture?.(e.pointerId)) {
        el.releasePointerCapture(e.pointerId)
      }
      if (rafMoveId !== null) {
        cancelAnimationFrame(rafMoveId)
        rafMoveId = null
      }
      const moved = didMove
      activePointerId = null
      didMove = false
      isMoving.value = false

      if (moved) {
        void dockDragEnd().catch(() => undefined)
        return
      }
      if (triggerClick && phase.value !== 'drag') {
        void dockOpenInbox().catch(() => undefined)
      }
    }

    const onPointerUp = (e: PointerEvent): void => finishPointer(e, true)
    const onPointerCancel = (e: PointerEvent): void => finishPointer(e, false)

    const progressRatio = computed<number | null>(() => {
      const { total, done, skipped } = inboxState.value
      if (total <= 0) {
        return null
      }
      return Math.min(1, Math.max(0, (done + skipped) / total))
    })

    const arcOffset = computed<number>(() => {
      const ratio = progressRatio.value ?? 0.32
      return ARC_CIRCUMFERENCE * (1 - ratio)
    })

    let offInboxState: (() => void) | null = null
    let offSyncTheme: (() => void) | null = null
    let offFlashDone: (() => void) | null = null
    let offPrepareReveal: (() => void) | null = null
    let unmounted = false

    onMounted(() => {
      void Promise.all([syncSettingsTheme(), preloadImage(dockInboxArt)]).then(async () => {
        if (unmounted) return
        themeReady.value = true
        await nextTick()
        // 预热期窗口处于 show:false，rAF 可能被系统节流；等 DOM 挂载并完成图像解码即报告就绪，真正抬高透明度前再做双帧确认
        if (!unmounted) {
          void dockReady().catch(() => undefined)
        }
      })
      void fetchInboxState()
        .then((state) => {
          inboxState.value = state
        })
        .catch(() => undefined)
      offInboxState = onInboxState((state) => {
        inboxState.value = state
      })
      offSyncTheme = onDockSyncTheme(() => {
        void syncSettingsTheme()
      })
      offFlashDone = onDockFlashDone(() => {
        flashDone()
      })
      offPrepareReveal = onDockPrepareReveal((seq) => {
        void waitPaintedFrames().then(() => {
          if (!unmounted) {
            return dockConfirmReveal(seq)
          }
          return undefined
        }).catch(() => undefined)
      })
      media?.addEventListener('change', onMediaChange)
    })

    onBeforeUnmount(() => {
      unmounted = true
      clearTimers()
      if (rafMoveId !== null) {
        cancelAnimationFrame(rafMoveId)
        rafMoveId = null
      }
      offInboxState?.()
      offSyncTheme?.()
      offFlashDone?.()
      offPrepareReveal?.()
      media?.removeEventListener('change', onMediaChange)
    })

    return {
      dockInboxArt,
      phase,
      isMoving,
      themeReady,
      progressRatio,
      arcCircumference: ARC_CIRCUMFERENCE,
      arcOffset,
      onDragEnter,
      onDragOver,
      onDragLeave,
      onDrop,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel
    }
  }
})
