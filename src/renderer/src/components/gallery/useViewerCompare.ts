import { computed, onBeforeUnmount, onMounted, ref, watch, type ComputedRef, type Ref } from 'vue'
import type { GalleryItemVO } from '@shared/api'
import { originalUrl, thumbUrl } from '@/api/gallery'
import type { useDuplicatesStore } from '@/stores/duplicates'
import type { useGalleryStore } from '@/stores/gallery'
import type { useSettingsStore } from '@/stores/settings'
import type { useViewStore } from '@/stores/view'
import { duplicateItemToGalleryItem, type useViewerStore } from '@/stores/viewer'
import { COMPARE_PAGE_SIZE, compareFitScales, compareLayoutOf, comparePaneSize, sortByImageQuality } from '@/utils/imageQuality'
import { canShowOriginal } from '@/utils/viewerMath'

export type ViewerSource = { kind: 'original' | 'thumb' | 'none'; src: string }

const MAX_DECODED_CACHE = 48
const PRELOAD_COMPARE_LIMIT = 8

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
  duplicates: ReturnType<typeof useDuplicatesStore>
  settings: ReturnType<typeof useSettingsStore>
  viewStore: ReturnType<typeof useViewStore>
  item: ComputedRef<GalleryItemVO | null>
  stageW: Ref<number>
  stageH: Ref<number>
  rot: Ref<number>
  buildPanePicStyle: (idx: number, w: number, h: number, sideFit: number) => Record<string, string>
  paneCursor: (idx: number) => string
  syncPaneTransforms: (count: number) => void
  zoomKeys: Record<string, () => void>
  copyCurrentImage: () => Promise<void>
  toggleR18: () => Promise<void>
}

export interface CachedDecodedImage {
  w: number
  h: number
  img: HTMLImageElement
}

function resolvePreloadUrl(it: GalleryItemVO): string {
  if (!it.missing && !it.offline && canShowOriginal(it.format)) {
    return originalUrl(it.fileId, it.hash)
  }
  if (it.thumb === 'READY') {
    return thumbUrl(it.hash)
  }
  return ''
}

