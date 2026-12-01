import { defineStore } from 'pinia'
import type { GalleryItemVO } from '@shared/api'
import { fitScale } from '../utils/viewerMath'
import type { RectBox } from '../utils/viewerMotion'
import { useGalleryStore } from './gallery'

// 对比舞台中间分隔线宽度（px）
export const COMPARE_DIVIDER_PX = 1

export type CompareReconcileResult =
  | { mode: 'compare'; compareIds: [number, number] }
  | { mode: 'single'; survivorId: number }
  | { mode: 'close' }

// 对比视图每侧栏的可用尺寸（减去中间 1px 分隔线后均分）
export function comparePaneSize(stageW: number, stageH: number, dividerPx = COMPARE_DIVIDER_PX): { width: number; height: number } {
  return {
    width: Math.max(0, (stageW - dividerPx) / 2),
    height: Math.max(0, stageH)
  }
}

// 计算对比两侧各自适应栏宽的缩放比例，以及同步缩放共用的基准比例（取较小值以确保“原始大小/上限”可覆盖更高分辨率一侧）
export function compareFitScales(
  left: { width: number; height: number },
  right: { width: number; height: number },
  paneW: number,
  paneH: number,
  rot = 0
): { left: number; right: number; shared: number } {
  const leftFit = fitScale(left.width, left.height, paneW, paneH, rot)
  const rightFit = fitScale(right.width, right.height, paneW, paneH, rot)
  return {
    left: leftFit,
    right: rightFit,
    shared: Math.min(leftFit, rightFit)
  }
}

// 对比中列表变化后的状态收敛：两张都在保持对比；仅剩一张回落单图；都不在则关闭
export function reconcileCompareIds(
  compareIds: readonly [number, number],
  items: ReadonlyArray<Pick<GalleryItemVO, 'imageId'>>
): CompareReconcileResult {
  const ids = new Set(items.map((i) => i.imageId))
  const firstAlive = ids.has(compareIds[0])
  const secondAlive = ids.has(compareIds[1])
  if (firstAlive && secondAlive) {
    return { mode: 'compare', compareIds: [compareIds[0], compareIds[1]] }
  }
  if (firstAlive || secondAlive) {
    return { mode: 'single', survivorId: firstAlive ? compareIds[0] : compareIds[1] }
  }
  return { mode: 'close' }
}

// 大图查看：默认看的是网格当前选中的那张（gallery.primary），上一张 / 下一张按网格顺序走、首尾相接；
// 网格正好选中 2 张且未指定单张 id 时进入双图并排对比；从诺诺助手里打开时看的是那次回复的结果图
export const useViewerStore = defineStore('viewer', {
  state: () => ({
    open: false,
    attachment: null as { name: string; dataUrl: string; preview?: string } | null,
    // 每换一张或重新打开加一（组件据此把缩放、旋转、平移还原）
    seq: 0,
    // 诺诺助手里打开时的图片列表和当前那张；为空表示看网格
    list: null as GalleryItemVO[] | null,
    current: null as number | null,
    // 双图并排对比时的两张图片 id；为空表示单图或附件
    compareIds: null as [number, number] | null,
    // 打开大图时的缩略图起点位置（单图自然运镜用）
    originRect: null as RectBox | null,
    // 关闭瞬间记录模式与图片 id（供退场飞回动画查找缩略图坐标）
    lastClosedId: null as number | null,
    lastClosedMode: 'single' as 'single' | 'compare' | 'attachment'
  }),
  getters: {
    comparing: (s): boolean => Boolean(s.compareIds),
    compareItems(s): [GalleryItemVO, GalleryItemVO] | null {
      if (!s.compareIds) return null
      const items = useGalleryStore().items
      const first = items.find((i) => i.imageId === s.compareIds![0])
      const second = items.find((i) => i.imageId === s.compareIds![1])
      return first && second ? [first, second] : null
    },
    // 能切换的全部图
    items(s): GalleryItemVO[] {
      if (s.attachment || s.compareIds) return []
      return s.list ?? useGalleryStore().items
    },
    // 当前那张的 id
    currentId(s): number | null {
      if (s.attachment || s.compareIds) return null
      return s.list ? s.current : useGalleryStore().primary
    },
    // 当前那张
    currentItem(): GalleryItemVO | null {
      return this.items.find((i) => i.imageId === this.currentId) ?? null
    }
  },
  actions: {
    // 打开：未传 id 且正好选中 2 张时进入并排对比；传了 id 就先单选它；没有选中的图就不开
    show(imageId?: number, originRect?: RectBox | null): void {
      this.attachment = null
      const gallery = useGalleryStore()
      this.list = null
      this.current = null
      if (imageId === undefined && gallery.selected.length === 2) {
        const [a, b] = gallery.selected
        if (a !== b && gallery.items.some((i) => i.imageId === a) && gallery.items.some((i) => i.imageId === b)) {
          this.compareIds = [a, b]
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
      this.list = items
      this.current = imageId
      this.originRect = originRect ?? null
      this.open = true
      this.seq++
    },
    showAttachment(name: string, dataUrl: string, preview?: string): void {
      this.list = null
      this.current = null
      this.compareIds = null
      this.originRect = null
      this.attachment = { name: name || '图片', dataUrl, preview }
      this.open = true
      this.seq++
    },
    close(): void {
      this.lastClosedMode = this.compareIds ? 'compare' : this.attachment ? 'attachment' : 'single'
      this.lastClosedId = this.lastClosedMode === 'single' ? this.currentId : null
      this.originRect = null
      this.attachment = null
      this.open = false
      this.list = null
      this.current = null
      this.compareIds = null
    },
    // 对比中有图被删或离开当前列表时，仅剩一张自动回落为单图，两张都不在则关闭
    reconcileCompare(): void {
      if (!this.open || !this.compareIds) return
      const gallery = useGalleryStore()
      const res = reconcileCompareIds(this.compareIds, gallery.items)
      if (res.mode === 'compare') return
      this.compareIds = null
      if (res.mode === 'single') {
        gallery.selectOne(res.survivorId)
        this.seq++
        return
      }
      this.close()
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
      if (this.attachment || this.compareIds) return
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
