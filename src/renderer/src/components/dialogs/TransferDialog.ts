import { computed, defineComponent, onBeforeUnmount } from 'vue'
import type { TransferFolderVO } from '@shared/api'
import { fetchFolders } from '@/api/library'
import { useLibraryStore } from '@/stores/library'
import { useToastStore } from '@/stores/toast'
import { useTransferStore } from '@/stores/transfer'
import { ChevronIcon } from './chevronIcon'

// 树上的一个类目录文件夹
export interface FolderData extends TransferFolderVO {
  top?: boolean
}

// el-tree 懒加载节点里用到的部分
export interface LazyNode {
  level: number
  data: FolderData
}

// 路径的所有上层（含自己），用来打开时自动展开到当前位置
function ancestors(path: string): string[] {
  const parts = path.split('\\')
  return parts.map((_, i) => parts.slice(0, i + 1).join('\\')).filter((p) => p.includes('\\'))
}

// 归入类目录… / 更换类目录… 对话框：归入支持多选与归档后清理源图，更换类目录单选
export default defineComponent({
  name: 'TransferDialog',
  setup() {
    const transfer = useTransferStore()
    const library = useLibraryStore()
    const toast = useToastStore()

    const isCopy = computed(() => transfer.mode === 'archive')
    const title = computed(() => (transfer.mode === 'relocate' ? '更换类目录…' : '归入类目录…'))
    const ready = computed(() => transfer.picked.length > 0)
    const confirmLabel = computed(() => {
      if (transfer.mode === 'relocate') {
        return ready.value ? `换到「${transfer.picked[0].split('\\').pop()}」` : '先选新的类目录'
      }
      if (!ready.value) {
        return '先选要归入的类目录'
      }
      return transfer.picked.length === 1
        ? `归入「${transfer.picked[0].split('\\').pop()}」`
        : `归入 ${transfer.picked.length} 个类目录`
    })

    const categories = computed<FolderData[]>(() =>
      (transfer.roots?.categories ?? []).map((c) => ({ ...c, top: true }))
    )
    const expandedKeys = computed(() => [...new Set(transfer.expandTo.flatMap(ancestors))])

    const treeProps = {
      label: 'label',
      isLeaf: (data: FolderData) => !data.hasChildren
    }

    // 懒加载：第一层是顶层类目录，往下按磁盘列子文件夹
    const loadNodes = (node: LazyNode, resolve: (children: FolderData[]) => void): void => {
      if (node.level === 0) {
        resolve(categories.value)
        return
      }
      fetchFolders(node.data.path)
        .then((list) => resolve(list.map((f) => ({ path: f.path, label: f.label, hasChildren: f.hasChildren }))))
        .catch((err: unknown) => {
          toast.show(err instanceof Error ? err.message : String(err), 'error')
          resolve([])
        })
    }

    // 行尾：不能选的原因，或顶层类目录的图片数
    const noteOf = (data: FolderData): string => {
      const lock = transfer.lockOf(data.path)
      if (lock) {
        return lock
      }
      if (!data.top) {
        return ''
      }
      const n = library.overview?.categories.find((c) => c.name === data.label)?.count
      return `${n ?? 0} 张`
    }
    const lockedOf = (data: FolderData): boolean => !!transfer.lockOf(data.path)
    const onNodeClick = (data: FolderData): void => {
      if (!lockedOf(data)) {
        transfer.toggle(data.path)
      }
    }

    // Esc 关闭
    const onKey = (e: KeyboardEvent): void => {
      if (transfer.mode && e.key === 'Escape') {
        transfer.close()
      }
    }
    window.addEventListener('keydown', onKey)
    onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

    return {
      ChevronIcon,
      transfer,
      isCopy,
      title,
      ready,
      confirmLabel,
      categories,
      expandedKeys,
      treeProps,
      loadNodes,
      noteOf,
      lockedOf,
      onNodeClick
    }
  }
})
