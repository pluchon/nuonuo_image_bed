import { computed, defineComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { SUGGESTION_REFRESH_MAX, type AiSuggestionVO } from '@shared/api'
import { fetchCategoryPaths } from '@/api/folders'
import { fetchSuggestions } from '@/api/look'
import { useGalleryStore } from '@/stores/gallery'
import { useLookStore } from '@/stores/look'
import { useSuggestStore } from '@/stores/suggest'
import { useToastStore } from '@/stores/toast'
import { ICON } from '@/theme/icons'
import { filterTagsByQuery } from '@/utils/tagSearch'

// 每种建议的图标和名字（照原型 SUGG_ICON / SUGG_KIND）
const ICONS: Record<AiSuggestionVO['kind'], string> = {
  name: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  tag: ICON.tag,
  who: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  work: 'M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2zM4 19V5',
  src: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  dir: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  r18Review: ICON.lock
}
const KINDS: Record<AiSuggestionVO['kind'], string> = { name: '名字', tag: '标签', who: '角色', work: '作品', src: '出处', dir: '放进', r18Review: '分级' }

// “AI 建议”视图里详情面板上的建议卡：采用的名字写进图片名字，标签、角色、作品当标签加上，出处记下来；
// 一张图的建议处理完就离开这个视图（列表刷新后自动选中下一张）
export default defineComponent({
  name: 'AiSuggestCard',
  props: {
    imageId: { type: Number, required: true },
    isR18: Boolean
  },
  setup(props) {
    const gallery = useGalleryStore()
    const look = useLookStore()
    const suggest = useSuggestStore()
    const toast = useToastStore()
    const items = ref<AiSuggestionVO[]>([])
    const busy = ref(false)
    const refreshCount = ref(0)
    const refreshSubmitting = ref(false)
    const refreshing = computed(() => refreshSubmitting.value || look.isActive(props.imageId))
    const exhausted = computed(() => refreshCount.value >= SUGGESTION_REFRESH_MAX)
    const drafts = ref<Record<string, string>>({})
    const editingKey = ref<string | null>(null)
    const editingText = ref('')
    const editInput = ref<HTMLInputElement | HTMLInputElement[] | null>(null)
    const dirPaths = ref<string[]>([])
    const dirHighlight = ref(0)
    const dirNavigated = ref(false)
    const dirPopPlacement = ref<'below' | 'above'>('below')
    const dirPopLeft = ref(0)
    const dirPopTop = ref(0)
    const dirPopBottom = ref(0)
    const dirPopWidth = ref(240)
    const dirPopArrowLeft = ref(48)

    const dirEditing = computed(() => {
      if (!editingKey.value) return null
      return items.value.find((item) => item.key === editingKey.value && item.kind === 'dir') ?? null
    })

    const dirPopStyle = computed(() =>
      dirPopPlacement.value === 'above'
        ? { left: `${dirPopLeft.value}px`, bottom: `${dirPopBottom.value}px`, width: `${dirPopWidth.value}px` }
        : { left: `${dirPopLeft.value}px`, top: `${dirPopTop.value}px`, width: `${dirPopWidth.value}px` }
    )

    const updateDirPopPosition = (): void => {
      const inputEl = Array.isArray(editInput.value) ? editInput.value[0] : editInput.value
      if (!inputEl) return
      const rowEl = (inputEl.closest('.sugg__row') as HTMLElement | null) ?? inputEl
      const rowRect = rowEl.getBoundingClientRect()
      const inputRect = inputEl.getBoundingClientRect()
      const width = Math.max(200, Math.round(rowRect.width))
      const left = Math.max(10, Math.min(window.innerWidth - 10 - width, rowRect.left))
      dirPopWidth.value = width
      dirPopLeft.value = left
      dirPopArrowLeft.value = Math.max(14, Math.min(width - 24, inputRect.left + inputRect.width / 2 - left - 5))
      const spaceBelow = window.innerHeight - rowRect.bottom - 10
      const spaceAbove = rowRect.top - 10
      if (spaceBelow < 180 && spaceAbove > spaceBelow) {
        dirPopPlacement.value = 'above'
        dirPopBottom.value = window.innerHeight - rowRect.top + 8
      } else {
        dirPopPlacement.value = 'below'
        dirPopTop.value = rowRect.bottom + 8
      }
    }

    const filteredDirPaths = computed(() =>
      filterTagsByQuery(
        dirPaths.value.map((name) => ({ name })),
        editingText.value
      ).map((entry) => entry.name)
    )
    watch(filteredDirPaths, () => {
      dirHighlight.value = 0
      dirNavigated.value = false
    })
    let scrollContainer: HTMLElement | null = null
    const bindDirPopListeners = (active: boolean): void => {
      window.removeEventListener('resize', updateDirPopPosition)
      scrollContainer?.removeEventListener('scroll', updateDirPopPosition)
      scrollContainer = null
      if (!active) return
      window.addEventListener('resize', updateDirPopPosition)
      const inputEl = Array.isArray(editInput.value) ? editInput.value[0] : editInput.value
      scrollContainer = inputEl?.closest('.detail-panel') as HTMLElement | null
      scrollContainer?.addEventListener('scroll', updateDirPopPosition, { passive: true })
    }
    watch(dirEditing, async (item) => {
      if (!item) {
        bindDirPopListeners(false)
        return
      }
      await nextTick()
      updateDirPopPosition()
      bindDirPopListeners(true)
    })
    onBeforeUnmount(() => bindDirPopListeners(false))

    const isEditable = (kind: AiSuggestionVO['kind']): boolean => kind !== 'r18Review'

    const load = async (): Promise<void> => {
      const id = props.imageId
      try {
        const list = await fetchSuggestions(id)
        if (props.imageId === id) {
          items.value = list
        }
      } catch (err) {
        if (props.imageId === id) {
          items.value = []
          toast.show(err instanceof Error ? err.message : String(err), 'error')
        }
      }
    }
    const loadRefreshStatus = async (): Promise<void> => {
      const id = props.imageId
      const st = await look.fetchRefreshStatus(id)
      if (props.imageId === id && st) {
        refreshCount.value = st.refreshCount
      }
    }
    watch(
      () => props.imageId,
      () => {
        drafts.value = {}
        editingKey.value = null
        editingText.value = ''
        refreshCount.value = 0
      }
    )
    watch(items, (list) => {
      const keys = new Set(list.map((item) => item.key))
      const next: Record<string, string> = {}
      let changed = false
      for (const [k, v] of Object.entries(drafts.value)) {
        if (keys.has(k)) {
          next[k] = v
        } else {
          changed = true
        }
      }
      if (changed) {
        drafts.value = next
      }
      if (editingKey.value && !keys.has(editingKey.value)) {
        editingKey.value = null
        editingText.value = ''
      }
    })
    watch(
      [() => props.imageId, () => props.isR18],
      () => {
        void load()
        void loadRefreshStatus()
      },
      { immediate: true }
    )
    watch(
      [() => props.imageId, () => look.isActive(props.imageId)],
      ([id, active], [prevId, wasActive]) => {
        if (id === prevId && wasActive && !active) {
          void load()
          void loadRefreshStatus()
        }
      }
    )
    watch(
      () => suggest.revision,
      () => {
        void load()
      }
    )

    const startEdit = async (g: AiSuggestionVO): Promise<void> => {
      if (busy.value || refreshing.value || !isEditable(g.kind)) {
        return
      }
      editingKey.value = g.key
      editingText.value = drafts.value[g.key] ?? g.value
      dirHighlight.value = 0
      dirNavigated.value = false
      if (g.kind === 'dir') {
        void fetchCategoryPaths(true)
          .then((list) => {
            if (editingKey.value === g.key) {
              dirPaths.value = list
            }
          })
          .catch(() => undefined)
      }
      await nextTick()
      const el = Array.isArray(editInput.value) ? editInput.value[0] : editInput.value
      el?.focus()
      el?.select()
      if (g.kind === 'dir') {
        updateDirPopPosition()
      }
    }

    const onEditInput = (g: AiSuggestionVO): void => {
      if (g.kind === 'dir') {
        dirNavigated.value = false
      }
    }

    const onDirArrow = (e: KeyboardEvent, g: AiSuggestionVO, delta: -1 | 1): void => {
      if (g.kind !== 'dir' || filteredDirPaths.value.length === 0) return
      e.preventDefault()
      const len = filteredDirPaths.value.length
      if (!dirNavigated.value) {
        dirNavigated.value = true
        dirHighlight.value = delta > 0 ? 0 : len - 1
      } else {
        dirHighlight.value = (dirHighlight.value + delta + len) % len
      }
    }

    const onDirHover = (idx: number): void => {
      dirHighlight.value = idx
      dirNavigated.value = true
    }

    const pickDirCandidate = (g: AiSuggestionVO, path: string): void => {
      editingText.value = path
      dirNavigated.value = false
      commitDraft(g)
    }

    const commitDraft = (g: AiSuggestionVO): void => {
      if (editingKey.value !== g.key) {
        return
      }
      const trimmed = editingText.value.trim()
      const next = { ...drafts.value }
      if (!trimmed || trimmed === g.value) {
        delete next[g.key]
      } else {
        next[g.key] = trimmed
      }
      drafts.value = next
      editingKey.value = null
      editingText.value = ''
    }

    const cancelEdit = (): void => {
      editingKey.value = null
      editingText.value = ''
    }

    // 处理完一项：剩下的显示出来；改了名字、标签要刷新详情和列表（处理完的图会离开列表）
    const after = async (left: AiSuggestionVO[]): Promise<void> => {
      items.value = left
      await gallery.afterEdit()
    }
    const run = async (fn: () => Promise<AiSuggestionVO[]>, onDone?: () => void): Promise<void> => {
      busy.value = true
      try {
        const left = await fn()
        onDone?.()
        await after(left)
      } catch (err) {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
        await load()
      } finally {
        busy.value = false
      }
    }

    const decide = (key: string, accept: boolean): Promise<void> => {
      if (editingKey.value === key) {
        const active = items.value.find((item) => item.key === key)
        if (active) commitDraft(active)
      }
      const override = accept ? drafts.value[key] : undefined
      return run(
        () => suggest.decideItem(props.imageId, key, accept, override),
        () => {
          if (key in drafts.value) {
            const next = { ...drafts.value }
            delete next[key]
            drafts.value = next
          }
        }
      )
    }

    const confirmEdit = (g: AiSuggestionVO): Promise<void> => {
      commitDraft(g)
      return decide(g.key, true)
    }

    const onEditEnter = (e: KeyboardEvent, g: AiSuggestionVO): void => {
      if (e.isComposing) return
      e.preventDefault()
      e.stopPropagation()
      if (g.kind === 'dir' && dirNavigated.value) {
        const picked = filteredDirPaths.value[dirHighlight.value]
        if (picked) {
          editingText.value = picked
          dirNavigated.value = false
          commitDraft(g)
          return
        }
      }
      void confirmEdit(g)
    }

    const onEditEscape = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      e.preventDefault()
      e.stopPropagation()
      cancelEdit()
    }

    const acceptAll = (): Promise<void> => {
      if (editingKey.value !== null) {
        const active = items.value.find((item) => item.key === editingKey.value)
        if (active) commitDraft(active)
      }
      const overrides = Object.keys(drafts.value).length ? { ...drafts.value } : undefined
      return run(
        () => suggest.acceptAll(props.imageId, overrides),
        () => {
          drafts.value = {}
        }
      )
    }

    const refresh = async (): Promise<void> => {
      if (busy.value || refreshing.value || exhausted.value || props.isR18) {
        return
      }
      refreshSubmitting.value = true
      try {
        const st = await look.refreshSuggestion(props.imageId)
        if (st) {
          refreshCount.value = st.refreshCount
        }
      } finally {
        refreshSubmitting.value = false
      }
    }

    return {
      items,
      busy,
      refreshing,
      exhausted,
      drafts,
      editingKey,
      editingText,
      editInput,
      dirEditing,
      dirPopPlacement,
      dirPopStyle,
      dirPopArrowLeft,
      filteredDirPaths,
      dirHighlight,
      dirNavigated,
      isEditable,
      startEdit,
      onEditInput,
      onDirArrow,
      onDirHover,
      pickDirCandidate,
      commitDraft,
      cancelEdit,
      confirmEdit,
      onEditEnter,
      onEditEscape,
      decide,
      acceptAll,
      refresh,
      icons: ICONS,
      kinds: KINDS,
      starPath: ICON.spark,
      heartFolderIcon: ICON.heartFolder
    }
  }
})
