import { computed, defineComponent, ref } from 'vue'
import { cleanupArchivedSources, undoDelete } from '@/api/files'
import { thumbUrl } from '@/api/gallery'
import { useTagInputSuggest } from '@/composables/useTagInputSuggest'
import { useAssistantStore } from '@/stores/assistant'
import { useGalleryStore } from '@/stores/gallery'
import { useSettingsStore } from '@/stores/settings'
import { useSuggestStore } from '@/stores/suggest'
import { useTagsStore } from '@/stores/tags'
import { useToastStore } from '@/stores/toast'
import { useTransferStore } from '@/stores/transfer'
import { useViewerStore } from '@/stores/viewer'
import { useViewStore } from '@/stores/view'

// 叠放的缩略图最多显示几张
const THUMBS_SHOWN = 4

// 多选时的批量面板：已选张数、叠放缩略图、共同标签（可一起移除）、一起加标签（支持联想与分类选择）、全部标 / 取消 R-18、双图并排对比与文件操作
export default defineComponent({
  name: 'BatchPanel',
  setup() {
    const gallery = useGalleryStore()
    const suggest = useSuggestStore()
    const viewStore = useViewStore()
    const viewer = useViewerStore()
    const aiView = computed(() => viewStore.page === 'gallery' && viewStore.view === 'ai')
    const tagsStore = useTagsStore()
    const settings = useSettingsStore()
    const busy = ref(false)

    const thumbs = computed(() => {
      const byId = new Map(gallery.items.map((i) => [i.imageId, i]))
      return gallery.selected
        .slice(0, THUMBS_SHOWN)
        .map((id) => byId.get(id))
        .filter((i) => i !== undefined)
    })
    const more = computed(() => Math.max(0, gallery.selected.length - THUMBS_SHOWN))
    const canCompare = computed(() => gallery.selected.length >= 2)
    const compareLabel = computed(() => (gallery.selected.length === 2 ? '并排对比' : '多图对比'))
    const blurR18 = computed(() => settings.values.r18Blur)

    const colorOf = (id: number) => tagsStore.colorOf(id)
    const categoryName = (id: number): string => tagsStore.categoryById(id)?.name ?? ''

    // 跑一个批量操作，期间按钮不可点
    const run = async (fn: () => Promise<unknown>): Promise<void> => {
      busy.value = true
      try {
        await fn()
      } finally {
        busy.value = false
      }
    }

    const suggestInput = useTagInputSuggest({
      tags: () => tagsStore.tags,
      defaultCategoryId: () => tagsStore.defaultCategoryId,
      findExact: (name) => tagsStore.findExact(name),
      excludeIds: () => gallery.commonTags.map((t) => t.id),
      busy,
      onSubmit: async (text, categoryId) => {
        const matched = tagsStore.findExact(text)
        if (
          gallery.commonTags.some(
            (t) => t.name.toLowerCase() === text.toLowerCase() || (matched && t.id === matched.id)
          )
        ) {
          return true
        }
        let ok = false
        await run(async () => {
          ok = await gallery.addTag(text, categoryId)
        })
        return ok
      }
    })

    const onRemove = (tagId: number): void => {
      void run(() => gallery.removeTag(tagId))
    }
    const onR18 = (value: boolean): void => {
      void run(() => gallery.setR18(value))
    }
    const compareSelected = (): void => {
      if (canCompare.value) {
        viewer.show()
      }
    }

    const transfer = useTransferStore()
    const assistant = useAssistantStore()
    const toast = useToastStore()
    const askNono = (): void => {
      const byId = new Map(gallery.items.map((item) => [item.imageId, item]))
      const groupId = 'gallery:' + crypto.randomUUID()
      assistant.addReferences(gallery.selected.flatMap((id, i) => {
        const item = byId.get(id)
        return item ? [{ imageId: id, name: item.name, groupId, position: i + 1 }] : []
      }))
      viewStore.showAssistant()
    }
    const onCleanupArchived = (): void => {
      if (busy.value || gallery.selected.length === 0) {
        return
      }
      void run(async () => {
        try {
          const res = await cleanupArchivedSources({ kind: 'images', imageIds: [...gallery.selected] })
          if (res.files === 0) {
            if (res.protectedUnverified > 0) {
              toast.show('类目录文件校验未通过，已保留源图', 'error')
            } else {
              toast.show('选中的图片没有可清理的已归档源图')
            }
            return
          }
          await gallery.afterEdit()
          const batchId = res.batchId
          const msg =
            res.protectedUnverified > 0
              ? `已清理 ${res.files} 份源目录副本，已保留 ${res.protectedUnverified} 份未校验副本`
              : `已清理 ${res.files} 份源目录副本`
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
                    toast.show(err instanceof Error ? err.message : String(err), 'error')
                  }
                }
          )
        } catch (err) {
          toast.show(err instanceof Error ? err.message : String(err), 'error')
        }
      })
    }
    return {
      gallery,
      suggest,
      tagsStore,
      aiView,
      transfer,
      thumbs,
      more,
      canCompare,
      compareLabel,
      blurR18,
      busy,
      colorOf,
      categoryName,
      thumbUrl,
      onRemove,
      onR18,
      compareSelected,
      askNono,
      onCleanupArchived,
      ...suggestInput
    }
  }
})
