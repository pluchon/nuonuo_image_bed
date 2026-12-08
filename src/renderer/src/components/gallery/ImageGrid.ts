import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref } from 'vue'
import type { GalleryItemVO } from '@shared/api'
import type { SortKey } from '@shared/settings'
import { thumbUrl } from '@/api/gallery'
import { fetchCategoryPaths } from '@/api/folders'
import { startNativeDrag } from '@/api/files'
import { hasInteractiveModal } from '@/components/dialogs/modal'
import { MAX_SELECTION, useGalleryStore } from '@/stores/gallery'
import { useLookStore } from '@/stores/look'
import { useToastStore } from '@/stores/toast'
import { useSettingsStore } from '@/stores/settings'
import { useTransferStore } from '@/stores/transfer'
import { useViewerStore } from '@/stores/viewer'
import { useViewStore } from '@/stores/view'
import { useSuggestStore } from '@/stores/suggest'
import { findThumbnailRect, rectOfElement } from '@/utils/viewerMotion'
import {
  binarySearchVisibleRows,
  computeVirtualRows,
  fluidGalleryRows,
  groupConsecutive,
  monthKey,
  monthLabel,
  ROW_INSET,
  TILE_CHROME,
  TILE_GAP,
  type FluidGalleryRow,
  type LayoutInput,
  type LayoutTile,
  type VirtualRowGeometry
} from '@/utils/gridLayout'
import {
  areAllGroupIdsSelected,
  getGroupSelectionState,
  type GroupSelectionState
} from '@/utils/gallerySelection'
import GridScrollbar from './GridScrollbar.vue'
import GridRow from './GridRow.vue'
import CategoryDirPicker from './CategoryDirPicker.vue'

// 按住多久再拖算系统原生拖拽（毫秒）
export const LONG_PRESS_MS = 750
// 按下多久后开始显示蓄力边框，避免普通点击闪出环形进度条
export const CHARGE_DELAY_MS = 120
// 蓄力边框动画时长（毫秒）
export const CHARGE_DURATION_MS = LONG_PRESS_MS - CHARGE_DELAY_MS
// 蓄力未就绪前移动超过该距离即判定为普通拖拽或取消长按
export const PRESS_DRIFT_CANCEL_PX = 8

// 一个月份分组（不分组时只有一组，没有标题）；“AI 建议”视图里按建议放进的类目录分组
export interface GridGroup {
  key: string
  timeline: boolean
  collapsed: boolean
  label: string
  ids: number[]
  rows: VirtualRowGeometry[]
  canvasHeightPx: number
  // 只在“AI 建议”视图：目标类目录（null 是没有这类建议的那组）、目录还不存在或已失效
  aiDir?: { name: string | null; isNew: boolean; missing?: boolean }
}

export interface GridPartition {
  key: string
  timeline: boolean
  label: string
  ids: number[]
  items: LayoutInput[]
  aiDir?: { name: string | null; isNew: boolean; missing?: boolean }
}

export interface FlatRow {
  flatIndex: number
  groupIndex: number
  rowIndex: number
  firstId: number
  tiles: LayoutTile[]
  imageHeight: string
  offsetInGroup: number
  top: number
  height: number
}

export interface FlatLayoutLookup {
  get: (id: number) => FlatRow | undefined
}

export interface FlatLayoutState {
  flat: FlatRow[]
  byTileId: FlatLayoutLookup
  bounds: Array<{ start: number; end: number }>
}

export interface TransitionPreview {
  offsets: readonly number[]
  scrollTop: number
  scrollHeight?: number
}

export interface GridLayoutBindings {
  items: () => GalleryItemVO[]
  sort: () => SortKey
  nameOnly: () => boolean
  rowHeight: () => number
  aiView: () => boolean
  groupByMonth: () => boolean
  collapsedKeys?: Ref<ReadonlySet<string>>
  transitionPreview?: Ref<TransitionPreview | null>
  galleryWidth: Ref<number>
  gridContentWidth: Ref<number>
  viewportHeight: Ref<number>
  scrollTop: Ref<number>
  canvasOffsets: Ref<number[]>
}

// 网格右侧给自绘滚动条留的窄边（和 ImageGrid.scss 的 padding-right / padding-bottom 一致）
const GRID_PAD_RIGHT = 14
const GRID_PAD_BOTTOM = 18
const OVERSCAN_PX = 600

export { areAllGroupIdsSelected, getGroupSelectionState, type GroupSelectionState }

function sameNumberArray(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false
    }
  }
  return true
}

function sameMonthOffsets(
  a: ReadonlyArray<{ top: number; label: string }>,
  b: ReadonlyArray<{ top: number; label: string }>
): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i].top !== b[i].top || a[i].label !== b[i].label) {
      return false
    }
  }
  return true
}

