import { computed, defineComponent, ref, watch } from 'vue'
import { NAME_MAX, type ImageDetailVO, type ImageLocationVO, type LocationRootKind } from '@shared/api'
import { cleanupArchivedSources, undoDelete } from '@/api/files'
import { openFileWithDefault, showFileInFolder, thumbUrl } from '@/api/gallery'
import { relookSingleImage } from '@/api/organize'
import { useGalleryStore } from '@/stores/gallery'
import { useAssistantStore } from '@/stores/assistant'
import { useLookStore } from '@/stores/look'
import { useToastStore } from '@/stores/toast'
import { useTransferStore } from '@/stores/transfer'
import { useViewerStore } from '@/stores/viewer'
import { useViewStore } from '@/stores/view'
import { copyImageWithFeedback } from '@/composables/copyImage'
import { formatBytes } from '@/utils/format'
import { rectOfElement } from '@/utils/viewerMotion'
import { buildExif, buildNotice, formatTaken, type ExifVM, type NoticeVM } from './detailFormat'
import BatchPanel from './BatchPanel.vue'
import TagEditor from './TagEditor.vue'
import AiSuggestCard from './AiSuggestCard.vue'
import AssistBox from './AssistBox.vue'

export { formatBytes, type ExifVM, type NoticeVM }

const LOC_KIND_LABEL: Record<LocationRootKind, string> = {
  CATEGORY: '类目录',
  SOURCE: '源目录',
  INBOX: '暂存箱'
}

const COPY_KIND_LABEL: Record<LocationRootKind, string> = {
  CATEGORY: '类目录',
  SOURCE: '源副本',
  INBOX: '暂存箱副本'
}

