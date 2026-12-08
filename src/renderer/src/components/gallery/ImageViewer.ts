import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AiSuggestionVO, GalleryItemVO } from '@shared/api'
import { setImagesR18 } from '@/api/edit'
import { copyImageToClipboard } from '@/api/files'
import { openFileWithDefault, originalUrl, showFileInFolder } from '@/api/gallery'
import { fetchSuggestions } from '@/api/look'
import ConfirmDialog from '@/components/dialogs/ConfirmDialog.vue'
import { useDuplicatesStore } from '@/stores/duplicates'
import { useGalleryStore } from '@/stores/gallery'
import { useLibraryStore } from '@/stores/library'
import { useSettingsStore } from '@/stores/settings'
import { useSuggestStore } from '@/stores/suggest'
import { useTagsStore } from '@/stores/tags'
import { useToastStore } from '@/stores/toast'
import { useTransferStore } from '@/stores/transfer'
import { useViewStore } from '@/stores/view'
import { resolveViewerBarActions, useViewerStore, type ViewerActionId } from '@/stores/viewer'
import { ICON } from '@/theme/icons'
import { canShowOriginal, fitScale } from '@/utils/viewerMath'
import { computeViewerFlip, findThumbnailRect, prefersReducedMotion, type RectBox } from '@/utils/viewerMotion'
import ViewerHeaderTags from './ViewerHeaderTags.vue'
import { resolveItemSource, resolvePlaceholder, resolveThumbNote, useViewerCompare, type ViewerSource } from './useViewerCompare'
import { useViewerZoomPan } from './useViewerZoomPan'

type PendingViewerDelete =
  | { kind: 'gallery'; imageId: number }
  | { kind: 'list'; imageId: number }
  | { kind: 'duplicate'; fileId: number }

type HeaderTagItem = { key: string; label: string; bg: string; ink: string; dot?: string }

