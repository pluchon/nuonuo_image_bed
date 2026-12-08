import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { AI_TEXT_MAX, AI_TITLE_MAX, type AiMessageVO, type AiReferencePreview, type AiSearchScope } from '@shared/api'
import { fetchReferencePreviews, onAiCompaction, onAiStream } from '@/api/ai'
import { thumbUrl } from '@/api/gallery'
import { onRatingR18 } from '@/api/rating'
import ConfirmDialog from '@/components/dialogs/ConfirmDialog.vue'
import NonoArt from '@/components/nono/NonoArt.vue'
import { useAssistantStore } from '@/stores/assistant'
import { useLibraryStore } from '@/stores/library'
import { useToastStore } from '@/stores/toast'
import { useViewerStore } from '@/stores/viewer'
import { ICON } from '@/theme/icons'
import { actionIconPath, splitActionSummary, visibleTimelineBlocks } from '@/utils/actionDisplay'
import AttachmentCard from './AttachmentCard.vue'
import BubbleEditor from './BubbleEditor.vue'
import CategoryProposal from './CategoryProposal.vue'
import ContextMeter from './ContextMeter.vue'
import ImageReferences from './ImageReferences.vue'
import MarkdownBody from './MarkdownBody.vue'
import SearchResultPages from './SearchResultPages.vue'
import { COMPACT_COMMAND, useAssistantActions } from './useAssistantActions'
import { useAssistantComposer } from './useAssistantComposer'
import { useAssistantScroll } from './useAssistantScroll'

// 范围下拉里的一项：分组标题，或一个可选的范围
type DirOption =
  | { key: string; head: true; label: string }
  | { key: string; head: false; label: string; icon: string; ink: string; on: boolean; scope: AiSearchScope | null }

const pad = (n: number): string => String(n).padStart(2, '0')