// 构建网格响应式布局链：严格与 selected / primary 隔离，多选变化零重排。
export function createImageGridLayout(deps: GridLayoutBindings) {
  // 按导入月份或拍摄月份分组；按大小、名称排序时不分组
  const partitions = computed<GridPartition[]>(() => {
    const list = deps.items()
    const sort = deps.nameOnly() ? 'new' : deps.sort()
    // “AI 建议”视图：主进程已经按目标类目录排在一起，这里按目录分组（有这类建议时才分）
    const aiView = deps.aiView()
    const byDir = aiView && list.some((i) => i.aiDir)
    const timeline = !aiView && deps.groupByMonth() && (sort === 'new' || sort === 'old' || sort === 'taken')
    const keyOf = (i: GalleryItemVO): string => (sort === 'taken' ? monthKey(i.takenAt) : monthKey(i.importedAt))
    const parts = byDir
      ? groupConsecutive(list, (i) => (i.aiDir ? `dir:${i.aiDir.name}` : 'dir:'))
      : timeline
        ? groupConsecutive(list, keyOf)
        : [{ key: 'all', items: list }]
    return parts.map((p) => {
      const ids: number[] = []
      const layoutItems: LayoutInput[] = []
      for (const it of p.items) {
        ids.push(it.imageId)
        layoutItems.push({ id: it.imageId, ratio: it.width && it.height ? it.width / it.height : 1 })
      }
      const dir = byDir ? (p.items[0].aiDir ?? null) : undefined
      return {
        key: p.key,
        timeline,
        label: byDir ? (dir?.name ?? '其他建议') : monthLabel(p.key),
        ids,
        items: layoutItems,
        aiDir:
          dir === undefined
            ? undefined
            : { name: dir?.name ?? null, isNew: dir?.isNew ?? false, ...(dir?.missing ? { missing: true } : {}) }
      }
    })
  })

  // 仅当分组、容器总宽或缩放档位变化时重算流体换行，开合右栏时复用行划分
  const fluidGroups = computed<Array<Omit<GridPartition, 'items'> & { fluid: FluidGalleryRow[] }>>(() => {
    const fullWidth = deps.galleryWidth.value - GRID_PAD_RIGHT - ROW_INSET * 2
    if (fullWidth <= TILE_CHROME) {
      return []
    }
    const targetHeight = deps.rowHeight()
    return partitions.value.map(({ items, ...group }) => ({
      ...group,
      fluid: fluidGalleryRows(items, fullWidth, targetHeight)
    }))
  })

  const groups = computed<GridGroup[]>(() => {
    const fullWidth = deps.galleryWidth.value - GRID_PAD_RIGHT - ROW_INSET * 2
    if (fullWidth <= TILE_CHROME) {
      return []
    }
    const contentW = deps.gridContentWidth.value > 0 ? deps.gridContentWidth.value : fullWidth
    const targetHeight = deps.rowHeight()
    const collapsed = deps.collapsedKeys?.value
    return fluidGroups.value.map(({ fluid, ...group }) => {
      if ((group.timeline || group.aiDir) && collapsed?.has(group.key)) {
        return { ...group, collapsed: true, rows: [], canvasHeightPx: 0 }
      }
      const layout = computeVirtualRows(fluid, contentW, fullWidth, targetHeight)
      return { ...group, collapsed: false, rows: layout.rows, canvasHeightPx: layout.canvasHeightPx }
    })
  })

  // 仅随 groups 重建行索引与 tile -> flatIndex 查找表，canvasOffsets 变化时不重建大 Map
  const flatBase = computed(() => {
    const rows: FlatRow[] = []
    const tileIndex = new Map<number, number>()
    const bounds: Array<{ start: number; end: number }> = []
    const gs = groups.value
    for (let gi = 0; gi < gs.length; gi++) {
      const g = gs[gi]
      const start = rows.length
      for (let ri = 0; ri < g.rows.length; ri++) {
        const vr = g.rows[ri]
        const flatIndex = rows.length
        const entry: FlatRow = {
          flatIndex,
          groupIndex: gi,
          rowIndex: ri,
          firstId: vr.row.tiles[0].id,
          tiles: vr.row.tiles,
          imageHeight: vr.row.imageHeight,
          offsetInGroup: vr.offsetInGroup,
          top: vr.offsetInGroup,
          height: vr.rowHeightPx
        }
        rows.push(entry)
        for (const t of vr.row.tiles) {
          tileIndex.set(t.id, flatIndex)
        }
      }
      bounds.push({ start, end: rows.length })
    }
    return { rows, tileIndex, bounds }
  })

  const flatLayout = computed<FlatLayoutState>(() => {
    const { rows, tileIndex, bounds } = flatBase.value
    const offsets = deps.canvasOffsets.value
    let hasNonZeroOffset = false
    for (let gi = 0; gi < bounds.length; gi++) {
      if ((offsets[gi] ?? 0) !== 0) {
        hasNonZeroOffset = true
        break
      }
    }
    const flat = hasNonZeroOffset
      ? rows.map((r) => {
          const canvasTop = offsets[r.groupIndex] ?? 0
          return canvasTop === 0 ? r : { ...r, top: canvasTop + r.offsetInGroup }
        })
      : rows
    const byTileId: FlatLayoutLookup = {
      get: (id: number): FlatRow | undefined => {
        const idx = tileIndex.get(id)
        return idx === undefined ? undefined : flat[idx]
      }
    }
    return { flat, byTileId, bounds }
  })

  const visibleRange = computed(() =>
    binarySearchVisibleRows(flatLayout.value.flat, deps.scrollTop.value, deps.viewportHeight.value, OVERSCAN_PX)
  )

  const findVisibleInGroup = (
    flat: ReadonlyArray<FlatRow>,
    start: number,
    end: number,
    canvasTop: number,
    canvasHeight: number,
    minY: number,
    maxY: number
  ): { lo: number; hi: number } => {
    if (start >= end || maxY <= minY || canvasTop + canvasHeight <= minY || canvasTop >= maxY) {
      return { lo: start, hi: start }
    }
    const localMin = minY - canvasTop
    const localMax = maxY - canvasTop

    let lo = start
    let hi = end
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (flat[mid].offsetInGroup + flat[mid].height <= localMin) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    const visStart = lo

    lo = visStart
    hi = end
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (flat[mid].offsetInGroup < localMax) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    return { lo: visStart, hi: lo }
  }

  // 分组独立二分查找视口行，并在折叠/展开过渡期间与预测视口求并集，避免相邻组闪烁或延迟挂载
  const visibleRowsByGroup = computed(() => {
    const { flat, bounds } = flatLayout.value
    const gs = groups.value
    const offsets = deps.canvasOffsets.value
    const viewH = deps.viewportHeight.value
    const curMinY = deps.scrollTop.value - OVERSCAN_PX
    const curMaxY = deps.scrollTop.value + viewH + OVERSCAN_PX
    const preview = deps.transitionPreview?.value ?? null
    const preMinY = preview ? preview.scrollTop - OVERSCAN_PX : 0
    const preMaxY = preview ? preview.scrollTop + viewH + OVERSCAN_PX : 0

    const result: FlatRow[][] = bounds.map(() => [])
    for (let gi = 0; gi < bounds.length; gi++) {
      const b = bounds[gi]
      const canvasH = gs[gi]?.canvasHeightPx ?? 0
      const curTop = offsets[gi] ?? 0
      const cur = findVisibleInGroup(flat, b.start, b.end, curTop, canvasH, curMinY, curMaxY)
      if (!preview) {
        if (cur.lo < cur.hi) {
          result[gi] = flat.slice(cur.lo, cur.hi)
        }
        continue
      }
      const preTop = preview.offsets[gi] ?? curTop
      const pre = findVisibleInGroup(flat, b.start, b.end, preTop, canvasH, preMinY, preMaxY)
      const curEmpty = cur.lo >= cur.hi
      const preEmpty = pre.lo >= pre.hi
      if (curEmpty && preEmpty) {
        continue
      }
      if (curEmpty) {
        result[gi] = flat.slice(pre.lo, pre.hi)
      } else if (preEmpty) {
        result[gi] = flat.slice(cur.lo, cur.hi)
      } else if (cur.hi >= pre.lo && pre.hi >= cur.lo) {
        result[gi] = flat.slice(Math.min(cur.lo, pre.lo), Math.max(cur.hi, pre.hi))
      } else if (cur.hi < pre.lo) {
        result[gi] = [...flat.slice(cur.lo, cur.hi), ...flat.slice(pre.lo, pre.hi)]
      } else {
        result[gi] = [...flat.slice(pre.lo, pre.hi), ...flat.slice(cur.lo, cur.hi)]
      }
    }
    return result
  })

  return {
    partitions,
    fluidGroups,
    groups,
    flatLayout,
    visibleRange,
    visibleRowsByGroup
  }
}

