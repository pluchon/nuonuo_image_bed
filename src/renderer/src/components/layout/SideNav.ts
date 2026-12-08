import { computed, defineComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { DirNodeVO, FolderRefDTO, SourceRootVO } from '@shared/api'
import { DIR_NAME_MAX } from '@shared/api'
import { charCount, folderKey, MAX_TREE_RENDER_DEPTH, toDirRef, useFoldersStore } from '@/stores/folders'
import { useGalleryStore } from '@/stores/gallery'
import { useInboxStore } from '@/stores/inbox'
import { useLibraryStore } from '@/stores/library'
import { usePickerStore } from '@/stores/picker'
import { useScanStore } from '@/stores/scan'
import { sameDir, useViewStore, type DirRef, type GalleryView, type MainPage } from '@/stores/view'
import { ICON } from '@/theme/icons'
import { extractDroppedImageUrl, hasWebImageDrag } from '@/utils/webImageDrop'

const ICON_INBOX = 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM2 13h6l1.5 2.5h5L16 13h6'

// 目录树的连线：一段竖线或一个圆角拐角（照原型 guidesOf）
export interface Guide {
  left: string
  top: string
  height: string
  width: string
  bottom: boolean
  radius: string
}

// 侧栏的一行：导航行，或目录树里的目录（可以展开、右键、接收拖放）
export interface NavRow {
  type: 'item'
  key: string
  label: string
  count: string
  icon: string
  // 图标颜色（CSS 值）；选中时统一换成主题深字色
  ink: string
  // 状态文字（扫描中 / 找不到）的颜色，以及找不到时变灰的名字颜色；没有状态时为空
  countInk: string
  labelInk: string
  // 目录树行：箭头位占位，有子文件夹时显示箭头
  tree: boolean
  hasChildren: boolean
  expanded: boolean
  depth: number
  guides: Guide[]
  // 目录树行对应的目录（右键菜单、拖放、展开用）
  ref: FolderRefDTO | null
  top: boolean
  disabled: boolean
  viewTarget?: Exclude<GalleryView, 'dir'>
  pageTarget?: Exclude<MainPage, 'gallery'>
  dirTarget?: DirRef
}

// 目录树里正在输入名字的一行（新建或改名）
export interface EditRow {
  type: 'edit'
  key: string
  depth: number
  guides: Guide[]
  placeholder: string
  icon: string
  ink: string
}

// 侧栏的一张卡片：标题、圆点颜色、可选的“+”、若干行或一行虚线提示
export interface NavSection {
  title: string
  dot: string
  add: { label: string; run: () => void; disabled: boolean } | null
  rows: Array<NavRow | EditRow>
  hint: string
}

// 连线的颜色和粗细
const LINE_LEFT = 11
const LINE_STEP = 16

// 一行的连线：前面每一层还没结束的竖线，加上自己这一层的拐角（紧贴展开箭头或目录内容）
function guidesOf(depth: number, cont: boolean[], isLast: boolean, hasChildren = false): Guide[] {
  const g: Guide[] = []
  for (let level = 0; level < depth - 1; level++) {
    if (cont[level]) {
      g.push({ left: `${LINE_LEFT + LINE_STEP * level}px`, top: '-2px', height: '36px', width: '0px', bottom: false, radius: '0' })
    }
  }
  if (depth > 0) {
    const x = `${LINE_LEFT + LINE_STEP * (depth - 1)}px`
    const elbowWidth = hasChildren ? '8px' : '10px'
    g.push({ left: x, top: '-2px', height: '18px', width: elbowWidth, bottom: true, radius: '0 0 0 5px' })
    if (!isLast) {
      g.push({ left: x, top: '14px', height: '20px', width: '0px', bottom: false, radius: '0' })
    }
  }
  return g
}

// 侧栏：图库、源目录、类目录、整理、AI、随手存玻璃卡片；源目录和类目录是可展开的树
export default defineComponent({
  name: 'SideNav',
  setup() {
    const library = useLibraryStore()
    const viewStore = useViewStore()
    const picker = usePickerStore()
    const scan = useScanStore()
    const folders = useFoldersStore()
    const gallery = useGalleryStore()
    const inbox = useInboxStore()

    const num = (n: number | undefined): string => String(n ?? 0)
    const itemRow = (
      fields: Pick<NavRow, 'key' | 'label' | 'count' | 'icon' | 'ink'> & Partial<NavRow>
    ): NavRow => ({
      type: 'item',
      countInk: '',
      labelInk: '',
      tree: false,
      hasChildren: false,
      expanded: false,
      depth: 0,
      guides: [],
      ref: null,
      top: false,
      disabled: false,
      ...fields
    })
    const viewRow = (key: Exclude<GalleryView, 'dir'>, label: string, count: number | undefined, icon: string, ink: string): NavRow =>
      itemRow({ key, label, count: num(count), icon, ink, viewTarget: key })

    // 源目录顶层行的状态：正在扫描（绿字“扫描中”）优先，其次找不到（橙字“找不到”、名字变灰）
    const sourceState = (s: SourceRootVO): Pick<NavRow, 'count' | 'ink' | 'countInk' | 'labelInk'> => {
      if (scan.isScanning(s.id)) {
        return { count: '扫描中', ink: 'var(--c-i-3F8F7B)', countInk: 'var(--c-i-3F8F7B)', labelInk: '' }
      }
      if (s.offline) {
        return { count: '找不到', ink: 'var(--c-i-B8732E)', countInk: 'var(--c-i-B8732E)', labelInk: 'var(--c-i-8A7F99)' }
      }
      return { count: num(s.count), ink: 'var(--c-i-3F8F7B)', countInk: '', labelInk: '' }
    }

    // 输入行（新建时在父目录下面，改名时替换那一行）
    const editRow = (key: string, depth: number, guides: Guide[], kind: 'source' | 'category'): EditRow => ({
      type: 'edit',
      key,
      depth,
      guides,
      placeholder: kind === 'source' ? '新建文件夹' : depth ? '未命名的子目录' : '未命名的类目录',
      icon: kind === 'source' ? ICON.folder : ICON.heartFolder,
      ink: kind === 'source' ? 'var(--c-b-3F8F7B)' : 'var(--c-b-D86F95)'
    })

    // 把一棵树铺成行：每个目录一行，展开的接着铺它的子目录；新建 / 改名时插入输入行
    const treeRows = (
      tops: Array<{ ref: FolderRefDTO; label: string; hasChildren: boolean; state: Pick<NavRow, 'count' | 'ink' | 'countInk' | 'labelInk'> }>,
      kind: 'source' | 'category'
    ): Array<NavRow | EditRow> => {
      const out: Array<NavRow | EditRow> = []
      const icons = kind === 'source' ? [ICON.folder, ICON.folders] : [ICON.heartFolder, ICON.heartFolders]
      const walk = (
        ref: FolderRefDTO,
        label: string,
        hasChildren: boolean,
        state: Pick<NavRow, 'count' | 'ink' | 'countInk' | 'labelInk'>,
        depth: number,
        cont: boolean[],
        isLast: boolean
      ): void => {
        const key = folderKey(ref)
        const canExpand = depth < MAX_TREE_RENDER_DEPTH - 1
        const expanded = canExpand && folders.isOpen(ref)
        const guides = guidesOf(depth, cont, isLast, hasChildren)
        const edit = folders.edit
        if (edit?.mode === 'rename' && folderKey(edit.ref) === key) {
          out.push(editRow(`edit:${key}`, depth, guides, kind))
        } else {
          out.push(
            itemRow({
              key,
              label,
              ...state,
              icon: hasChildren ? icons[1] : icons[0],
              tree: true,
              hasChildren,
              expanded,
              depth,
              guides,
              ref,
              top: depth === 0,
              dirTarget: toDirRef(ref)
            })
          )
        }
        if (!canExpand) {
          return
        }
        const kids: DirNodeVO[] = expanded ? folders.childrenOf(ref) : []
        const childCont = depth >= 1 ? [...cont, !isLast] : []
        const creatingHere = edit?.mode === 'create' && folderKey(edit.parent) === key
        if (creatingHere) {
          out.push(editRow(`new:${key}`, depth + 1, guidesOf(depth + 1, childCont, kids.length === 0), kind))
        }
        kids.forEach((d, i) => {
          const child: FolderRefDTO = ref.kind === 'source' ? { kind: 'source', id: ref.id, sub: d.rel } : { kind: 'category', path: d.rel }
          walk(child, d.name, d.hasChildren, { count: num(d.count), ink: state.ink, countInk: '', labelInk: '' }, depth + 1, childCont, i === kids.length - 1)
        })
      }
      // 类目录卡片标题的“+”：顶层第一行出输入框
      if (kind === 'category' && folders.edit?.mode === 'create' && folders.edit.parent.kind === 'category' && !folders.edit.parent.path) {
        out.push(editRow('new:top', 0, [], 'category'))
      }
      tops.forEach((t) => walk(t.ref, t.label, t.hasChildren, t.state, 0, [], true))
      return out
    }

    const galleryRows = computed<NavRow[]>(() => {
      const c = library.overview?.counts
      return [
        viewRow('all', '全部图片', c?.tagged, ICON.img, 'var(--a)'),
        viewRow('untagged', '还没打标签', c?.untagged, ICON.tag, 'var(--c-b-E8964A)'),
        viewRow('recent', '最近导入', c?.recent, ICON.clock, 'var(--a)')
      ]
    })

    const sourceRows = computed<Array<NavRow | EditRow>>(() =>
      treeRows(
        (library.overview?.sources ?? []).map((s) => ({
          ref: { kind: 'source', id: s.id, sub: '' } as FolderRefDTO,
          label: s.name,
          hasChildren: s.hasChildren && !s.offline,
          state: sourceState(s)
        })),
        'source'
      )
    )

    const categoryRows = computed<Array<NavRow | EditRow>>(() =>
      treeRows(
        (library.overview?.categories ?? []).map((d) => ({
          ref: { kind: 'category', path: d.name } as FolderRefDTO,
          label: d.name,
          hasChildren: d.hasChildren,
          state: { count: num(d.count), ink: 'var(--c-i-C25B85)', countInk: '', labelInk: '' }
        })),
        'category'
      )
    )

    const organizeRows = computed<NavRow[]>(() => {
      const c = library.overview?.counts
      return [
        itemRow({ key: 'tags', label: '标签管理', count: num(c?.tags), icon: ICON.tag, ink: 'var(--c-b-B8732E)', pageTarget: 'tags' }),
        viewRow('r18', 'R-18 图', c?.r18, ICON.lock, 'var(--c-b-C2335A)')
      ]
    })

    const aiRows = computed<NavRow[]>(() => {
      const c = library.overview?.counts
      return [
        itemRow({ key: 'assistant', label: '诺诺助手', count: '', icon: ICON.spark, ink: '#5B8DEF', pageTarget: 'assistant' }),
        viewRow('ai', 'AI 建议', c?.aiSuggest, ICON.bulb, '#5B8DEF')
      ]
    })

    const inboxRows = computed<NavRow[]>(() => {
      const c = library.overview?.counts
      return [viewRow('inbox', '暂存箱', c?.inbox, ICON_INBOX, 'var(--c-i-3F8F7B)')]
    })

    const addSource = { label: '导入源目录', run: (): void => void picker.openImport(), disabled: false }
    const addCategory = { label: '新建类目录', run: (): void => void folders.startCreate({ kind: 'category', path: '' }), disabled: false }

    const sections = computed<NavSection[]>(() => [
      { title: '图库', dot: 'var(--a)', add: null, rows: galleryRows.value, hint: '' },
      { title: '源目录', dot: 'var(--c-b-3F8F7B)', add: addSource, rows: sourceRows.value, hint: '还没有源目录' },
      { title: '类目录', dot: 'var(--c-b-D86F95)', add: addCategory, rows: categoryRows.value, hint: '还没有类目录' },
      { title: '整理', dot: 'var(--c-b-B8732E)', add: null, rows: organizeRows.value, hint: '' },
      { title: 'AI', dot: '#5B8DEF', add: null, rows: aiRows.value, hint: '' },
      { title: '随手存', dot: 'var(--c-b-3F8F7B)', add: null, rows: inboxRows.value, hint: '' }
    ])

    const itemStyle = (row: NavRow): Record<string, string> | undefined => {
      if (!row.depth) {
        return undefined
      }
      if (row.hasChildren) {
        return { marginLeft: `${row.depth * LINE_STEP}px` }
      }
      return { marginLeft: `${row.depth * LINE_STEP + 6}px`, paddingLeft: '0px' }
    }

    // 选中状态和点击路由统一查表，避免切换视图/拖放时重建目录树
    const isActiveRow = (row: NavRow): boolean => {
      if (row.pageTarget) {
        return viewStore.page === row.pageTarget
      }
      if (viewStore.page !== 'gallery') {
        return false
      }
      if (row.viewTarget) {
        return viewStore.view === row.viewTarget
      }
      if (row.dirTarget) {
        return viewStore.view === 'dir' && sameDir(viewStore.dir, row.dirTarget)
      }
      return false
    }

    const onRowClick = (row: NavRow): void => {
      if (row.disabled) {
        return
      }
      if (row.pageTarget === 'tags') {
        viewStore.showTags()
      } else if (row.pageTarget === 'assistant') {
        viewStore.showAssistant()
      } else if (row.viewTarget) {
        viewStore.show(row.viewTarget)
      } else if (row.dirTarget) {
        const active = isActiveRow(row)
        if (row.tree && row.hasChildren && row.ref) {
          if (active) {
            void folders.toggle(row.ref)
            return
          }
          viewStore.showDir(row.dirTarget)
          void folders.expand(row.ref)
          return
        }
        if (!active) {
          viewStore.showDir(row.dirTarget)
        }
      }
    }

    // 展开箭头：只展开收起，不切换视图
    const onToggle = (row: NavRow, e: MouseEvent): void => {
      e.stopPropagation()
      if (row.ref && row.hasChildren) {
        void folders.toggle(row.ref)
      }
    }

    const inboxMenu = ref<{ x: number; y: number } | null>(null)

    const closeInboxMenu = (): void => {
      inboxMenu.value = null
    }

    const openInboxDir = (): void => {
      inboxMenu.value = null
      void inbox.openFolder()
    }

    const onMenuEscape = (e: KeyboardEvent): void => {
      if (inboxMenu.value && e.key === 'Escape') {
        inboxMenu.value = null
      }
    }
    window.addEventListener('keydown', onMenuEscape)
    onBeforeUnmount(() => window.removeEventListener('keydown', onMenuEscape))

    // 右键：菜单贴在这一行下方（尖角指向这一行）
    const onContextMenu = (row: NavRow, e: MouseEvent): void => {
      if (row.viewTarget === 'inbox') {
        e.preventDefault()
        folders.closeMenu()
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
        inboxMenu.value = {
          x: Math.min(window.innerWidth - 200, rect.left + 6),
          y: Math.min(window.innerHeight - 130, rect.bottom + 8)
        }
        return
      }
      inboxMenu.value = null
      if (!row.ref) {
        return
      }
      e.preventDefault()
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
      folders.openMenu({
        ref: row.ref,
        top: row.top,
        label: row.label,
        x: Math.min(window.innerWidth - 200, rect.left + row.depth * LINE_STEP + 6),
        y: Math.min(window.innerHeight - 220, rect.bottom + 8)
      })
    }

    // 输入行：字数、回车保存、Esc 放弃、失焦保存
    const draftLen = computed(() => charCount(folders.draft.trim()))
    const onDraft = (e: Event): void => {
      folders.draft = (e.target as HTMLInputElement).value
    }
    const onDraftKey = (e: KeyboardEvent): void => {
      if (e.key === 'Enter' && !e.isComposing) {
        void folders.commitEdit()
      } else if (e.key === 'Escape') {
        e.stopPropagation()
        folders.cancelEdit()
      }
    }
    const onDraftBlur = (): void => {
      if (folders.edit && !folders.busy) {
        void folders.commitEdit()
      }
    }
    // 出现输入行时自动聚焦并全选（改名时方便直接改）
    watch(
      () => folders.edit,
      async (edit) => {
        if (edit) {
          await nextTick()
          const input = document.querySelector<HTMLInputElement>('.side-nav__edit-input')
          input?.focus()
          input?.select()
        }
      }
    )
    // 扫描完、目录变化后刷新展开着的子目录
    watch(
      () => library.overview,
      () => void folders.refresh()
    )

    // 拖放：源目录接收内部图库拖拽；暂存箱接收网页图片拖拽
    const dropOk = (row: NavRow): boolean => row.ref?.kind === 'source' && gallery.dragging.length > 0
    const inboxWebDropOk = (row: NavRow, e: DragEvent): boolean =>
      row.viewTarget === 'inbox' && gallery.dragging.length === 0 && hasWebImageDrag(e.dataTransfer)

    const onDragOver = (row: NavRow, e: DragEvent): void => {
      if (inboxWebDropOk(row, e)) {
        e.preventDefault()
        e.stopPropagation()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
        gallery.dropKey = row.key
        return
      }
      if (!dropOk(row)) {
        return
      }
      e.preventDefault()
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = e.ctrlKey ? 'move' : 'copy'
      }
      gallery.dropKey = row.key
    }
    const onDragLeave = (row: NavRow, _e?: DragEvent): void => {
      if (gallery.dropKey === row.key) {
        gallery.dropKey = null
      }
    }
    const onDrop = (row: NavRow, e: DragEvent): void => {
      if (inboxWebDropOk(row, e)) {
        e.preventDefault()
        e.stopPropagation()
        if (gallery.dropKey === row.key) gallery.dropKey = null
        const url = extractDroppedImageUrl(e.dataTransfer)
        if (url) void inbox.ingestUrl(url)
        return
      }
      if (!dropOk(row) || !row.ref) {
        return
      }
      e.preventDefault()
      gallery.askDrop(row.ref, row.label, e.ctrlKey)
    }

    return {
      sections,
      galleryRows,
      sourceRows,
      categoryRows,
      organizeRows,
      aiRows,
      inboxRows,
      folders,
      gallery,
      inbox,
      maxName: DIR_NAME_MAX,
      draftLen,
      inboxMenu,
      itemStyle,
      isActiveRow,
      onRowClick,
      onToggle,
      onContextMenu,
      closeInboxMenu,
      openInboxDir,
      onDraft,
      onDraftKey,
      onDraftBlur,
      onDragOver,
      onDragLeave,
      onDrop
    }
  }
})
