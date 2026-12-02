import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { actualZoom, clampZoom, WHEEL_STEP, ZOOM_STEP } from '@/utils/viewerMath'

export function useViewerZoomPan(getFit: () => number) {
  const stageRef = ref<HTMLElement | null>(null)
  const stageW = ref(0)
  const stageH = ref(0)

  const zoom = ref(100)
  const rot = ref(0)
  const flipped = ref(false)
  const panX = ref(0)
  const panY = ref(0)
  const dragging = ref(false)
  let drag: { x: number; y: number; px: number; py: number } | null = null

  // 适应窗口时是放大镜（双击放大），放大后是抓手（拖动）
  const cursor = computed(() => (zoom.value > 100 ? (dragging.value ? 'grabbing' : 'grab') : 'zoom-in'))

  const buildPicStyle = (w: number, h: number, sideFit: number) => {
    const s = zoom.value / 100
    return {
      width: `${w * sideFit}px`,
      height: `${h * sideFit}px`,
      transform: `translate(${panX.value}px, ${panY.value}px) scale(${s * (flipped.value ? -1 : 1)}, ${s}) rotate(${rot.value}deg)`,
      transition: dragging.value ? 'opacity 0.2s' : 'transform 0.2s, opacity 0.2s'
    }
  }

  // 换图或重新打开：缩放、旋转、平移都还原
  const resetView = (): void => {
    zoom.value = 100
    rot.value = 0
    flipped.value = false
    panX.value = 0
    panY.value = 0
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

  const zoomIn = (): void => setZoom(zoom.value + ZOOM_STEP)
  const zoomOut = (): void => setZoom(zoom.value - ZOOM_STEP)
  const fitWindow = (): void => setZoom(100)
  const actual = (): void => setZoom(actualZoom(getFit()))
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

  // Ctrl + 滚轮缩放
  const onWheel = (e: WheelEvent): void => {
    if (!e.ctrlKey) return
    e.preventDefault()
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const anchor = { x: e.clientX - (box.left + box.width / 2), y: e.clientY - (box.top + box.height / 2) }
    setZoom(zoom.value + (e.deltaY < 0 ? WHEEL_STEP : -WHEEL_STEP), anchor)
  }

  // 双击：适应窗口和原始大小之间切换（图本身比窗口小时放大到 2 倍），以双击的位置为中心
  const onDblClick = (e: MouseEvent): void => {
    if (zoom.value > 100) {
      setZoom(100)
      return
    }
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const anchor = { x: e.clientX - (box.left + box.width / 2), y: e.clientY - (box.top + box.height / 2) }
    const real = actualZoom(getFit())
    setZoom(real > 100 ? real : 200, anchor)
  }

  // 放大后按住左键拖动；松手在哪都算
  const onMouseMove = (e: MouseEvent): void => {
    if (drag) {
      panX.value = drag.px + e.clientX - drag.x
      panY.value = drag.py + e.clientY - drag.y
    }
  }
  const onMouseUp = (): void => {
    drag = null
    dragging.value = false
    window.removeEventListener('mousemove', onMouseMove)
    window.removeEventListener('mouseup', onMouseUp)
  }
  const onMouseDown = (e: MouseEvent): void => {
    if (zoom.value <= 100 || e.button !== 0) return
    e.preventDefault()
    drag = { x: e.clientX, y: e.clientY, px: panX.value, py: panY.value }
    dragging.value = true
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
    rot,
    flipped,
    cursor,
    ZOOM_KEYS,
    measure,
    buildPicStyle,
    resetView,
    zoomIn,
    zoomOut,
    fitWindow,
    actual,
    rotL,
    rotR,
    flip,
    onWheel,
    onDblClick,
    onMouseDown
  }
}
