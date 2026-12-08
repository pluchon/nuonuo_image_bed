import { defineStore } from 'pinia'
import type { DuplicateGroupVO, DuplicateItemVO, GalleryItemVO } from '@shared/api'
import type { ScanFormat } from '@shared/settings'
import {
  COMPARE_PAGE_SIZE,
  compareFitScales as compareMultiFitScales,
  comparePaneSize as compareMultiPaneSize,
  paginateCompareItems,
  sortByImageQuality
} from '../utils/imageQuality'
import type { RectBox } from '../utils/viewerMotion'
import { useDuplicatesStore } from './duplicates'
import { useGalleryStore } from './gallery'

// 对比舞台中间分隔线宽度（px）
export const COMPARE_DIVIDER_PX = 1

export type CompareReconcileResult =
  | { mode: 'compare'; compareIds: number[] }
  | { mode: 'single'; survivorId: number }
  | { mode: 'close' }

export type ExternalCompareReconcileResult =
  | { mode: 'compare'; pair: [GalleryItemVO, GalleryItemVO] }
  | { mode: 'single'; survivor: GalleryItemVO }
  | { mode: 'close' }

export type ExternalItemsReconcileResult =
  | { mode: 'compare'; items: GalleryItemVO[] }
  | { mode: 'single'; survivor: GalleryItemVO }
  | { mode: 'close' }

export type ViewerListSource = 'assistant' | 'duplicate' | null

export type ViewerGalleryItem = GalleryItemVO & { recommended?: boolean }

export type ViewerActionId =
  | 'aiAcceptAll'
  | 'aiRejectAll'
  | 'archive'
  | 'copy'
  | 'r18'
  | 'unr18'
  | 'locate'
  | 'delete'

export interface ViewerActionDescriptor {
  id: ViewerActionId
  label: string
  tone?: 'accent' | 'mint' | 'pink' | 'danger'
  active?: boolean
  disabled?: boolean
}

export interface ViewerActionContextInput {
  comparing: boolean
  hasAttachment: boolean
  listSource: ViewerListSource
  page: 'gallery' | 'tags' | 'assistant'
  view: 'all' | 'untagged' | 'recent' | 'r18' | 'ai' | 'inbox' | 'dir'
  dirKind?: 'source' | 'category' | null
  item: Pick<GalleryItemVO, 'isR18' | 'missing' | 'offline'> | null
  /** 重复图片单图查看中，当前文件在重复组内是否可安全删除（至少保留 1 份） */
  duplicateDeletable?: boolean
}

/** 按大图来源上下文映射左侧底栏的高频快捷操作（复制与删除固定置于最右侧）。 */
export function resolveViewerBarActions(ctx: ViewerActionContextInput): ViewerActionDescriptor[] {
  if (ctx.comparing || ctx.hasAttachment || !ctx.item) {
    return []
  }
  const fileBlocked = ctx.item.missing || ctx.item.offline
  const offline = ctx.item.offline

  if (ctx.listSource === 'assistant') {
    return [
      { id: 'locate', label: '定位文件', disabled: offline },
      { id: 'copy', label: '复制', disabled: fileBlocked }
    ]
  }

  if (ctx.listSource === 'duplicate') {
    return [
      { id: 'locate', label: '定位文件', disabled: offline },
      { id: 'copy', label: '复制', disabled: fileBlocked },
      { id: 'delete', label: '删除', tone: 'danger', disabled: offline || ctx.duplicateDeletable === false }
    ]
  }

  if (ctx.view === 'ai') {
    return [
      { id: 'aiAcceptAll', label: '全部采用', tone: 'mint' },
      { id: 'aiRejectAll', label: '全部不要' },
      { id: 'r18', label: 'R-18', tone: 'pink', active: ctx.item.isR18 }
    ]
  }

  if (ctx.view === 'inbox' || (ctx.view === 'dir' && ctx.dirKind === 'source')) {
    return [
      { id: 'archive', label: '归入类目录…', tone: 'accent', disabled: fileBlocked },
      { id: 'r18', label: 'R-18', tone: 'pink', active: ctx.item.isR18 },
      { id: 'copy', label: '复制', disabled: fileBlocked },
      { id: 'delete', label: '删除', tone: 'danger', disabled: offline }
    ]
  }

  if (ctx.view === 'r18') {
    return [
      { id: 'unr18', label: 'R-18', tone: 'pink', active: ctx.item.isR18 },
      { id: 'locate', label: '定位文件', disabled: offline },
      { id: 'copy', label: '复制', disabled: fileBlocked },
      { id: 'delete', label: '删除', tone: 'danger', disabled: offline }
    ]
  }

  return [
    { id: 'r18', label: 'R-18', tone: 'pink', active: ctx.item.isR18 },
    { id: 'locate', label: '定位文件', disabled: offline },
    { id: 'copy', label: '复制', disabled: fileBlocked },
    { id: 'delete', label: '删除', tone: 'danger', disabled: offline }
  ]
}

