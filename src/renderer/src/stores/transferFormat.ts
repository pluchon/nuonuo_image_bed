import type { TransferResultVO } from '@shared/api'

export type TransferDialogMode = 'archive' | 'relocate'
export type DirectTransferMode = 'move' | 'copy'
export type TransferMode = TransferDialogMode | DirectTransferMode

export interface TransferToastPlan {
  text: string
  tone: 'ok' | 'error'
  canUndo: boolean
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function dirKey(path: string): string {
  return path.slice(0, path.lastIndexOf('\\')).toLowerCase()
}

export function within(parent: string, child: string): boolean {
  const p = parent.replace(/\\+$/, '').toLowerCase()
  const c = child.replace(/\\+$/, '').toLowerCase()
  return !!p && (c === p || c.startsWith(`${p}\\`))
}

export function lastName(path: string): string {
  return path.replace(/\\$/, '').split('\\').pop() ?? path
}

const VERBS: Record<TransferMode, string> = {
  move: '移动',
  relocate: '更换目录',
  archive: '归档',
  copy: '复制'
}

export function formatTransferToast(
  mode: TransferMode,
  res: TransferResultVO,
  picked: readonly string[]
): TransferToastPlan {
  if (res.failed > 0) {
    return {
      text: `有 ${res.failed} 张没${VERBS[mode]}成功：${res.error ?? '原因不明'}`,
      tone: 'error',
      canUndo: false
    }
  }
  const cleanupBatchId = res.cleanupBatchId ?? null
  const cleanedSources = res.cleanedSources ?? 0
  const protectedSources = res.protectedSources ?? 0
  if (res.done === 0 && cleanupBatchId === null) {
    if (protectedSources > 0) {
      return { text: '类目录文件校验未通过，已保留源图', tone: 'error', canUndo: false }
    }
    const isMoveLike = mode === 'move' || mode === 'relocate'
    return { text: isMoveLike ? '已经在这个目录里了' : '这些目录里已经有了', tone: 'ok', canUndo: false }
  }
  let text =
    mode === 'relocate'
      ? res.done === 1
        ? `已换到「${lastName(picked[0])}」`
        : `已将 ${res.done} 张换到「${lastName(picked[0])}」`
      : mode === 'move'
        ? `已移动 ${res.done} 张到「${lastName(picked[0])}」`
        : res.done === 0
          ? `已归档，清理 ${cleanedSources} 份源图`
          : mode === 'archive'
            ? picked.length === 1
              ? `已归档 ${res.done} 张到「${lastName(picked[0])}」`
              : `已归档到 ${picked.length} 个类目录`
            : picked.length === 1
              ? `已复制 ${res.done} 张到「${lastName(picked[0])}」`
              : `已生成 ${res.done} 份副本`
  if (res.done > 0 && cleanupBatchId !== null) {
    text += `，已清理 ${cleanedSources || res.done} 份源图`
  }
  if (protectedSources > 0) {
    text += `，保留 ${protectedSources} 份未校验源图`
  }
  if (res.skipped > 0) {
    text += `，跳过 ${res.skipped} 项`
  }
  return {
    text,
    tone: 'ok',
    canUndo: res.batchId !== null || cleanupBatchId !== null
  }
}
