import { computed, getCurrentInstance, nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { TagVO } from '@shared/api'
import { filterTagsByQuery } from '../utils/tagSearch'

export const TAG_SUGGEST_LIMIT = 5

export interface TagSuggestItem {
  tag: TagVO
  alias: string
}

/**
 * 按查询词过滤并排序标签候选（同时支持标签名与别名、原文与拼音/简拼）。
 * 排序优先级：原文前缀 > 原文子串 > 拼音/简拼匹配；同优先级按使用次数降序。
 */
export function buildTagSuggestions(
  tags: readonly TagVO[],
  rawQuery: string,
  excludeIds: readonly number[] = [],
  limit = TAG_SUGGEST_LIMIT
): TagSuggestItem[] {
  const q = rawQuery.trim()
  if (!q || limit <= 0) {
    return []
  }
  const exclude = new Set(excludeIds)
  const sorted = [...tags]
    .filter((t) => !exclude.has(t.id))
    .sort((a, b) => b.count - a.count || a.id - b.id)

  const candidates: Array<{ name: string; tag: TagVO; alias: string }> = []
  for (const tag of sorted) {
    candidates.push({ name: tag.name, tag, alias: '' })
    for (const alias of tag.aliases) {
      if (alias.trim()) {
        candidates.push({ name: alias, tag, alias })
      }
    }
  }

  const ranked = filterTagsByQuery(candidates, q)
  const seen = new Set<number>()
  const result: TagSuggestItem[] = []
  for (const entry of ranked) {
    if (seen.has(entry.tag.id)) continue
    seen.add(entry.tag.id)
    result.push({ tag: entry.tag, alias: entry.alias })
    if (result.length >= limit) break
  }
  return result
}

export interface UseTagInputSuggestOptions {
  tags: () => readonly TagVO[]
  defaultCategoryId: () => number | undefined
  findExact: (name: string) => TagVO | undefined
  excludeIds: () => readonly number[]
  disabled?: () => boolean
  busy?: Ref<boolean>
  onSubmit: (name: string, categoryId?: number) => Promise<boolean>
}

/**
 * 标签输入联想、分类选择与键盘上下选词通用逻辑（供 TagEditor 与 BatchPanel 复用）。
 */
export function useTagInputSuggest(options: UseTagInputSuggestOptions) {
  const draft = ref('')
  const kindOpen = ref(false)
  const pickedCategory = ref<number | undefined>(undefined)
  const suggDismissed = ref(false)
  const activeIndex = ref(-1)
  const addRef = ref<HTMLElement | null>(null)
  const suggListRef = ref<HTMLElement | null>(null)

  const exact = computed(() => options.findExact(draft.value))
  const shownCategoryId = computed(
    () => exact.value?.categoryId ?? pickedCategory.value ?? options.defaultCategoryId() ?? 0
  )
  const suggestions = computed<TagSuggestItem[]>(() =>
    options.disabled?.()
      ? []
      : buildTagSuggestions(options.tags(), draft.value, options.excludeIds())
  )
  const suggOpen = computed(
    () => suggestions.value.length > 0 && !kindOpen.value && !suggDismissed.value
  )

  const scrollActiveIntoView = async (): Promise<void> => {
    await nextTick()
    suggListRef.value?.querySelector<HTMLElement>('[data-sugg-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }

  watch(suggestions, () => {
    activeIndex.value = -1
  })

  const onInput = (e: Event): void => {
    draft.value = (e.target as HTMLInputElement).value
    suggDismissed.value = false
    activeIndex.value = -1
  }

  const onFocus = (): void => {
    if (draft.value.trim()) {
      suggDismissed.value = false
    }
  }

  const toggleKind = (): void => {
    if (!exact.value) {
      kindOpen.value = !kindOpen.value
    }
  }

  const pickKind = (id: number): void => {
    pickedCategory.value = id
    kindOpen.value = false
  }

  const setActiveIndex = (index: number): void => {
    activeIndex.value = index
  }

  const submit = async (rawName: string): Promise<void> => {
    const text = rawName.trim()
    if (!text || options.disabled?.() || options.busy?.value) {
      return
    }
    const matched = options.findExact(text)
    const ok = await options.onSubmit(text, matched ? undefined : shownCategoryId.value)
    if (ok) {
      draft.value = ''
      activeIndex.value = -1
      suggDismissed.value = false
      kindOpen.value = false
    }
  }

  const pickSuggestion = (name: string): void => {
    void submit(name)
  }

  const onKeydown = (e: KeyboardEvent): void => {
    if (e.isComposing || e.keyCode === 229) {
      if (e.key === 'Escape') {
        e.stopPropagation()
      }
      return
    }
    const len = suggestions.value.length
    if (e.key === 'ArrowDown') {
      if (len > 0 && !kindOpen.value) {
        e.preventDefault()
        if (suggDismissed.value) {
          suggDismissed.value = false
          activeIndex.value = 0
        } else {
          activeIndex.value = activeIndex.value < 0 ? 0 : (activeIndex.value + 1) % len
        }
        void scrollActiveIntoView()
      }
      return
    }
    if (e.key === 'ArrowUp') {
      if (len > 0 && !kindOpen.value) {
        e.preventDefault()
        if (suggDismissed.value) {
          suggDismissed.value = false
          activeIndex.value = len - 1
        } else {
          activeIndex.value = activeIndex.value <= 0 ? len - 1 : activeIndex.value - 1
        }
        void scrollActiveIntoView()
      }
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const chosen =
        suggOpen.value && activeIndex.value >= 0 && activeIndex.value < len
          ? suggestions.value[activeIndex.value].tag.name
          : draft.value
      void submit(chosen)
      return
    }
    if (e.key === 'Escape') {
      e.stopPropagation()
      if (kindOpen.value) {
        e.preventDefault()
        kindOpen.value = false
      } else if (suggOpen.value) {
        e.preventDefault()
        suggDismissed.value = true
        activeIndex.value = -1
      } else if (draft.value) {
        e.preventDefault()
        draft.value = ''
      }
    }
  }

  const reset = (): void => {
    draft.value = ''
    kindOpen.value = false
    suggDismissed.value = false
    activeIndex.value = -1
  }

  const onDocDown = (e: MouseEvent): void => {
    if (addRef.value && !addRef.value.contains(e.target as Node)) {
      kindOpen.value = false
      suggDismissed.value = true
      activeIndex.value = -1
    }
  }

  if (typeof document !== 'undefined' && getCurrentInstance()) {
    document.addEventListener('mousedown', onDocDown)
    onBeforeUnmount(() => document.removeEventListener('mousedown', onDocDown))
  }

  return {
    draft,
    kindOpen,
    activeIndex,
    addRef,
    suggListRef,
    exact,
    shownCategoryId,
    suggestions,
    suggOpen,
    onInput,
    onFocus,
    toggleKind,
    pickKind,
    setActiveIndex,
    pickSuggestion,
    onKeydown,
    reset
  }
}
