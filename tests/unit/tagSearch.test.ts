import { nextTick, ref, type Ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import type { TagVO } from '@shared/api'
import { filterTagsByQuery, matchesTagQuery } from '../../src/renderer/src/utils/tagSearch'

const TAG_SUGGEST_MOD = '../../src/renderer/src/composables/useTagInputSuggest'

interface MockKeyEvent {
  key: string
  isComposing: boolean
  keyCode: number
  preventDefault: () => void
  stopPropagation: () => void
}

interface MockInputEvent {
  target: { value: string }
}

interface TagSuggestItem {
  tag: TagVO
  alias: string
}

interface TagInputSuggestState {
  draft: Ref<string>
  kindOpen: Ref<boolean>
  activeIndex: Ref<number>
  exact: Ref<TagVO | undefined>
  shownCategoryId: Ref<number>
  suggestions: Ref<TagSuggestItem[]>
  suggOpen: Ref<boolean>
  onInput: (e: MockInputEvent) => void
  pickKind: (id: number) => void
  onKeydown: (e: MockKeyEvent) => void
}

interface TagInputSuggestModule {
  buildTagSuggestions: (tags: readonly TagVO[], rawQuery: string, excludeIds?: readonly number[], limit?: number) => TagSuggestItem[]
  useTagInputSuggest: (options: {
    tags: () => readonly TagVO[]
    defaultCategoryId: () => number | undefined
    findExact: (name: string) => TagVO | undefined
    excludeIds: () => readonly number[]
    disabled?: () => boolean
    busy?: Ref<boolean>
    onSubmit: (name: string, categoryId?: number) => Promise<boolean>
  }) => TagInputSuggestState
}

async function loadTagInputSuggest(): Promise<TagInputSuggestModule> {
  return (await import(TAG_SUGGEST_MOD)) as TagInputSuggestModule
}

interface MockTag {
  id: number
  name: string
  count: number
}

const SAMPLE_TAGS: MockTag[] = [
  { id: 1, name: '星空背景', count: 20 },
  { id: 2, name: '粉发', count: 16 },
  { id: 3, name: '绿发', count: 12 },
  { id: 4, name: '崩坏：星穹铁道', count: 10 },
  { id: 5, name: '东方Project', count: 8 },
  { id: 6, name: '长发', count: 7 },
  { id: 7, name: '女仆', count: 5 },
  { id: 8, name: 'xingkong 测试', count: 2 }
]

describe('tagSearch', () => {
  it('空查询或纯空格返回原始标签列表', () => {
    expect(filterTagsByQuery(SAMPLE_TAGS, '')).toEqual(SAMPLE_TAGS)
    expect(filterTagsByQuery(SAMPLE_TAGS, '   ')).toEqual(SAMPLE_TAGS)
  })

  it('支持中文直接匹配与英文大小写不敏感匹配', () => {
    expect(filterTagsByQuery(SAMPLE_TAGS, '星穹').map((t) => t.id)).toEqual([4])
    expect(filterTagsByQuery(SAMPLE_TAGS, 'project').map((t) => t.id)).toEqual([5])
  })

  it('支持全拼、空格分词拼音、首字母简拼及 ü->v 转换', () => {
    expect(filterTagsByQuery(SAMPLE_TAGS, 'fenfa').map((t) => t.id)).toEqual([2])
    expect(filterTagsByQuery(SAMPLE_TAGS, 'xing kong').map((t) => t.id)).toEqual([8, 1])
    expect(filterTagsByQuery(SAMPLE_TAGS, 'bhxqtd').map((t) => t.id)).toEqual([4])
    expect(filterTagsByQuery(SAMPLE_TAGS, 'lvfa').map((t) => t.id)).toEqual([3])
    expect(filterTagsByQuery(SAMPLE_TAGS, 'nvpu').map((t) => t.id)).toEqual([7])
  })

  it('支持多音字与中英混输匹配', () => {
    expect(matchesTagQuery('长发', 'changfa')).toBe(true)
    expect(matchesTagQuery('长发', 'zhangfa')).toBe(true)
    expect(matchesTagQuery('东方Project', 'dfpr')).toBe(true)
    expect(matchesTagQuery('崩坏：星穹铁道', '星qiong')).toBe(true)
  })

  it('按原文前缀 > 原文子串 > 拼音匹配分级排序并保留同级相对顺序', () => {
    const result = filterTagsByQuery(SAMPLE_TAGS, 'xingkong')
    expect(result.map((t) => t.id)).toEqual([8, 1])
  })
})

const CATALOG_TAGS: TagVO[] = [
  { id: 1, name: '星空背景', categoryId: 1, aliases: ['星海', 'nightsky'], count: 20 },
  { id: 2, name: '初音未来', categoryId: 2, aliases: ['葱娘', 'miku'], count: 30 },
  { id: 3, name: '行空', categoryId: 1, aliases: [], count: 25 },
  { id: 4, name: '粉发', categoryId: 3, aliases: ['樱花粉'], count: 15 },
  { id: 5, name: '女仆', categoryId: 3, aliases: ['maid'], count: 10 },
  { id: 6, name: '星穹铁道', categoryId: 4, aliases: ['崩铁'], count: 12 },
  { id: 7, name: '星夜', categoryId: 1, aliases: [], count: 8 }
]

const makeKeyEvent = (key: string, extra: Partial<MockKeyEvent> = {}): MockKeyEvent => ({
  key,
  isComposing: false,
  keyCode: 0,
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
  ...extra
})

describe('buildTagSuggestions', () => {
  it('空查询或 limit<=0 返回空数组', async () => {
    const { buildTagSuggestions } = await loadTagInputSuggest()
    expect(buildTagSuggestions(CATALOG_TAGS, '')).toEqual([])
    expect(buildTagSuggestions(CATALOG_TAGS, '   ')).toEqual([])
    expect(buildTagSuggestions(CATALOG_TAGS, 'xing', [], 0)).toEqual([])
  })

  it('同时支持标签名与别名的拼音/简拼检索，并按前缀 > 子串 > 拼音与次数排序', async () => {
    const { buildTagSuggestions } = await loadTagInputSuggest()
    // 别名拼音匹配：congn -> 初音未来（别名 葱娘）
    const byAliasPinyin = buildTagSuggestions(CATALOG_TAGS, 'congn')
    expect(byAliasPinyin.map((s) => ({ id: s.tag.id, alias: s.alias }))).toEqual([
      { id: 2, alias: '葱娘' }
    ])

    // 别名原文前缀 miku（tier 0）优先于拼音匹配 maid（tier 2）
    const byAliasExact = buildTagSuggestions(CATALOG_TAGS, 'mi')
    expect(byAliasExact.map((s) => ({ id: s.tag.id, alias: s.alias }))).toEqual([
      { id: 2, alias: 'miku' },
      { id: 5, alias: 'maid' }
    ])

    // 全拼 xingkong：同为拼音匹配，按使用次数降序（行空 25 > 星空背景 20）
    const byNamePinyin = buildTagSuggestions(CATALOG_TAGS, 'xingkong')
    expect(byNamePinyin.map((s) => s.tag.id)).toEqual([3, 1])

    // 别名星海 + 标签名星空背景/星穹铁道/星夜：原文前缀优先于拼音，且单标签只保留最高优一条
    const mixed = buildTagSuggestions(CATALOG_TAGS, 'xing')
    expect(mixed.map((s) => s.tag.id)).toEqual([3, 1, 6, 7])
  })

  it('过滤已存在标签并限制最大候选数', async () => {
    const { buildTagSuggestions } = await loadTagInputSuggest()
    const res = buildTagSuggestions(CATALOG_TAGS, 'x', [3, 6], 2)
    expect(res.map((s) => s.tag.id)).toEqual([1, 7])

    const limited = buildTagSuggestions(CATALOG_TAGS, 'x', [3, 6], 1)
    expect(limited.map((s) => s.tag.id)).toEqual([1])
  })
})

describe('useTagInputSuggest', () => {
  const findExact = (name: string): TagVO | undefined => {
    const lower = name.trim().toLowerCase()
    if (!lower) return undefined
    return CATALOG_TAGS.find((t) => t.name.toLowerCase() === lower) ?? CATALOG_TAGS.find((t) => t.aliases.some((a) => a.toLowerCase() === lower))
  }

  it('支持上下键循环选中、回车应用候选项或提交自定义新标签', async () => {
    const { useTagInputSuggest } = await loadTagInputSuggest()
    const onSubmit = vi.fn(async () => true)
    const busy = ref(false)
    const state = useTagInputSuggest({
      tags: () => CATALOG_TAGS,
      defaultCategoryId: () => 1,
      findExact,
      excludeIds: () => [],
      busy,
      onSubmit
    })

    state.onInput({ target: { value: 'xing' } })
    await nextTick()
    expect(state.suggestions.value.map((s) => s.tag.id)).toEqual([3, 1, 6, 7])
    expect(state.activeIndex.value).toBe(-1)

    // 未高亮直接回车时，按自定义输入提交并带入选中分类
    state.pickKind(4)
    state.onKeydown(makeKeyEvent('Enter'))
    await nextTick()
    expect(onSubmit).toHaveBeenCalledWith('xing', 4)
    expect(state.draft.value).toBe('')

    // 下键/上键循环选词后回车，直接应用候选标签
    state.onInput({ target: { value: 'xing' } })
    await nextTick()
    state.onKeydown(makeKeyEvent('ArrowDown'))
    expect(state.activeIndex.value).toBe(0)
    state.onKeydown(makeKeyEvent('ArrowDown'))
    expect(state.activeIndex.value).toBe(1)
    state.onKeydown(makeKeyEvent('ArrowUp'))
    expect(state.activeIndex.value).toBe(0)
    state.onKeydown(makeKeyEvent('ArrowUp'))
    expect(state.activeIndex.value).toBe(3)
    state.onKeydown(makeKeyEvent('ArrowDown'))
    expect(state.activeIndex.value).toBe(0)
    state.onKeydown(makeKeyEvent('Enter'))
    await nextTick()
    expect(onSubmit).toHaveBeenLastCalledWith('行空', undefined)
  })

  it('Escape 先收起分类/联想弹窗再清空输入，且输入法合成中不触发', async () => {
    const { useTagInputSuggest } = await loadTagInputSuggest()
    const onSubmit = vi.fn(async () => true)
    const state = useTagInputSuggest({
      tags: () => CATALOG_TAGS,
      defaultCategoryId: () => 1,
      findExact,
      excludeIds: () => [],
      onSubmit
    })

    state.onInput({ target: { value: 'xing' } })
    await nextTick()
    expect(state.suggOpen.value).toBe(true)

    // 输入法合成中（isComposing / keyCode 229）不误触
    state.onKeydown(makeKeyEvent('Escape', { isComposing: true }))
    state.onKeydown(makeKeyEvent('Enter', { keyCode: 229 }))
    expect(state.suggOpen.value).toBe(true)
    expect(state.draft.value).toBe('xing')
    expect(onSubmit).not.toHaveBeenCalled()

    // 首次 Escape 收起联想弹窗
    state.onKeydown(makeKeyEvent('Escape'))
    expect(state.suggOpen.value).toBe(false)
    expect(state.draft.value).toBe('xing')

    // 再次 Escape 清空草稿
    state.onKeydown(makeKeyEvent('Escape'))
    expect(state.draft.value).toBe('')
  })

  it('精确命中已有标签名或别名时锁定其所属分类', async () => {
    const { useTagInputSuggest } = await loadTagInputSuggest()
    const state = useTagInputSuggest({
      tags: () => CATALOG_TAGS,
      defaultCategoryId: () => 1,
      findExact,
      excludeIds: () => [],
      onSubmit: async () => true
    })

    state.pickKind(3)
    expect(state.shownCategoryId.value).toBe(3)

    state.onInput({ target: { value: 'miku' } })
    expect(state.exact.value?.id).toBe(2)
    expect(state.shownCategoryId.value).toBe(2)
  })
})
