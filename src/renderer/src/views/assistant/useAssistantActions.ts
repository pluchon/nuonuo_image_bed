import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { AI_CONTEXT_WINDOW, type AiImageReference, type AiMessageVO, type GalleryItemVO } from '@shared/api'
import { copyImageToClipboard, startNativeDrag } from '@/api/files'
import { hasInteractiveModal } from '@/components/dialogs/modal'
import type { useAssistantStore } from '@/stores/assistant'
import type { useToastStore } from '@/stores/toast'
import type { useViewerStore } from '@/stores/viewer'
import { rectOfElement } from '@/utils/viewerMotion'

const PIC_H = 132
const PIC_W_MIN = 96
const PIC_W_MAX = 240
export const COMPACT_COMMAND = '/compact'

export interface UseAssistantActionsOptions {
  store: ReturnType<typeof useAssistantStore>
  viewer: ReturnType<typeof useViewerStore>
  toast: ReturnType<typeof useToastStore>
  inputRef: Ref<HTMLTextAreaElement | null>
  menu: Ref<'hist' | 'dir' | 'plus' | null>
  ctx: Ref<{ id: number; top: number; left: number; caretLeft: number } | null>
  renaming: Ref<number | null>
  stickToBottom: Ref<boolean>
  scrollToEnd: (force?: boolean) => Promise<void>
  closeMenus: () => void
  isReading: () => boolean
  cancelRead: () => void
  isComposing: () => boolean
}