export function useViewerCompare(opts: UseViewerCompareOptions) {
  const { viewer, gallery, duplicates, settings, viewStore, item, stageW, stageH, rot, buildPanePicStyle, paneCursor, syncPaneTransforms, zoomKeys, copyCurrentImage, toggleR18 } = opts

  // 有界 LRU 已解码图缓存（切换已浏览过的组/页直接复用内存图像，避免闪烁与重复解码）
  const decodedCache = new Map<string, CachedDecodedImage>()
  const inFlightPreloads = new Set<string>()

  const getCachedImage = (src: string): CachedDecodedImage | undefined => {
    if (!src) return undefined
    const hit = decodedCache.get(src)
    if (!hit) return undefined
    decodedCache.delete(src)
    decodedCache.set(src, hit)
    return hit
  }

  const recordLoadedImage = (src: string, img: HTMLImageElement): void => {
    if (!src) return
    const w = img.naturalWidth
    const h = img.naturalHeight
    if (w <= 0 || h <= 0) return
    if (decodedCache.has(src)) {
      decodedCache.delete(src)
    } else if (decodedCache.size >= MAX_DECODED_CACHE) {
      const oldest = decodedCache.keys().next().value
      if (oldest !== undefined) decodedCache.delete(oldest)
    }
    decodedCache.set(src, { w, h, img })
  }

  const preloadImageUrl = (src: string): void => {
    if (!src || decodedCache.has(src) || inFlightPreloads.has(src)) return
    inFlightPreloads.add(src)
    const img = new Image()
    img.decoding = 'async'
    const finish = (ok: boolean): void => {
      inFlightPreloads.delete(src)
      if (ok) recordLoadedImage(src, img)
    }
    img.onload = () => {
      if (typeof img.decode === 'function') {
        void img.decode().catch(() => undefined).finally(() => finish(true))
      } else {
        finish(true)
      }
    }
    img.onerror = () => finish(false)
    img.src = src
  }

  const clearDecodedCache = (): void => {
    decodedCache.clear()
    inFlightPreloads.clear()
  }

  // 多格对比各窗格独立的像素尺寸与加载状态
  const compareNatW = ref<number[]>([])
  const compareNatH = ref<number[]>([])
  const compareOriginalFailed = ref<boolean[]>([])
  const compareThumbFailed = ref<boolean[]>([])
  const comparePicReady = ref<boolean[]>([])
  const pendingListDeleteId = ref<number | null>(null)

  const comparePagination = computed(() => viewer.comparePagination)
  const compareItems = computed(() => viewer.compareItems)
  const comparing = computed(() => viewer.comparing && compareItems.value !== null && compareItems.value.length > 0)
  const compareLayout = computed(() => compareLayoutOf(compareItems.value?.length ?? 0))
  const paneBox = computed(() => comparePaneSize(stageW.value, stageH.value, Math.max(1, compareItems.value?.length ?? 2), 1))
  const compareFits = computed(() => {
    const list = compareItems.value ?? []
    const sizes = list.map((sideItem, idx) => ({
      width: compareNatW.value[idx] ?? sideItem.width ?? 0,
      height: compareNatH.value[idx] ?? sideItem.height ?? 0
    }))
    return compareFitScales(sizes, paneBox.value.width, paneBox.value.height, rot.value)
  })

  const comparePanes = computed(() => {
    const list = compareItems.value
    if (!list) return null
    const startIndex = comparePagination.value?.startIndex ?? 0
    return list.map((sideItem, idx) => {
      const origFailed = Boolean(compareOriginalFailed.value[idx])
      const thumbFailed = Boolean(compareThumbFailed.value[idx])
      const src = resolveItemSource(sideItem, origFailed, thumbFailed)
      const ready = Boolean(comparePicReady.value[idx])
      const sideFit = compareFits.value.fits[idx] ?? 1
      const w = compareNatW.value[idx] ?? sideItem.width ?? 0
      const h = compareNatH.value[idx] ?? sideItem.height ?? 0
      const dw = sideItem.width || w
      const dh = sideItem.height || h
      return {
        item: sideItem,
        source: src,
        placeholder: resolvePlaceholder(sideItem, src.kind, ready, thumbFailed),
        picReady: ready,
        note: resolveThumbNote(sideItem, src.kind),
        picStyle: buildPanePicStyle(idx, w, h, sideFit),
        cursor: paneCursor(idx),
        dims: dw && dh ? `${dw}×${dh}` : '',
        size: formatBytes(sideItem.byteSize),
        isBest: startIndex + idx === 0
      }
    })
  })

  const syncCompareSizes = (): void => {
    const list = compareItems.value ?? []
    const ready: boolean[] = []
    const origFailed: boolean[] = []
    const thumbFailed: boolean[] = []
    const natW: number[] = []
    const natH: number[] = []
    for (const it of list) {
      const src = resolveItemSource(it, false, false).src
      const cached = src ? getCachedImage(src) : undefined
      ready.push(Boolean(cached))
      origFailed.push(false)
      thumbFailed.push(false)
      natW.push(cached ? cached.w : (it.width ?? 0))
      natH.push(cached ? cached.h : (it.height ?? 0))
    }
    comparePicReady.value = ready
    compareOriginalFailed.value = origFailed
    compareThumbFailed.value = thumbFailed
    compareNatW.value = natW
    compareNatH.value = natH
    syncPaneTransforms(list.length)
  }

  const preloadCompareNeighbors = (): void => {
    if (!viewer.open || !viewer.comparing) return
    const candidates: GalleryItemVO[] = []
    const pagination = comparePagination.value
    if (pagination && pagination.totalPages > 1) {
      const all = viewer.allCompareItems
      if (pagination.page < pagination.totalPages) {
        const start = pagination.page * COMPARE_PAGE_SIZE
        candidates.push(...all.slice(start, start + COMPARE_PAGE_SIZE))
      }
      if (pagination.page > 1) {
        const start = (pagination.page - 2) * COMPARE_PAGE_SIZE
        candidates.push(...all.slice(start, start + COMPARE_PAGE_SIZE))
      }
    }
    if (viewer.externalCompareSource === 'duplicate' && viewer.duplicateGroupId !== null) {
      const groupIdx = duplicates.groups.findIndex((g) => g.id === viewer.duplicateGroupId)
      if (groupIdx >= 0) {
        for (const neighborIdx of [groupIdx + 1, groupIdx - 1]) {
          const neighbor = duplicates.groups[neighborIdx]
          if (!neighbor) continue
          const sorted = sortByImageQuality(neighbor.items.map(duplicateItemToGalleryItem))
          candidates.push(...sorted.slice(0, COMPARE_PAGE_SIZE))
        }
      }
    }
    const seen = new Set<string>()
    let queued = 0
    for (const candidate of candidates) {
      if (queued >= PRELOAD_COMPARE_LIMIT) break
      const url = resolvePreloadUrl(candidate)
      if (!url || seen.has(url) || decodedCache.has(url) || inFlightPreloads.has(url)) continue
      seen.add(url)
      preloadImageUrl(url)
      queued += 1
    }
  }

  const onCompareLoad = (idx: number, e: Event): void => {
    const img = e.target as HTMLImageElement
    const nextReady = [...comparePicReady.value]
    nextReady[idx] = true
    comparePicReady.value = nextReady
    const sideItem = compareItems.value?.[idx] ?? null
    const src = resolveItemSource(
      sideItem,
      Boolean(compareOriginalFailed.value[idx]),
      Boolean(compareThumbFailed.value[idx])
    )
    if (src.src) {
      recordLoadedImage(src.src, img)
    }
    if (src.kind === 'original' || !sideItem?.width || !sideItem?.height) {
      const nextW = [...compareNatW.value]
      const nextH = [...compareNatH.value]
      nextW[idx] = img.naturalWidth
      nextH[idx] = img.naturalHeight
      compareNatW.value = nextW
      compareNatH.value = nextH
    }
    preloadCompareNeighbors()
  }

  const onCompareError = (idx: number): void => {
    const nextReady = [...comparePicReady.value]
    nextReady[idx] = false
    comparePicReady.value = nextReady
    const sideItem = compareItems.value?.[idx] ?? null
    const src = resolveItemSource(
      sideItem,
      Boolean(compareOriginalFailed.value[idx]),
      Boolean(compareThumbFailed.value[idx])
    )
    if (src.kind === 'original') {
      const nextFailed = [...compareOriginalFailed.value]
      nextFailed[idx] = true
      compareOriginalFailed.value = nextFailed
    } else if (src.kind === 'thumb') {
      const nextFailed = [...compareThumbFailed.value]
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
    const ctrlZoom =
      (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === '+' || e.key === '=' || e.key === '-' || e.key === '0')
    const bareZoom = !e.ctrlKey && !e.altKey && !e.metaKey
    const zoomKey = ctrlZoom || bareZoom ? zoomKeys[e.key] : undefined
    if (zoomKey) {
      e.preventDefault()
      e.stopPropagation()
      zoomKey()
      return
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      e.stopPropagation()
      const delta: -1 | 1 = e.key === 'ArrowLeft' ? -1 : 1
      if (!comparing.value) {
        viewer.step(delta)
      } else if (viewer.compareTotalPages > 1) {
        viewer.stepComparePage(delta)
      }
    } else if (e.key === 'Escape' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      viewer.close()
    }
  }

  // 对比中任一图片离开当前列表时，>= 2 保持对比并重排，仅剩一张回落单图，都不在则关闭
  watch([() => gallery.items, compareItems], () => {
    if (viewer.open && viewer.comparing) viewer.reconcileCompare()
  })

  const compareKey = computed(() =>
    (compareItems.value ?? []).map((it) => `${it.imageId}:${it.fileId}`).join(',')
  )

  watch(
    [() => viewer.open, () => viewer.seq, compareKey],
    ([isOpen]) => {
      if (!isOpen) {
        clearDecodedCache()
        return
      }
      if (viewer.comparing) {
        syncCompareSizes()
        preloadCompareNeighbors()
      }
    }
  )

  onMounted(() => window.addEventListener('keydown', onKey, true))
  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKey, true)
    clearDecodedCache()
  })

  return {
    comparing,
    comparePagination,
    compareLayout,
    compareFits,
    comparePanes,
    syncCompareSizes,
    getCachedImage,
    recordLoadedImage,
    preloadImageUrl,
    onCompareLoad,
    onCompareError,
    deleteTarget,
    onConfirmListDelete,
    onCancelListDelete
  }
}
