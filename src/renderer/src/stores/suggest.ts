import { defineStore } from 'pinia'
import type { AiSuggestionVO } from '@shared/api'
import { acceptAllSuggestions, decideManySuggestions, decideSuggestion, recomputeSuggestionDirs, retargetSuggestionDir } from '@/api/look'
import { useGalleryStore } from './gallery'
import { useToastStore } from './toast'

// “AI 建议”视图里多张图一起采用或不要：一组、多选、键盘快审（A / X）
export const useSuggestStore = defineStore('suggest', {
  state: () => ({
    busy: false,
    revision: 0
  }),
  actions: {
    bumpRevision(): void {
      this.revision += 1
    },
    // 一起处理这些图的全部建议；处理完的图离开列表，选中移到下一张
    async decide(imageIds: number[], accept: boolean): Promise<void> {
      if (this.busy || imageIds.length === 0) {
        return
      }
      const toast = useToastStore()
      this.busy = true
      try {
        const res = await decideManySuggestions(imageIds, accept)
        if (res.failed > 0) {
          toast.show(`有 ${res.failed} 张没处理成：${res.error ?? '原因不明'}`, 'error')
        } else if (imageIds.length > 1) {
          toast.show(accept ? `采用了 ${res.done} 张的建议` : `不要了 ${res.done} 张的建议`)
        }
      } catch (err) {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
      } finally {
        this.busy = false
        await useGalleryStore().afterEdit()
      }
    },
    // 单张图采用或不要一项建议（可带行内编辑后的内容）
    decideItem(imageId: number, key: string, accept: boolean, value?: string): Promise<AiSuggestionVO[]> {
      return decideSuggestion(imageId, key, accept, value)
    },
    // 单张图全部采用（可带各条行内编辑后的覆盖内容）
    acceptAll(imageId: number, overrides?: Record<string, string>): Promise<AiSuggestionVO[]> {
      return acceptAllSuggestions(imageId, overrides)
    },
    // 批量修改一组待确认“放进类目录”建议的目标目录
    async retargetDir(imageIds: number[], dir: string): Promise<boolean> {
      if (this.busy || imageIds.length === 0) {
        return false
      }
      const toast = useToastStore()
      this.busy = true
      try {
        const updated = await retargetSuggestionDir(imageIds, dir)
        await useGalleryStore().afterEdit()
        toast.show(updated > 0 ? `已将 ${updated} 张的建议目录改为「${dir}」` : '没有可修改的目录建议')
        return updated > 0
      } catch (err) {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
        return false
      } finally {
        this.busy = false
      }
    },
    // 0 token 按现行类目录树本地重算全部待确认目录建议
    async recomputeDirs(): Promise<void> {
      if (this.busy) {
        return
      }
      const toast = useToastStore()
      this.busy = true
      try {
        const res = await recomputeSuggestionDirs()
        await useGalleryStore().afterEdit()
        const changed = res.updated + res.added
        toast.show(changed > 0 ? `已按现行目录对齐 ${changed} 条建议` : '所有目录建议均已是最新')
      } catch (err) {
        toast.show(err instanceof Error ? err.message : String(err), 'error')
      } finally {
        this.busy = false
      }
    }
  }
})
