import { computed, defineComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useAssistantStore } from '@/stores/assistant'
import { useGalleryStore } from '@/stores/gallery'
import { useLibraryStore } from '@/stores/library'
import { useScanStore } from '@/stores/scan'
import { useSettingsStore } from '@/stores/settings'
import { useTagsStore } from '@/stores/tags'
import { useToastStore } from '@/stores/toast'
import { useViewStore } from '@/stores/view'
import { ICON } from '@/theme/icons'
import { COMMAND_GROUPS, filterCommands, scoreCommand, type CommandGroup, type CommandItem } from '@/utils/commandSearch'
import { matchesTagQuery } from '@/utils/tagSearch'

const RESULT_LIMIT = 24
const GROUP_RANK = new Map<CommandGroup, number>(COMMAND_GROUPS.map((g, i) => [g, i]))
// 拼音匹配得分：低于精确/前缀/连续子串（>=4200），高于离散字符顺序列匹配（<=2000）
const PINYIN_LABEL_SCORE = 3500
const PINYIN_KEYWORD_SCORE = 2800

function filterPaletteCommands(items: readonly CommandItem[], rawQuery: string, limit: number): CommandItem[] {
  const q = rawQuery.trim()
  if (!q) {
    return filterCommands(items, '', limit)
  }
  const scored: Array<{ item: CommandItem; score: number; rank: number; index: number }> = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    let score = scoreCommand(q, item)
    if (score < 4200) {
      if (matchesTagQuery(item.label, q)) {
        score = Math.max(score, PINYIN_LABEL_SCORE)
      } else if (item.keywords?.some((kw) => matchesTagQuery(kw, q))) {
        score = Math.max(score, PINYIN_KEYWORD_SCORE)
      }
    }
    if (score > 0) {
      scored.push({
        item,
        score,
        rank: GROUP_RANK.get(item.group) ?? COMMAND_GROUPS.length,
        index: i
      })
    }
  }
  scored.sort((a, b) => b.score - a.score || a.rank - b.rank || a.index - b.index)
  return scored.slice(0, limit).map((entry) => entry.item)
}

const ICON_NEW_CHAT = 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'
const ICON_MOON = 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z'
const ICON_SUN = 'M12 3v2m0 14v2m9-9h-2M5 12H3m15.4-6.4-1.4 1.4M7 17l-1.4 1.4m0-12.8L7 7m10 10 1.4 1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z'
const ICON_RESCAN = 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7'
const ICON_SETTINGS =
  'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'
const ICON_CHAT = 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'

// 空查询时在总限额内给大分组设保底配额，防止目录/标签过多挤掉对话与操作
const EMPTY_GROUP_CAPS: Record<CommandGroup, number> = {
  视图: 7,
  目录: 5,
  标签: 5,
  对话: 3,
  操作: 4
}

