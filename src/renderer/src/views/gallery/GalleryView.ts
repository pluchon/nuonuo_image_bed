import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ConfirmDialog from '@/components/dialogs/ConfirmDialog.vue'
import { hasInteractiveModal } from '@/components/dialogs/modal'
import NonoArt from '@/components/nono/NonoArt.vue'
import DetailPanel from '@/components/gallery/DetailPanel.vue'
import FilterBar from '@/components/gallery/FilterBar.vue'
import ImageGrid from '@/components/gallery/ImageGrid.vue'
import StatusBanner from '@/components/gallery/StatusBanner.vue'
import RightPanel from '@/components/layout/RightPanel.vue'
import { useGalleryStore } from '@/stores/gallery'
import { useInboxStore } from '@/stores/inbox'
import { useLibraryStore } from '@/stores/library'
import { usePickerStore } from '@/stores/picker'
import { useTransferStore } from '@/stores/transfer'
import { useViewerStore } from '@/stores/viewer'
import { useViewStore } from '@/stores/view'

// 主区：第一次打开、读取失败，以及筛选栏 + 状态横幅 + 图片网格 + 详情面板
export default defineComponent({
  name: 'GalleryView',
  components: { NonoArt, DetailPanel, FilterBar, ImageGrid, StatusBanner, ConfirmDialog, RightPanel },
  setup() {
    const library = useLibraryStore()
    const picker = usePickerStore()
    const viewStore = useViewStore()
    const gallery = useGalleryStore()
    const inbox = useInboxStore()
    const transfer = useTransferStore()
    const viewer = useViewerStore()

    const hasFilters = computed(() => gallery.onlyR18 || gallery.onlyHere || gallery.tagIds.length > 0 || gallery.dirs.length > 0 ||
      Object.values(gallery.more).some((values) => values?.length))
    const hasActiveFilters = computed(() => Boolean(gallery.q.trim()) || hasFilters.value)

    const showUntaggedLink = computed(() => viewStore.view === 'all' && !gallery.q.trim() && !hasFilters.value &&
      library.overview?.counts.tagged === 0 && library.overview.counts.untagged > 0)

    // 空状态的一行字：搜索没结果 / 筛选后没有 / 本来就没有
    const emptyText = computed(() => {
      const q = gallery.q.trim()
      if (viewStore.view === 'ai' && !q) {
        return '没有要确认的建议'
      }
      if (q) {
        return `没有找到「${q}」`
      }
      if (hasFilters.value) {
        return '没有符合条件的图片'
      }
      if (showUntaggedLink.value) return '还没有已打标签的图片'
      return '这里还没有图片'
    })

    // 删除确认框的标题（照原型）
    const deleteTitle = computed(() => {
      const n = gallery.deleteAsk?.length ?? 0
      return n > 1 ? `删除这 ${n} 张图？` : '删除这张图？'
    })

    // 全局网格剪贴板快捷键（支持空源目录/空类目录直接 Ctrl+V 粘贴）
    const onClipboardKey = (e: KeyboardEvent): void => {
      const el = e.target as HTMLElement | null
      if (
        viewStore.page !== 'gallery' ||
        viewer.open ||
        hasInteractiveModal() ||
        el?.closest('.filter-bar, .filter-chips') ||
        el?.matches('input, textarea, select') ||
        el?.isContentEditable ||
        e.altKey ||
        e.shiftKey
      ) {
        return
      }
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey) {
        if (transfer.clipboard?.mode === 'cut') {
          transfer.clearClipboard()
        }
        return
      }
      if (!(e.ctrlKey || e.metaKey)) {
        return
      }
      const key = e.key.toLowerCase()
      if (e.repeat && (key === 'c' || key === 'x' || key === 'v')) {
        e.preventDefault()
        return
      }
      if (key === 'c') {
        if (window.getSelection()?.toString()) return
        e.preventDefault()
        void transfer.copySelection()
      } else if (key === 'x') {
        if (window.getSelection()?.toString()) return
        e.preventDefault()
        transfer.cutSelection()
      } else if (key === 'v') {
        if (transfer.clipboard) {
          e.preventDefault()
          void transfer.pasteIntoCurrentDir()
        } else if (viewStore.view === 'inbox') {
          e.preventDefault()
          void inbox.ingestClipboard()
        }
      }
    }

    // 切换视图：清掉搜索和开关，重新查
    watch(
      () => [viewStore.view, viewStore.dir] as const,
      () => {
        gallery.resetFilters()
        void gallery.load()
      }
    )

    onMounted(() => {
      gallery.resetFilters()
      void gallery.load()
      window.addEventListener('keydown', onClipboardKey)
    })

    onBeforeUnmount(() => {
      window.removeEventListener('keydown', onClipboardKey)
    })

    const showUntagged = (): void => viewStore.show('untagged')
    const clearFilters = (): void => {
      gallery.resetFilters()
      void gallery.load()
    }

    // 仅在切换视图导致右栏开合状态发生变化时重建 RightPanel 以跳过宽度过渡，同态切换保持挂载零闪烁
    let prevPanelOpen = viewStore.panelOpen
    const panelInstanceKey = ref(0)
    watch(
      () => viewStore.panelKey,
      () => {
        if (viewStore.panelOpen !== prevPanelOpen) {
          panelInstanceKey.value += 1
        }
        prevPanelOpen = viewStore.panelOpen
      },
      { flush: 'sync' }
    )
    watch(
      () => viewStore.panelOpen,
      (open) => {
        prevPanelOpen = open
      }
    )

    return {
      library,
      picker,
      gallery,
      viewStore,
      emptyText,
      deleteTitle,
      hasActiveFilters,
      showUntaggedLink,
      panelInstanceKey,
      showUntagged,
      clearFilters
    }
  }
})
