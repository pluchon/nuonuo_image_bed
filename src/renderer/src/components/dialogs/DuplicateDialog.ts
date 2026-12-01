import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { DuplicateGroupVO, DuplicateItemVO } from '@shared/api'
import { undoDelete } from '@/api/files'
import { deleteImageFiles, findDuplicates, thumbUrl } from '@/api/gallery'
import { useGalleryStore } from '@/stores/gallery'
import { useLibraryStore } from '@/stores/library'
import { useTagsStore } from '@/stores/tags'
import { useToastStore } from '@/stores/toast'
import { formatBytes } from './SettingsDialog'

function initSelection(groups: DuplicateGroupVO[]): Set<number> {
  const next = new Set<number>()
  for (const g of groups) {
    let kept = 0
    for (const item of g.items) {
      if (!item.recommended) {
        next.add(item.fileId)
      } else {
        kept++
      }
    }
    // 兜底：若某组无 recommended 项，强制保留首项不选
    if (kept === 0 && g.items.length > 0) {
      next.delete(g.items[0].fileId)
    }
  }
  return next
}

export default defineComponent({
  name: 'DuplicateDialog',
  props: {
    open: { type: Boolean, required: true }
  },
  emits: ['close'],
  setup(props, { emit }) {
    const gallery = useGalleryStore()
    const library = useLibraryStore()
    const tags = useTagsStore()
    const toast = useToastStore()

    const loading = ref(false)
    const busy = ref(false)
    const error = ref('')
    const groups = ref<DuplicateGroupVO[]>([])
    const selected = ref<Set<number>>(new Set())
    const closeRef = ref<HTMLButtonElement | null>(null)
    let downOnMask = false
    let scanSeq = 0

    const isSelected = (fileId: number): boolean => selected.value.has(fileId)

    const selectedIds = computed(() => {
      const seen = new Set<number>()
      const ids: number[] = []
      for (const g of groups.value) {
        for (const item of g.items) {
          if (selected.value.has(item.fileId) && !seen.has(item.fileId)) {
            seen.add(item.fileId)
            ids.push(item.fileId)
          }
        }
      }
      return ids
    })

    const selectedBytes = computed(() => {
      const seen = new Set<number>()
      let total = 0
      for (const g of groups.value) {
        for (const item of g.items) {
          if (selected.value.has(item.fileId) && !seen.has(item.fileId)) {
            seen.add(item.fileId)
            total += item.byteSize
          }
        }
      }
      return total
    })

    const canSelectFile = (fileId: number): boolean => {
      for (const g of groups.value) {
        if (!g.items.some((item) => item.fileId === fileId)) continue
        const keptAfter = g.items.filter((item) => item.fileId !== fileId && !selected.value.has(item.fileId)).length
        if (keptAfter < 1) return false
      }
      return true
    }

    const toggleItem = (_group: DuplicateGroupVO, item: DuplicateItemVO): void => {
      if (busy.value) return
      const next = new Set(selected.value)
      if (next.has(item.fileId)) {
        next.delete(item.fileId)
        selected.value = next
        return
      }
      if (!canSelectFile(item.fileId)) {
        return
      }
      next.add(item.fileId)
      selected.value = next
    }

    const formatMeta = (item: DuplicateItemVO): string => {
      const parts: string[] = []
      if (item.width && item.height) parts.push(`${item.width}×${item.height}`)
      if (item.format) parts.push(item.format)
      parts.push(formatBytes(item.byteSize))
      return parts.join(' · ')
    }

    const scan = async (): Promise<void> => {
      const seq = ++scanSeq
      loading.value = true
      error.value = ''
      try {
        const res = await findDuplicates()
        if (seq !== scanSeq) return
        groups.value = res.groups
        selected.value = initSelection(res.groups)
      } catch (err) {
        if (seq !== scanSeq) return
        groups.value = []
        selected.value = new Set()
        error.value = err instanceof Error ? err.message : String(err)
      } finally {
        if (seq === scanSeq) loading.value = false
      }
    }

    const close = (): void => {
      if (busy.value) return
      emit('close')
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
      if (props.open && !busy.value && e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }

    const cleanSelected = async (): Promise<void> => {
      const fileIds = [...selectedIds.value]
      if (!fileIds.length || busy.value) return
      busy.value = true
      try {
        const res = await deleteImageFiles(fileIds)
        await Promise.all([library.load(), gallery.load(), tags.load()])
        const text = res.images === 1 ? '已将多余副本移入系统回收站' : `已将 ${res.images} 份多余副本移入系统回收站`
        toast.show(text, 'ok', async () => {
          try {
            await undoDelete(res.batchId)
            await Promise.all([library.load(), gallery.load(), tags.load()])
          } catch (err) {
            toast.show(err instanceof Error ? err.message : String(err), 'error')
          }
        })
        await scan()
        if (groups.value.length === 0 && !error.value) {
          emit('close')
        }
      } catch (err) {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
      } finally {
        busy.value = false
      }
    }

    watch(
      () => props.open,
      (open) => {
        if (open) {
          void scan()
          setTimeout(() => closeRef.value?.focus())
        } else {
          scanSeq++
          groups.value = []
          selected.value = new Set()
          error.value = ''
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
      loading,
      busy,
      error,
      groups,
      closeRef,
      selectedIds,
      selectedBytes,
      isSelected,
      toggleItem,
      formatBytes,
      formatMeta,
      thumbUrl,
      scan,
      cleanSelected,
      close,
      onMaskDown,
      onMaskClick
    }
  }
})
