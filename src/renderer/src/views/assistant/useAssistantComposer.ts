import { computed, nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { AiAttachment, AiImageReference } from '@shared/api'
import { hasInteractiveModal } from '@/components/dialogs/modal'
import type { useAssistantStore } from '@/stores/assistant'
import type { useToastStore } from '@/stores/toast'
import type { useViewerStore } from '@/stores/viewer'
import { hasMarkdown, insideCodeFence } from './markdown'
import { isMarkdownFile, readAttachment, readClipboardImage } from './readAttachment'
import { usePrediction } from './usePrediction'

type FileKind = AiAttachment['kind']

export interface UseAssistantComposerOptions {
  store: ReturnType<typeof useAssistantStore>
  viewer: ReturnType<typeof useViewerStore>
  toast: ReturnType<typeof useToastStore>
  inputRef: Ref<HTMLTextAreaElement | null>
  menu: Ref<'hist' | 'dir' | 'plus' | null>
  ctx: Ref<{ id: number; top: number; left: number; caretLeft: number } | null>
  renaming: Ref<number | null>
  editingId: Ref<number | null>
  pendingRecall: Ref<number | null>
  previewRevision: Ref<number>
  compactCommand: string
  hasCompactSuggestion: Ref<boolean>
  selectCompact: () => void
  closeMenus: () => void
}

export function useAssistantComposer(opts: UseAssistantComposerOptions) {
  const {
    store,
    viewer,
    toast,
    inputRef,
    menu,
    ctx,
    renaming,
    editingId,
    pendingRecall,
    previewRevision,
    compactCommand,
    hasCompactSuggestion,
    selectCompact,
    closeMenus
  } = opts

  const fileRef = ref<HTMLInputElement | null>(null)
  const previewDraft = ref(false)
  const formattedDraft = computed(() => hasMarkdown(store.draft))

  const toggleDraftPreview = async (): Promise<void> => {
    previewDraft.value = !previewDraft.value
    if (!previewDraft.value) {
      await nextTick()
      inputRef.value?.focus()
    }
  }

  watch([formattedDraft, () => store.currentId], () => {
    previewDraft.value = false
  })

  const pendingReads = ref(new Map<FileKind, symbol>())
  const reading = computed(() => pendingReads.value.size > 0)
  const { prediction, composing, onPredictionKey } = usePrediction(
    () => reading.value || viewer.open || menu.value !== null || editingId.value !== null || pendingRecall.value !== null,
    () => previewRevision.value
  )

  const cancelRead = (): void => {
    pendingReads.value.clear()
  }

  // 不同类型可以同时读取，同类型只有最后一次选择可以更新草稿。
  const selectAttachment = async (kind: FileKind, read: () => Promise<AiAttachment>): Promise<void> => {
    const version = Symbol(kind)
    pendingReads.value.set(kind, version)
    try {
      const attachment = await read()
      if (pendingReads.value.get(kind) !== version) return
      const index = store.attachments.findIndex((a) => a.kind === kind)
      if (index < 0) store.attachments = [...store.attachments, attachment]
      else store.attachments = store.attachments.map((file) => (file.kind === kind ? attachment : file))
      inputRef.value?.focus()
    } catch (err) {
      if (pendingReads.value.get(kind) === version) {
        const message = err instanceof Error && !(err instanceof DOMException) ? err.message : '无法读取附件'
        toast.show(message, 'error')
      }
    } finally {
      if (pendingReads.value.get(kind) === version) pendingReads.value.delete(kind)
    }
  }

  const removeAttachment = (kind: FileKind): void => {
    pendingReads.value.delete(kind)
    store.attachments = store.attachments.filter((file) => file.kind !== kind)
  }

  const selectFiles = (files: FileList): void => {
    const selected = new Map<FileKind, File>()
    for (const file of Array.from(files)) {
      const kind = isMarkdownFile(file.name) ? 'markdown' : 'image'
      if (kind === 'image' && !file.type.startsWith('image/')) {
        toast.show('请选择图片或 Markdown 文件', 'error')
        continue
      }
      selected.set(kind, file)
    }
    for (const [kind, file] of selected) void selectAttachment(kind, () => readAttachment(file, file.name))
  }

  const overFiles = (event: DragEvent): void => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
  }

  const dropFiles = (event: DragEvent): void => {
    const transfer = event.dataTransfer
    if (!transfer?.files.length || Array.from(transfer.items).some((item) => item.webkitGetAsEntry?.()?.isDirectory)) return
    event.preventDefault()
    event.stopPropagation()
    selectFiles(transfer.files)
  }

  const pickFile = (): void => {
    menu.value = null
    fileRef.value?.click()
  }

  const onFilePicked = (e: Event): void => {
    const input = e.target as HTMLInputElement
    if (input.files) selectFiles(input.files)
    input.value = ''
  }

  // 粘贴图片：从剪贴板读第一张图
  const pasteFromClipboard = (): void => {
    menu.value = null
    void selectAttachment('image', readClipboardImage)
  }

  // 在输入框里 Ctrl + V：剪贴板里是图就当附件，是字照常粘贴
  const onPaste = (e: ClipboardEvent): void => {
    const files = e.clipboardData?.files
    if (files?.length) {
      e.preventDefault()
      selectFiles(files)
    }
  }

  function submitComposer(): void {
    if (reading.value) return
    if (store.draft.trim() === compactCommand) {
      void store.compact()
      return
    }
    if (store.waiting) {
      store.enqueueCurrent()
      return
    }
    if (hasCompactSuggestion.value) selectCompact()
    else void store.send()
  }

  const editQueuedItem = async (queueId: string): Promise<void> => {
    if (store.editQueued(queueId)) {
      await nextTick()
      inputRef.value?.focus()
    }
  }

  const queuePreview = (q: { text: string; attachments: AiAttachment[]; references: AiImageReference[] }): string => {
    if (q.text) return q.text
    const first = q.attachments[0]
    if (first) return first.kind === 'markdown' ? (first.name || 'Markdown 附件') : '图片附件'
    if (q.references.length) return '引用图库图片'
    return ''
  }

  // 输入框：回车发送或入队，Ctrl/Cmd + 回车打断并立即发送，Shift + 回车换行；输入法选字时的回车不算
  const onInputKey = (e: KeyboardEvent): void => {
    if (e.isComposing || composing.value || e.keyCode === 229 || onPredictionKey(e)) return
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      const field = inputRef.value
      if (field && !e.ctrlKey && !e.metaKey && insideCodeFence(field.value.slice(0, field.selectionStart))) return
      e.preventDefault()
      if (e.repeat) return
      if (e.ctrlKey || e.metaKey) {
        if (reading.value) return
        if (store.waiting) void store.interruptAndSend()
        else submitComposer()
      } else {
        submitComposer()
      }
    } else if (e.key === 'Escape') {
      if (menu.value !== null || ctx.value !== null) {
        e.stopPropagation()
        closeMenus()
      } else if (
        store.waiting &&
        editingId.value === null &&
        renaming.value === null &&
        pendingRecall.value === null &&
        !viewer.open &&
        !hasInteractiveModal()
      ) {
        e.preventDefault()
        e.stopPropagation()
        void store.abortCurrent()
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'u') {
      e.preventDefault()
      pickFile()
    }
  }

  onBeforeUnmount(() => {
    cancelRead()
  })

  return {
    fileRef,
    previewDraft,
    formattedDraft,
    toggleDraftPreview,
    reading,
    cancelRead,
    removeAttachment,
    overFiles,
    dropFiles,
    pickFile,
    onFilePicked,
    pasteFromClipboard,
    onPaste,
    submitComposer,
    editQueuedItem,
    queuePreview,
    onInputKey,
    prediction,
    composing
  }
}
