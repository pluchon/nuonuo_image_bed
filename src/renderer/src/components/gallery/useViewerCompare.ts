import { computed, onBeforeUnmount, onMounted, ref, watch, type ComputedRef, type Ref } from 'vue'
import type { GalleryItemVO } from '@shared/api'
import { originalUrl, thumbUrl } from '@/api/gallery'
import type { useGalleryStore } from '@/stores/gallery'
import type { useSettingsStore } from '@/stores/settings'
import type { useViewStore } from '@/stores/view'
import { compareFitScales, comparePaneSize, type useViewerStore } from '@/stores/viewer'
import { canShowOriginal } from '@/utils/viewerMath'

export type ViewerSource = { kind: 'original' | 'thumb' | 'none'; src: string }

export function formatBytes(n: number): string {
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

export function resolveItemSource(it: GalleryItemVO | null, originalFailed: boolean, thumbFailed: boolean): ViewerSource {
  if (!it) return { kind: 'none', src: '' }
  if (!it.missing && !it.offline && canShowOriginal(it.format) && !originalFailed) {
    return { kind: 'original', src: originalUrl(it.fileId, it.hash) }
  }
  if (it.thumb === 'READY' && !thumbFailed) {
    return { kind: 'thumb', src: thumbUrl(it.hash) }
  }
  return { kind: 'none', src: '' }
}

export function resolvePlaceholder(it: GalleryItemVO | null, kind: ViewerSource['kind'], ready: boolean, thumbFailed: boolean): string {
  if (kind !== 'original' || ready || !it || it.thumb !== 'READY' || thumbFailed) return ''
  return thumbUrl(it.hash)
}

export function resolveThumbNote(it: GalleryItemVO | null, kind: ViewerSource['kind']): string {
  if (kind !== 'thumb' || !it) return ''
  if (it.missing || it.offline) return '源文件已丢失'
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

export interface UseViewerCompareOptions {
  viewer: ReturnType<typeof useViewerStore>
  gallery: ReturnType<typeof useGalleryStore>
  settings: ReturnType<typeof useSettingsStore>
  viewStore: ReturnType<typeof useViewStore>
  item: ComputedRef<GalleryItemVO | null>
  stageW: Ref<number>
  stageH: Ref<number>
  rot: Ref<number>
  buildPicStyle: (w: number, h: number, sideFit: number) => Record<string, string>
  zoomKeys: Record<string, () => void>
  copyCurrentImage: () => Promise<void>
  toggleR18: () => Promise<void>
}

export function useViewerCompare(opts: UseViewerCompareOptions) {
  const { viewer, gallery, settings, viewStore, item, stageW, stageH, rot, buildPicStyle, zoomKeys, copyCurrentImage, toggleR18 } = opts

  // 双图对比两侧独立的像素尺寸与加载状态
  const compareNatW = ref<[number, number]>([0, 0])
  const compareNatH = ref<[number, number]>([0, 0])
  const compareOriginalFailed = ref<[boolean, boolean]>([false, false])
  const compareThumbFailed = ref<[boolean, boolean]>([false, false])
  const comparePicReady = ref<[boolean, boolean]>([false, false])
  const pendingListDeleteId = ref<number | null>(null)

  const compareItems = computed(() => viewer.compareItems)
  const comparing = computed(() => viewer.comparing && compareItems.value !== null)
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

  const syncCompareSizes = (): void => {
    const pair = compareItems.value
    comparePicReady.value = [false, false]
    compareOriginalFailed.value = [false, false]
    compareThumbFailed.value = [false, false]
    compareNatW.value = [pair?.[0].width ?? 0, pair?.[1].width ?? 0]
    compareNatH.value = [pair?.[0].height ?? 0, pair?.[1].height ?? 0]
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

  // 捕获阶段处理大图快捷键；上层弹窗（如删除确认框）打开或输入聚焦时不抢键
  const onKey = (e: KeyboardEvent): void => {
    if (!viewer.open || hasUpperModal() || isInputFocus(e.target)) return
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
        if (!item.value.offline) void deleteTarget(item.value)
        return
      }
      if (!e.ctrlKey && !e.altKey && !e.metaKey && lower === 'r') {
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) void toggleR18()
        return
      }
    }
    const zoomKey = e.ctrlKey || e.altKey || e.metaKey ? undefined : zoomKeys[e.key]
    if (zoomKey) {
      e.preventDefault()
      e.stopPropagation()
      zoomKey()
      return
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      e.stopPropagation()
      if (!comparing.value) viewer.step(e.key === 'ArrowLeft' ? -1 : 1)
    } else if (e.key === 'Escape' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      viewer.close()
    }
  }

  // 对比中任一图片离开当前列表时，仅剩一张自动回落为单图，两张都不在则关闭
  watch([() => gallery.items, compareItems], () => {
    if (viewer.open && viewer.comparing) viewer.reconcileCompare()
  })

  onMounted(() => window.addEventListener('keydown', onKey, true))
  onBeforeUnmount(() => window.removeEventListener('keydown', onKey, true))

  return {
    comparing,
    compareFits,
    comparePanes,
    syncCompareSizes,
    onCompareLoad,
    onCompareError,
    deleteTarget,
    onConfirmListDelete,
    onCancelListDelete
  }
}
