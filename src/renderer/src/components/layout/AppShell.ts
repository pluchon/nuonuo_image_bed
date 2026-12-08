import { computed, defineComponent, onBeforeUnmount, onMounted, ref } from 'vue'
import { onFileOpDone, pathOfDropped } from '@/api/files'
import { onDockOpenInbox } from '@/api/inbox'
import { onRatingR18 } from '@/api/rating'
import { onSuggested } from '@/api/look'
import CommandPalette from '@/components/dialogs/CommandPalette.vue'
import ConfirmDialog from '@/components/dialogs/ConfirmDialog.vue'
import DuplicateDialog from '@/components/dialogs/DuplicateDialog.vue'
import SettingsDialog from '@/components/dialogs/SettingsDialog.vue'
import TransferDialog from '@/components/dialogs/TransferDialog.vue'
import AppToast from '@/components/feedback/AppToast.vue'
import ImageViewer from '@/components/gallery/ImageViewer.vue'
import GalleryView from '@/views/gallery/GalleryView.vue'
import TagsView from '@/views/tags/TagsView.vue'
import AssistantView from '@/views/assistant/AssistantView.vue'
import { useFoldersStore } from '@/stores/folders'
import { useGalleryStore } from '@/stores/gallery'
import { hasInteractiveModal } from '@/components/dialogs/modal'
import { useInboxStore } from '@/stores/inbox'
import { useLibraryStore } from '@/stores/library'
import { useScanStore } from '@/stores/scan'
import { useSuggestStore } from '@/stores/suggest'
import { useTagsStore } from '@/stores/tags'
import { useToastStore } from '@/stores/toast'
import { useViewStore } from '@/stores/view'
import { formatBytes } from '@/utils/format'
import { extractDroppedImageUrl, hasWebImageDrag } from '@/utils/webImageDrop'
import FolderMenu from './FolderMenu.vue'
import SideNav from './SideNav.vue'
import StatusFooter from './StatusFooter.vue'