// 图片网格：按月分组、等高行排版、多选、键盘移动和缩放。
export default defineComponent({
  name: 'ImageGrid',
  components: { GridScrollbar, GridRow, CategoryDirPicker },
  setup() {
    const gallery = useGalleryStore()
    const look = useLookStore()
    const toast = useToastStore()
    const settings = useSettingsStore()
    const transfer = useTransferStore()
    const viewer = useViewerStore()
    const viewStore = useViewStore()
    const suggest = useSuggestStore()
    const aiView = computed(() => viewStore.page === 'gallery' && viewStore.view === 'ai')
    const gridRef = ref<HTMLElement | null>(null)
    const galleryWidth = ref(0)
    const gridContentWidth = ref(0)
    const viewportHeight = ref(0)
    const scrollTop = ref(0)
    const canvasOffsets = ref<number[]>([])
    const monthOffsets = ref<Array<{ top: number; label: string }>>([])
    const totalLayoutHeight = ref(0)
    const collapsedKeys = ref<ReadonlySet<string>>(new Set())
    const openingZeroKeys = ref<ReadonlySet<string>>(new Set())
    const closingKeys = ref<ReadonlySet<string>>(new Set())
    const transitionPreview = ref<TransitionPreview | null>(null)
    const scrollbarPreviewHeight = ref<number | null>(null)
    const retargetKey = ref<string | null>(null)
    const retargetAnchor = ref<HTMLElement | null>(null)
    const categoryPaths = ref<string[]>([])

    interface ActiveShutter {
      phase: 'closing' | 'opening'
      rafId: number
      token: number
    }
    const SHUTTER_CLOSE_MS = 220
    const SHUTTER_OPEN_MS = 240
    const PREDECODE_MAX_IMGS = 24
    const PREDECODE_TIMEOUT_MS = 60
    const activeShutters = new Map<string, ActiveShutter>()
    let shutterTokenSeq = 0

    const addKeyToSet = (target: typeof collapsedKeys, key: string): void => {
      if (target.value.has(key)) return
      const next = new Set(target.value)
      next.add(key)
      target.value = next
    }
    const removeKeyFromSet = (target: typeof collapsedKeys, key: string): void => {
      if (!target.value.has(key)) return
      const next = new Set(target.value)
      next.delete(key)
      target.value = next
    }
    const findShutterEl = (key: string): HTMLElement | null => {
      const grid = gridRef.value
      if (!grid) return null
      for (const child of grid.children) {
        const el = child as HTMLElement
        if (el.dataset.month === key) {
          return el.querySelector<HTMLElement>('.image-grid__shutter')
        }
      }
      return null
    }
    const clearShutterInlineStyle = (el: HTMLElement | null): void => {
      if (!el) return
      el.style.height = ''
      el.style.marginTop = ''
      el.style.overflow = ''
    }
    const cancelActiveShutter = (key: string): ActiveShutter | undefined => {
      const active = activeShutters.get(key)
      if (!active) return undefined
      cancelAnimationFrame(active.rafId)
      activeShutters.delete(key)
      return active
    }
    const clearAllShutterMotions = (): void => {
      shutterTokenSeq += 1
      for (const [key, active] of activeShutters) {
        cancelAnimationFrame(active.rafId)
        clearShutterInlineStyle(findShutterEl(key))
      }
      activeShutters.clear()
      openingZeroKeys.value = new Set()
      closingKeys.value = new Set()
      transitionPreview.value = null
      scrollbarPreviewHeight.value = null
    }
    const clearScrollbarPreviewIfIdle = (): void => {
      if (activeShutters.size === 0) {
        scrollbarPreviewHeight.value = null
      }
    }
    const prefersReducedMotion = (): boolean =>
      typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    const visibleShutterRoom = (shutterEl: HTMLElement): number => {
      const grid = gridRef.value
      if (!grid) return 420
      const gridBottom = grid.getBoundingClientRect().bottom
      const top = shutterEl.getBoundingClientRect().top
      return Math.max(200, Math.round(gridBottom - top))
    }
    const predecodeImages = async (imgs: readonly HTMLImageElement[]): Promise<void> => {
      const targets = imgs.slice(0, PREDECODE_MAX_IMGS)
      if (targets.length === 0) return
      const jobs = targets.map((img) =>
        typeof img.decode === 'function'
          ? img.decode().then(() => { img.classList.remove('tile__pic--pending') }).catch(() => undefined)
          : Promise.resolve()
      )
      await Promise.race([
        Promise.all(jobs),
        new Promise<void>((resolve) => window.setTimeout(resolve, PREDECODE_TIMEOUT_MS))
      ])
    }
    const exactContentHeight = (): number => {
      const grid = gridRef.value
      const gs = groups.value
      if (!grid || gs.length === 0) return 0
      const lastSection = grid.children[gs.length - 1] as HTMLElement | undefined
      if (!lastSection) return 0
      return lastSection.offsetTop + lastSection.offsetHeight + GRID_PAD_BOTTOM
    }
    const buildCollapsePreview = (): TransitionPreview | null => {
      const grid = gridRef.value
      const gs = groups.value
      if (!grid || closingKeys.value.size === 0 || gs.length === 0) {
        return null
      }
      const sections = grid.children
      const offsets: number[] = []
      let accumulatedShrink = 0
      for (let i = 0; i < gs.length; i++) {
        const section = sections[i] as HTMLElement | undefined
        const canvas = section?.querySelector<HTMLElement>('.image-grid__canvas')
        const canvasTop = canvas ? canvas.offsetTop : 0
        offsets.push(Math.max(0, canvasTop - accumulatedShrink))
        if (closingKeys.value.has(gs[i].key)) {
          const shutterEl = section?.querySelector<HTMLElement>('.image-grid__shutter')
          if (shutterEl) {
            const parsedM = parseFloat(getComputedStyle(shutterEl).marginTop)
            const marginTop = Number.isFinite(parsedM) ? Math.max(0, parsedM) : 0
            accumulatedShrink += shutterEl.offsetHeight + marginTop
          }
        }
      }
      const finalScrollHeight = Math.max(0, exactContentHeight() - accumulatedShrink)
      const predictedScrollTop = Math.min(grid.scrollTop, Math.max(0, finalScrollHeight - grid.clientHeight))
      return { offsets, scrollTop: predictedScrollTop, scrollHeight: finalScrollHeight }
    }
    const collectPredictedViewportImages = (preview: TransitionPreview, skipKey: string): HTMLImageElement[] => {
      const grid = gridRef.value
      if (!grid) return []
      const sections = grid.children
      const gs = groups.value
      const viewTop = preview.scrollTop
      const viewBottom = viewTop + viewportHeight.value
      const picked: HTMLImageElement[] = []
      for (let i = 0; i < gs.length; i++) {
        const g = gs[i]
        if (g.collapsed || g.key === skipKey || g.canvasHeightPx <= 0) continue
        const top = preview.offsets[i] ?? 0
        const bottom = top + g.canvasHeightPx
        if (bottom <= viewTop || top >= viewBottom) continue
        const section = sections[i] as HTMLElement | undefined
        if (!section) continue
        const imgs = [...section.querySelectorAll<HTMLImageElement>('img.tile__pic')]
        if (top < viewTop - 100) {
          imgs.reverse()
        }
        for (const img of imgs) {
          picked.push(img)
          if (picked.length >= PREDECODE_MAX_IMGS) {
            return picked
          }
        }
      }
      return picked
    }
    const syncTransitionPreview = (): void => {
      transitionPreview.value = closingKeys.value.size > 0 ? buildCollapsePreview() : null
    }
    const runShutterAnimation = (
      key: string,
      phase: 'closing' | 'opening',
      shutterEl: HTMLElement,
      fromH: number,
      toH: number,
      fromM: number,
      toM: number,
      duration: number,
      onComplete: () => void
    ): void => {
      const token = ++shutterTokenSeq
      shutterEl.style.height = `${fromH}px`
      shutterEl.style.marginTop = `${fromM}px`
      shutterEl.style.overflow = 'hidden'
      let startTime: number | null = null
      const step = (now: number): void => {
        const current = activeShutters.get(key)
        if (!current || current.token !== token) return
        if (startTime === null) {
          startTime = now
        }
        const t = Math.min(1, (now - startTime) / duration)
        const ease = 1 - (1 - t) ** 3
        shutterEl.style.height = `${(fromH + (toH - fromH) * ease).toFixed(2)}px`
        shutterEl.style.marginTop = `${(fromM + (toM - fromM) * ease).toFixed(2)}px`
        if (t < 1) {
          current.rafId = requestAnimationFrame(step)
          return
        }
        activeShutters.delete(key)
        if (phase === 'opening') {
          clearShutterInlineStyle(shutterEl)
        }
        onComplete()
      }
      const rafId = requestAnimationFrame(step)
      activeShutters.set(key, { phase, rafId, token })
    }

    const isVisuallyCollapsed = (g: Pick<GridGroup, 'key' | 'collapsed'>): boolean => {
      if (closingKeys.value.has(g.key)) return true
      if (activeShutters.get(g.key)?.phase === 'opening') return false
      return g.collapsed
    }
    const isShutterZero = (key: string): boolean => openingZeroKeys.value.has(key)

    const toggleCollapse = (g: GridGroup): void => {
      const key = g.key
      const prev = cancelActiveShutter(key)
      const currentlyClosing = prev ? prev.phase === 'closing' : g.collapsed

      if (currentlyClosing) {
        removeKeyFromSet(closingKeys, key)
        if (prev?.phase === 'closing') {
          measureOffsets()
          syncTransitionPreview()
          const shutterEl = findShutterEl(key)
          if (!shutterEl || g.canvasHeightPx <= 0 || prefersReducedMotion()) {
            clearShutterInlineStyle(shutterEl)
            void nextTick(() => {
              measureOffsets()
              clearScrollbarPreviewIfIdle()
            })
            return
          }
          const toH = Math.min(g.canvasHeightPx, visibleShutterRoom(shutterEl))
          const currentH = Math.round(shutterEl.getBoundingClientRect().height)
          const fromH = Math.min(Math.max(0, currentH), toH)
          const parsedM = parseFloat(getComputedStyle(shutterEl).marginTop)
          const fromM = Number.isFinite(parsedM) ? Math.min(10, Math.max(0, parsedM)) : 0
          if (fromH >= toH) {
            clearShutterInlineStyle(shutterEl)
            void nextTick(() => {
              measureOffsets()
              clearScrollbarPreviewIfIdle()
            })
            return
          }
          const curShutterSpace = shutterEl.offsetHeight + fromM
          scrollbarPreviewHeight.value = Math.max(0, exactContentHeight() + (g.canvasHeightPx + 10) - curShutterSpace)
          const duration = Math.max(110, Math.round(SHUTTER_OPEN_MS * ((toH - fromH) / Math.max(1, toH))))
          runShutterAnimation(key, 'opening', shutterEl, fromH, toH, fromM, 10, duration, () => {
            void nextTick(() => {
              measureOffsets()
              clearScrollbarPreviewIfIdle()
            })
          })
          return
        }

        addKeyToSet(openingZeroKeys, key)
        removeKeyFromSet(collapsedKeys, key)
        const token = ++shutterTokenSeq
        activeShutters.set(key, { phase: 'opening', rafId: 0, token })
        void (async () => {
          await nextTick()
          if (activeShutters.get(key)?.token !== token) return
          measureOffsets()
          await nextTick()
          if (activeShutters.get(key)?.token !== token) return
          const shutterEl = findShutterEl(key)
          const expanded = groups.value.find((item) => item.key === key)
          if (!shutterEl || !expanded || expanded.canvasHeightPx <= 0 || prefersReducedMotion()) {
            activeShutters.delete(key)
            removeKeyFromSet(openingZeroKeys, key)
            clearShutterInlineStyle(shutterEl)
            void nextTick(() => {
              measureOffsets()
              clearScrollbarPreviewIfIdle()
            })
            return
          }
          await predecodeImages([...shutterEl.querySelectorAll<HTMLImageElement>('img.tile__pic')])
          if (activeShutters.get(key)?.token !== token) return
          const toH = Math.min(expanded.canvasHeightPx, visibleShutterRoom(shutterEl))
          if (toH <= 0) {
            activeShutters.delete(key)
            removeKeyFromSet(openingZeroKeys, key)
            clearShutterInlineStyle(shutterEl)
            void nextTick(() => {
              measureOffsets()
              clearScrollbarPreviewIfIdle()
            })
            return
          }
          scrollbarPreviewHeight.value = exactContentHeight() + expanded.canvasHeightPx + 10
          shutterEl.style.height = '0px'
          shutterEl.style.marginTop = '0px'
          shutterEl.style.overflow = 'hidden'
          removeKeyFromSet(openingZeroKeys, key)
          runShutterAnimation(key, 'opening', shutterEl, 0, toH, 0, 10, SHUTTER_OPEN_MS, () => {
            void nextTick(() => {
              measureOffsets()
              clearScrollbarPreviewIfIdle()
            })
          })
        })()
        return
      }

      removeKeyFromSet(openingZeroKeys, key)
      const shutterEl = findShutterEl(key)
      if (!shutterEl || g.canvasHeightPx <= 0 || prefersReducedMotion()) {
        removeKeyFromSet(closingKeys, key)
        syncTransitionPreview()
        clearScrollbarPreviewIfIdle()
        clearShutterInlineStyle(shutterEl)
        addKeyToSet(collapsedKeys, key)
        return
      }
      const room = visibleShutterRoom(shutterEl)
      const fullTarget = Math.min(g.canvasHeightPx, room)
      const currentH = Math.round(shutterEl.getBoundingClientRect().height)
      const fromH = Math.min(currentH > 0 ? currentH : fullTarget, g.canvasHeightPx, room)
      if (fromH <= 0) {
        removeKeyFromSet(closingKeys, key)
        syncTransitionPreview()
        clearScrollbarPreviewIfIdle()
        clearShutterInlineStyle(shutterEl)
        addKeyToSet(collapsedKeys, key)
        return
      }
      const parsedM = parseFloat(getComputedStyle(shutterEl).marginTop)
      const fromM = Number.isFinite(parsedM)
        ? Math.min(10, Math.max(0, parsedM))
        : Math.min(10, (10 * fromH) / Math.max(1, fullTarget))
      const duration = prev ? Math.max(110, Math.round(SHUTTER_CLOSE_MS * (fromH / Math.max(1, fullTarget)))) : SHUTTER_CLOSE_MS
      if (prev?.phase === 'opening') {
        measureOffsets()
      }
      addKeyToSet(closingKeys, key)
      const preview = buildCollapsePreview()
      transitionPreview.value = preview
      const token = ++shutterTokenSeq
      activeShutters.set(key, { phase: 'closing', rafId: 0, token })
      void (async () => {
        await nextTick()
        if (activeShutters.get(key)?.token !== token) return
        if (preview) {
          await predecodeImages(collectPredictedViewportImages(preview, key))
          if (activeShutters.get(key)?.token !== token) return
        }
        const liveShutter = findShutterEl(key)
        if (!liveShutter) {
          activeShutters.delete(key)
          removeKeyFromSet(closingKeys, key)
          addKeyToSet(collapsedKeys, key)
          void nextTick(() => {
            measureOffsets()
            syncTransitionPreview()
            clearScrollbarPreviewIfIdle()
          })
          return
        }
        scrollbarPreviewHeight.value = preview?.scrollHeight ?? null
        runShutterAnimation(key, 'closing', liveShutter, fromH, 0, fromM, 0, duration, () => {
          addKeyToSet(collapsedKeys, key)
          removeKeyFromSet(closingKeys, key)
          void nextTick(() => {
            measureOffsets()
            syncTransitionPreview()
            clearScrollbarPreviewIfIdle()
          })
        })
      })()
    }

    const closeRetarget = (): void => {
      retargetKey.value = null
      retargetAnchor.value = null
    }
    const toggleRetarget = async (g: GridGroup, e: MouseEvent): Promise<void> => {
      if (retargetKey.value === g.key) {
        closeRetarget()
        return
      }
      retargetKey.value = g.key
      retargetAnchor.value = e.currentTarget as HTMLElement | null
      try {
        categoryPaths.value = await fetchCategoryPaths(true)
      } catch {
        categoryPaths.value = []
      }
    }
    const retargetGroup = computed(() =>
      retargetKey.value ? (groups.value.find((item) => item.key === retargetKey.value) ?? null) : null
    )
    const onSelectGroupDir = (dir: string): void => {
      const targetGroup = retargetGroup.value
      closeRetarget()
      if (targetGroup) {
        void suggest.retargetDir(targetGroup.ids, dir)
      }
    }

    const item = (id: number): GalleryItemVO => gallery.byIdMap.get(id) as GalleryItemVO
    // R-18 图在网格里遮挡（设置里可以关掉模糊）
    const masked = (id: number): boolean => item(id).isR18 && settings.values.r18Blur
    // 仅在渲染分组标题栏复选框时计算选择态（none / partial / all），不进入布局计算链
    const groupSelectionState = (g: Pick<GridGroup, 'ids'>): GroupSelectionState =>
      getGroupSelectionState(g.ids, gallery.selectedSet, gallery.multi)
    const isGroupAllSelected = (g: Pick<GridGroup, 'ids'>): boolean => groupSelectionState(g) === 'all'

    const { groups, flatLayout, visibleRowsByGroup } = createImageGridLayout({
      items: () => gallery.items,
      sort: () => gallery.sort,
      nameOnly: () => gallery.nameOnly,
      rowHeight: () => gallery.rowHeight,
      aiView: () => aiView.value,
      groupByMonth: () => settings.values.groupByMonth,
      collapsedKeys,
      transitionPreview,
      galleryWidth,
      gridContentWidth,
      viewportHeight,
      scrollTop,
      canvasOffsets
    })

    // 窗口宽度或缩放档位变化时锚住当前视口顶部那一行，避免虚拟绝对定位下滚偏
    let pendingAnchor: { firstId: number; frac: number } | null = null
    const captureAnchor = (el: HTMLElement): void => {
      if (pendingAnchor || el.scrollTop <= 1 || flatLayout.value.flat.length === 0) {
        return
      }
      const { start } = binarySearchVisibleRows(flatLayout.value.flat, el.scrollTop, 1, 0)
      const row = flatLayout.value.flat[Math.min(start, flatLayout.value.flat.length - 1)]
      if (!row) {
        return
      }
      pendingAnchor = {
        firstId: row.firstId,
        frac: row.height > 0 ? Math.max(0, (el.scrollTop - row.top) / row.height) : 0
      }
    }

    const syncWindow = (knownScrollTop?: number): void => {
      const el = gridRef.value
      if (!el) return
      scrollTop.value = knownScrollTop ?? el.scrollTop
    }

    const measureOffsets = (): void => {
      const grid = gridRef.value
      const gs = groups.value
      if (!grid || gs.length === 0) {
        if (canvasOffsets.value.length > 0) canvasOffsets.value = []
        if (monthOffsets.value.length > 0) monthOffsets.value = []
        totalLayoutHeight.value = 0
        pendingAnchor = null
        return
      }
      const sections = grid.children
      const nextCanvas: number[] = []
      const nextMonths: Array<{ top: number; label: string }> = []
      for (let i = 0; i < gs.length; i++) {
        const section = sections[i] as HTMLElement | undefined
        const canvas = section?.querySelector<HTMLElement>('.image-grid__canvas')
        nextCanvas.push(canvas ? canvas.offsetTop : 0)
        if (gs[i].timeline && !gs[i].collapsed && section) {
          nextMonths.push({ top: section.offsetTop, label: gs[i].label })
        }
      }
      if (!sameNumberArray(canvasOffsets.value, nextCanvas)) {
        canvasOffsets.value = nextCanvas
      }
      if (!sameMonthOffsets(monthOffsets.value, nextMonths)) {
        monthOffsets.value = nextMonths
      }
      const lastIdx = gs.length - 1
      const lastSection = sections[lastIdx] as HTMLElement | undefined
      totalLayoutHeight.value = gs[lastIdx].collapsed
        ? (lastSection ? lastSection.offsetTop + lastSection.offsetHeight : 0) + GRID_PAD_BOTTOM
        : nextCanvas[lastIdx] + gs[lastIdx].canvasHeightPx + GRID_PAD_BOTTOM
      if (pendingAnchor) {
        const anchor = pendingAnchor
        pendingAnchor = null
        const row = flatLayout.value.byTileId.get(anchor.firstId)
        if (row) {
          const target = Math.max(0, row.top + anchor.frac * row.height)
          grid.scrollTop = target
          scrollTop.value = grid.scrollTop
        }
      }
    }

    let scrollRaf = 0
    const onScroll = (): void => {
      if (retargetKey.value !== null) {
        closeRetarget()
      }
      if (scrollRaf) return
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0
        syncWindow()
      })
    }

    // 按下的时间：按住约 0.75 秒再拖是系统原生拖拽（带出原文件到别的软件），直接拖是拖到侧栏源目录
    let pressAt: number | null = null
    let moveAt: number | null = null
    let downX = 0
    let downY = 0
    let pressedId: number | null = null
    let pressTargets: number[] = []
    let suppressNextClick = false
    let chargeTimer: ReturnType<typeof setTimeout> | null = null
    let pressTimer: ReturnType<typeof setTimeout> | null = null
    const chargingIds = shallowRef<ReadonlySet<number>>(new Set())
    const dragReadyIds = shallowRef<ReadonlySet<number>>(new Set())

    const clearDragReady = (): void => {
      if (chargeTimer !== null) {
        clearTimeout(chargeTimer)
        chargeTimer = null
      }
      if (pressTimer !== null) {
        clearTimeout(pressTimer)
        pressTimer = null
      }
      if (chargingIds.value.size > 0) {
        chargingIds.value = new Set()
      }
      if (dragReadyIds.value.size > 0) {
        dragReadyIds.value = new Set()
      }
    }
    const cancelPress = (): void => {
      pressAt = null
      moveAt = null
      pressedId = null
      pressTargets = []
      clearDragReady()
    }
    const resolvePressTargets = (id: number): number[] => {
      if (gallery.isSelected(id) && gallery.selected.length > 1) {
        const list = gallery.selected.filter((x) => {
          const p = gallery.byIdMap.get(x)
          return p && !p.missing && !p.offline
        })
        return list.length > 0 ? list : [id]
      }
      return [id]
    }
    const onTileDown = (event: MouseEvent, id: number): void => {
      cancelPress()
      suppressNextClick = false
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
        return
      }
      if ((event.target as HTMLElement | null)?.closest('.tile__chk')) {
        return
      }
      const target = gallery.byIdMap.get(id)
      if (!target || target.missing || target.offline) {
        return
      }
      pressedId = id
      pressTargets = resolvePressTargets(id)
      pressAt = event.timeStamp
      downX = event.clientX
      downY = event.clientY
      chargeTimer = setTimeout(() => {
        chargeTimer = null
        if (pressAt !== null && pressedId === id && dragReadyIds.value.size === 0) {
          chargingIds.value = new Set(pressTargets)
        }
      }, CHARGE_DELAY_MS)
      pressTimer = setTimeout(() => {
        pressTimer = null
        if (pressAt !== null && pressedId === id) {
          chargingIds.value = new Set()
          dragReadyIds.value = new Set(pressTargets)
        }
      }, LONG_PRESS_MS)
    }
    const onTileLeave = (id: number): void => {
      if (pressedId === id) {
        cancelPress()
      }
    }
    const onGridMove = (event: MouseEvent): void => {
      if (pressAt === null || !(event.buttons & 1)) {
        return
      }
      moveAt = event.timeStamp
      if (
        dragReadyIds.value.size === 0 &&
        event.timeStamp - pressAt < LONG_PRESS_MS &&
        Math.hypot(event.clientX - downX, event.clientY - downY) > PRESS_DRIFT_CANCEL_PX
      ) {
        cancelPress()
      }
    }
    const onWindowMouseUp = (): void => {
      if (dragReadyIds.value.size > 0 && gallery.multi && pressedId !== null && gallery.isSelected(pressedId)) {
        suppressNextClick = true
      }
      cancelPress()
    }

    // 开始拖：跟手的是一个小方块缩略图，多张时角上显示张数（只能拖到侧栏的源目录上）
    const onDragStart = (e: DragEvent, id: number): void => {
      const ids = gallery.startDrag(id)
      // Chromium 的 dragstart 沿用按下时间。采用触发拖动的鼠标移动时间，避免渲染延迟影响判断。
      const longPress = dragReadyIds.value.has(id) || (pressAt !== null && (moveAt ?? performance.now()) - pressAt >= LONG_PRESS_MS)
      suppressNextClick = false
      cancelPress()
      if (longPress) {
        e.preventDefault()
        gallery.endDrag()
        const fileIds = ids.map((x) => item(x)).filter((p) => !p.missing && !p.offline).map((p) => p.fileId)
        startNativeDrag(fileIds, item(id).hash).catch((err: unknown) => toast.show(err instanceof Error ? err.message : String(err), 'error'))
        return
      }
      if (!e.dataTransfer) {
        return
      }
      e.dataTransfer.effectAllowed = 'copyMove'
      e.dataTransfer.setData('application/x-ltm-images', ids.join(','))
      const ghost = document.createElement('div')
      ghost.className = 'drag-ghost'
      const pic = item(id)
      if (pic.thumb === 'READY') {
        ghost.style.backgroundImage = `url("${thumbUrl(pic.hash)}")`
      }
      if (ids.length > 1) {
        const badge = document.createElement('span')
        badge.className = 'drag-ghost__count'
        badge.textContent = String(ids.length)
        ghost.appendChild(badge)
      }
      document.body.appendChild(ghost)
      e.dataTransfer.setDragImage(ghost, 28, 28)
      // 浏览器截完拖动图后就可以移走
      setTimeout(() => ghost.remove(), 0)
    }

    const onDragEnd = (): void => {
      cancelPress()
      gallery.endDrag()
    }

    const onTileClick = (e: MouseEvent, id: number): void => {
      gridRef.value?.focus({ preventScroll: true })
      if (suppressNextClick) {
        suppressNextClick = false
        return
      }
      if (e.shiftKey) {
        gallery.selectRange(id)
      } else if (e.ctrlKey || e.metaKey) {
        gallery.toggle(id)
      } else {
        gallery.selectOne(id)
      }
    }

    const onTileDblClick = (e: MouseEvent, id: number): void => {
      const img = (e.currentTarget as HTMLElement | null)?.querySelector('.tile__img') ?? null
      viewer.show(id, rectOfElement(img))
    }

    // Ctrl + 滚轮换档：往上滚变大、往下滚变小
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey) {
        return
      }
      e.preventDefault()
      gallery.zoomBy(e.deltaY < 0 ? -1 : 1)
    }

    // 渐进式缩略图解码记录（有界缓存，已解码缩略图直接展示，不再重复闪烁占位）
    const MAX_DECODED_THUMBS = 4000
    const decodedThumbs = new Set<string>()
    let querySwitchAt = performance.now()
    const isThumbLoaded = (hash: string): boolean => decodedThumbs.has(hash)
    const rememberDecodedThumb = (hash: string): void => {
      if (!hash) return
      if (decodedThumbs.has(hash)) return
      if (decodedThumbs.size >= MAX_DECODED_THUMBS) {
        let drop = MAX_DECODED_THUMBS >> 1
        for (const old of decodedThumbs) {
          decodedThumbs.delete(old)
          if (--drop <= 0) break
        }
      }
      decodedThumbs.add(hash)
    }
    const onThumbLoad = (e: Event, hash: string, rowOrder: number): void => {
      rememberDecodedThumb(hash)
      const img = e.currentTarget as HTMLImageElement | null
      if (!img || !img.classList.contains('tile__pic--pending')) return
      const withinSwitch = performance.now() - querySwitchAt < 500
      if (!withinSwitch || prefersReducedMotion()) {
        img.classList.remove('tile__pic--pending')
        return
      }
      const delay = Math.min(rowOrder * 24, 120)
      img.style.transitionDelay = `${delay}ms`
      requestAnimationFrame(() => {
        img.classList.remove('tile__pic--pending')
        window.setTimeout(() => {
          img.style.transitionDelay = ''
        }, delay + 200)
      })
    }
    const onThumbError = (e: Event): void => {
      const img = e.currentTarget as HTMLImageElement | null
      if (img) {
        img.classList.remove('tile__pic--pending')
        img.hidden = true
      }
    }

    // 把某张图滚到看得见的位置：单按一下平滑滚过去，按住不放连续跳时直接到位（平滑滚动会跟不上）
    const reveal = (id: number, smooth = false): void => {
      void nextTick(() => {
        const grid = gridRef.value
        if (!grid) return
        const tile = grid.querySelector(`[data-id="${id}"]`)
        if (tile) {
          tile.scrollIntoView({ block: 'nearest', behavior: smooth ? 'smooth' : 'auto' })
          syncWindow()
          return
        }
        // Home、End 和大图返回可以跨过尚未渲染的卡片，直接定位到所属行的精确坐标并立即同步窗口。
        const row = flatLayout.value.byTileId.get(id)
        if (!row) return
        const viewH = grid.clientHeight
        const curTop = grid.scrollTop
        let nextTop = curTop
        if (row.top < curTop) {
          nextTop = row.top
        } else if (row.top + row.height > curTop + viewH) {
          nextTop = row.top + row.height - viewH
        }
        if (nextTop !== curTop) {
          grid.scrollTo({ top: nextTop, behavior: 'auto' })
          syncWindow(grid.scrollTop)
        }
      })
    }

    // ↑ / ↓：跳到上一行或下一行里水平位置最近的那张
    const verticalNeighbor = (id: number, dir: -1 | 1): number | null => {
      const current = flatLayout.value.byTileId.get(id)
      if (!current) {
        const flat = flatLayout.value.flat
        if (flat.length === 0) {
          return null
        }
        return dir > 0 ? flat[0].firstId : flat[flat.length - 1].firstId
      }
      const target = flatLayout.value.flat[current.flatIndex + dir]
      if (!target) {
        return null
      }
      const centersOf = (tiles: LayoutTile[]) => {
        let x = 0
        return tiles.map((t) => {
          const c = { id: t.id, x: x + t.width / 2 }
          x += t.width + TILE_GAP
          return c
        })
      }
      const curCenters = centersOf(current.tiles)
      const targetCenters = centersOf(target.tiles)
      const x = curCenters.find((c) => c.id === id)?.x ?? 0
      return targetCenters.reduce((best, c) => (Math.abs(c.x - x) < Math.abs(best.x - x) ? c : best)).id
    }

    // 网格的键盘操作；焦点在输入框里或对话框开着时不处理
    const onKey = (e: KeyboardEvent): void => {
      const el = e.target as HTMLElement | null
      if (hasInteractiveModal() || el?.closest('.filter-bar, .filter-chips') || el?.matches('input, textarea, select') || el?.isContentEditable) {
        return
      }
      // Delete：删除选中的图（走确认）
      if (e.key === 'Delete') {
        e.preventDefault()
        gallery.askDelete()
        return
      }
      // “AI 建议”视图快审：A 采用选中图的全部建议、X 全部不要，处理完选中移到下一张
      const key = e.key.toLowerCase()
      if (viewStore.page === 'gallery' && viewStore.view === 'ai' && !e.ctrlKey && !e.metaKey && !e.altKey && (key === 'a' || key === 'x')) {
        e.preventDefault()
        void suggest.decide(gallery.targets(), key === 'a')
        return
      }
      const items = gallery.items
      if (items.length === 0) {
        return
      }
      const cur = gallery.primary ?? items[0].imageId
      let next: number | null = null
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const curItem = gallery.byIdMap.get(cur)
        const i = curItem ? items.indexOf(curItem) : -1
        next = items[Math.min(items.length - 1, Math.max(0, i + (e.key === 'ArrowLeft' ? -1 : 1)))].imageId
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        next = verticalNeighbor(cur, e.key === 'ArrowUp' ? -1 : 1)
      } else if (e.key === 'Home' || e.key === 'End') {
        // Home / End：跳到第一张、最后一张
        next = e.key === 'Home' ? items[0].imageId : items[items.length - 1].imageId
      } else if (e.key === 'Escape') {
        gallery.collapse()
        return
      } else if (e.key === 'Enter' || e.key === ' ') {
        // Enter / 空格：打开大图（看的是详情面板那张；空格再按一次关掉，像“快速预览”）；焦点在别的按钮上时让按钮自己处理
        if (el && (el.tagName === 'BUTTON' || el.tagName === 'A') && !el.classList.contains('tile')) {
          return
        }
        e.preventDefault()
        const compare = gallery.selected.length >= 2
        viewer.show(compare ? undefined : cur, compare ? null : findThumbnailRect(cur))
        return
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        const picked: number[] = []
        const limit = Math.min(items.length, MAX_SELECTION + 1)
        for (let i = 0; i < limit; i++) {
          picked.push(items[i].imageId)
        }
        gallery.setMany(picked, cur)
        return
      } else {
        return
      }
      e.preventDefault()
      if (next !== null) {
        gallery.selectOne(next)
        reveal(next, !e.repeat)
      }
    }

    let containerObserver: ResizeObserver | null = null
    let gridObserver: ResizeObserver | null = null
    onMounted(() => {
      const grid = gridRef.value
      const container = grid?.closest('.gallery--main')
      if (container) {
        galleryWidth.value = container.clientWidth
        containerObserver = new ResizeObserver(() => {
          galleryWidth.value = container.clientWidth
        })
        containerObserver.observe(container)
      }
      if (grid) {
        gridContentWidth.value = Math.max(0, grid.clientWidth - GRID_PAD_RIGHT)
        viewportHeight.value = grid.clientHeight
        scrollTop.value = grid.scrollTop
        grid.addEventListener('scroll', onScroll, { passive: true })
        gridObserver = new ResizeObserver(() => {
          const nextW = Math.max(0, grid.clientWidth - GRID_PAD_RIGHT)
          if (nextW !== gridContentWidth.value) {
            captureAnchor(grid)
            gridContentWidth.value = nextW
          }
          viewportHeight.value = grid.clientHeight
        })
        gridObserver.observe(grid)
      }
      window.addEventListener('keydown', onKey)
      window.addEventListener('mouseup', onWindowMouseUp)
      window.addEventListener('blur', cancelPress)
      void nextTick(measureOffsets)
    })
    onBeforeUnmount(() => {
      gridRef.value?.removeEventListener('scroll', onScroll)
      cancelAnimationFrame(scrollRaf)
      cancelPress()
      clearAllShutterMotions()
      containerObserver?.disconnect()
      gridObserver?.disconnect()
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mouseup', onWindowMouseUp)
      window.removeEventListener('blur', cancelPress)
    })

    watch(() => gallery.rowHeight, () => {
      if (gridRef.value) {
        captureAnchor(gridRef.value)
      }
    }, { flush: 'sync' })

    watch(groups, measureOffsets, { flush: 'post' })

    // 换视图或重新查询后回到顶部并重置分组折叠/改目录弹层
    watch(
      () => gallery.queryKey,
      () => {
        querySwitchAt = performance.now()
        pendingAnchor = null
        cancelPress()
        clearAllShutterMotions()
        collapsedKeys.value = new Set()
        closeRetarget()
        gridRef.value?.scrollTo({ top: 0 })
        syncWindow(0)
      }
    )

    // 大图里换了图：关掉后网格停在最后看的那张
    watch(
      () => viewer.open,
      (open) => {
        if (!open && gallery.primary !== null) {
          reveal(gallery.primary)
        }
      }
    )

    return {
      gallery,
      look,
      transfer,
      aiView,
      viewer,
      suggest,
      gridRef,
      groups,
      visibleRowsByGroup,
      monthOffsets,
      totalLayoutHeight,
      scrollbarPreviewHeight,
      retargetKey,
      retargetAnchor,
      retargetGroup,
      categoryPaths,
      isVisuallyCollapsed,
      isShutterZero,
      toggleCollapse,
      toggleRetarget,
      closeRetarget,
      onSelectGroupDir,
      item,
      masked,
      groupSelectionState,
      isGroupAllSelected,
      thumbUrl,
      onTileClick,
      onTileDblClick,
      onTileDown,
      onTileLeave,
      onGridMove,
      onDragStart,
      onDragEnd,
      chargingIds,
      dragReadyIds,
      chargeDurationMs: CHARGE_DURATION_MS,
      onWheel,
      isThumbLoaded,
      onThumbLoad,
      onThumbError
    }
  }
})
