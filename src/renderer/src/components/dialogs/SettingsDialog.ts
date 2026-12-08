import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ACCENT_COLORS, isValidQuickSaveHotkey, SCAN_FORMATS, type AppSettings, type BackgroundKey, type ScanFormat } from '@shared/settings'
import { backgroundUrl } from '@/api/settings'
import { useGalleryStore } from '@/stores/gallery'
import { useLibraryStore } from '@/stores/library'
import { useSettingsStore } from '@/stores/settings'
import { useTagsStore } from '@/stores/tags'
import { useToastStore } from '@/stores/toast'
import { backdropPreloadUrl } from '@/composables/useThemeSync'
import { defaultBackground } from '@/theme/palette'
import { sceneOf } from '@/theme/scenes'
import { prewarmThemeImage, queueNextThemeTransition } from '@/utils/themeTransition'
import AiPolicySettings from './AiPolicySettings.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import { buildSettingsGroups, TABS, type BoolKey, type RangeKey, type SettingGroup, type SettingRow } from './settingsGroups'
import { useSettingsAi } from './useSettingsAi'
import { formatBytes, useSettingsBackup } from './useSettingsBackup'

export { formatBytes, TABS, type SettingGroup, type SettingRow }

const ACCENT_NAMES = ['紫', '粉', '绿', '蓝', '橙', '灰']
const BG_TILES: Array<{ key: BackgroundKey; label: string }> = [
  { key: 'none', label: '默认' },
  { key: 'halftone', label: 'Halftone' },
  { key: 'plotter', label: 'Plotter' },
  { key: 'paper', label: 'Paper' },
  { key: 'custom', label: '自定义' }
]

// 检查更新的几个阶段：还没有在线更新渠道，检查完说明暂未开放
type UpdatePhase = 'idle' | 'checking' | 'none'
const UPDATE_UI: Record<UpdatePhase, { icon: string; tip: string; text: string }> = {
  idle: { icon: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7', tip: '检查更新', text: '' },
  checking: { icon: 'M21 12a9 9 0 1 1-6.2-8.6', tip: '正在检查', text: '正在检查…' },
  none: { icon: 'M6 12.5l4 4 8-9', tip: '再检查一次', text: '暂未开放在线更新' }
}
const CHECK_MS = 1200
// 滑块松手前不写库，停下这么久后保存
const SAVE_DELAY_MS = 250

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta'])

function keyFromEvent(e: KeyboardEvent): string | null {
  if (/^Key([A-Z])$/.test(e.code)) return e.code.slice(3)
  if (/^Digit([0-9])$/.test(e.code)) return e.code.slice(5)
  if (/^F([1-9]|1[0-2])$/.test(e.code)) return e.code
  if (e.code === 'Space') return 'Space'
  if (e.code === 'Insert') return 'Insert'
  if (e.code === 'ArrowUp') return 'Up'
  if (e.code === 'ArrowDown') return 'Down'
  if (e.code === 'ArrowLeft') return 'Left'
  if (e.code === 'ArrowRight') return 'Right'
  const upper = e.key.toUpperCase()
  return /^[A-Z0-9]$/.test(upper) ? upper : null
}

function formatHotkey(raw: string): string[] {
  return raw
    .split('+')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => (part === 'CommandOrControl' || part === 'Control' ? 'Ctrl' : part))
}