// 详情面板：单选时显示一张图的预览和信息，多选时显示已选张数（照原型右侧面板；名字、标签、R-18、复制移动在编辑阶段接入）
export default defineComponent({
  name: 'DetailPanel',
  components: { BatchPanel, TagEditor, AiSuggestCard, AssistBox },
  setup() {
    const gallery = useGalleryStore()
    const assistant = useAssistantStore()
    const look = useLookStore()
    const viewer = useViewerStore()
    const toast = useToastStore()
    const viewStore = useViewStore()
    const transfer = useTransferStore()

    // 只显示和当前选中一致的详情，避免切换时闪出上一张的信息
    const detail = computed<ImageDetailVO | null>(() =>
      gallery.detail && gallery.detail.imageId === gallery.primary ? gallery.detail : null
    )
    // 顶部预览区优先用已就绪详情，否则直接兜底使用网格已有的 primaryItem，切图零黑闪
    const previewItem = computed(() => detail.value ?? gallery.primaryItem ?? null)
    // 显示的那个位置：网格里代表这张图的位置
    const location = computed<ImageLocationVO | undefined>(() => {
      const d = detail.value
      if (!d) {
        return undefined
      }
      const fileId = gallery.primaryItem?.fileId
      return d.locations.find((l) => l.fileId === fileId) ?? d.locations[0]
    })
    const previewOffline = computed(() => Boolean(location.value?.offline ?? gallery.primaryItem?.offline))
    const categoryLocations = computed<ImageLocationVO[]>(() =>
      detail.value?.locations.filter((l) => l.rootKind === 'CATEGORY') ?? []
    )
    const sourceLocations = computed<ImageLocationVO[]>(() =>
      detail.value?.locations.filter((l) => l.rootKind === 'SOURCE') ?? []
    )
    const inboxLocations = computed<ImageLocationVO[]>(() =>
      detail.value?.locations.filter((l) => l.rootKind === 'INBOX') ?? []
    )
    const isArchived = computed(() => categoryLocations.value.length > 0)
    const hasHealthyCategory = computed(() => categoryLocations.value.some((l) => !l.missing && !l.offline))
    const primaryLocations = computed<ImageLocationVO[]>(() =>
      isArchived.value ? categoryLocations.value : [...sourceLocations.value, ...inboxLocations.value]
    )
    const copyLocations = computed<ImageLocationVO[]>(() =>
      isArchived.value ? [...sourceLocations.value, ...inboxLocations.value] : []
    )
    const locKindLabel = (kind: LocationRootKind): string => LOC_KIND_LABEL[kind]
    const copyKindLabel = (kind: LocationRootKind): string => COPY_KIND_LABEL[kind]
    const fileName = computed(() => location.value?.path.split(/[/\\]/).pop() ?? '')
    // 原图打不开（目录找不到、文件不见了）时不能复制、移动
    const canTransfer = computed(() => !!location.value && !location.value.offline && !location.value.missing)
    const dims = computed(() => (detail.value?.width && detail.value.height ? `${detail.value.width}×${detail.value.height}` : ''))
    const size = computed(() => formatBytes(detail.value?.byteSize ?? 0))

    const notice = computed<NoticeVM | null>(() => buildNotice(detail.value, location.value))
    const exif = computed<ExifVM | null>(() => buildExif(detail.value))

    // 名字：输入时不截断（会打断中文输入法），超过 15 个字计数变红、不保存；回车或失焦时保存，Esc 放弃
    // 没起过名字时输入框留空、文件名作为占位文字（文件名常常超过 15 个字，不能当成用户输入去计数）
    const nameDraft = ref('')
    watch(
      () => [detail.value?.imageId, detail.value?.displayName] as const,
      () => {
        nameDraft.value = detail.value?.displayName ?? ''
      },
      { immediate: true }
    )
    const nameLen = computed(() => Array.from(nameDraft.value.trim()).length)
    const nameOver = computed(() => nameLen.value > NAME_MAX)
    const onNameInput = (e: Event): void => {
      nameDraft.value = (e.target as HTMLInputElement).value
    }
    const saveName = async (): Promise<void> => {
      const d = detail.value
      if (!d || nameOver.value) {
        return
      }
      const next = nameDraft.value.trim()
      // 没变就不保存；清空等于用回文件名
      if (next === (d.displayName ?? '')) {
        nameDraft.value = next
        return
      }
      await gallery.rename(next)
    }
    const onNameEnter = (e: KeyboardEvent): void => {
      if (!e.isComposing) {
        ;(e.target as HTMLInputElement).blur()
      }
    }
    const onNameCancel = (e: KeyboardEvent): void => {
      nameDraft.value = detail.value?.displayName ?? ''
      ;(e.target as HTMLInputElement).blur()
    }

    // “最近导入”里在面板底部显示导入时间
    const importText = computed(() => (viewStore.view === 'recent' && detail.value ? formatTaken(detail.value.importedAt) : ''))

    const fail = (err: unknown): void => toast.show(err instanceof Error ? err.message : String(err), 'error')
    const onShowLocation = (fileId: number): void => {
      showFileInFolder(fileId).catch(fail)
    }
    const onShowInFolder = (): void => {
      if (location.value) {
        onShowLocation(location.value.fileId)
      }
    }
    const onOpenDefault = (): void => {
      if (location.value) {
        openFileWithDefault(location.value.fileId).catch(fail)
      }
    }

    const onZoomClick = (e: MouseEvent): void => {
      const preview = (e.currentTarget as HTMLElement | null)?.closest('.detail-panel__preview') ?? null
      viewer.show(undefined, rectOfElement(preview))
    }

    // 在“AI 建议”或“暂存箱”视图里原位显示建议卡
    const showSuggestCard = computed(
      () => viewStore.page === 'gallery' && (viewStore.view === 'ai' || viewStore.view === 'inbox')
    )

    const singleBusy = ref(false)
    const cleanupBusy = ref(false)

    const onCopyImage = async (): Promise<void> => {
      const loc = location.value
      if (!loc || !canTransfer.value) {
        return
      }
      await copyImageWithFeedback(loc.fileId, detail.value ?? previewItem.value, {
        successText: '已复制到剪贴板'
      })
    }

    const onPrimaryArchive = (): void => {
      void transfer.open(isArchived.value ? 'relocate' : 'archive')
    }

    const cleanSourceCopy = async (fileId: number, rootKind: LocationRootKind = 'SOURCE'): Promise<void> => {
      if (cleanupBusy.value || !hasHealthyCategory.value) {
        return
      }
      const copyName = rootKind === 'INBOX' ? '暂存箱副本' : '源目录副本'
      cleanupBusy.value = true
      try {
        const res = await cleanupArchivedSources({ kind: 'files', fileIds: [fileId] })
        if (res.files > 0) {
          await gallery.afterEdit()
          const batchId = res.batchId
          const msg =
            res.protectedUnverified > 0
              ? `已清理 ${res.files} 份${copyName}，已保留 ${res.protectedUnverified} 份未校验副本`
              : `已清理 ${res.files} 份${copyName}`
          toast.show(
            msg,
            'ok',
            batchId === null
              ? undefined
              : async () => {
                  try {
                    await undoDelete(batchId)
                    await gallery.afterEdit()
                  } catch (err) {
                    fail(err)
                  }
                }
          )
        } else if (res.protectedUnverified > 0) {
          toast.show(rootKind === 'INBOX' ? '类目录文件校验未通过，已保留暂存箱副本' : '类目录文件校验未通过，已保留源图', 'error')
        } else {
          toast.show(`没有可清理的${copyName}`)
        }
      } catch (err) {
        fail(err)
      } finally {
        cleanupBusy.value = false
      }
    }

    const askNono = (): void => {
      const d = detail.value ?? previewItem.value
      if (!d) {
        return
      }
      const name = (detail.value?.displayName ?? (fileName.value || gallery.primaryItem?.name)) || ''
      assistant.addReferences([{
        imageId: d.imageId,
        name,
        groupId: 'gallery:' + crypto.randomUUID(),
        position: 1
      }])
      viewStore.showAssistant()
    }

    const relookSingle = async (): Promise<void> => {
      const d = detail.value
      if (!d || singleBusy.value || d.isR18) {
        return
      }
      const hadLooked = d.hasLooked
      singleBusy.value = true
      try {
        await relookSingleImage(d.imageId)
        toast.show(hadLooked ? '已交给诺诺重新看…' : '已交给诺诺看图…')
        await look.init()
      } catch (err) {
        fail(err)
      } finally {
        singleBusy.value = false
      }
    }

    return {
      showSuggestCard,
      gallery,
      look,
      viewer,
      transfer,
      canTransfer,
      detail,
      previewItem,
      previewOffline,
      location,
      categoryLocations,
      sourceLocations,
      inboxLocations,
      primaryLocations,
      copyLocations,
      locKindLabel,
      copyKindLabel,
      isArchived,
      hasHealthyCategory,
      fileName,
      dims,
      size,
      notice,
      exif,
      thumbUrl,
      nameDraft,
      nameLen,
      nameOver,
      nameMax: NAME_MAX,
      importText,
      onNameInput,
      saveName,
      onNameEnter,
      onNameCancel,
      onShowLocation,
      onShowInFolder,
      onOpenDefault,
      onZoomClick,
      singleBusy,
      cleanupBusy,
      onCopyImage,
      onPrimaryArchive,
      cleanSourceCopy,
      askNono,
      relookSingle
    }
  }
})
