import { computed, defineComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { setImagesR18 } from '@/api/edit'
import { copyImageToClipboard } from '@/api/files'
import { openFileWithDefault, originalUrl } from '@/api/gallery'
import ConfirmDialog from '@/components/dialogs/ConfirmDialog.vue'
import { useGalleryStore } from '@/stores/gallery'
import { useLibraryStore } from '@/stores/library'
import { useSettingsStore } from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import { useViewStore } from '@/stores/view'
import { useViewerStore } from '@/stores/viewer'
import { canShowOriginal, fitScale } from '@/utils/viewerMath'
import { computeViewerFlip, findThumbnailRect, prefersReducedMotion, type RectBox } from '@/utils/viewerMotion'
import { resolveItemSource, resolvePlaceholder, resolveThumbNote, useViewerCompare, type ViewerSource } from './useViewerCompare'
import { useViewerZoomPan } from './useViewerZoomPan'

// 标题最多显示几个字
const TITLE_MAX = 15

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

    const closeRef = ref<HTMLButtonElement | null>(null)

    // 单图状态：图片本身的像素大小（读到之前先用库里记的宽高）
    const natW = ref(0)
    const natH = ref(0)
    const originalFailed = ref(false)
    const thumbFailed = ref(false)
    const picReady = ref(false)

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
      if (typeof frame.animate !== 'function') return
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

    const item = computed(() => viewer.currentItem)
    let getFitValue = (): number => 1

    const zoomPan = useViewerZoomPan(() => getFitValue())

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
          if (succeeded) toast.show(nextVal ? '已标为 R-18' : '已取消 R-18')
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

    const compare = useViewerCompare({
      viewer,
      gallery,
      settings,
      viewStore,
      item,
      stageW: zoomPan.stageW,
      stageH: zoomPan.stageH,
      rot: zoomPan.rot,
      buildPicStyle: zoomPan.buildPicStyle,
      zoomKeys: zoomPan.ZOOM_KEYS,
      copyCurrentImage,
      toggleR18
    })

    const fit = computed(() =>
      compare.comparing.value
        ? compare.compareFits.value.shared
        : fitScale(natW.value, natH.value, zoomPan.stageW.value, zoomPan.stageH.value, zoomPan.rot.value)
    )
    getFitValue = () => fit.value

    const animateViewerDialog = (el: Element, origin: RectBox | null, entering: boolean): void => {
      if (prefersReducedMotion()) {
        cancelActiveAnim()
        return
      }
      const frame = el.querySelector<HTMLElement>('.viewer__frame')
      cancelActiveAnim()
      if (!frame) return
      const flip = computeViewerFlip(origin, measureFrameRect(frame))
      const from = entering ? `translate3d(${flip.dx}px, ${flip.dy}px, 0) scale(${flip.scale})` : 'translate3d(0, 0, 0) scale(1)'
      const to = entering ? 'translate3d(0, 0, 0) scale(1)' : `translate3d(${flip.dx}px, ${flip.dy}px, 0) scale(${flip.scale})`
      const fallbackFrom = entering ? 'translate3d(0, 8px, 0) scale(0.97)' : 'translate3d(0, 0, 0) scale(1)'
      const fallbackTo = entering ? 'translate3d(0, 0, 0) scale(1)' : 'translate3d(0, 8px, 0) scale(0.97)'
      const fill: FillMode | undefined = entering ? undefined : 'forwards'
      if (flip.valid) {
        runFrameAnim(frame, [{ transform: from }, { transform: to }], {
          duration: entering ? 280 : 180,
          easing: entering ? 'cubic-bezier(0.22, 1, 0.36, 1)' : 'cubic-bezier(0.4, 0, 0.2, 1)',
          fill
        })
        return
      }
      runFrameAnim(frame, [{ transform: fallbackFrom }, { transform: fallbackTo }], {
        duration: entering ? 240 : 160,
        easing: entering ? 'cubic-bezier(0.22, 1, 0.36, 1)' : 'cubic-bezier(0.4, 0, 0.2, 1)',
        fill
      })
    }

    // 仅单参数 (el)：让 Vue 依据外层遮罩的 CSS opacity transitionend 收尾
    const onDialogEnter = (el: Element): void => {
      const isSingle = !compare.comparing.value && !viewer.attachment
      const origin = isSingle ? (viewer.originRect ?? findThumbnailRect(viewer.currentId)) : null
      animateViewerDialog(el, origin, true)
    }

    const onDialogLeave = (el: Element): void => {
      const origin = viewer.lastClosedMode === 'single' && viewer.lastClosedId !== null ? findThumbnailRect(viewer.lastClosedId) : null
      animateViewerDialog(el, origin, false)
    }

    const multi = computed(() => !compare.comparing.value && viewer.items.length > 1)
    const title = computed(() =>
      compare.comparing.value ? '并排对比' : Array.from(viewer.attachment?.name ?? item.value?.name ?? '').slice(0, TITLE_MAX).join('')
    )
    const position = computed(() => {
      if (compare.comparing.value) return ''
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
    const picStyle = computed(() => zoomPan.buildPicStyle(natW.value, natH.value, fit.value))

    // 预读前后两张的原图，换图时基本不用等（只留最近的两张引用）
    let preloads: HTMLImageElement[] = []
    const preloadNeighbors = (): void => {
      const list = viewer.items
      const i = list.findIndex((x) => x.imageId === viewer.currentId)
      if (i < 0 || list.length < 2) return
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
      if (source.value.kind === 'original') preloadNeighbors()
      if (source.value.kind === 'original' || !item.value?.width || !item.value?.height) {
        natW.value = img.naturalWidth
        natH.value = img.naturalHeight
      }
    }
    const onError = (): void => {
      picReady.value = false
      if (source.value.kind === 'original') originalFailed.value = true
      else if (source.value.kind === 'thumb') thumbFailed.value = true
    }

    // 点遮罩关闭；在舞台里按下、拖到遮罩上松手不算
    let downOnMask = false
    const onMaskDown = (e: MouseEvent): void => {
      downOnMask = e.target === e.currentTarget
    }
    const onMaskClick = (e: MouseEvent): void => {
      if (downOnMask && e.target === e.currentTarget) viewer.close()
      downOnMask = false
    }

    const onOpenDefault = async (fileId?: number): Promise<void> => {
      const id = fileId ?? item.value?.fileId
      if (id === undefined) return
      try {
        await openFileWithDefault(id)
      } catch (err) {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
      }
    }

    const resetSingleState = (): void => {
      zoomPan.resetView()
      picReady.value = false
      originalFailed.value = false
      thumbFailed.value = false
      natW.value = item.value?.width ?? 0
      natH.value = item.value?.height ?? 0
    }

    watch(
      () => viewer.seq,
      async () => {
        resetSingleState()
        compare.syncCompareSizes()
        await nextTick()
        zoomPan.measure()
        closeRef.value?.focus()
      }
    )

    // 单图下当前图因删除或取消 R-18 自动切到下一张时，重置视图与加载状态
    watch(
      () => item.value?.imageId,
      (id, prevId) => {
        if (id !== prevId && id !== undefined) resetSingleState()
      }
    )

    // 看着的图离开了列表（被删、被移走）就关掉
    watch(item, (it) => {
      if (viewer.open && !viewer.attachment && !viewer.comparing && !it) viewer.close()
    })

    onBeforeUnmount(() => {
      cancelActiveAnim()
      preloads = []
    })

    return {
      ...zoomPan,
      ...compare,
      viewer,
      gallery,
      viewStore,
      item,
      multi,
      title,
      position,
      source,
      placeholder,
      picReady,
      note,
      picStyle,
      closeRef,
      onLoad,
      onError,
      onMaskDown,
      onMaskClick,
      onOpenDefault,
      onDialogEnter,
      onDialogLeave
    }
  }
})