export function useAssistantActions(opts: UseAssistantActionsOptions) {
  const {
    store,
    viewer,
    toast,
    inputRef,
    menu,
    ctx,
    renaming,
    stickToBottom,
    scrollToEnd,
    closeMenus,
    isReading,
    cancelRead,
    isComposing
  } = opts

  const usedPercent = computed(() => {
    const used = store.messages.findLast((m) => m.contextUsage)?.contextUsage?.usedTokens ?? 0
    const pct = Math.min(100, (used * 100) / AI_CONTEXT_WINDOW)
    return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`
  })
  const commandSelected = ref(false)
  const hasCompactSuggestion = computed(
    () => !commandSelected.value && store.draft.startsWith('/') && store.draft.trim() !== COMPACT_COMMAND && COMPACT_COMMAND.startsWith(store.draft)
  )
  const showCompact = computed(() => store.compacting || hasCompactSuggestion.value)

  watch(
    () => store.draft,
    (draft) => {
      if (draft !== COMPACT_COMMAND) commandSelected.value = false
    },
    { flush: 'sync' }
  )
  watch(
    () => store.currentId,
    () => {
      commandSelected.value = false
    }
  )

  const selectCompact = (): void => {
    if (store.compacting || store.waiting || store.changingTurn) return
    commandSelected.value = true
    store.draft = ''
    void store.compact()
    inputRef.value?.focus()
  }

  // 选中的结果图（消息 id:图片 id）和刚复制过的回复
  const picked = ref<string | null>(null)
  const copied = ref<number | null>(null)
  const editingId = ref<number | null>(null)
  const editedText = ref('')
  const pendingRecall = ref<number | null>(null)
  const lastQuestion = computed(() => store.messages.findLast((m) => m.role === 'user')?.id)
  watch(lastQuestion, () => {
    editingId.value = null
    pendingRecall.value = null
  })
  let copiedTimer: ReturnType<typeof setTimeout> | null = null

  // 结果图：宽度按原图比例
  const picWidth = (p: GalleryItemVO): number => {
    const ratio = p.width && p.height ? p.width / p.height : 1
    return Math.round(Math.min(PIC_W_MAX, Math.max(PIC_W_MIN, PIC_H * ratio)))
  }
  const pickKey = (messageId: number, imageId: number): string => `${messageId}:${imageId}`

  // 单击选中，再点一次取消
  const pick = (messageId: number, imageId: number): void => {
    const key = pickKey(messageId, imageId)
    picked.value = picked.value === key ? null : key
    closeMenus()
  }

  const draggingReference = ref(false)
  let heldReference: AiImageReference | undefined
  const releaseReference = (): void => {
    heldReference = undefined
    draggingReference.value = false
  }
  const overReference = (event: DragEvent): void => {
    if (!draggingReference.value || !event.dataTransfer) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }
  const dropReference = (event: DragEvent): void => {
    if (!draggingReference.value || !heldReference) return
    event.preventDefault()
    store.addReferences([heldReference])
    releaseReference()
    inputRef.value?.focus({ preventScroll: true })
  }
  const dragOut = (e: DragEvent, message: AiMessageVO, p: GalleryItemVO): void => {
    const messageId = message.id
    if (!e.altKey && e.dataTransfer) {
      heldReference = {
        imageId: p.imageId,
        name: p.name,
        sourceMessageId: messageId,
        groupId: `result:${messageId}`,
        position: message.images.findIndex((item) => item.imageId === p.imageId) + 1
      }
      draggingReference.value = true
      e.dataTransfer.effectAllowed = 'copy'
      e.dataTransfer.setData('application/x-nono-image-reference', String(p.imageId))
      return
    }
    e.preventDefault()
    if (p.isR18 || p.missing || p.offline) return
    picked.value = pickKey(messageId, p.imageId)
    startNativeDrag([p.fileId], p.hash).catch((err: unknown) => toast.show(err instanceof Error ? err.message : String(err), 'error'))
  }

  // 双击打开大图，只在这次回复的结果里切换
  const openViewer = (images: GalleryItemVO[], imageId: number, event?: Event): void => {
    // 查看器会预读相邻原图，只有明确打开的受保护图片才能进入这个列表。
    const rect = rectOfElement((event?.currentTarget as Element | null) ?? null)
    viewer.showList(
      images.filter((p) => !p.isR18 || p.imageId === imageId),
      imageId,
      rect
    )
  }

  const pickedItem = (): GalleryItemVO | null => {
    if (!picked.value) return null
    const [mid, iid] = picked.value.split(':').map(Number)
    return store.messages.find((m) => m.id === mid)?.images.find((i) => i.imageId === iid) ?? null
  }

  // Ctrl + C 复制选中的结果图（输入框里有选中文字时不抢）；Esc 优先关菜单/弹窗，否则打断等待中的回答
  const onKey = (e: KeyboardEvent): void => {
    if (viewer.open || hasInteractiveModal()) return
    if (e.key === 'Escape') {
      if (e.isComposing || isComposing() || e.keyCode === 229) return
      if (menu.value !== null || ctx.value !== null || renaming.value !== null || editingId.value !== null || pendingRecall.value !== null) {
        closeMenus()
        renaming.value = null
        editingId.value = null
        return
      }
      if (store.waiting) {
        e.preventDefault()
        void store.abortCurrent()
      }
      return
    }
    const inField = (e.target as HTMLElement)?.closest('input, textarea, [contenteditable]')
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && !inField) {
      const item = pickedItem()
      if (item) {
        e.preventDefault()
        if (item.isR18) return
        copyImageToClipboard(item.fileId)
          .then(() => toast.show('已复制图片'))
          .catch((err: unknown) => toast.show(err instanceof Error ? err.message : String(err), 'error'))
      }
    }
  }

  // 复制回复的文字
  const copyText = async (m: AiMessageVO): Promise<void> => {
    try {
      const parts = [
        ...(m.blocks ?? []).flatMap((b) => (b.type === 'narration' && b.text.trim() ? [b.text.trim()] : [])),
        ...(m.text?.trim() ? [m.text.trim()] : [])
      ]
      await navigator.clipboard.writeText(parts.join('\n\n') || m.how || '')
      copied.value = m.id
      if (copiedTimer) clearTimeout(copiedTimer)
      copiedTimer = setTimeout(() => (copied.value = null), 1500)
    } catch {
      toast.show('复制失败', 'error')
    }
  }

  const editQuestion = (m: AiMessageVO): void => {
    editingId.value = m.id
    editedText.value = m.text
  }

  const submitEdit = async (id: number, event?: KeyboardEvent): Promise<void> => {
    if (event?.isComposing) return
    if (await store.revise(id, editedText.value)) {
      editingId.value = null
      stickToBottom.value = true
      void scrollToEnd(true)
    }
  }

  const recallQuestion = async (id: number, confirmed = false): Promise<void> => {
    if (!confirmed && (store.draft || store.attachments.length || store.references.length || isReading())) {
      pendingRecall.value = id
      return
    }
    pendingRecall.value = null
    cancelRead()
    if (await store.revise(id)) {
      stickToBottom.value = true
      await scrollToEnd(true)
      inputRef.value?.focus({ preventScroll: true })
    }
  }

  onMounted(() => {
    window.addEventListener('keydown', onKey)
  })
  onBeforeUnmount(() => {
    releaseReference()
    window.removeEventListener('keydown', onKey)
    if (copiedTimer) clearTimeout(copiedTimer)
  })

  return {
    usedPercent,
    commandSelected,
    hasCompactSuggestion,
    showCompact,
    selectCompact,
    picked,
    copied,
    editingId,
    editedText,
    pendingRecall,
    lastQuestion,
    editQuestion,
    submitEdit,
    recallQuestion,
    picWidth,
    pickKey,
    pick,
    draggingReference,
    releaseReference,
    overReference,
    dropReference,
    dragOut,
    openViewer,
    copyText
  }
}