// 对话记录与回复共用日期格式，按本地日历判断是否跨日、跨年。
export function fmtDay(iso: string, now: Date = new Date()): string {
  const d = new Date(iso)
  if (d.toDateString() === now.toDateString()) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  const md = `${d.getMonth() + 1}月${d.getDate()}日`
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`
}

const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })

// 诺诺助手页（照原型 ai:）：顶栏（标题、新对话、对话记录）、消息列表、输入框（范围、R-18 开关、发送）
export default defineComponent({
  name: 'AssistantView',
  components: { NonoArt, AttachmentCard, ImageReferences, SearchResultPages, ContextMeter, MarkdownBody, BubbleEditor, CategoryProposal, ConfirmDialog },
  setup() {
    const store = useAssistantStore()
    const library = useLibraryStore()
    const viewer = useViewerStore()
    const toast = useToastStore()

    onBeforeUnmount(onAiCompaction((id, active) => {
      if (store.currentId === id) store.compacting = active
    }))
    onBeforeUnmount(onAiStream((ev) => store.handleStreamEvent(ev)))

    const previews = ref(new Map<number, AiReferencePreview>())
    const loadingPreviewIds = ref<Set<number>>(new Set())
    const previewRevision = ref(0)
    const previewIds = computed(() => [...new Set([
      ...store.references.map((r) => r.imageId),
      ...store.messages.flatMap((m) => m.references?.map((r) => r.imageId) ?? [])
    ])].sort((a, b) => a - b).join(','))
    watch([previewIds, previewRevision], async ([ids], oldVal, onCleanup) => {
      let active = true
      onCleanup(() => { active = false })
      if (!ids) {
        previews.value = new Map()
        loadingPreviewIds.value = new Set()
        return
      }
      const idList = ids.split(',').map(Number)
      const revisionChanged = Boolean(oldVal && oldVal[1] !== previewRevision.value)
      const pending = revisionChanged || previews.value.size === 0
        ? idList
        : idList.filter((id) => !previews.value.has(id))
      loadingPreviewIds.value = new Set(pending)
      const list = await fetchReferencePreviews(idList).catch(() => null)
      if (active) {
        previews.value = new Map(list ? list.map((r) => [r.imageId, r]) : [])
        loadingPreviewIds.value = new Set()
      }
    }, { immediate: true })

    const inputRef = ref<HTMLTextAreaElement | null>(null)
    const paneRef = ref<HTMLElement | null>(null)
    const histList = ref<HTMLElement | null>(null)
    // 打开着的弹出：对话记录 / 范围下拉 / “+”菜单
    const menu = ref<'hist' | 'dir' | 'plus' | null>(null)
    // 对话记录里的右键菜单（渲染在面板层避免父级 backdrop-filter 阻断子层模糊）
    const ctx = ref<{ id: number; top: number; left: number; caretLeft: number } | null>(null)
    const renaming = ref<number | null>(null)
    const renameDraft = ref('')

    const title = computed(() => (store.ready === false ? '诺诺助手' : (store.current?.title ?? '新对话')))
    const isEmpty = computed(() => store.messages.length === 0 && !store.waiting && !store.loadingMessages)
    const hasRunningAction = computed(() => store.streamingBlocks.some((b) => b.type === 'action' && b.status === 'running'))
    const ctxPinned = computed(() => store.conversations.find((c) => c.id === ctx.value?.id)?.pinned ?? false)

    // 范围下拉：全部类目录与已整理图片、全部类目录，以及可单独选择的类目录
    const dirOptions = computed<DirOption[]>(() => {
      const ov = library.overview
      const out: DirOption[] = [
        { key: 'organized', head: false, label: '全部类目录与已整理图片', icon: ICON.spark, ink: 'var(--a)', on: store.scope?.kind === 'organized', scope: { kind: 'organized' } },
        { key: 'all', head: false, label: '全部类目录', icon: ICON.img, ink: 'var(--a)', on: store.scope === null, scope: null }
      ]
      if (ov?.categories.length) {
        out.push({ key: 'h-cat', head: true, label: '类目录' })
        for (const c of ov.categories) {
          const scope: AiSearchScope = { kind: 'category', name: c.name }
          out.push({ key: `c${c.name}`, head: false, label: c.name, icon: ICON.heartFolder, ink: 'var(--c-i-C25B85)', on: store.scope?.kind === 'category' && store.scope.name === c.name, scope })
        }
      }
      return out
    })
    const scopeLabel = computed(() =>
      store.scope?.kind === 'organized' ? '全部类目录与已整理图片' : store.scope?.kind === 'category' ? store.scope.name : '全部类目录'
    )
    watch(
      () => library.overview?.categories,
      (categories) => {
        if (!categories || store.scope?.kind !== 'category') return
        const top = store.scope.name.split(/[\\/]/).find(Boolean)
        if (!top || !categories.some((c) => c.name === top)) store.scope = null
      }
    )

    const toggleMenu = (which: 'hist' | 'dir' | 'plus'): void => {
      menu.value = menu.value === which ? null : which
      ctx.value = null
    }
    watch(menu, (m) => {
      if (m !== 'hist') ctx.value = null
    })
    const closeMenus = (): void => {
      menu.value = null
      ctx.value = null
    }
    const onDocDown = (e: MouseEvent): void => {
      const target = e.target as HTMLElement | null
      if (ctx.value && e.button === 0 && !target?.closest('.assistant__ctx')) ctx.value = null
      if (menu.value && !target?.closest('[data-ai-menu]')) closeMenus()
    }
    const pickScope = (scope: AiSearchScope | null): void => {
      store.scope = scope
      menu.value = null
    }

    const scroll = useAssistantScroll(store)
    let readRef = { reading: false, cancelRead: () => {} }
    let composingRef = { value: false }

    const actions = useAssistantActions({
      store,
      viewer,
      toast,
      inputRef,
      menu,
      ctx,
      renaming,
      stickToBottom: scroll.stickToBottom,
      scrollToEnd: scroll.scrollToEnd,
      closeMenus,
      isReading: () => readRef.reading,
      cancelRead: () => readRef.cancelRead(),
      isComposing: () => composingRef.value
    })

    const composer = useAssistantComposer({
      store,
      viewer,
      toast,
      inputRef,
      menu,
      ctx,
      renaming,
      editingId: actions.editingId,
      pendingRecall: actions.pendingRecall,
      previewRevision,
      compactCommand: COMPACT_COMMAND,
      hasCompactSuggestion: actions.hasCompactSuggestion,
      selectCompact: actions.selectCompact,
      closeMenus
    })

    readRef = {
      get reading() { return composer.reading.value },
      cancelRead: composer.cancelRead
    }
    composingRef = composer.composing

    const onNewChat = async (): Promise<void> => {
      if (store.waiting || store.changingTurn) return
      closeMenus()
      if (store.currentId === null && store.messages.length === 0) {
        await store.newChat()
        inputRef.value?.focus()
        return
      }
      composer.cancelRead()
      actions.picked.value = null
      await store.newChat()
      inputRef.value?.focus()
    }
    const openChat = async (id: number): Promise<void> => {
      if (store.waiting || store.changingTurn) return
      if (store.currentId !== id) composer.cancelRead()
      closeMenus()
      actions.picked.value = null
      await store.open(id)
    }

    // 右键：菜单出现在这一行下面并贴合助手面板坐标
    const openCtx = (id: number, e: MouseEvent): void => {
      const row = e.currentTarget as HTMLElement
      const pane = paneRef.value?.getBoundingClientRect()
      const rowRect = row.getBoundingClientRect()
      if (!pane) return
      const menuW = 152
      const menuH = 122
      const padEdge = 12
      const anchorX = e.clientX > 0 ? e.clientX - pane.left : rowRect.left - pane.left + 44
      const left = Math.max(padEdge, Math.min(pane.width - menuW - padEdge, Math.round(anchorX - 36)))
      const rawTop = Math.round(rowRect.bottom - pane.top + 8)
      const top = Math.max(padEdge, Math.min(pane.height - menuH - padEdge, rawTop))
      const caretLeft = Math.max(16, Math.min(menuW - 28, Math.round(anchorX - left - 6)))
      ctx.value = { id, top, left, caretLeft }
    }
    const startRename = async (): Promise<void> => {
      const c = store.conversations.find((x) => x.id === ctx.value?.id)
      ctx.value = null
      if (!c) return
      renaming.value = c.id
      renameDraft.value = c.title
      await nextTick()
      const input = document.querySelector<HTMLInputElement>('.assistant__rename-input')
      input?.focus()
      input?.select()
    }
    const saveRename = async (id: number): Promise<void> => {
      if (renaming.value !== id) return
      renaming.value = null
      await store.rename(id, renameDraft.value)
    }
    const ctxPin = async (): Promise<void> => {
      const id = ctx.value?.id
      ctx.value = null
      if (id !== undefined) await store.togglePin(id)
    }
    const ctxDelete = async (): Promise<void> => {
      const id = ctx.value?.id
      ctx.value = null
      if (id !== undefined) await store.remove(id)
    }

    onMounted(() => {
      document.addEventListener('mousedown', onDocDown)
      void store.refreshResults()
      void store.enter().then(() => {
        scroll.stickToBottom.value = true
        void scroll.scrollToEnd(true)
        inputRef.value?.focus()
      })
    })
    onBeforeUnmount(onRatingR18(() => {
      previews.value = new Map()
      previewRevision.value++
      void store.refreshResults()
    }))
    onBeforeUnmount(() => {
      document.removeEventListener('mousedown', onDocDown)
    })

    return {
      ...actions,
      ...composer,
      ...scroll,
      store,
      previews,
      loadingPreviewIds,
      previewRevision,
      inputRef,
      paneRef,
      histList,
      menu,
      ctx,
      ctxPinned,
      renaming,
      renameDraft,
      title,
      isEmpty,
      hasRunningAction,
      dirOptions,
      scopeLabel,
      titleMax: AI_TITLE_MAX,
      textMax: AI_TEXT_MAX,
      starPath: ICON.spark,
      folderIcon: ICON.folder,
      lockIcon: ICON.lock,
      copyPath: 'M8 8h11v13H8zM5 16H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v1',
      checkPath: 'M5 12.5l4.5 4.5L19 7.5',
      upPath: 'M7 10v12M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z',
      downPath: 'M17 14V2M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z',
      fmtDay,
      cacheRate: (usage: AiMessageVO['cacheUsage']): string => (usage ? percent.format(usage.cachedTokens / usage.inputTokens) : '—'),
      toggleMenu,
      pickScope,
      onNewChat,
      openChat,
      openCtx,
      startRename,
      saveRename,
      ctxPin,
      ctxDelete,
      thumbUrl,
      actionIconPath,
      splitActionSummary,
      visibleTimelineBlocks
    }
  }
})