export default defineComponent({
  name: 'CommandPalette',
  props: {
    open: { type: Boolean, required: true }
  },
  emits: ['close'],
  setup(props, { emit }) {
    const viewStore = useViewStore()
    const library = useLibraryStore()
    const tags = useTagsStore()
    const assistant = useAssistantStore()
    const settings = useSettingsStore()
    const scan = useScanStore()
    const gallery = useGalleryStore()
    const toast = useToastStore()

    const query = ref('')
    const activeIndex = ref(0)
    const inputRef = ref<HTMLInputElement | null>(null)
    const listRef = ref<HTMLElement | null>(null)

    let chatsFetchedOnce = false
    let previousFocus: HTMLElement | null = null
    let downOnMask = false

    const allItems = computed<CommandItem[]>(() => {
      const items: CommandItem[] = [
        { id: 'view:all', group: '视图', label: '全部图片', keywords: ['all', 'gallery', '图库', '全部'], icon: ICON.img, run: () => viewStore.show('all') },
        { id: 'view:untagged', group: '视图', label: '还没打标签', keywords: ['untagged', '未打标签', '待整理'], icon: ICON.tag, run: () => viewStore.show('untagged') },
        { id: 'view:recent', group: '视图', label: '最近导入', keywords: ['recent', '最新', '导入'], icon: ICON.clock, run: () => viewStore.show('recent') },
        { id: 'view:r18', group: '视图', label: 'R-18 图', keywords: ['r18', 'nsfw', '分级'], icon: ICON.lock, run: () => viewStore.show('r18') },
        { id: 'view:ai', group: '视图', label: 'AI 建议', keywords: ['ai', 'suggest', '建议'], icon: ICON.bulb, run: () => viewStore.show('ai') },
        { id: 'view:tags', group: '视图', label: '标签管理', keywords: ['tags', 'manage', '标签'], icon: ICON.tag, run: () => viewStore.showTags() },
        { id: 'view:assistant', group: '视图', label: '诺诺助手', keywords: ['assistant', 'nono', 'chat', '诺诺', '助手'], icon: ICON.spark, run: () => viewStore.showAssistant() }
      ]

      for (const s of library.overview?.sources ?? []) {
        items.push({
          id: `dir:src:${s.id}`,
          group: '目录',
          label: s.name,
          keywords: ['源目录', 'source', s.path],
          icon: s.hasChildren && !s.offline ? ICON.folders : ICON.folder,
          run: () => viewStore.showDir({ kind: 'source', id: s.id })
        })
      }
      for (const c of library.overview?.categories ?? []) {
        items.push({
          id: `dir:cat:${c.name}`,
          group: '目录',
          label: c.name,
          keywords: ['类目录', 'category'],
          icon: c.hasChildren ? ICON.heartFolders : ICON.heartFolder,
          run: () => viewStore.showDir({ kind: 'category', name: c.name })
        })
      }

      const sortedTags = [...tags.tags].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'))
      for (const t of sortedTags) {
        const catName = tags.categoryById(t.categoryId)?.name
        items.push({
          id: `tag:${t.id}`,
          group: '标签',
          label: t.name,
          keywords: [...t.aliases, ...(catName ? [catName] : [])],
          icon: ICON.tag,
          run: () => {
            const alreadyAll = viewStore.page === 'gallery' && viewStore.view === 'all'
            viewStore.showTagImages(t.id)
            if (alreadyAll) {
              gallery.resetFilters()
              void gallery.load()
            }
          }
        })
      }

      for (const c of assistant.conversations) {
        items.push({
          id: `chat:${c.id}`,
          group: '对话',
          label: c.title,
          keywords: ['对话', 'chat', 'conversation'],
          icon: ICON_CHAT,
          run: async () => {
            viewStore.showAssistant()
            await assistant.open(c.id)
          }
        })
      }

      const isDark = settings.theme === 'dark'
      items.push(
        {
          id: 'op:new-chat',
          group: '操作',
          label: '新建对话',
          keywords: ['new', 'chat', 'nono', '新对话', '诺诺'],
          icon: ICON_NEW_CHAT,
          run: async () => {
            viewStore.showAssistant()
            await assistant.newChat()
          }
        },
        {
          id: 'op:theme',
          group: '操作',
          label: isDark ? '切换浅色外观' : '切换深色外观',
          keywords: ['theme', 'appearance', 'dark', 'light', '外观', '主题', '浅色', '深色'],
          icon: isDark ? ICON_SUN : ICON_MOON,
          run: () => {
            settings.update({ appearance: isDark ? 'light' : 'dark' }).catch((err: unknown) => {
              toast.show(err instanceof Error ? err.message : String(err), 'error')
            })
          }
        },
        {
          id: 'op:rescan',
          group: '操作',
          label: '重新扫描',
          keywords: ['scan', 'rescan', 'refresh', '扫描'],
          icon: ICON_RESCAN,
          run: () => {
            if (scan.running) {
              toast.show('正在扫描中')
              return
            }
            scan.start(null).catch((err: unknown) => {
              toast.show(err instanceof Error ? err.message : String(err), 'error')
            })
          }
        },
        {
          id: 'op:settings',
          group: '操作',
          label: '打开设置',
          keywords: ['settings', 'preferences', 'config', '设置'],
          icon: ICON_SETTINGS,
          run: () => settings.openDialog()
        }
      )

      return items
    })

    const emptyPresetItems = computed<CommandItem[]>(() => {
      const items = allItems.value
      if (items.length <= RESULT_LIMIT) return items
      const counts: Record<CommandGroup, number> = { 视图: 0, 目录: 0, 标签: 0, 对话: 0, 操作: 0 }
      const picked: CommandItem[] = []
      const overflow: CommandItem[] = []
      for (const item of items) {
        if (counts[item.group] < EMPTY_GROUP_CAPS[item.group]) {
          counts[item.group]++
          picked.push(item)
        } else {
          overflow.push(item)
        }
      }
      if (picked.length < RESULT_LIMIT) {
        picked.push(...overflow.slice(0, RESULT_LIMIT - picked.length))
      }
      return picked
    })

    const results = computed<CommandItem[]>(() => {
      const q = query.value.trim()
      return filterPaletteCommands(q ? allItems.value : emptyPresetItems.value, q, RESULT_LIMIT)
    })

    const scrollActiveIntoView = async (): Promise<void> => {
      await nextTick()
      listRef.value?.querySelector<HTMLElement>('[data-cmd-active="true"]')?.scrollIntoView({ block: 'nearest' })
    }

    watch(results, (list) => {
      if (list.length === 0) {
        activeIndex.value = 0
      } else if (activeIndex.value >= list.length) {
        activeIndex.value = 0
      }
    })

    watch(query, () => {
      activeIndex.value = 0
      void scrollActiveIntoView()
    })

    const close = (): void => {
      emit('close')
    }

    const execute = (item: CommandItem | undefined): void => {
      if (!item) return
      close()
      void Promise.resolve(item.run()).catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
      })
    }

    const onInputKey = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return
      const len = results.value.length
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (len > 0) {
          activeIndex.value = (activeIndex.value + 1) % len
          void scrollActiveIntoView()
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (len > 0) {
          activeIndex.value = (activeIndex.value - 1 + len) % len
          void scrollActiveIntoView()
        }
      } else if (e.key === 'Enter') {
        e.preventDefault()
        execute(results.value[activeIndex.value])
      }
    }

    const onGlobalKey = (e: KeyboardEvent): void => {
      if (!props.open || e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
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

    watch(
      () => props.open,
      async (open) => {
        if (open) {
          previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
          query.value = ''
          activeIndex.value = 0
          if (!library.overview && !library.loading) {
            void library.load()
          }
          if (!tags.loaded) {
            void tags.load().catch(() => undefined)
          }
          if (!chatsFetchedOnce && assistant.conversations.length === 0) {
            chatsFetchedOnce = true
            void assistant.loadConversations()
          }
          await nextTick()
          inputRef.value?.focus()
        } else {
          if (previousFocus && previousFocus.isConnected) {
            previousFocus.focus()
          }
          previousFocus = null
        }
      }
    )

    window.addEventListener('keydown', onGlobalKey, true)
    onBeforeUnmount(() => window.removeEventListener('keydown', onGlobalKey, true))

    return {
      query,
      activeIndex,
      inputRef,
      listRef,
      results,
      execute,
      onInputKey,
      onMaskDown,
      onMaskClick
    }
  }
})
