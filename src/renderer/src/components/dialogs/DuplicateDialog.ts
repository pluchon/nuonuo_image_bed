import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import type { DuplicateGroupVO, DuplicateItemVO } from '@shared/api'
import { thumbUrl } from '@/api/gallery'
import GridScrollbar from '@/components/gallery/GridScrollbar.vue'
import { formatDuplicateBytes, useDuplicatesStore } from '@/stores/duplicates'
import { duplicateItemToGalleryItem, useViewerStore } from '@/stores/viewer'
import { rectOfElement } from '@/utils/viewerMotion'

export type DuplicateMetaTag = { kind: 'dim' | 'fmt' | 'size'; text: string }

/** 将重复图片条目的分辨率、格式与体积拆分为微标签数据。 */
export function metaTags(item: DuplicateItemVO): DuplicateMetaTag[] {
  const tags: DuplicateMetaTag[] = []
  if (item.width && item.height) {
    tags.push({ kind: 'dim', text: `${item.width}×${item.height}` })
  }
  const fmt = item.format?.trim()
  if (fmt) {
    tags.push({ kind: 'fmt', text: fmt.toUpperCase() })
  }
  tags.push({ kind: 'size', text: formatDuplicateBytes(item.byteSize) })
  return tags
}

export default defineComponent({
  name: 'DuplicateDialog',
  components: { GridScrollbar },
  setup() {
    const store = useDuplicatesStore()
    const viewer = useViewerStore()
    const {
      open,
      loading,
      busy,
      error,
      groups,
      selectedIds,
      selectedBytes,
      allReclaimableIds,
      totalReclaimableBytes
    } = storeToRefs(store)

    const closeRef = ref<HTMLButtonElement | null>(null)
    const bodyRef = ref<HTMLElement | null>(null)
    let downOnMask = false

    const viewerOpen = computed(() => viewer.open)
    const totalItems = computed(() => groups.value.reduce((sum, g) => sum + g.items.length, 0))
    const scrollRevision = computed(
      () => `${open.value ? 1 : 0}:${loading.value ? 1 : 0}:${groups.value.length}:${totalItems.value}`
    )

    const close = (): void => {
      if (store.busy) return
      store.closeDialog()
    }

    const zoomItem = (g: DuplicateGroupVO, item: DuplicateItemVO, event?: MouseEvent): void => {
      if (store.busy) return
      const cardEl = (event?.currentTarget as Element | null)?.closest('.dup-dlg__item') ?? null
      const items = g.items.map(duplicateItemToGalleryItem)
      viewer.showDuplicateList(items, item.fileId, rectOfElement(cardEl))
    }

    const compareGroup = (g: DuplicateGroupVO): void => {
      if (store.busy || g.items.length < 2) return
      viewer.showDuplicateCompare(g.id, g.items.map(duplicateItemToGalleryItem))
    }

    const onMaskDown = (e: MouseEvent): void => {
      downOnMask = e.target === e.currentTarget
    }

    const onMaskClick = (e: MouseEvent): void => {
      if (downOnMask && e.target === e.currentTarget) {
        close()
      }
      downOnMask = false
    }

    const onKey = (e: KeyboardEvent): void => {
      if (!store.open || store.busy || viewer.open) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }

    watch(
      () => store.open,
      (isOpen) => {
        if (isOpen) {
          setTimeout(() => closeRef.value?.focus())
        }
      }
    )

    onMounted(() => {
      window.addEventListener('keydown', onKey, true)
    })

    onBeforeUnmount(() => {
      window.removeEventListener('keydown', onKey, true)
    })

    return {
      open,
      viewerOpen,
      loading,
      busy,
      error,
      groups,
      closeRef,
      bodyRef,
      scrollRevision,
      selectedIds,
      selectedBytes,
      allReclaimableIds,
      totalReclaimableBytes,
      isSelected: (fileId: number): boolean => store.isSelected(fileId),
      isGroupSelected: (g: DuplicateGroupVO): boolean => store.isGroupSelected(g),
      toggleGroup: (g: DuplicateGroupVO): void => store.toggleGroup(g),
      toggleItem: (g: DuplicateGroupVO, item: DuplicateItemVO): void => store.toggleItem(g, item),
      zoomItem,
      compareGroup,
      rescan: (): Promise<void> => store.rescan(),
      cleanSelected: (): Promise<void> => store.cleanSelected(),
      cleanAll: (): Promise<void> => store.cleanAll(),
      formatBytes: formatDuplicateBytes,
      metaTags,
      thumbUrl,
      close,
      onMaskDown,
      onMaskClick
    }
  }
})
