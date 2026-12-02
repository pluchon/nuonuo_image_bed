import { defineStore } from 'pinia'
import type { DuplicateGroupVO, DuplicateItemVO } from '@shared/api'
import { undoDelete } from '@/api/files'
import { deleteImageFiles, findDuplicates } from '@/api/gallery'
import { useGalleryStore } from './gallery'
import { useLibraryStore } from './library'
import { useTagsStore } from './tags'
import { useToastStore } from './toast'

// 重复图片字节格式化：0 或 < 1024 返回 B，其余按 KB / MB / GB 显示
export function formatDuplicateBytes(n: number): string {
  if (!Number.isFinite(n) || n < 1024) {
    return `${Math.max(0, Math.round(Number.isFinite(n) ? n : 0))} B`
  }
  if (n < 1024 * 1024) {
    return `${Math.round(n / 1024)} KB`
  }
  if (n < 1024 * 1024 * 1024) {
    return `${(n / 1024 / 1024).toFixed(1)} MB`
  }
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function canSelectFile(groups: readonly DuplicateGroupVO[], selected: ReadonlySet<number>, fileId: number): boolean {
  for (const g of groups) {
    if (!g.items.some((item) => item.fileId === fileId)) continue
    const keptAfter = g.items.filter((item) => item.fileId !== fileId && !selected.has(item.fileId)).length
    if (keptAfter < 1) return false
  }
  return true
}

function defaultGroupTargets(group: DuplicateGroupVO): DuplicateItemVO[] {
  const hasRecommended = group.items.some((item) => item.recommended)
  return group.items.filter((item, idx) => (hasRecommended ? !item.recommended : idx !== 0))
}

function computeAllReclaimableIds(groups: readonly DuplicateGroupVO[], selected: ReadonlySet<number>): number[] {
  const plan = new Set<number>()
  const ordered: number[] = []
  const addId = (fileId: number): void => {
    if (plan.has(fileId)) return
    plan.add(fileId)
    ordered.push(fileId)
  }

  for (const g of groups) {
    for (const item of g.items) {
      if (selected.has(item.fileId)) {
        addId(item.fileId)
      }
    }
  }

  for (const g of groups) {
    const hasCustom = g.items.some((item) => selected.has(item.fileId))
    if (hasCustom) continue
    for (const item of defaultGroupTargets(g)) {
      if (!plan.has(item.fileId) && canSelectFile(groups, plan, item.fileId)) {
        addId(item.fileId)
      }
    }
  }

  return ordered
}

function sumBytesForIds(groups: readonly DuplicateGroupVO[], targetSet: ReadonlySet<number>): number {
  const seen = new Set<number>()
  let total = 0
  for (const g of groups) {
    for (const item of g.items) {
      if (targetSet.has(item.fileId) && !seen.has(item.fileId)) {
        seen.add(item.fileId)
        total += item.byteSize
      }
    }
  }
  return total
}

function pruneGroupsAfterDelete(groups: readonly DuplicateGroupVO[], deletedIds: ReadonlySet<number>): DuplicateGroupVO[] {
  const nextGroups: DuplicateGroupVO[] = []
  for (const g of groups) {
    const remaining = g.items.filter((item) => !deletedIds.has(item.fileId)).map((item) => ({ ...item }))
    if (remaining.length < 2) continue
    if (!remaining.some((item) => item.recommended)) {
      remaining[0] = { ...remaining[0], recommended: true }
    }
    nextGroups.push({
      id: g.id,
      kind: g.kind,
      items: remaining
    })
  }
  return nextGroups
}

let scanSeq = 0

export const useDuplicatesStore = defineStore('duplicates', {
  state: () => ({
    open: false,
    loaded: false,
    loading: false,
    busy: false,
    error: '',
    groups: [] as DuplicateGroupVO[],
    selected: new Set<number>()
  }),
  getters: {
    selectedIds: (s): number[] => {
      const seen = new Set<number>()
      const ids: number[] = []
      for (const g of s.groups) {
        for (const item of g.items) {
          if (s.selected.has(item.fileId) && !seen.has(item.fileId)) {
            seen.add(item.fileId)
            ids.push(item.fileId)
          }
        }
      }
      return ids
    },
    selectedBytes: (s): number => sumBytesForIds(s.groups, s.selected),
    allReclaimableIds: (s): number[] => computeAllReclaimableIds(s.groups, s.selected),
    totalReclaimableBytes(): number {
      return sumBytesForIds(this.groups, new Set(this.allReclaimableIds))
    }
  },
  actions: {
    isSelected(fileId: number): boolean {
      return this.selected.has(fileId)
    },
    isGroupSelected(g: DuplicateGroupVO): boolean {
      return g.items.some((item) => this.selected.has(item.fileId))
    },
    async scan(force = false): Promise<void> {
      const seq = ++scanSeq
      this.loading = true
      this.error = ''
      try {
        const res = await findDuplicates(force ? { force: true } : undefined)
        if (seq !== scanSeq) return
        this.groups = res.groups
        this.selected = new Set<number>()
        this.loaded = true
      } catch (err) {
        if (seq !== scanSeq) return
        this.groups = []
        this.selected = new Set<number>()
        this.loaded = false
        this.error = errText(err)
      } finally {
        if (seq === scanSeq) {
          this.loading = false
        }
      }
    },
    async openDialog(): Promise<void> {
      this.open = true
      if (!this.loaded && !this.loading) {
        await this.scan(false)
      }
    },
    closeDialog(): void {
      this.open = false
    },
    async rescan(): Promise<void> {
      if (this.busy) return
      await this.scan(true)
    },
    toggleGroup(g: DuplicateGroupVO): void {
      if (this.busy) return
      const next = new Set(this.selected)
      if (this.isGroupSelected(g)) {
        for (const item of g.items) {
          next.delete(item.fileId)
        }
        this.selected = next
        return
      }
      for (const item of defaultGroupTargets(g)) {
        if (canSelectFile(this.groups, next, item.fileId)) {
          next.add(item.fileId)
        }
      }
      this.selected = next
    },
    toggleItem(_g: DuplicateGroupVO, item: DuplicateItemVO): void {
      if (this.busy) return
      const next = new Set(this.selected)
      if (next.has(item.fileId)) {
        next.delete(item.fileId)
        this.selected = next
        return
      }
      if (!canSelectFile(this.groups, next, item.fileId)) {
        return
      }
      next.add(item.fileId)
      this.selected = next
    },
    async cleanFileIds(fileIds: readonly number[]): Promise<void> {
      const ids = [...new Set(fileIds)]
      if (!ids.length || this.busy) return
      const toast = useToastStore()
      this.busy = true
      try {
        const res = await deleteImageFiles(ids)
        const deletedSet = new Set(ids)
        const nextGroups = pruneGroupsAfterDelete(this.groups, deletedSet)
        const remainingIds = new Set<number>()
        for (const g of nextGroups) {
          for (const item of g.items) {
            remainingIds.add(item.fileId)
          }
        }
        const nextSelected = new Set<number>()
        for (const id of this.selected) {
          if (remainingIds.has(id)) {
            nextSelected.add(id)
          }
        }
        this.groups = nextGroups
        this.selected = nextSelected

        await Promise.all([useLibraryStore().load(), useGalleryStore().load(), useTagsStore().load()])

        const text = res.images === 1 ? '已将多余副本移入系统回收站' : `已将 ${res.images} 份多余副本移入系统回收站`
        toast.show(text, 'ok', async () => {
          try {
            await undoDelete(res.batchId)
            await Promise.all([useLibraryStore().load(), useGalleryStore().load(), useTagsStore().load()])
            this.loaded = false
            if (this.open) {
              await this.scan(false)
            }
          } catch (err) {
            toast.show(errText(err), 'error')
          }
        })

        if (this.groups.length === 0) {
          this.open = false
        }
      } catch (err) {
        toast.show(errText(err), 'error')
      } finally {
        this.busy = false
      }
    },
    async cleanSelected(): Promise<void> {
      await this.cleanFileIds(this.selectedIds)
    },
    async cleanAll(): Promise<void> {
      await this.cleanFileIds(this.allReclaimableIds)
    }
  }
})
