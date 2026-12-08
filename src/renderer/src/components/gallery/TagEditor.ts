import { computed, defineComponent, ref, watch, type PropType } from 'vue'
import { TAGS_PER_IMAGE, type ImageTagVO } from '@shared/api'
import { useTagInputSuggest } from '@/composables/useTagInputSuggest'
import { useGalleryStore } from '@/stores/gallery'
import { useTagsStore } from '@/stores/tags'

// 一张图的标签：列出已有的（可移除），下面一行加标签——选分类、输入、按名字和别名给出候选（支持拼音与键盘选词）
export default defineComponent({
  name: 'TagEditor',
  props: {
    tags: { type: Array as PropType<ImageTagVO[]>, required: true },
    // 换了一张图时清掉输入
    imageId: { type: Number, required: true }
  },
  setup(props) {
    const gallery = useGalleryStore()
    const tagsStore = useTagsStore()
    const busy = ref(false)
    const full = computed(() => props.tags.length >= TAGS_PER_IMAGE)

    const suggestInput = useTagInputSuggest({
      tags: () => tagsStore.tags,
      defaultCategoryId: () => tagsStore.defaultCategoryId,
      findExact: (name) => tagsStore.findExact(name),
      excludeIds: () => props.tags.map((t) => t.id),
      disabled: () => full.value,
      busy,
      onSubmit: async (text, categoryId) => {
        const matched = tagsStore.findExact(text)
        if (props.tags.some((t) => t.name.toLowerCase() === text.toLowerCase() || (matched && t.id === matched.id))) {
          return true
        }
        busy.value = true
        const ok = await gallery.addTag(text, categoryId)
        busy.value = false
        return ok
      }
    })

    watch(
      () => props.imageId,
      () => {
        suggestInput.reset()
      }
    )

    const colorOf = (id: number) => tagsStore.colorOf(id)
    const categoryName = (id: number): string => tagsStore.categoryById(id)?.name ?? ''

    const onRemove = async (tagId: number): Promise<void> => {
      busy.value = true
      await gallery.removeTag(tagId)
      busy.value = false
    }

    return {
      tagsStore,
      busy,
      full,
      max: TAGS_PER_IMAGE,
      colorOf,
      categoryName,
      onRemove,
      ...suggestInput
    }
  }
})