// 错误信息
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// 主界面外壳：左侧导航卡片、主区（图库或标签管理）、底栏，以及各种对话框、目录右键菜单和顶部提示条（照原型主画板）
export default defineComponent({
  name: 'AppShell',
  components: { SideNav, GalleryView, TagsView, AssistantView, StatusFooter, TransferDialog, FolderMenu, ConfirmDialog, ImageViewer, SettingsDialog, DuplicateDialog, CommandPalette, AppToast },
  setup() {
    const library = useLibraryStore()
    const scan = useScanStore()
    const toast = useToastStore()
    const tags = useTagsStore()
    const viewStore = useViewStore()
    const gallery = useGalleryStore()
    const folders = useFoldersStore()
    const inbox = useInboxStore()
    const paletteOpen = ref(false)

    // 删除真正执行后有删不掉的（被占用、没权限）：提示原因，刷新列表让它们回来
    const offDone = onFileOpDone((result) => {
      if (result.failed > 0) {
        toast.show(`有 ${result.failed} 张没删成功：${result.error ?? '原因不明'}`, 'error')
        void gallery.afterEdit()
      }
    })
    onBeforeUnmount(offDone)
    // 本地分级判出了 R-18：侧栏计数、网格模糊和详情都要跟着变
    const offRating = onRatingR18(() => {
      void library.load()
      void gallery.afterEdit()
    })
    onBeforeUnmount(offRating)
    // 有新的 AI 建议：侧栏计数跟着变；原位或「AI 建议」视图里同步刷新建议与列表
    const offSuggested = onSuggested(() => {
      useSuggestStore().bumpRevision()
      void library.load()
      if (viewStore.page === 'gallery' && (viewStore.view === 'ai' || viewStore.view === 'inbox')) {
        void gallery.afterEdit()
      }
    })
    onBeforeUnmount(offSuggested)
    // 从桌面悬浮窗点击打开暂存箱
    const offDockOpenInbox = onDockOpenInbox(() => {
      viewStore.show('inbox')
    })
    onBeforeUnmount(offDockOpenInbox)

    // 删除类目录 / 从图库移除源目录 / 清理已归档源图的确认弹窗文案
    const dangerTitle = computed(() => {
      const d = folders.danger
      if (!d) {
        return ''
      }
      if (d.kind === 'cleanup-archived') {
        return `清理「${d.label}」里 ${d.summary.files} 份已归档源图（约 ${formatBytes(d.summary.reclaimableBytes)}）？`
      }
      return d.ref.kind === 'source' ? `从图库移除「${d.label}」？` : `删除类目录「${d.label}」？`
    })
    const dangerOkLabel = computed(() => {
      const d = folders.danger
      if (!d) {
        return '删除'
      }
      if (d.kind === 'cleanup-archived') {
        return '移入回收站'
      }
      return d.ref.kind === 'source' ? '移除' : '删除'
    })
    const dangerNoLabel = computed(() => {
      const d = folders.danger
      if (!d) {
        return '先不删'
      }
      if (d.kind === 'cleanup-archived') {
        return '先不清理'
      }
      return d.ref.kind === 'source' ? '先不移除' : '先不删'
    })
    const dangerIcon = computed(() => {
      const d = folders.danger
      if (d?.kind === 'remove-folder' && d.ref.kind === 'source') {
        return 'M5 12h14'
      }
      return undefined
    })
    // 拖到源目录上松手后的确认标题
    const dropTitle = computed(() => {
      const d = gallery.dropAsk
      return d ? `${d.move ? '移动' : '复制'} ${d.ids.length} 张到「${d.label}」？` : ''
    })

    // 把文件夹拖进窗口时作为源目录导入；从浏览器拖入网页图片/data URL 时直接落盘入暂存箱
    const isFileDrag = (e: DragEvent): boolean =>
      gallery.dragging.length === 0 && !!e.dataTransfer && [...e.dataTransfer.items].some((i) => i.kind === 'file')
    const isWebDrag = (e: DragEvent): boolean =>
      gallery.dragging.length === 0 && hasWebImageDrag(e.dataTransfer)
    const onWindowDragOver = (e: DragEvent): void => {
      if (isFileDrag(e) || isWebDrag(e)) {
        e.preventDefault()
        if (e.dataTransfer) {
          e.dataTransfer.dropEffect = 'copy'
        }
      }
    }
    const onWindowDragLeave = (): void => undefined
    const onWindowDrop = async (e: DragEvent): Promise<void> => {
      if (!e.dataTransfer) {
        return
      }
      if (isFileDrag(e)) {
        e.preventDefault()
        const items = [...e.dataTransfer.items]
        const dirItem = items.find((i) => i.kind === 'file' && i.webkitGetAsEntry()?.isDirectory)
        if (!dirItem) {
          return
        }
        const file = dirItem.getAsFile()
        if (!file) {
          toast.show('拖进来的不是文件夹', 'error')
          return
        }
        try {
          const created = await library.importSource(pathOfDropped(file))
          viewStore.showDir({ kind: 'source', id: created.id })
        } catch (err) {
          toast.show(errText(err), 'error')
        }
        return
      }
      if (isWebDrag(e)) {
        const url = extractDroppedImageUrl(e.dataTransfer)
        if (!url) return
        e.preventDefault()
        await inbox.ingestUrl(url)
      }
    }

    // Ctrl + F：跳到当前页面的搜索框并选中已有的字（弹窗、大图开着时不抢）
    const onFindKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'f' || hasInteractiveModal()) {
        return
      }
      const input = document.querySelector<HTMLInputElement>('.filter-bar__input, .tags-view__input')
      if (input) {
        e.preventDefault()
        input.focus()
        input.select()
      }
    }
    window.addEventListener('keydown', onFindKey)
    onBeforeUnmount(() => window.removeEventListener('keydown', onFindKey))

    // Ctrl + K：开关轻量命令面板（已有其他模态框打开时不抢占）
    const onPaletteKey = (e: KeyboardEvent): void => {
      if (
        !(e.ctrlKey || e.metaKey) ||
        e.altKey ||
        e.shiftKey ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.key.toLowerCase() !== 'k'
      ) {
        return
      }
      if (paletteOpen.value) {
        e.preventDefault()
        e.stopPropagation()
        paletteOpen.value = false
        return
      }
      if (hasInteractiveModal()) {
        return
      }
      e.preventDefault()
      e.stopPropagation()
      paletteOpen.value = true
    }
    window.addEventListener('keydown', onPaletteKey, true)
    onBeforeUnmount(() => window.removeEventListener('keydown', onPaletteKey, true))

    onMounted(() => {
      void library.load()
      tags.load().catch((err: unknown) => toast.show(`标签读不出来：${errText(err)}`, 'error'))
      scan.init().catch((err: unknown) => toast.show(`读不到扫描状态：${errText(err)}`, 'error'))
      void inbox.init()
    })
    return { viewStore, folders, gallery, paletteOpen, dangerTitle, dangerOkLabel, dangerNoLabel, dangerIcon, dropTitle, onWindowDragOver, onWindowDragLeave, onWindowDrop }
  }
})
