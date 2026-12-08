import { computed, defineComponent, ref } from 'vue'
import { thumbUrl } from '@/api/gallery'
import { relookManyImages } from '@/api/organize'
import { useTagInputSuggest } from '@/composables/useTagInputSuggest'
import { useAssistantStore } from '@/stores/assistant'
import { useGalleryStore } from '@/stores/gallery'
import { useLookStore } from '@/stores/look'
import { useSettingsStore } from '@/stores/settings'
import { useSuggestStore } from '@/stores/suggest'
import { useTagsStore } from '@/stores/tags'
import { useToastStore } from '@/stores/toast'
import { useTransferStore } from '@/stores/transfer'
import { useViewerStore } from '@/stores/viewer'
import { useViewStore } from '@/stores/view'

// 叠放的缩略图最多显示几张
const THUMBS_SHOWN = 4

// 多选时的批量面板：已选张数、叠放缩略图、共同标签（可一起移除）、一起加标签（支持联想与分类选择）、全部标 / 取消 R-18、诺诺 AI 问答与看图、并排对比与归档
export default defineComponent({
  name: 'BatchPanel',
  setup() {
    const gallery = useGalleryStore()
    const suggest = useSuggestStore()
    const look = useLookStore()
    const viewStore = useViewStore()
    const viewer = useViewerStore()
    const aiView = computed(() => viewStore.page === 'gallery' && viewStore.view === 'ai')
    const selectedHasPendingAi = computed(() =>
      gallery.selected.some((id) => gallery.byIdMap.get(id)?.hasPendingAi === true)
    )
    const showSuggestActions = computed(
      () => aiView.value || (viewStore.page === 'gallery' && viewStore.view === 'inbox' && selectedHasPendingAi.value)
    )
    const tagsStore = useTagsStore()
    const settings = useSettingsStore()
    const busy = ref(false)
    const lookBusy = ref(false)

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
    const lookSelected = async (): Promise<void> => {
      if (lookBusy.value || gallery.selected.length === 0) {
        return
      }
      lookBusy.value = true
      try {
        const res = await relookManyImages([...gallery.selected])
        if (res.enqueued > 0) {
          await look.init()
          const skips: string[] = []
          if (res.skippedR18 > 0) skips.push(`跳过 ${res.skippedR18} 张 R-18`)
          if (res.skippedUnrated > 0) skips.push(`${res.skippedUnrated} 张待本地分级`)
          if (res.skippedOpen > 0) skips.push(`${res.skippedOpen} 张已在队列中`)
          const suffix = skips.length > 0 ? `（${skips.join('，')}）` : ''
          toast.show(`已交给诺诺看 ${res.enqueued} 张…${suffix}`)
        } else {
          const notes: string[] = []
          if (res.skippedR18 > 0) notes.push(`跳过 ${res.skippedR18} 张 R-18`)
          if (res.skippedUnrated > 0) notes.push(`${res.skippedUnrated} 张待本地分级`)
          if (res.skippedOpen > 0) notes.push(`${res.skippedOpen} 张已在队列中`)
          toast.show(notes.length > 0 ? `暂无法排入看图（${notes.join('，')}）` : '没有可交给诺诺看的图片')
        }
      } catch (err) {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
      } finally {
        lookBusy.value = false
      }
    }
    return {
      gallery,
      suggest,
      tagsStore,
      showSuggestActions,
      transfer,
      thumbs,
      more,
      canCompare,
      compareLabel,
      blurR18,
      busy,
      lookBusy,
      colorOf,
      categoryName,
      thumbUrl,
      onRemove,
      onR18,
      compareSelected,
      askNono,
      lookSelected,
      ...suggestInput
    }
  }
})