/** 将重复图片条目安全转换为大图查看器所需的 GalleryItemVO（保留推荐标记供画质排序）。 */
export function duplicateItemToGalleryItem(item: DuplicateItemVO): ViewerGalleryItem {
  return {
    imageId: item.imageId,
    fileId: item.fileId,
    name: item.name,
    format: item.format as ScanFormat,
    width: item.width,
    height: item.height,
    byteSize: item.byteSize,
    hash: item.hash,
    thumb: item.thumb,
    missing: false,
    offline: false,
    isR18: false,
    tagged: false,
    importedAt: '',
    takenAt: null,
    recommended: item.recommended
  }
}

/** 从重复图片组挑选用于并排对比的两份文件（优先把推荐保留项放左侧）。 */
export function pickDuplicateComparePair(
  items: readonly DuplicateItemVO[],
  focusFileId?: number
): [DuplicateItemVO, DuplicateItemVO] | null {
  if (items.length < 2) return null
  if (focusFileId !== undefined) {
    const focus = items.find((i) => i.fileId === focusFileId)
    if (focus) {
      const partner =
        items.find((i) => i.fileId !== focus.fileId && i.recommended) ??
        items.find((i) => i.fileId !== focus.fileId)
      if (partner) {
        return focus.recommended ? [focus, partner] : [partner, focus]
      }
    }
  }
  const primary = items.find((i) => i.recommended) ?? items[0]
  const secondary = items.find((i) => i.fileId !== primary.fileId)
  return secondary ? [primary, secondary] : null
}

// 对比视图每侧栏的可用尺寸（兼容双栏签名，内部复用多格尺寸计算）
export function comparePaneSize(stageW: number, stageH: number, dividerPx = COMPARE_DIVIDER_PX): { width: number; height: number } {
  return compareMultiPaneSize(stageW, stageH, 2, dividerPx)
}

// 兼容双图适应比例与同步基准比例的计算
export function compareFitScales(
  left: { width: number; height: number },
  right: { width: number; height: number },
  paneW: number,
  paneH: number,
  rot = 0
): { left: number; right: number; shared: number } {
  const res = compareMultiFitScales([left, right], paneW, paneH, rot)
  return {
    left: res.fits[0] ?? 1,
    right: res.fits[1] ?? 1,
    shared: res.shared
  }
}

// 对比中列表变化后的状态收敛：两张及以上仍在列表保持对比；仅剩一张回落单图；都不在则关闭
export function reconcileCompareIds(
  compareIds: readonly number[],
  items: ReadonlyArray<Pick<GalleryItemVO, 'imageId'>>
): CompareReconcileResult {
  const ids = new Set(items.map((i) => i.imageId))
  const survivors = compareIds.filter((id) => ids.has(id))
  if (survivors.length >= 2) {
    return { mode: 'compare', compareIds: survivors }
  }
  if (survivors.length === 1) {
    return { mode: 'single', survivorId: survivors[0] }
  }
  return { mode: 'close' }
}

