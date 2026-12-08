import { defineStore } from 'pinia'
import { markRaw } from 'vue'
import type {
  CopyImagesOptionsDTO,
  GalleryQueryDTO,
  MoveImagesOptionsDTO,
  TransferResultVO,
  TransferRootsVO
} from '@shared/api'
import { copyImages, fetchTransferRoots, moveImages, undoDelete, undoTransfer } from '@/api/files'
import { fetchImageDetail } from '@/api/gallery'
import { copyImageWithFeedback } from '@/composables/copyImage'
import { useGalleryStore } from './gallery'
import { useLibraryStore } from './library'
import { useSettingsStore } from './settings'
import { useToastStore } from './toast'
import { useViewStore } from './view'
import {
  dirKey,
  errText,
  formatTransferToast,
  within,
  type DirectTransferMode,
  type TransferDialogMode,
  type TransferMode
} from './transferFormat'

export type { DirectTransferMode, TransferDialogMode, TransferMode }

export type TransferRunOptions = CopyImagesOptionsDTO & MoveImagesOptionsDTO

export interface GalleryClipboard {
  mode: 'copy' | 'cut'
  ids: number[]
  query: GalleryQueryDTO
}

// 归入 / 更换类目录对话框 + 图库剪贴板复制/剪切/粘贴
export const useTransferStore = defineStore('transfer', {
  state: () => ({
    mode: null as TransferDialogMode | null,
    // 打开时固定操作对象和来源视图，后台刷新或选中项变化不会改变本次文件操作。
    source: null as { ids: number[]; query: GalleryQueryDTO } | null,
    roots: null as TransferRootsVO | null,
    // 选中的目标类目录（更换类目录只有一个）
    picked: [] as string[],
    // 单张时：当前所在类目录（“当前位置”）和已有副本的目录，都已转成小写
    here: '',
    copies: [] as string[],
    // 打开时自动展开到这些目录，原样大小写
    expandTo: [] as string[],
    cleanupSource: false,
    hasSourceCopy: false,
    busy: false,
    clipboard: null as GalleryClipboard | null
  }),
  getters: {
    cutSet: (s): ReadonlySet<number> => new Set(s.clipboard?.mode === 'cut' ? s.clipboard.ids : []),
    showCleanupOption: (s): boolean => {
      if (s.mode !== 'archive' || !s.roots || !s.source) {
        return false
      }
      if (s.source.ids.length === 1 && !s.hasSourceCopy) {
        return false
      }
      return s.picked.some((p) => within(s.roots!.home, p))
    }
  },
  actions: {
    // 打开类目录选择对话框：archive（归入类目录…）或 relocate（更换类目录…）
    async open(mode: TransferDialogMode): Promise<void> {
      const gallery = useGalleryStore()
      const ids = gallery.targets()
      const query = gallery.query()
      if (!ids.length || !query || this.mode) {
        return
      }
      const source = markRaw({ ids, query })
      this.source = source
      this.mode = mode
      this.roots = null
      this.picked = []
      this.here = ''
      this.copies = []
      this.expandTo = []
      this.hasSourceCopy = false
      this.cleanupSource = mode === 'archive' ? Boolean(useSettingsStore().values.cleanupSourceAfterArchive) : false
      try {
        const cachedDetail = gallery.detail?.imageId === ids[0] ? gallery.detail : null
        const [roots, detail] = await Promise.all([
          fetchTransferRoots(),
          ids.length === 1 ? cachedDetail ?? fetchImageDetail(ids[0]) : null
        ])
        if (this.source !== source) return
        if (detail) {
          const loc =
            detail.locations.find((l) => l.rootKind === 'CATEGORY' && !l.missing && !l.offline) ??
            detail.locations.find((l) => l.rootKind === 'CATEGORY')
          this.here = mode === 'relocate' && loc ? dirKey(loc.path) : ''
          this.copies = detail.locations.map((l) => dirKey(l.path))
          this.hasSourceCopy = detail.locations.some((l) => l.rootKind === 'SOURCE' && !l.missing && !l.offline)
          const dirs = (mode === 'archive' ? detail.locations : loc ? [loc] : []).map((l) =>
            l.path.slice(0, l.path.lastIndexOf('\\'))
          )
          this.expandTo = [...new Set(dirs)]
        }
        this.roots = roots
      } catch (err) {
        if (this.source !== source) return
        this.close()
        useToastStore().show(errText(err), 'error')
      }
    },
    close(): void {
      if (!this.busy) {
        this.mode = null
        this.source = null
      }
    },
    // 这个目录能不能选；不能选时返回行尾的说明
    lockOf(path: string): string {
      const key = path.toLowerCase()
      if (this.here && key === this.here) {
        return '当前位置'
      }
      if (this.mode === 'archive' && this.copies.includes(key)) {
        return '已有副本'
      }
      return ''
    },
    setCleanupSource(next: boolean): void {
      this.cleanupSource = next
      void useSettingsStore()
        .update({ cleanupSourceAfterArchive: next })
        .catch((err) => {
          useToastStore().show(errText(err), 'error')
        })
    },
    // 点一行：更换类目录单选，归入类目录多选
    toggle(path: string): void {
      if (this.lockOf(path)) {
        return
      }
      if (this.mode === 'relocate') {
        this.picked = [path]
      } else {
        this.picked = this.picked.includes(path) ? this.picked.filter((p) => p !== path) : [...this.picked, path]
      }
    },
    // Ctrl + C：单张同时写入系统剪贴板（方便外发）与图库剪贴板；多选写入图库剪贴板
    async copySelection(): Promise<void> {
      const gallery = useGalleryStore()
      const toast = useToastStore()
      const ids = gallery.targets()
      const query = gallery.query()
      if (!ids.length || !query) {
        return
      }
      if (!gallery.multi && gallery.primaryItem?.fileId !== undefined) {
        const ok = await copyImageWithFeedback(gallery.primaryItem.fileId, gallery.primaryItem, {
          suppressSuccessToast: true
        })
        if (!ok) {
          return
        }
      }
      this.clipboard = markRaw<GalleryClipboard>({ mode: 'copy', ids: [...ids], query })
      toast.show(ids.length === 1 ? '已复制图片' : `已复制 ${ids.length} 张图片`)
    },
    // Ctrl + X：记下待剪切移动的图片列表
    cutSelection(): void {
      const gallery = useGalleryStore()
      const toast = useToastStore()
      const ids = gallery.targets()
      const query = gallery.query()
      if (!ids.length || !query) {
        return
      }
      this.clipboard = markRaw<GalleryClipboard>({ mode: 'cut', ids: [...ids], query })
      toast.show(ids.length === 1 ? '已剪切图片' : `已剪切 ${ids.length} 张图片`)
    },
    clearClipboard(): void {
      this.clipboard = null
    },
    // Ctrl + V：粘贴到当前所在的源目录或类目录
    async pasteIntoCurrentDir(): Promise<void> {
      const clip = this.clipboard
      if (!clip || this.busy) {
        return
      }
      const viewStore = useViewStore()
      const toast = useToastStore()
      if (viewStore.page !== 'gallery' || viewStore.view !== 'dir' || !viewStore.dir) {
        toast.show('先切到具体的源目录或类目录再粘贴')
        return
      }
      const dir = viewStore.dir
      let targetAbs: string
      if (dir.kind === 'source') {
        const src = useLibraryStore().overview?.sources.find((s) => s.id === dir.id)
        if (!src || src.offline) {
          toast.show('目标源目录当前不可用', 'error')
          return
        }
        targetAbs = dir.sub ? `${src.path}\\${dir.sub}` : src.path
      } else {
        let home = this.roots?.home
        if (!home) {
          try {
            const roots = await fetchTransferRoots()
            this.roots = roots
            home = roots.home
          } catch (err) {
            toast.show(errText(err), 'error')
            return
          }
        }
        targetAbs = `${home.replace(/\\+$/, '')}\\${dir.name}`
      }
      this.busy = true
      try {
        if (clip.mode === 'copy') {
          await this.runDirect('copy', clip.query, clip.ids, [targetAbs], { allowDuplicateInDir: true })
        } else {
          const ok = await this.runDirect('move', clip.query, clip.ids, [targetAbs])
          if (ok && this.clipboard === clip) {
            this.clipboard = null
          }
        }
      } finally {
        this.busy = false
      }
    },
    // 执行对话框确认
    async confirm(): Promise<void> {
      const source = this.source
      const mode = this.mode
      if (!source || !mode || this.picked.length === 0 || this.busy) {
        return
      }
      this.busy = true
      const options: TransferRunOptions | undefined =
        mode === 'relocate'
          ? { preferCategorySource: true }
          : mode === 'archive' && this.cleanupSource && this.showCleanupOption
            ? { cleanupArchivedSource: true }
            : undefined
      const ok = await this.runDirect(mode, source.query, source.ids, this.picked, options)
      this.busy = false
      if (ok) {
        this.close()
      }
    },
    // 执行移动 / 复制（对话框确认、拖到侧栏源目录、快捷键粘贴都走这里）；成功返回 true
    async runDirect(
      mode: TransferMode,
      query: GalleryQueryDTO,
      rawIds: number[],
      rawTargets: string[],
      options?: TransferRunOptions
    ): Promise<boolean> {
      const gallery = useGalleryStore()
      const toast = useToastStore()
      // 都可能是响应式数组，IPC 只能传普通数组
      const ids = [...rawIds]
      const targets = [...rawTargets]
      try {
        const isMoveLike = mode === 'move' || mode === 'relocate'
        const moveOpts: MoveImagesOptionsDTO | undefined =
          mode === 'relocate' || options?.preferCategorySource ? { preferCategorySource: true } : undefined
        const copyOpts: CopyImagesOptionsDTO | undefined =
          !isMoveLike && (options?.cleanupArchivedSource || options?.allowDuplicateInDir)
            ? {
                ...(options.cleanupArchivedSource ? { cleanupArchivedSource: true } : {}),
                ...(options.allowDuplicateInDir ? { allowDuplicateInDir: true } : {})
              }
            : undefined
        const res = isMoveLike
          ? moveOpts
            ? await moveImages(query, ids, targets[0], moveOpts)
            : await moveImages(query, ids, targets[0])
          : copyOpts
            ? await copyImages(query, ids, targets, copyOpts)
            : await copyImages(query, ids, targets)
        await gallery.afterEdit()
        this.report(mode, res, targets)
        return res.failed === 0
      } catch (err) {
        toast.show(errText(err), 'error')
        return false
      }
    },
    // 结果提示：全失败、部分失败报红；都在原处时说明没动；成功带撤销
    report(mode: TransferMode, res: TransferResultVO, picked: string[]): void {
      const toast = useToastStore()
      const plan = formatTransferToast(mode, res, picked)
      if (!plan.canUndo) {
        toast.show(plan.text, plan.tone)
        return
      }
      const batchId = res.batchId
      const cleanupBatchId = res.cleanupBatchId ?? null
      toast.show(plan.text, 'ok', async () => {
        if (cleanupBatchId !== null) {
          try {
            await undoDelete(cleanupBatchId)
          } catch {
            toast.show('源图已进回收站，请先从回收站还原，已保留类目录文件', 'error')
            return
          }
        }
        try {
          if (batchId !== null) {
            const undo = await undoTransfer(batchId)
            await useGalleryStore().afterEdit()
            if (undo.failed > 0) {
              toast.show(`有 ${undo.failed} 张没撤销成功：${undo.error ?? '原因不明'}`, 'error')
            }
            return
          }
          await useGalleryStore().afterEdit()
        } catch (err) {
          toast.show(errText(err), 'error')
        }
      })
    }
  }
})