// 设置弹窗（照原型 setDlg）：900×620 磨砂玻璃，左侧分类、右侧分组卡片
export default defineComponent({
  components: { AiPolicySettings, ConfirmDialog },
  name: 'SettingsDialog',
  setup() {
    const settings = useSettingsStore()
    const library = useLibraryStore()
    const tags = useTagsStore()
    const gallery = useGalleryStore()
    const toast = useToastStore()

    const update = ref<UpdatePhase>('idle')
    const capturingHotkey = ref(false)
    const closeRef = ref<HTMLButtonElement | null>(null)
    let updateTimer: ReturnType<typeof setTimeout> | null = null
    let saveTimer: ReturnType<typeof setTimeout> | null = null
    let pending: Partial<AppSettings> = {}

    const v = computed(() => settings.values)
    const isDark = computed(() => settings.theme === 'dark')
    const fail = (err: unknown): void => toast.show(err instanceof Error ? err.message : String(err), 'error')

    const backup = useSettingsBackup({ settings, library, tags, gallery, toast, fail })
    const ai = useSettingsAi(settings, fail)

    // 改一项或几项：存进库，以主进程返回为准
    const save = (patch: Partial<AppSettings>): void => {
      settings.update(patch).catch(fail)
    }
    const flushPending = (): void => {
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
      if (Object.keys(pending).length > 0) {
        const patch = pending
        pending = {}
        save(patch)
      }
    }
    // 滑块：界面先变，停下后再存（不触发 View Transition）
    const onRange = (key: RangeKey, e: Event): void => {
      const value = Number((e.target as HTMLInputElement).value)
      settings.preview({ [key]: value })
      pending = { ...pending, [key]: value }
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(flushPending, SAVE_DELAY_MS)
    }
    const toggle = (key: BoolKey): void => save({ [key]: !v.value[key] })

    const pickAppearance = (next: AppSettings['appearance']): void => {
      if (next === v.value.appearance) return
      const nextTheme = next === 'system' ? (settings.systemDark ? 'dark' : 'light') : next
      if (nextTheme !== settings.theme) {
        queueNextThemeTransition({ kind: 'day-night' })
      }
      settings.preview({ appearance: next })
      save({ appearance: next })
    }

    const pickAccent = (color: AppSettings['accent'], event?: MouseEvent): void => {
      if (color === v.value.accent) return
      const el = event?.currentTarget as HTMLElement | null | undefined
      let x: number | undefined
      let y: number | undefined
      if (el && typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) {
          x = rect.left + rect.width / 2
          y = rect.top + rect.height / 2
        }
      }
      if (x === undefined && typeof event?.clientX === 'number' && event.clientX > 0) {
        x = event.clientX
        y = event.clientY
      }
      queueNextThemeTransition({ kind: 'accent-ripple', x, y })
      settings.preview({ accent: color })
      save({ accent: color })
    }

    // 背景格子：每个格子的底图和是否选中
    const bgTiles = computed(() =>
      BG_TILES.map((t) => {
        let bg = ''
        if (t.key === 'none') {
          bg = defaultBackground(v.value.accent, isDark.value)
        } else if (t.key === 'custom') {
          bg = v.value.customBackground ? `url("${backgroundUrl(v.value.customBackground)}") center / cover no-repeat` : 'transparent'
        } else {
          const scene = sceneOf(t.key, isDark.value)
          bg = `url("${scene.url}") center / cover no-repeat, ${scene.paper}`
        }
        const on = v.value.background === t.key && (t.key !== 'custom' || !!v.value.customBackground)
        return { ...t, bg, on, empty: t.key === 'custom' && !v.value.customBackground }
      })
    )
    const hasBg = computed(() => bgTiles.value.some((t) => t.on && t.key !== 'none'))

    const pickBg = async (key: BackgroundKey): Promise<void> => {
      if (key === 'custom' && !v.value.customBackground) {
        await replaceBg()
        return
      }
      if (key === v.value.background) return
      queueNextThemeTransition({ kind: 'canvas-sweep' })
      settings.preview({ background: key })
      save({ background: key })
    }
    const replaceBg = async (): Promise<void> => {
      try {
        await settings.pickBackground()
      } catch (err) {
        fail(err)
      }
    }

    // 扫描的格式：至少留一种
    const toggleFormat = (f: ScanFormat): void => {
      const cur = v.value.scanFormats
      if (cur.includes(f)) {
        if (cur.length === 1) {
          toast.show('至少留一种格式', 'error')
          return
        }
        save({ scanFormats: cur.filter((x) => x !== f) })
      } else {
        save({ scanFormats: SCAN_FORMATS.filter((x) => x === f || cur.includes(x)) })
      }
    }

    const runUpdate = (): void => {
      if (update.value === 'checking') return
      update.value = 'checking'
      updateTimer = setTimeout(() => {
        update.value = 'none'
      }, CHECK_MS)
    }

    const groups = computed<SettingGroup[]>(() =>
      buildSettingsGroups({
        tab: settings.tab,
        values: v.value,
        hasBg: hasBg.value,
        info: backup.info.value,
        totalImages: library.overview?.counts.total ?? 0,
        save,
        pickAppearance,
        onOpenData: backup.onOpenData,
        onClean: backup.onClean,
        onBackup: backup.onBackup,
        askRestore: backup.askRestore
      })
    )

    const accents = computed(() => ACCENT_COLORS.map((c, i) => ({ color: c, label: ACCENT_NAMES[i], on: v.value.accent === c })))
    const formats = computed(() => SCAN_FORMATS.map((f) => ({ label: f, on: v.value.scanFormats.includes(f) })))
    const updateUi = computed(() => UPDATE_UI[update.value])

    // 点遮罩关闭；在弹窗里按下、拖到外面松手不算
    let downOnMask = false
    const onMaskDown = (e: MouseEvent): void => {
      downOnMask = e.target === e.currentTarget
    }
    const onMaskClick = (e: MouseEvent): void => {
      if (downOnMask && e.target === e.currentTarget) close()
      downOnMask = false
    }
    const close = (): void => {
      capturingHotkey.value = false
      flushPending()
      ai.persistCredentials()
      settings.closeDialog()
    }

    const startHotkeyCapture = (): void => {
      capturingHotkey.value = true
    }

    const onKey = (e: KeyboardEvent): void => {
      if (capturingHotkey.value) {
        e.preventDefault()
        e.stopPropagation()
        if (e.key === 'Escape') {
          capturingHotkey.value = false
          return
        }
        if (MODIFIER_KEYS.has(e.key)) {
          return
        }
        const mods: string[] = []
        if (e.ctrlKey || e.metaKey) mods.push('CommandOrControl')
        if (e.altKey) mods.push('Alt')
        if (e.shiftKey) mods.push('Shift')
        const mainKey = keyFromEvent(e)
        const acc = mainKey ? [...mods, mainKey].join('+') : ''
        if (!isValidQuickSaveHotkey(acc)) {
          toast.show('请使用修饰键（如 Ctrl / Alt）加字母或数字组合', 'error')
          return
        }
        capturingHotkey.value = false
        save({ quickSaveHotkey: acc })
        return
      }
      if (backup.restoreAsk.value) return
      if (settings.dialogOpen && e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }

    const prewarmOppositeBackdrop = (): void => {
      prewarmThemeImage(backdropPreloadUrl(v.value, !isDark.value))
    }

    watch(
      () => settings.dialogOpen,
      (open) => {
        if (open) {
          update.value = 'idle'
          capturingHotkey.value = false
          prewarmOppositeBackdrop()
          void backup.loadInfo()
          if (settings.tab === 'ai' && !ai.credentialStatus.value) void ai.loadCredentials()
          setTimeout(() => closeRef.value?.focus())
        } else {
          capturingHotkey.value = false
          ai.persistCredentials()
        }
      }
    )
    // 切到“数据与缓存”或“图库”时重新读一次缓存大小与路径信息；进入“外观”页时预热对立明暗背景图
    watch(
      () => settings.tab,
      (tab, previous) => {
        capturingHotkey.value = false
        if (previous === 'ai') ai.persistCredentials()
        if (settings.dialogOpen && tab === 'look') prewarmOppositeBackdrop()
        if (settings.dialogOpen && (tab === 'data' || tab === 'library')) void backup.loadInfo()
        if (settings.dialogOpen && tab === 'ai' && !ai.credentialStatus.value) void ai.loadCredentials()
      }
    )
    watch(
      () => [settings.theme, v.value.background, v.value.customBackground] as const,
      () => {
        if (settings.dialogOpen && settings.tab === 'look') {
          prewarmOppositeBackdrop()
        }
      }
    )

    onMounted(() => {
      window.addEventListener('keydown', onKey, true)
    })
    onBeforeUnmount(() => {
      window.removeEventListener('keydown', onKey, true)
      flushPending()
      if (updateTimer) clearTimeout(updateTimer)
    })

    return {
      settings,
      info: backup.info,
      busy: backup.busy,
      restoreAsk: backup.restoreAsk,
      restoreBusy: backup.restoreBusy,
      cancelRestore: backup.cancelRestore,
      confirmRestore: backup.confirmRestore,
      credentialStatus: ai.credentialStatus,
      credentialDraft: ai.credentialDraft,
      credentialPlaceholders: ai.credentialPlaceholders,
      persistCredentials: ai.persistCredentials,
      onCredentialFocusOut: ai.onCredentialFocusOut,
      tabs: TABS,
      groups,
      accents,
      formats,
      bgTiles,
      updateUi,
      update,
      capturingHotkey,
      formatHotkey,
      startHotkeyCapture,
      closeRef,
      save,
      pickAccent,
      toggle,
      onRange,
      flushPending,
      pickBg,
      replaceBg,
      toggleFormat,
      runUpdate,
      close,
      onMaskDown,
      onMaskClick
    }
  }
})
