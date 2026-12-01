import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { GalleryItemVO } from '@shared/api'
import { setImagesR18 } from '@/api/edit'
import { copyImageToClipboard } from '@/api/files'
import { openFileWithDefault, originalUrl, thumbUrl } from '@/api/gallery'
import ConfirmDialog from '@/components/dialogs/ConfirmDialog.vue'
import { useGalleryStore } from '@/stores/gallery'
import { useLibraryStore } from '@/stores/library'
import { useSettingsStore } from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import { useViewStore } from '@/stores/view'
import { compareFitScales, comparePaneSize, useViewerStore } from '@/stores/viewer'
import { actualZoom, canShowOriginal, clampZoom, fitScale, WHEEL_STEP, ZOOM_STEP } from '@/utils/viewerMath'
import { computeViewerFlip, findThumbnailRect, prefersReducedMotion, type RectBox } from '@/utils/viewerMotion'

// 标题最多显示几个字
const TITLE_MAX = 15

type ViewerSource = { kind: 'original' | 'thumb' | 'none'; src: string }

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB']
  let v = n / 1024
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u += 1
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[u]}`
}

function resolveItemSource(it: GalleryItemVO | null, originalFailed: boolean, thumbFailed: boolean): ViewerSource {
  if (!it) {
    return { kind: 'none', src: '' }
  }
  if (canShowOriginal(it.format) && !originalFailed) {
    return { kind: 'original', src: originalUrl(it.fileId, it.hash) }
  }
  if (it.thumb === 'READY' && !thumbFailed) {
    return { kind: 'thumb', src: thumbUrl(it.hash) }
  }
  return { kind: 'none', src: '' }
}

function resolvePlaceholder(it: GalleryItemVO | null, kind: ViewerSource['kind'], ready: boolean, thumbFailed: boolean): string {
  if (kind !== 'original' || ready || !it || it.thumb !== 'READY' || thumbFailed) {
    return ''
  }
  return thumbUrl(it.hash)
}

function resolveThumbNote(it: GalleryItemVO | null, kind: ViewerSource['kind']): string {
  if (kind !== 'thumb' || !it) {
    return ''
  }
  return canShowOriginal(it.format) ? '原图读不到，先显示缩略图' : `${it.format} 只能看缩略图`
}

function hasUpperModal(): boolean {
  return [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')]
    .some((dialog) => !dialog.closest('.viewer') && getComputedStyle(dialog).pointerEvents !== 'none')
}

function isInputFocus(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  return Boolean(el?.closest('input, textarea, select') || el?.isContentEditable)
}

// 大图查看（照原型 viewer）：斜纹外框的白卡片，标题 + 关闭；舞台里整张图适应窗口显示，两侧上一张 / 下一张；
// 下面左边缩放（缩小、百分比、放大、适应窗口、原始大小），右边旋转、水平翻转、还原。
// 放大后按住左键拖动平移，Ctrl + 滚轮缩放，缩回 100% 及以下自动回中；← / → 换图，Esc 关闭；支持双图并排同步缩放对比
export default defineComponent({
  name: 'ImageViewer',
  components: { ConfirmDialog },
  setup() {
    const viewer = useViewerStore()
    const gallery = useGalleryStore()
    const library = useLibraryStore()
    const settings = useSettingsStore()
    const viewStore = useViewStore()
    const toast = useToastStore()

    const stageRef = ref<HTMLElement | null>(null)
    const closeRef = ref<HTMLButtonElement | null>(null)
    const stageW = ref(0)
    const stageH = ref(0)

    // 单图状态：图片本身的像素大小（读到之前先用库里记的宽高）
    const natW = ref(0)
    const natH = ref(0)
    const originalFailed = ref(false)
    const thumbFailed = ref(false)
    const picReady = ref(false)

    // 双图对比两侧独立的像素尺寸与加载状态
    const compareNatW = ref<[number, number]>([0, 0])
    const compareNatH = ref<[number, number]>([0, 0])
    const compareOriginalFailed = ref<[boolean, boolean]>([false, false])
    const compareThumbFailed = ref<[boolean, boolean]>([false, false])
    const comparePicReady = ref<[boolean, boolean]>([false, false])

    // 共享缩放与平移状态
    const zoom = ref(100)
    const rot = ref(0)
    const flipped = ref(false)
    const panX = ref(0)
    const panY = ref(0)
    const dragging = ref(false)
    let drag: { x: number; y: number; px: number; py: number } | null = null

    // 助手结果列表删除时跟踪待移除的 imageId
    const pendingListDeleteId = ref<number | null>(null)
    let r18Busy = false
    let activeAnim: Animation | null = null

    const cancelActiveAnim = (): void => {
      if (activeAnim) {
        activeAnim.cancel()
        activeAnim = null
      }
    }

    const runFrameAnim = (
      frame: HTMLElement,
      keyframes: Keyframe[],
      options: KeyframeAnimationOptions
    ): void => {
      cancelActiveAnim()
      if (typeof frame.animate !== 'function') {
        return
      }
      frame.style.willChange = 'transform'
      const anim = frame.animate(keyframes, options)
      activeAnim = anim
      const cleanup = (): void => {
        if (activeAnim === anim) {
          activeAnim = null
          frame.style.willChange = ''
        }
      }
      anim.onfinish = cleanup
      anim.oncancel = cleanup
    }

    const measureFrameRect = (frame: HTMLElement): RectBox => {
      const r = frame.getBoundingClientRect()
      return { left: r.left, top: r.top, width: r.width, height: r.height }
    }

    // 仅单参数 (el)：让 Vue 依据外层遮罩的 CSS opacity transitionend 收尾
    const onDialogEnter = (el: Element): void => {
      if (prefersReducedMotion()) {
        cancelActiveAnim()
        return
      }
      const frame = el.querySelector<HTMLElement>('.viewer__frame')
      cancelActiveAnim()
      if (!frame) return
      const isSingle = !comparing.value && !viewer.attachment
      const origin = isSingle ? (viewer.originRect ?? findThumbnailRect(viewer.currentId)) : null
      const flip = isSingle ? computeViewerFlip(origin, measureFrameRect(frame)) : { dx: 0, dy: 0, scale: 1, valid: false }
      if (flip.valid) {
        runFrameAnim(
          frame,
          [
            { transform: `translate3d(${flip.dx}px, ${flip.dy}px, 0) scale(${flip.scale})` },
            { transform: 'translate3d(0, 0, 0) scale(1)' }
          ],
          { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
        )
        return
      }
      runFrameAnim(
        frame,
        [
          { transform: 'translate3d(0, 8px, 0) scale(0.97)' },
          { transform: 'translate3d(0, 0, 0) scale(1)' }
        ],
        { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      )
    }

    const onDialogLeave = (el: Element): void => {
      if (prefersReducedMotion()) {
        cancelActiveAnim()
        return
      }
      const frame = el.querySelector<HTMLElement>('.viewer__frame')
      cancelActiveAnim()
      if (!frame) return
      const origin =
        viewer.lastClosedMode === 'single' && viewer.lastClosedId !== null
          ? findThumbnailRect(viewer.lastClosedId)
          : null
      const flip = computeViewerFlip(origin, measureFrameRect(frame))
      if (flip.valid) {
        runFrameAnim(
          frame,
          [
            { transform: 'translate3d(0, 0, 0) scale(1)' },
            { transform: `translate3d(${flip.dx}px, ${flip.dy}px, 0) scale(${flip.scale})` }
          ],
          { duration: 180, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' }
        )
        return
      }
      runFrameAnim(
        frame,
        [
          { transform: 'translate3d(0, 0, 0) scale(1)' },
          { transform: 'translate3d(0, 8px, 0) scale(0.97)' }
        ],
        { duration: 160, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' }
      )
    }

    const item = computed(() => viewer.currentItem)
    const compareItems = computed(() => viewer.compareItems)
    const comparing = computed(() => viewer.comparing && compareItems.value !== null)
    const multi = computed(() => !comparing.value && viewer.items.length > 1)
    const title = computed(() =>
      comparing.value ? '并排对比' : Array.from(viewer.attachment?.name ?? item.value?.name ?? '').slice(0, TITLE_MAX).join('')
    )
    // 标题旁的“第几张 / 共几张”
    const position = computed(() => {
      if (comparing.value) return ''
      const i = viewer.items.findIndex((x) => x.imageId === viewer.currentId)
      return i < 0 || viewer.items.length < 2 ? '' : `${i + 1} / ${viewer.items.length}`
    })

    // 单图显示源：原图 / 缩略图 / 都没有
    const source = computed<ViewerSource>(() => {
      if (viewer.attachment) {
        if (!originalFailed.value) return { kind: 'original', src: viewer.attachment.dataUrl }
        if (!thumbFailed.value && viewer.attachment.preview) return { kind: 'thumb', src: viewer.attachment.preview }
        return { kind: 'none', src: '' }
      }
      return resolveItemSource(item.value, originalFailed.value, thumbFailed.value)
    })

    const placeholder = computed(() =>
      viewer.attachment ? '' : resolvePlaceholder(item.value, source.value.kind, picReady.value, thumbFailed.value)
    )

    const note = computed(() => {
      if (source.value.kind === 'thumb' && viewer.attachment) return '原图无法显示，正在查看预览图'
      return resolveThumbNote(item.value, source.value.kind)
    })

    const paneBox = computed(() => comparePaneSize(stageW.value, stageH.value))
    const compareFits = computed(() =>
      compareFitScales(
        { width: compareNatW.value[0], height: compareNatH.value[0] },
        { width: compareNatW.value[1], height: compareNatH.value[1] },
        paneBox.value.width,
        paneBox.value.height,
        rot.value
      )
    )

    const fit = computed(() =>
      comparing.value ? compareFits.value.shared : fitScale(natW.value, natH.value, stageW.value, stageH.value, rot.value)
    )

    const buildPicStyle = (w: number, h: number, sideFit: number) => {
      const s = zoom.value / 100
      return {
        width: `${w * sideFit}px`,
        height: `${h * sideFit}px`,
        transform: `translate(${panX.value}px, ${panY.value}px) scale(${s * (flipped.value ? -1 : 1)}, ${s}) rotate(${rot.value}deg)`,
        transition: dragging.value ? 'opacity 0.2s' : 'transform 0.2s, opacity 0.2s'
      }
    }

    const picStyle = computed(() => buildPicStyle(natW.value, natH.value, fit.value))

    const comparePanes = computed(() => {
      if (!compareItems.value) return null
      return compareItems.value.map((sideItem, idx) => {
        const src = resolveItemSource(sideItem, compareOriginalFailed.value[idx], compareThumbFailed.value[idx])
        const ready = comparePicReady.value[idx]
        const sideFit = idx === 0 ? compareFits.value.left : compareFits.value.right
        const w = compareNatW.value[idx]
        const h = compareNatH.value[idx]
        const dw = sideItem.width || w
        const dh = sideItem.height || h
        return {
          item: sideItem,
          source: src,
          placeholder: resolvePlaceholder(sideItem, src.kind, ready, compareThumbFailed.value[idx]),
          picReady: ready,
          note: resolveThumbNote(sideItem, src.kind),
          picStyle: buildPicStyle(w, h, sideFit),
          dims: dw && dh ? `${dw}×${dh}` : '',
          size: formatBytes(sideItem.byteSize)
        }
      })
    })

    // 适应窗口时是放大镜（双击放大），放大后是抓手（拖动）
    const cursor = computed(() => (zoom.value > 100 ? (dragging.value ? 'grabbing' : 'grab') : 'zoom-in'))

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
      const after = clampZoom(z, fit.value)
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
    const actual = (): void => setZoom(actualZoom(fit.value))
    const rotL = (): void => {
      rot.value -= 90
    }
    const rotR = (): void => {
      rot.value += 90
    }
    const flip = (): void => {
      flipped.value = !flipped.value
    }

    // 预读前后两张的原图，换图时基本不用等（只留最近的两张引用）
    let preloads: HTMLImageElement[] = []
    const preloadNeighbors = (): void => {
      const list = viewer.items
      const i = list.findIndex((x) => x.imageId === viewer.currentId)
      if (i < 0 || list.length < 2) {
        return
      }
      preloads = [list[(i + 1) % list.length], list[(i - 1 + list.length) % list.length]]
        .filter((x) => canShowOriginal(x.format))
        .map((x) => {
          const img = new Image()
          img.decoding = 'async'
          img.src = originalUrl(x.fileId, x.hash)
          return img
        })
    }

    const onLoad = (e: Event): void => {
      const img = e.target as HTMLImageElement
      picReady.value = true
      if (source.value.kind === 'original') {
        preloadNeighbors()
      }
      if (source.value.kind === 'original' || !item.value?.width || !item.value?.height) {
        natW.value = img.naturalWidth
        natH.value = img.naturalHeight
      }
    }
    const onError = (): void => {
      picReady.value = false
      if (source.value.kind === 'original') {
        originalFailed.value = true
      } else if (source.value.kind === 'thumb') {
        thumbFailed.value = true
      }
    }

    const onCompareLoad = (idx: 0 | 1, e: Event): void => {
      const img = e.target as HTMLImageElement
      const nextReady: [boolean, boolean] = [...comparePicReady.value]
      nextReady[idx] = true
      comparePicReady.value = nextReady
      const sideItem = compareItems.value?.[idx] ?? null
      const src = resolveItemSource(sideItem, compareOriginalFailed.value[idx], compareThumbFailed.value[idx])
      if (src.kind === 'original' || !sideItem?.width || !sideItem?.height) {
        const nextW: [number, number] = [...compareNatW.value]
        const nextH: [number, number] = [...compareNatH.value]
        nextW[idx] = img.naturalWidth
        nextH[idx] = img.naturalHeight
        compareNatW.value = nextW
        compareNatH.value = nextH
      }
    }

    const onCompareError = (idx: 0 | 1): void => {
      const nextReady: [boolean, boolean] = [...comparePicReady.value]
      nextReady[idx] = false
      comparePicReady.value = nextReady
      const sideItem = compareItems.value?.[idx] ?? null
      const src = resolveItemSource(sideItem, compareOriginalFailed.value[idx], compareThumbFailed.value[idx])
      if (src.kind === 'original') {
        const nextFailed: [boolean, boolean] = [...compareOriginalFailed.value]
        nextFailed[idx] = true
        compareOriginalFailed.value = nextFailed
      } else if (src.kind === 'thumb') {
        const nextFailed: [boolean, boolean] = [...compareThumbFailed.value]
        nextFailed[idx] = true
        compareThumbFailed.value = nextFailed
      }
    }

    // Ctrl + 滚轮缩放
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey) {
        return
      }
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
      const real = actualZoom(fit.value)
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
      if (zoom.value <= 100 || e.button !== 0) {
        return
      }
      e.preventDefault()
      drag = { x: e.clientX, y: e.clientY, px: panX.value, py: panY.value }
      dragging.value = true
      window.addEventListener('mousemove', onMouseMove)
      window.addEventListener('mouseup', onMouseUp)
    }

    // 点遮罩关闭；在舞台里按下、拖到遮罩上松手不算
    let downOnMask = false
    const onMaskDown = (e: MouseEvent): void => {
      downOnMask = e.target === e.currentTarget
    }
    const onMaskClick = (e: MouseEvent): void => {
      if (downOnMask && e.target === e.currentTarget) {
        viewer.close()
      }
      downOnMask = false
    }

    const onOpenDefault = async (fileId?: number): Promise<void> => {
      const id = fileId ?? item.value?.fileId
      if (id === undefined) {
        return
      }
      try {
        await openFileWithDefault(id)
      } catch (err) {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    const copyCurrentImage = async (): Promise<void> => {
      const it = item.value
      if (!it) return
      try {
        await copyImageToClipboard(it.fileId)
        toast.show('已复制图片')
      } catch (err) {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    const deleteTarget = async (target: GalleryItemVO): Promise<void> => {
      if (target.offline) return
      const inGallery = gallery.items.some((i) => i.imageId === target.imageId)
      if (!viewer.list || (inGallery && viewStore.page === 'gallery')) {
        gallery.selectOne(target.imageId)
        gallery.askDelete()
        return
      }
      if (settings.values.confirmDelete) {
        pendingListDeleteId.value = target.imageId
        gallery.deleteAsk = [target.imageId]
        return
      }
      const hasQuery = Boolean(gallery.query())
      await gallery.runDelete([target.imageId])
      if (hasQuery && viewer.list) {
        viewer.removeFromList(target.imageId)
      }
    }

    const onConfirmListDelete = async (): Promise<void> => {
      const id = pendingListDeleteId.value
      const hasQuery = Boolean(gallery.query())
      await gallery.confirmDelete()
      if (id !== null && hasQuery && viewer.list) {
        viewer.removeFromList(id)
      }
      pendingListDeleteId.value = null
    }

    const onCancelListDelete = (): void => {
      pendingListDeleteId.value = null
      gallery.cancelDelete()
    }

    const toggleR18 = async (): Promise<void> => {
      const it = item.value
      if (!it || r18Busy) return
      r18Busy = true
      const nextVal = !it.isR18
      try {
        if (!viewer.list) {
          gallery.selectOne(it.imageId)
          await gallery.setR18(nextVal)
          const now = gallery.items.find((x) => x.imageId === it.imageId)
          const succeeded = now ? now.isR18 === nextVal : !nextVal
          if (succeeded) {
            toast.show(nextVal ? '已标为 R-18' : '已取消 R-18')
          }
        } else {
          await setImagesR18([it.imageId], nextVal)
          viewer.patchListItem(it.imageId, (x) => ({ ...x, isR18: nextVal }))
          gallery.patchItemsLocally([it.imageId], (x) => ({ ...x, isR18: nextVal }))
          await Promise.all([gallery.loadDetail(), library.load()])
          toast.show(nextVal ? '已标为 R-18' : '已取消 R-18')
        }
      } catch (err) {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
      } finally {
        r18Busy = false
      }
    }

    // 看图软件通行的缩放键：+ / − 缩放，0 适应窗口，1 原始大小
    const ZOOM_KEYS: Record<string, () => void> = { '+': zoomIn, '=': zoomIn, '-': zoomOut, '0': fitWindow, '1': actual }

    // 捕获阶段处理大图快捷键；上层弹窗（如删除确认框）打开或输入聚焦时不抢键
    const onKey = (e: KeyboardEvent): void => {
      if (!viewer.open || hasUpperModal() || isInputFocus(e.target)) {
        return
      }
      const lower = e.key.toLowerCase()
      if (!viewer.attachment && !comparing.value && item.value) {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && lower === 'c') {
          e.preventDefault()
          e.stopPropagation()
          void copyCurrentImage()
          return
        }
        if (e.key === 'Delete' && !e.ctrlKey && !e.altKey && !e.metaKey) {
          e.preventDefault()
          e.stopPropagation()
          if (!item.value.offline) {
            void deleteTarget(item.value)
          }
          return
        }
        if (!e.ctrlKey && !e.altKey && !e.metaKey && lower === 'r') {
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat) {
            void toggleR18()
          }
          return
        }
      }
      const zoomKey = e.ctrlKey || e.altKey || e.metaKey ? undefined : ZOOM_KEYS[e.key]
      if (zoomKey) {
        e.preventDefault()
        e.stopPropagation()
        zoomKey()
        return
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault()
        e.stopPropagation()
        if (!comparing.value) {
          viewer.step(e.key === 'ArrowLeft' ? -1 : 1)
        }
      } else if (e.key === 'Escape' || e.key === ' ') {
        e.preventDefault()
        e.stopPropagation()
        viewer.close()
      }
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

    const syncCompareSizes = (): void => {
      const pair = compareItems.value
      comparePicReady.value = [false, false]
      compareOriginalFailed.value = [false, false]
      compareThumbFailed.value = [false, false]
      compareNatW.value = [pair?.[0].width ?? 0, pair?.[1].width ?? 0]
      compareNatH.value = [pair?.[0].height ?? 0, pair?.[1].height ?? 0]
    }

    // 换了一张（或重新打开/切换对比）：先用库里的宽高，图读到后再换成实际像素
    watch(
      () => viewer.seq,
      async () => {
        resetView()
        picReady.value = false
        originalFailed.value = false
        thumbFailed.value = false
        natW.value = item.value?.width ?? 0
        natH.value = item.value?.height ?? 0
        syncCompareSizes()
        await nextTick()
        measure()
        closeRef.value?.focus()
      }
    )

    // 单图下当前图因删除或取消 R-18 自动切到下一张时，重置视图与加载状态
    watch(
      () => item.value?.imageId,
      (id, prevId) => {
        if (id !== prevId && id !== undefined) {
          resetView()
          picReady.value = false
          originalFailed.value = false
          thumbFailed.value = false
          natW.value = item.value?.width ?? 0
          natH.value = item.value?.height ?? 0
        }
      }
    )

    // 对比中任一图片离开当前列表时，仅剩一张自动回落为单图，两张都不在则关闭
    watch([() => gallery.items, compareItems], () => {
      if (viewer.open && viewer.comparing) {
        viewer.reconcileCompare()
      }
    })

    // 看着的图离开了列表（被删、被移走）就关掉
    watch(item, (it) => {
      if (viewer.open && !viewer.attachment && !viewer.comparing && !it) {
        viewer.close()
      }
    })

    onMounted(() => window.addEventListener('keydown', onKey, true))
    onBeforeUnmount(() => {
      cancelActiveAnim()
      window.removeEventListener('keydown', onKey, true)
      onMouseUp()
      observer?.disconnect()
      preloads = []
    })

    return {
      viewer,
      gallery,
      viewStore,
      item,
      comparing,
      comparePanes,
      multi,
      title,
      position,
      source,
      placeholder,
      picReady,
      note,
      zoom,
      flipped,
      picStyle,
      cursor,
      stageRef,
      closeRef,
      zoomIn,
      zoomOut,
      fitWindow,
      actual,
      rotL,
      rotR,
      flip,
      resetView,
      onLoad,
      onError,
      onCompareLoad,
      onCompareError,
      onWheel,
      onDblClick,
      onMouseDown,
      onMaskDown,
      onMaskClick,
      onOpenDefault,
      deleteTarget,
      onConfirmListDelete,
      onCancelListDelete,
      onDialogEnter,
      onDialogLeave
    }
  }
})
