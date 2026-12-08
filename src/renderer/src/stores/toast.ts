import { defineStore } from 'pinia'

// 顶部提示条：成功提示 5 秒后自动消失（可带“撤销”）；错误提示也自动消失；加载提示持续显示直到被替换或关闭
export type ToastKind = 'ok' | 'error' | 'loading'

// 自动消失的时间（毫秒）
const AUTO_HIDE_MS = 5000

let hideTimer: ReturnType<typeof setTimeout> | null = null
// 当前提示条的撤销动作（换下一条提示或消失后就没了）
let undoAction: (() => Promise<void> | void) | null = null

export const useToastStore = defineStore('toast', {
  state: () => ({
    text: '',
    kind: 'ok' as ToastKind,
    undoable: false,
    actionLabel: '撤销',
    // 每次弹出加一，界面用它重新播放弹入动画
    seq: 0
  }),
  getters: {
    visible: (s): boolean => s.text !== ''
  },
  actions: {
    // 弹一条提示，替换掉正在显示的那条；undo 给了就显示操作按钮（默认“撤销”，可自定义如“去看看”）
    show(text: string, kind: ToastKind = 'ok', undo?: () => Promise<void> | void, actionLabel = '撤销'): void {
      if (hideTimer) {
        clearTimeout(hideTimer)
        hideTimer = null
      }
      this.text = text
      this.kind = kind
      undoAction = kind === 'ok' ? (undo ?? null) : null
      this.undoable = undoAction !== null
      this.actionLabel = actionLabel
      this.seq += 1
      if (kind !== 'loading') {
        hideTimer = setTimeout(() => this.close(), AUTO_HIDE_MS)
      }
    },
    // 弹一条持续显示中的加载提示，返回序号供后续按需关闭或替换
    showLoading(text: string): number {
      this.show(text, 'loading')
      return this.seq
    },
    // 仅当当前仍是该加载提示时才关闭，避免误关后续新提示
    dismissIf(seq: number): void {
      if (this.seq === seq) {
        this.close()
      }
    },
    // 点操作按钮：先关提示条，再执行回调
    async undo(): Promise<void> {
      const action = undoAction
      this.close()
      if (action) {
        await action()
      }
    },
    // 关掉提示
    close(): void {
      if (hideTimer) {
        clearTimeout(hideTimer)
        hideTimer = null
      }
      undoAction = null
      this.undoable = false
      this.actionLabel = '撤销'
      this.text = ''
    }
  }
})