/** 外部任意两份文件对比（如重复图片）删除后按 fileId 收敛状态。 */
export function reconcileExternalComparePair(
  pair: readonly [GalleryItemVO, GalleryItemVO],
  deletedFileIds: ReadonlySet<number>
): ExternalCompareReconcileResult {
  const firstAlive = !deletedFileIds.has(pair[0].fileId)
  const secondAlive = !deletedFileIds.has(pair[1].fileId)
  if (firstAlive && secondAlive) {
    return { mode: 'compare', pair: [pair[0], pair[1]] }
  }
  if (firstAlive || secondAlive) {
    return { mode: 'single', survivor: firstAlive ? pair[0] : pair[1] }
  }
  return { mode: 'close' }
}

/** 外部多图对比删除后按 fileId 收敛状态。 */
export function reconcileExternalCompareItems(
  items: readonly GalleryItemVO[],
  deletedFileIds: ReadonlySet<number>
): ExternalItemsReconcileResult {
  const survivors = items.filter((item) => !deletedFileIds.has(item.fileId))
  if (survivors.length >= 2) {
    return { mode: 'compare', items: survivors }
  }
  if (survivors.length === 1) {
    return { mode: 'single', survivor: survivors[0] }
  }
  return { mode: 'close' }
}

function dedupeExternalItems(items: readonly ViewerGalleryItem[]): ViewerGalleryItem[] {
  const seen = new Set<string>()
  const unique: ViewerGalleryItem[] = []
  for (const item of items) {
    const key = `${item.imageId}:${item.fileId}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }
  return unique
}

// 大图查看：默认看的是网格当前选中的那张（gallery.primary），上一张 / 下一张按网格顺序走、首尾相接；
// 网格选中 >= 2 张且未指定单张 id 时进入多图同步对比（每页最多 4 格，按画质降序）；
// 从诺诺助手或重复图片打开时看对应列表/重复组对比
export const useViewerStore = defineStore('viewer', {
  state: () => ({
    open: false,
    attachment: null as { name: string; dataUrl: string; preview?: string } | null,
    // 每换一张、翻页、切组或重新打开加一（组件据此把缩放、旋转、平移还原）
    seq: 0,
    // 诺诺助手或重复图片里打开时的图片列表和当前那张；为空表示看网格
    list: null as GalleryItemVO[] | null,
    listSource: null as ViewerListSource,
    current: null as number | null,
    // 按 fileId 定位（用于重复图片中同 imageId 多副本的区分与切图）
    currentFileId: null as number | null,
    // 多图对比时的图片 id（来自图库网格，>= 2）；为空表示非图库对比
    compareIds: null as number[] | null,
    // 任意多图对比（来自重复图片弹窗等外部上下文）
    externalCompareItems: null as ViewerGalleryItem[] | null,
    externalCompareSource: null as 'duplicate' | null,
    // 重复图片对比时当前组 ID 与缓存序号（用于上一组 / 下一组与组消散后就近衔接）
    duplicateGroupId: null as string | null,
    duplicateGroupIdx: 0,
    // 对比当前页码（1-indexed，每页 COMPARE_PAGE_SIZE = 4）
    comparePage: 1,
    // 打开大图时的缩略图起点位置（单图自然运镜用）
    originRect: null as RectBox | null,
    // 关闭瞬间记录模式与图片 id（供退场飞回动画查找缩略图坐标）
    lastClosedId: null as number | null,
    lastClosedMode: 'single' as 'single' | 'compare' | 'attachment',
    lastClosedExternal: false
  }),
  getters: {
    comparing: (s): boolean => Boolean(s.compareIds || s.externalCompareItems),
    // 全部参与当前对比的图（按画质降序：高分辨率 > 高保真格式 > 大字节 > 推荐项，索引 0 为最优项）
    allCompareItems(s): ViewerGalleryItem[] {
      if (s.externalCompareItems) {
        return s.externalCompareItems.length >= 2 ? sortByImageQuality(s.externalCompareItems) : []
      }
      if (!s.compareIds || s.compareIds.length < 2) return []
      const byId = useGalleryStore().byIdMap
      const resolved: GalleryItemVO[] = []
      for (const id of s.compareIds) {
        const item = byId.get(id)
        if (item) resolved.push(item)
      }
      return resolved.length >= 2 ? sortByImageQuality(resolved) : []
    },
    compareTotalPages(): number {
      return Math.max(1, Math.ceil(this.allCompareItems.length / COMPARE_PAGE_SIZE))
    },
    comparePagination(): { page: number; totalPages: number; startIndex: number; items: ViewerGalleryItem[] } | null {
      const all = this.allCompareItems
      if (all.length < 2) return null
      return paginateCompareItems(all, this.comparePage, COMPARE_PAGE_SIZE)
    },
    compareItems(): ViewerGalleryItem[] | null {
      return this.comparePagination?.items ?? null
    },
    duplicateGroups(s): DuplicateGroupVO[] {
      if (s.externalCompareSource !== 'duplicate') return []
      return useDuplicatesStore().groups
    },
    duplicateGroupIndex(): number {
      if (this.externalCompareSource !== 'duplicate' || !this.duplicateGroupId) return -1
      return this.duplicateGroups.findIndex((g) => g.id === this.duplicateGroupId)
    },
    canPrevGroup(): boolean {
      return this.duplicateGroupIndex > 0
    },
    canNextGroup(): boolean {
      const idx = this.duplicateGroupIndex
      return idx >= 0 && idx < this.duplicateGroups.length - 1
    },
    // 能切换的全部图
    items(s): GalleryItemVO[] {
      if (s.attachment || s.compareIds || s.externalCompareItems) return []
      return s.list ?? useGalleryStore().items
    },
    // 当前那张的 id
    currentId(s): number | null {
      if (s.attachment || s.compareIds || s.externalCompareItems) return null
      return s.list ? s.current : useGalleryStore().primary
    },
    // 当前那张
    currentItem(): GalleryItemVO | null {
      if (this.currentFileId !== null) {
        return this.items.find((i) => i.fileId === this.currentFileId) ?? null
      }
      return this.items.find((i) => i.imageId === this.currentId) ?? null
    }
  },
  actions: {
    // 打开：未传 id 且选中 >= 2 张时进入多图对比（按画质排序）；传了 id 就先单选它；没有选中的图就不开
    show(imageId?: number, originRect?: RectBox | null): void {
      this.attachment = null
      const gallery = useGalleryStore()
      this.list = null
      this.listSource = null
      this.current = null
      this.currentFileId = null
      this.externalCompareItems = null
      this.externalCompareSource = null
      this.duplicateGroupId = null
      this.duplicateGroupIdx = 0
      this.comparePage = 1
      if (imageId === undefined && gallery.selected.length >= 2) {
        const byId = gallery.byIdMap
        const picked: GalleryItemVO[] = []
        const seen = new Set<number>()
        for (const id of gallery.selected) {
          if (seen.has(id)) continue
          const found = byId.get(id)
          if (found) {
            seen.add(id)
            picked.push(found)
          }
        }
        if (picked.length >= 2) {
          this.compareIds = sortByImageQuality(picked).map((i) => i.imageId)
          this.originRect = null
          this.open = true
          this.seq++
          return
        }
      }
      this.compareIds = null
      if (imageId !== undefined) {
        gallery.selectOne(imageId)
      }
      if (gallery.primary === null || !gallery.items.some((i) => i.imageId === gallery.primary)) {
        return
      }
      this.originRect = originRect ?? null
      this.open = true
      this.seq++
    },
    // 在一组给定的图里打开某一张（诺诺回复的结果图）
    showList(items: GalleryItemVO[], imageId: number, originRect?: RectBox | null): void {
      if (!items.some((i) => i.imageId === imageId)) {
        return
      }
      this.attachment = null
      this.compareIds = null
      this.externalCompareItems = null
      this.externalCompareSource = null
      this.duplicateGroupId = null
      this.duplicateGroupIdx = 0
      this.comparePage = 1
      this.list = items
      this.listSource = 'assistant'
      this.current = imageId
      this.currentFileId = null
      this.originRect = originRect ?? null
      this.open = true
      this.seq++
    },
    /** 在重复图片组里按 fileId 打开单图查看（支持同 imageId 多份文件）。 */
    showDuplicateList(items: GalleryItemVO[], fileId: number, originRect?: RectBox | null): void {
      const target = items.find((i) => i.fileId === fileId)
      if (!target) {
        return
      }
      this.attachment = null
      this.compareIds = null
      this.externalCompareItems = null
      this.externalCompareSource = null
      this.duplicateGroupId = null
      this.duplicateGroupIdx = 0
      this.comparePage = 1
      this.list = items
      this.listSource = 'duplicate'
      this.current = target.imageId
      this.currentFileId = target.fileId
      this.originRect = originRect ?? null
      this.open = true
      this.seq++
    },
    /** 对任意多张 GalleryItemVO 打开同步缩放对比（按画质排序）。 */
    showCompareItems(items: readonly ViewerGalleryItem[], source: 'duplicate' | null = 'duplicate'): void {
      const unique = dedupeExternalItems(items)
      if (unique.length < 2) {
        return
      }
      this.attachment = null
      this.list = null
      this.listSource = null
      this.current = null
      this.currentFileId = null
      this.compareIds = null
      this.externalCompareItems = sortByImageQuality(unique)
      this.externalCompareSource = source
      this.duplicateGroupId = null
      this.duplicateGroupIdx = 0
      this.comparePage = 1
      this.originRect = null
      this.open = true
      this.seq++
    },
    /** 从重复图片弹窗打开指定重复组的多图对比（支持分页与上一组/下一组切换）。 */
    showDuplicateCompare(groupId: string, items: readonly ViewerGalleryItem[]): void {
      const unique = dedupeExternalItems(items)
      if (unique.length < 2) {
        return
      }
      const groups = useDuplicatesStore().groups
      const foundIdx = groups.findIndex((g) => g.id === groupId)
      this.attachment = null
      this.list = null
      this.listSource = null
      this.current = null
      this.currentFileId = null
      this.compareIds = null
      this.externalCompareItems = sortByImageQuality(unique)
      this.externalCompareSource = 'duplicate'
      this.duplicateGroupId = groupId
      this.duplicateGroupIdx = foundIdx >= 0 ? foundIdx : 0
      this.comparePage = 1
      this.originRect = null
      this.open = true
      this.seq++
    },
    /** 对比翻页（页码自动收敛到 [1, compareTotalPages]）。 */
    setComparePage(page: number): void {
      if (!this.comparing) return
      const next = paginateCompareItems(this.allCompareItems, page, COMPARE_PAGE_SIZE).page
      if (next === this.comparePage) return
      this.comparePage = next
      this.seq++
    },
    stepComparePage(delta: -1 | 1): void {
      this.setComparePage(this.comparePage + delta)
    },
    /** 重复图片对比模式下切换上一组（-1）/ 下一组（1），边界静默无提示。 */
    stepDuplicateGroup(dir: -1 | 1): void {
      if (!this.open || this.externalCompareSource !== 'duplicate' || !this.duplicateGroupId) return
      const groups = useDuplicatesStore().groups
      const idx = groups.findIndex((g) => g.id === this.duplicateGroupId)
      if (idx < 0) return
      const nextIdx = idx + dir
      if (nextIdx < 0 || nextIdx >= groups.length) return
      const nextGroup = groups[nextIdx]
      const unique = dedupeExternalItems(nextGroup.items.map(duplicateItemToGalleryItem))
      if (unique.length < 2) return
      this.externalCompareItems = sortByImageQuality(unique)
      this.duplicateGroupId = nextGroup.id
      this.duplicateGroupIdx = nextIdx
      this.comparePage = 1
      this.seq++
    },
    showAttachment(name: string, dataUrl: string, preview?: string): void {
      this.list = null
      this.listSource = null
      this.current = null
      this.currentFileId = null
      this.compareIds = null
      this.externalCompareItems = null
      this.externalCompareSource = null
      this.duplicateGroupId = null
      this.duplicateGroupIdx = 0
      this.comparePage = 1
      this.originRect = null
      this.attachment = { name: name || '图片', dataUrl, preview }
      this.open = true
      this.seq++
    },
    close(): void {
      this.lastClosedMode = this.compareIds || this.externalCompareItems ? 'compare' : this.attachment ? 'attachment' : 'single'
      this.lastClosedExternal = Boolean(this.listSource === 'duplicate' || this.externalCompareSource)
      this.lastClosedId = this.lastClosedMode === 'single' ? this.currentId : null
      this.originRect = null
      this.attachment = null
      this.open = false
      this.list = null
      this.listSource = null
      this.current = null
      this.currentFileId = null
      this.compareIds = null
      this.externalCompareItems = null
      this.externalCompareSource = null
      this.duplicateGroupId = null
      this.duplicateGroupIdx = 0
      this.comparePage = 1
    },
    // 对比中有图被删或离开当前列表时，>= 2 保持对比并收敛页码，仅剩一张回落为单图，都不在则关闭
    reconcileCompare(): void {
      if (!this.open || (!this.compareIds && !this.externalCompareItems)) return
      if (this.externalCompareItems) return
      const gallery = useGalleryStore()
      const res = reconcileCompareIds(this.compareIds!, gallery.items)
      if (res.mode === 'compare') {
        if (res.compareIds.length !== this.compareIds!.length) {
          this.compareIds = res.compareIds
          const totalPages = Math.max(1, Math.ceil(res.compareIds.length / COMPARE_PAGE_SIZE))
          if (this.comparePage > totalPages) {
            this.comparePage = totalPages
          }
          this.seq++
        }
        return
      }
      this.compareIds = null
      this.comparePage = 1
      if (res.mode === 'single') {
        gallery.selectOne(res.survivorId)
        this.seq++
        return
      }
      this.close()
    },
    /** 重复图片视图中删除指定 fileId 后，收敛当前组对比、切换下一可用组或回落单图队列状态。 */
    reconcileDeletedFile(fileId: number): void {
      if (!this.open) return
      const deleted = new Set([fileId])
      if (this.externalCompareItems) {
        if (this.externalCompareSource === 'duplicate' && this.duplicateGroupId !== null) {
          const groups = useDuplicatesStore().groups
          const sameGroupIdx = groups.findIndex((g) => g.id === this.duplicateGroupId)
          if (sameGroupIdx >= 0 && groups[sameGroupIdx].items.length >= 2) {
            const nextItems = sortByImageQuality(groups[sameGroupIdx].items.map(duplicateItemToGalleryItem))
            this.externalCompareItems = nextItems
            this.duplicateGroupIdx = sameGroupIdx
            const totalPages = Math.max(1, Math.ceil(nextItems.length / COMPARE_PAGE_SIZE))
            if (this.comparePage > totalPages) {
              this.comparePage = totalPages
            }
            this.seq++
            return
          }
          if (groups.length > 0) {
            const nextIdx = Math.max(0, Math.min(this.duplicateGroupIdx, groups.length - 1))
            const nextGroup = groups[nextIdx]
            if (nextGroup && nextGroup.items.length >= 2) {
              this.externalCompareItems = sortByImageQuality(nextGroup.items.map(duplicateItemToGalleryItem))
              this.duplicateGroupId = nextGroup.id
              this.duplicateGroupIdx = nextIdx
              this.comparePage = 1
              this.seq++
              return
            }
          }
          this.close()
          return
        }
        const res = reconcileExternalCompareItems(this.externalCompareItems, deleted)
        if (res.mode === 'compare') {
          this.externalCompareItems = sortByImageQuality(res.items)
          const totalPages = Math.max(1, Math.ceil(this.externalCompareItems.length / COMPARE_PAGE_SIZE))
          if (this.comparePage > totalPages) {
            this.comparePage = totalPages
          }
          this.seq++
          return
        }
        if (res.mode === 'single') {
          const survivor = res.survivor
          this.externalCompareItems = null
          this.externalCompareSource = null
          this.duplicateGroupId = null
          this.duplicateGroupIdx = 0
          this.comparePage = 1
          this.list = [survivor]
          this.listSource = 'duplicate'
          this.current = survivor.imageId
          this.currentFileId = survivor.fileId
          this.seq++
          return
        }
        this.close()
        return
      }
      if (this.list && this.listSource === 'duplicate') {
        const oldIndex =
          this.currentFileId !== null
            ? this.list.findIndex((i) => i.fileId === this.currentFileId)
            : -1
        const next = this.list.filter((i) => !deleted.has(i.fileId))
        if (next.length === 0) {
          this.close()
          return
        }
        this.list = next
        if (this.currentFileId !== null && deleted.has(this.currentFileId)) {
          const at = oldIndex >= 0 ? Math.min(oldIndex, next.length - 1) : 0
          this.current = next[at].imageId
          this.currentFileId = next[at].fileId
          this.seq++
        }
      }
    },
    // 从助手结果列表里移除已删除的图
    removeFromList(imageId: number): void {
      if (!this.list) return
      const oldIndex = this.list.findIndex((i) => i.imageId === imageId)
      const next = this.list.filter((i) => i.imageId !== imageId)
      if (next.length === 0) {
        this.close()
        return
      }
      this.list = next
      if (this.current === imageId) {
        const at = oldIndex >= 0 ? Math.min(oldIndex, next.length - 1) : 0
        this.current = next[at].imageId
        this.currentFileId = this.currentFileId !== null ? next[at].fileId : null
        this.seq++
      }
    },
    // 更新助手结果列表里某张图的本地属性（如 R-18）
    patchListItem(imageId: number, patcher: (item: GalleryItemVO) => GalleryItemVO): void {
      if (!this.list) return
      let changed = false
      const next = this.list.map((it) => {
        if (it.imageId !== imageId) return it
        changed = true
        return patcher(it)
      })
      if (changed) {
        this.list = next
      }
    },
    // 上一张（-1）/ 下一张（1）
    step(dir: -1 | 1): void {
      if (this.attachment || this.compareIds || this.externalCompareItems) return
      if (this.currentFileId !== null) {
        const order = this.items.map((i) => i.fileId)
        if (order.length === 0) {
          this.close()
          return
        }
        const cur = Math.max(0, order.indexOf(this.currentFileId))
        const nextItem = this.items[(cur + dir + order.length) % order.length]
        this.currentFileId = nextItem.fileId
        this.current = nextItem.imageId
        this.seq++
        return
      }
      const order = this.items.map((i) => i.imageId)
      if (order.length === 0) {
        this.close()
        return
      }
      const cur = Math.max(0, order.indexOf(this.currentId ?? order[0]))
      const next = order[(cur + dir + order.length) % order.length]
      if (this.list) {
        this.current = next
      } else {
        useGalleryStore().selectOne(next)
      }
      this.seq++
    }
  }
})
