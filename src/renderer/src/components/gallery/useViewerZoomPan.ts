import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { actualZoom, clampZoom, stepZoom } from '@/utils/viewerMath'

export interface PaneTransform {
  zoom: number
  panX: number
  panY: number
}

export interface CompareZoomOptions {
  comparing: () => boolean
  fits: () => number[]
}

export function useViewerZoomPan(getFit: () => number, compareOpts?: CompareZoomOptions) {
  const stageRef = ref<HTMLElement | null>(null)
  const stageW = ref(0)
  const stageH = ref(0)

  const zoom = ref(100)
  const rot = ref(0)
  const flipped = ref(false)
  const panX = ref(0)
  const panY = ref(0)
  const dragging = ref(false)

  // 多图对比模式：每个窗格独立的缩放与平移，默认随鼠标所在窗格及焦点缩放；鼠标不在图片区时联动缩放
  const paneTransforms = ref<PaneTransform[]>([])
  const hoveredPane = ref<number | null>(null)
  const activePane = ref(0)
  const draggingPane = ref<number | null>(null)
  let singleHoverAnchor: { x: number; y: number } | null = null
  let paneHoverAnchor: { x: number; y: number } | null = null
  let drag: { pane: number | null; x: number; y: number; px: number; py: number } | null = null

  const getPaneState = (idx: number): PaneTransform => paneTransforms.value[idx] ?? { zoom: 100, panX: 0, panY: 0 }

  // 适应窗口时是放大镜（双击放大），放大后是抓手（拖动）
  const cursor = computed(() => (zoom.value > 100 ? (dragging.value ? 'grabbing' : 'grab') : 'zoom-in'))
  const paneCursor = (idx: number): string => {
    const cur = getPaneState(idx)
    return cur.zoom > 100 ? (draggingPane.value === idx ? 'grabbing' : 'grab') : 'zoom-in'
  }
  const displayZoom = computed(() => {
    if (!compareOpts?.comparing()) return zoom.value
    const idx = hoveredPane.value ?? activePane.value
    return getPaneState(idx).zoom
  })

  const buildPicStyle = (w: number, h: number, sideFit: number) => {
    const s = zoom.value / 100
    return {
      width: `${w * sideFit}px`,
      height: `${h * sideFit}px`,
      transform: `translate(${panX.value}px, ${panY.value}px) scale(${s * (flipped.value ? -1 : 1)}, ${s}) rotate(${rot.value}deg)`,
      transition: dragging.value ? 'opacity 0.2s' : 'transform 0.14s ease-out, opacity 0.2s'
    }
  }

  const buildPanePicStyle = (idx: number, w: number, h: number, sideFit: number) => {
    const cur = getPaneState(idx)
    const s = cur.zoom / 100
    return {
      width: `${w * sideFit}px`,
      height: `${h * sideFit}px`,
      transform: `translate(${cur.panX}px, ${cur.panY}px) scale(${s}, ${s})`,
      transition: draggingPane.value === idx ? 'opacity 0.2s' : 'transform 0.14s ease-out, opacity 0.2s'
    }
  }

  const syncPaneTransforms = (count: number): void => {
    paneTransforms.value = Array.from({ length: count }, () => ({ zoom: 100, panX: 0, panY: 0 }))
    hoveredPane.value = null
    activePane.value = 0
    draggingPane.value = null
    paneHoverAnchor = null
  }

  // 换图或重新打开：缩放、旋转、平移都还原
  const resetView = (): void => {
    zoom.value = 100
    rot.value = 0
    flipped.value = false
    panX.value = 0
    panY.value = 0
    if (paneTransforms.value.length > 0) {
      paneTransforms.value = paneTransforms.value.map(() => ({ zoom: 100, panX: 0, panY: 0 }))
    }
  }

  // 缩放：anchor 是相对舞台/栏位中心的一点（鼠标位置），缩放后图上这一点还在鼠标下面；不给就以中心为准
  const setZoom = (z: number, anchor: { x: number; y: number } = { x: 0, y: 0 }): void => {
    const before = zoom.value
    const after = clampZoom(z, getFit())
    zoom.value = after
    if (after <= 100) {
      panX.value = 0
      panY.value = 0
      return
    }
    const k = after / before
    panX.value = anchor.x - (anchor.x - panX.value) * k
    panY.value = anchor.y - (anchor.y - panY.value) * k
  }

  const setPaneZoom = (idx: number, nextZ: number, sideFit: number, anchor: { x: number; y: number } = { x: 0, y: 0 }): void => {
    const cur = getPaneState(idx)
    const before = cur.zoom
    const after = clampZoom(nextZ, sideFit)
    const next = [...paneTransforms.value]
    while (next.length <= idx) {
      next.push({ zoom: 100, panX: 0, panY: 0 })
    }
    if (after <= 100) {
      next[idx] = { zoom: after, panX: 0, panY: 0 }
    } else {
      const k = after / before
      next[idx] = {
        zoom: after,
        panX: anchor.x - (anchor.x - cur.panX) * k,
        panY: anchor.y - (anchor.y - cur.panY) * k
      }
    }
    paneTransforms.value = next
  }

  const applyCompareZoom = (
    targetZoomOf: (idx: number, cur: PaneTransform, sideFit: number) => number
  ): void => {
    const fits = compareOpts?.fits() ?? []
    const targetIdx = hoveredPane.value
    if (targetIdx !== null && targetIdx >= 0 && targetIdx < paneTransforms.value.length) {
      const sideFit = fits[targetIdx] ?? getFit()
      const anchor = paneHoverAnchor ?? { x: 0, y: 0 }
      setPaneZoom(targetIdx, targetZoomOf(targetIdx, getPaneState(targetIdx), sideFit), sideFit, anchor)
      return
    }
    for (let i = 0; i < paneTransforms.value.length; i++) {
      const sideFit = fits[i] ?? getFit()
      setPaneZoom(i, targetZoomOf(i, getPaneState(i), sideFit), sideFit, { x: 0, y: 0 })
    }
  }

  const zoomIn = (): void => {
    if (compareOpts?.comparing()) {
      applyCompareZoom((_i, cur, sideFit) => stepZoom(cur.zoom, 1, sideFit, 'button'))
      return
    }
    setZoom(stepZoom(zoom.value, 1, getFit(), 'button'), singleHoverAnchor ?? { x: 0, y: 0 })
  }
  const zoomOut = (): void => {
    if (compareOpts?.comparing()) {
      applyCompareZoom((_i, cur, sideFit) => stepZoom(cur.zoom, -1, sideFit, 'button'))
      return
    }
    setZoom(stepZoom(zoom.value, -1, getFit(), 'button'), singleHoverAnchor ?? { x: 0, y: 0 })
  }
  const fitWindow = (): void => {
    if (compareOpts?.comparing()) {
      applyCompareZoom(() => 100)
      return
    }
    setZoom(100)
  }
  const actual = (): void => {
    if (compareOpts?.comparing()) {
      applyCompareZoom((_i, _cur, sideFit) => actualZoom(sideFit))
      return
    }
    setZoom(actualZoom(getFit()), singleHoverAnchor ?? { x: 0, y: 0 })
  }
  const rotL = (): void => {
    rot.value -= 90
  }
  const rotR = (): void => {
    rot.value += 90
  }
  const flip = (): void => {
    flipped.value = !flipped.value
  }

  // 看图软件通行的缩放键：+ / − 缩放，0 适应窗口，1 原始大小
  const ZOOM_KEYS: Record<string, () => void> = {
    '+': zoomIn,
    '=': zoomIn,
    '-': zoomOut,
    '0': fitWindow,
    '1': actual
  }

  const centerOffset = (el: HTMLElement, clientX: number, clientY: number): { x: number; y: number } => {
    const box = el.getBoundingClientRect()
    return { x: clientX - (box.left + box.width / 2), y: clientY - (box.top + box.height / 2) }
  }

  const onSingleMove = (e: PointerEvent): void => {
    singleHoverAnchor = centerOffset(e.currentTarget as HTMLElement, e.clientX, e.clientY)
  }
  const onSingleLeave = (): void => {
    singleHoverAnchor = null
  }
  const onPaneMove = (idx: number, e: PointerEvent): void => {
    hoveredPane.value = idx
    activePane.value = idx
    paneHoverAnchor = centerOffset(e.currentTarget as HTMLElement, e.clientX, e.clientY)
  }
  const onPaneLeave = (idx: number): void => {
    if (hoveredPane.value === idx) {
      hoveredPane.value = null
      paneHoverAnchor = null
    }
  }

  const wheelTicks = (e: WheelEvent): number => {
    const unit = e.deltaMode === 1 ? 3 : 100
    return Math.max(1, Math.min(3, Math.round(Math.abs(e.deltaY) / unit)))
  }

  // Ctrl + 滚轮缩放
  const onWheel = (e: WheelEvent): void => {
    if (!e.ctrlKey) return
    e.preventDefault()
    if (e.deltaY === 0) return
    const anchor = centerOffset(e.currentTarget as HTMLElement, e.clientX, e.clientY)
    singleHoverAnchor = anchor
    const dir: -1 | 1 = e.deltaY < 0 ? 1 : -1
    setZoom(stepZoom(zoom.value, dir, getFit(), 'wheel', wheelTicks(e)), anchor)
  }

  const onPaneWheel = (idx: number, e: WheelEvent): void => {
    if (!e.ctrlKey) return
    e.preventDefault()
    if (e.deltaY === 0) return
    const anchor = centerOffset(e.currentTarget as HTMLElement, e.clientX, e.clientY)
    hoveredPane.value = idx
    activePane.value = idx
    paneHoverAnchor = anchor
    const sideFit = compareOpts?.fits()[idx] ?? getFit()
    const cur = getPaneState(idx)
    const dir: -1 | 1 = e.deltaY < 0 ? 1 : -1
    setPaneZoom(idx, stepZoom(cur.zoom, dir, sideFit, 'wheel', wheelTicks(e)), sideFit, anchor)
  }

  // 双击：适应窗口和原始大小之间切换（图本身比窗口小时放大到 2 倍），以双击的位置为中心
  const onDblClick = (e: MouseEvent): void => {
    const anchor = centerOffset(e.currentTarget as HTMLElement, e.clientX, e.clientY)
    singleHoverAnchor = anchor
    if (zoom.value > 100) {
      setZoom(100)
      return
    }
    const real = actualZoom(getFit())
    setZoom(real > 100 ? real : 200, anchor)
  }

  const onPaneDblClick = (idx: number, e: MouseEvent): void => {
    const anchor = centerOffset(e.currentTarget as HTMLElement, e.clientX, e.clientY)
    hoveredPane.value = idx
    activePane.value = idx
    paneHoverAnchor = anchor
    const sideFit = compareOpts?.fits()[idx] ?? getFit()
    const cur = getPaneState(idx)
    if (cur.zoom > 100) {
      setPaneZoom(idx, 100, sideFit, anchor)
      return
    }
    const real = actualZoom(sideFit)
    setPaneZoom(idx, real > 100 ? real : 200, sideFit, anchor)
  }

  // 放大后按住左键拖动；松手在哪都算
  const onMouseMove = (e: MouseEvent): void => {
    if (!drag) return
    const nextX = drag.px + e.clientX - drag.x
    const nextY = drag.py + e.clientY - drag.y
    if (drag.pane === null) {
      panX.value = nextX
      panY.value = nextY
      return
    }
    const next = [...paneTransforms.value]
    if (next[drag.pane]) {
      next[drag.pane] = { ...next[drag.pane], panX: nextX, panY: nextY }
      paneTransforms.value = next
    }
  }
  const onMouseUp = (): void => {
    drag = null
    dragging.value = false
    draggingPane.value = null
    window.removeEventListener('mousemove', onMouseMove)
    window.removeEventListener('mouseup', onMouseUp)
  }
  const onMouseDown = (e: MouseEvent): void => {
    if (zoom.value <= 100 || e.button !== 0) return
    e.preventDefault()
    drag = { pane: null, x: e.clientX, y: e.clientY, px: panX.value, py: panY.value }
    dragging.value = true
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
  }
  const onPaneMouseDown = (idx: number, e: MouseEvent): void => {
    const cur = getPaneState(idx)
    if (cur.zoom <= 100 || e.button !== 0) return
    e.preventDefault()
    activePane.value = idx
    draggingPane.value = idx
    drag = { pane: idx, x: e.clientX, y: e.clientY, px: cur.panX, py: cur.panY }
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
  }

  const measure = (): void => {
    stageW.value = stageRef.value?.clientWidth ?? 0
    stageH.value = stageRef.value?.clientHeight ?? 0
  }
  let observer: ResizeObserver | null = null
  watch(stageRef, (el) => {
    observer?.disconnect()
    observer = null
    if (el) {
      measure()
      observer = new ResizeObserver(measure)
      observer.observe(el)
    }
  })

  onBeforeUnmount(() => {
    onMouseUp()
    observer?.disconnect()
  })

  return {
    stageRef,
    stageW,
    stageH,
    zoom,
    displayZoom,
    rot,
    flipped,
    cursor,
    paneCursor,
    ZOOM_KEYS,
    measure,
    buildPicStyle,
    buildPanePicStyle,
    syncPaneTransforms,
    resetView,
    zoomIn,
    zoomOut,
    fitWindow,
    actual,
    rotL,
    rotR,
    flip,
    onSingleMove,
    onSingleLeave,
    onPaneMove,
    onPaneLeave,
    onWheel,
    onPaneWheel,
    onDblClick,
    onPaneDblClick,
    onMouseDown,
    onPaneMouseDown
  }
}