function hasBlockingModal(): boolean {
  return [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')]
    .some((dialog) => !dialog.closest('.viewer') && getComputedStyle(dialog).pointerEvents !== 'none')
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  return Boolean(el?.closest('input, textarea, select') || el?.isContentEditable)
}

// 大图查看（照原型 viewer）：斜纹外框的白卡片，标题 + 计数 + 书签标签 + 关闭；舞台里整张图适应窗口显示，两侧上一张 / 下一张；
// 底栏左侧按来源动态给出高频快捷操作（复制、删除固定右侧），右侧固定放缩与旋转/翻转/还原。
// 放大后按住左键拖动平移，Ctrl + 滚轮缩放，缩回 100% 及以下自动回中；← / → 换图或翻页，Esc 关闭；支持 N 图并排同步缩放对比
export default defineComponent({
  name: 'ImageViewer',
  components: { ConfirmDialog, ViewerHeaderTags },
  setup() {
    const viewer = useViewerStore()
    const gallery = useGalleryStore()
    const library = useLibraryStore()
    const settings = useSettingsStore()
    const suggest = useSuggestStore()
    const tagsStore = useTagsStore()
    const transfer = useTransferStore()
    const duplicates = useDuplicatesStore()
    const viewStore = useViewStore()
    const toast = useToastStore()

    const closeRef = ref<HTMLButtonElement | null>(null)

    // 单图状态：图片本身的像素大小（读到之前先用库里记的宽高）
    const natW = ref(0)
    const natH = ref(0)
    const originalFailed = ref(false)
    const thumbFailed = ref(false)
    const picReady = ref(false)

    // 顶部 AI 建议标签状态（带请求序号防并发乱序）
    const aiSuggestions = ref<AiSuggestionVO[]>([])
    let aiTagsSeq = 0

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
    let getCompareFits = (): number[] => []
    let getComparing = (): boolean => false

    const zoomPan = useViewerZoomPan(() => getFitValue(), {
      comparing: () => getComparing(),
      fits: () => getCompareFits()
    })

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

    const pendingDelete = ref<PendingViewerDelete | null>(null)
    const localDeleteBusy = ref(false)
    const localActionBusy = ref(false)

    const canDeleteDuplicateFile = (fileId: number): boolean =>
      duplicates.groups.some((g) => g.items.some((i) => i.fileId === fileId) && g.items.length >= 2)

    const executeDuplicateDelete = async (fileId: number): Promise<void> => {
      await duplicates.cleanFileIds([fileId])
      const stillInGroups = duplicates.groups.some((g) => g.items.some((i) => i.fileId === fileId))
      if (!stillInGroups) {
        viewer.reconcileDeletedFile(fileId)
      }
    }

    const executeListDelete = async (imageId: number): Promise<void> => {
      const hasQuery = Boolean(gallery.query())
      await gallery.runDelete([imageId])
      if (hasQuery && viewer.list) {
        viewer.removeFromList(imageId)
      }
    }

    const deleteTarget = async (target: GalleryItemVO): Promise<void> => {
      if (target.offline) return
      const isDuplicate = viewer.listSource === 'duplicate' || viewer.externalCompareSource === 'duplicate'
      if (isDuplicate) {
        if (!canDeleteDuplicateFile(target.fileId)) return
        if (settings.values.confirmDelete) {
          pendingDelete.value = { kind: 'duplicate', fileId: target.fileId }
          return
        }
        await executeDuplicateDelete(target.fileId)
        return
      }
      const inGallery = gallery.items.some((i) => i.imageId === target.imageId)
      if (!viewer.list || (inGallery && viewStore.page === 'gallery')) {
        if (settings.values.confirmDelete) {
          pendingDelete.value = { kind: 'gallery', imageId: target.imageId }
          return
        }
        gallery.selectOne(target.imageId)
        await gallery.runDelete([target.imageId])
        return
      }
      if (settings.values.confirmDelete) {
        pendingDelete.value = { kind: 'list', imageId: target.imageId }
        return
      }
      await executeListDelete(target.imageId)
    }

    // 在 useViewerCompare 之前注册捕获监听，确保删除/外部视图快捷键先于通用大图监听收敛
    const onViewerCaptureKey = (e: KeyboardEvent): void => {
      if (!viewer.open || hasBlockingModal() || isEditableTarget(e.target)) return
      if (viewer.attachment || viewer.comparing || !item.value) return
      if (e.key === 'Delete' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault()
        e.stopImmediatePropagation()
        if (viewer.listSource === 'assistant') return
        if (!item.value.offline) void deleteTarget(item.value)
        return
      }
      if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'r' && viewer.listSource === 'duplicate') {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
    }
    onMounted(() => window.addEventListener('keydown', onViewerCaptureKey, true))
    onBeforeUnmount(() => window.removeEventListener('keydown', onViewerCaptureKey, true))

    const compare = useViewerCompare({
      viewer,
      gallery,
      duplicates,
      settings,
      viewStore,
      item,
      stageW: zoomPan.stageW,
      stageH: zoomPan.stageH,
      rot: zoomPan.rot,
      buildPanePicStyle: zoomPan.buildPanePicStyle,
      paneCursor: zoomPan.paneCursor,
      syncPaneTransforms: zoomPan.syncPaneTransforms,
      zoomKeys: zoomPan.ZOOM_KEYS,
      copyCurrentImage,
      toggleR18
    })

    const isAiSingleView = computed(
      () =>
        viewer.open &&
        !compare.comparing.value &&
        !viewer.attachment &&
        !viewer.list &&
        viewStore.page === 'gallery' &&
        viewStore.view === 'ai' &&
        item.value !== null
    )

    const loadAiHeaderTags = async (): Promise<void> => {
      const seq = ++aiTagsSeq
      if (!isAiSingleView.value || !item.value) {
        aiSuggestions.value = []
        return
      }
      const targetId = item.value.imageId
      try {
        const list = await fetchSuggestions(targetId)
        if (seq !== aiTagsSeq || !isAiSingleView.value || item.value?.imageId !== targetId) {
          return
        }
        aiSuggestions.value = list
      } catch {
        if (seq === aiTagsSeq) {
          aiSuggestions.value = []
        }
      }
    }

    watch(
      [isAiSingleView, () => item.value?.imageId, () => suggest.busy],
      ([active, id, busy], [prevActive, prevId, prevBusy]) => {
        if (!active || id === undefined) {
          aiTagsSeq++
          aiSuggestions.value = []
          return
        }
        if (id !== prevId || active !== prevActive) {
          aiSuggestions.value = []
          void loadAiHeaderTags()
          return
        }
        if (prevBusy && !busy) {
          void loadAiHeaderTags()
        }
      },
      { immediate: true }
    )

    const aiTagCategoryId = (kind: 'tag' | 'who' | 'work'): number | undefined => {
      if (kind === 'who') {
        return tagsStore.categories.find((c) => c.name === '角色')?.id ?? tagsStore.defaultCategoryId
      }
      if (kind === 'work') {
        return tagsStore.categories.find((c) => c.name === '作品')?.id ?? tagsStore.defaultCategoryId
      }
      return tagsStore.defaultCategoryId
    }

    const headerTags = computed<HeaderTagItem[]>(() => {
      const it = item.value
      if (!viewer.open || compare.comparing.value || viewer.attachment || viewer.list || !it) {
        return []
      }
      if (viewStore.page === 'gallery' && viewStore.view === 'ai') {
        return aiSuggestions.value
          .filter((s): s is AiSuggestionVO & { kind: 'tag' | 'who' | 'work' } =>
            s.kind === 'tag' || s.kind === 'who' || s.kind === 'work'
          )
          .map((s) => {
            const catId = aiTagCategoryId(s.kind)
            const color = tagsStore.colorOf(catId ?? -1)
            return {
              key: s.key,
              label: s.value,
              bg: color.bg,
              ink: color.ink,
              dot: color.dot
            }
          })
      }
      if (gallery.detail?.imageId === it.imageId && gallery.detail.tags.length > 0) {
        return gallery.detail.tags.map((t) => {
          const color = tagsStore.colorOf(t.categoryId)
          return {
            key: String(t.id),
            label: t.name,
            bg: color.bg,
            ink: color.ink,
            dot: color.dot
          }
        })
      }
      return []
    })

    const confirmDeleteTitle = computed(() =>
      pendingDelete.value?.kind === 'duplicate' ? '删除这份副本？' : '删除这张图？'
    )
    const deleteConfirmBusy = computed(
      () => gallery.deleteBusy || duplicates.busy || localDeleteBusy.value
    )

    const onConfirmDelete = async (): Promise<void> => {
      const pending = pendingDelete.value
      if (!pending) {
        await compare.onConfirmListDelete()
        return
      }
      if (deleteConfirmBusy.value) return
      localDeleteBusy.value = true
      try {
        if (pending.kind === 'duplicate') {
          await executeDuplicateDelete(pending.fileId)
        } else if (pending.kind === 'list') {
          await executeListDelete(pending.imageId)
        } else {
          gallery.selectOne(pending.imageId)
          await gallery.runDelete([pending.imageId])
        }
      } finally {
        localDeleteBusy.value = false
        pendingDelete.value = null
      }
    }

    const onCancelDelete = (): void => {
      pendingDelete.value = null
      compare.onCancelListDelete()
    }

    const actionBusy = computed(
      () => suggest.busy || duplicates.busy || gallery.deleteBusy || localActionBusy.value
    )

    const leftActions = computed(() =>
      resolveViewerBarActions({
        comparing: compare.comparing.value,
        hasAttachment: Boolean(viewer.attachment),
        listSource: viewer.listSource,
        page: viewStore.page,
        view: viewStore.view,
        dirKind: viewStore.dir?.kind ?? null,
        item: item.value,
        duplicateDeletable: item.value ? canDeleteDuplicateFile(item.value.fileId) : false
      })
    )

    const runLeftAction = async (id: ViewerActionId): Promise<void> => {
      const it = item.value
      if (!it || actionBusy.value) return
      if (id === 'aiAcceptAll' || id === 'aiRejectAll') {
        await suggest.decide([it.imageId], id === 'aiAcceptAll')
        return
      }
      if (id === 'archive') {
        if (gallery.multi || gallery.primary !== it.imageId) {
          gallery.selectOne(it.imageId)
        }
        void transfer.open('archive')
        return
      }
      if (id === 'copy') {
        await copyCurrentImage()
        return
      }
      if (id === 'r18' || id === 'unr18') {
        await toggleR18()
        return
      }
      if (id === 'locate') {
        localActionBusy.value = true
        try {
          await showFileInFolder(it.fileId)
        } catch (err) {
          toast.show(err instanceof Error ? err.message : String(err), 'error')
        } finally {
          localActionBusy.value = false
        }
        return
      }
      if (id === 'delete') {
        await deleteTarget(it)
      }
    }

    const fit = computed(() =>
      compare.comparing.value
        ? compare.compareFits.value.shared
        : fitScale(natW.value, natH.value, zoomPan.stageW.value, zoomPan.stageH.value, zoomPan.rot.value)
    )
    getFitValue = () => fit.value
    getCompareFits = () => compare.compareFits.value.fits
    getComparing = () => compare.comparing.value

    const compareStageStyle = computed(() =>
      compare.comparing.value
        ? {
            '--compare-cols': String(compare.compareLayout.value.cols),
            '--compare-rows': String(compare.compareLayout.value.rows)
          }
        : undefined
    )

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
      const origin = isSingle
        ? (viewer.originRect ?? (viewer.listSource !== 'duplicate' ? findThumbnailRect(viewer.currentId) : null))
        : null
      animateViewerDialog(el, origin, true)
    }

    const onDialogLeave = (el: Element): void => {
      const origin =
        viewer.lastClosedMode === 'single' && !viewer.lastClosedExternal && viewer.lastClosedId !== null
          ? findThumbnailRect(viewer.lastClosedId)
          : null
      animateViewerDialog(el, origin, false)
    }

    const multi = computed(() => !compare.comparing.value && viewer.items.length > 1)
    const title = computed(() =>
      compare.comparing.value
        ? (viewer.allCompareItems.length > 2 ? '多图对比' : '并排对比')
        : (viewer.attachment?.name ?? item.value?.name ?? '')
    )
    const position = computed(() => {
      if (compare.comparing.value) return ''
      const i =
        viewer.currentFileId !== null
          ? viewer.items.findIndex((x) => x.fileId === viewer.currentFileId)
          : viewer.items.findIndex((x) => x.imageId === viewer.currentId)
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

    // 预读前后两张的原图，复用已解码缓存避免切回时闪烁
    const preloadNeighbors = (): void => {
      const list = viewer.items
      const i =
        viewer.currentFileId !== null
          ? list.findIndex((x) => x.fileId === viewer.currentFileId)
          : list.findIndex((x) => x.imageId === viewer.currentId)
      if (i < 0 || list.length < 2) return
      for (const x of [list[(i + 1) % list.length], list[(i - 1 + list.length) % list.length]]) {
        if (canShowOriginal(x.format)) {
          compare.preloadImageUrl(originalUrl(x.fileId, x.hash))
        }
      }
    }

    const onLoad = (e: Event): void => {
      const img = e.target as HTMLImageElement
      picReady.value = true
      if (source.value.src) {
        compare.recordLoadedImage(source.value.src, img)
      }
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
      originalFailed.value = false
      thumbFailed.value = false
      const cached = compare.getCachedImage(resolveItemSource(item.value, false, false).src)
      if (cached) {
        picReady.value = true
        natW.value = cached.w
        natH.value = cached.h
        return
      }
      picReady.value = false
      natW.value = item.value?.width ?? 0
      natH.value = item.value?.height ?? 0
    }

    watch(
      () => viewer.seq,
      async () => {
        zoomPan.resetView()
        if (!compare.comparing.value) {
          resetSingleState()
        }
        await nextTick()
        zoomPan.measure()
      }
    )

    // 单图下当前图因删除或取消 R-18 自动切到下一张时，重置视图与加载状态
    watch(
      () => [item.value?.imageId, item.value?.fileId] as const,
      ([id, fileId], [prevId, prevFileId]) => {
        if ((id !== prevId || fileId !== prevFileId) && id !== undefined) resetSingleState()
      }
    )

    watch(
      () => viewer.open,
      async (isOpen, wasOpen) => {
        if (!isOpen) {
          pendingDelete.value = null
          return
        }
        if (!wasOpen) {
          await nextTick()
          closeRef.value?.focus()
        }
      }
    )

    // 看着的图离开了列表（被删、被移走）就关掉
    watch(item, (it) => {
      if (viewer.open && !viewer.attachment && !viewer.comparing && !it) viewer.close()
    })

    onBeforeUnmount(() => {
      cancelActiveAnim()
    })

    return {
      ...zoomPan,
      ...compare,
      deleteTarget,
      viewer,
      gallery,
      viewStore,
      item,
      multi,
      title,
      position,
      headerTags,
      compareStageStyle,
      source,
      placeholder,
      picReady,
      note,
      picStyle,
      closeRef,
      leftActions,
      actionBusy,
      pendingDelete,
      confirmDeleteTitle,
      deleteConfirmBusy,
      lockIcon: ICON.lock,
      folderIcon: ICON.folder,
      heartFolderIcon: ICON.heartFolder,
      runLeftAction,
      onConfirmDelete,
      onCancelDelete,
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
