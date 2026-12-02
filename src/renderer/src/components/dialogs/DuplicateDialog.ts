import { defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import type { DuplicateGroupVO, DuplicateItemVO } from '@shared/api'
import { thumbUrl } from '@/api/gallery'
import { formatDuplicateBytes, useDuplicatesStore } from '@/stores/duplicates'

export default defineComponent({
  name: 'DuplicateDialog',
  setup() {
    const store = useDuplicatesStore()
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
    let downOnMask = false

    const formatMeta = (item: DuplicateItemVO): string => {
      const parts: string[] = []
      if (item.width && item.height) parts.push(`${item.width}×${item.height}`)
      if (item.format) parts.push(item.format)
      parts.push(formatDuplicateBytes(item.byteSize))
      return parts.join(' · ')
    }

    const close = (): void => {
      if (store.busy) return
      store.closeDialog()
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
      if (store.open && !store.busy && e.key === 'Escape') {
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
      loading,
      busy,
      error,
      groups,
      closeRef,
      selectedIds,
      selectedBytes,
      allReclaimableIds,
      totalReclaimableBytes,
      isSelected: (fileId: number): boolean => store.isSelected(fileId),
      isGroupSelected: (g: DuplicateGroupVO): boolean => store.isGroupSelected(g),
      toggleGroup: (g: DuplicateGroupVO): void => store.toggleGroup(g),
      toggleItem: (g: DuplicateGroupVO, item: DuplicateItemVO): void => store.toggleItem(g, item),
      rescan: (): Promise<void> => store.rescan(),
      cleanSelected: (): Promise<void> => store.cleanSelected(),
      cleanAll: (): Promise<void> => store.cleanAll(),
      formatBytes: formatDuplicateBytes,
      formatMeta,
      thumbUrl,
      close,
      onMaskDown,
      onMaskClick
    }
  }
})
