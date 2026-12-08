import { copyImageToClipboard } from '@/api/files'
import { useToastStore } from '@/stores/toast'
import {
  COPY_LOADING_DELAY_MS,
  formatCopyLoadingText,
  shouldShowCopyLoadingImmediately,
  type CopyImageMeta
} from '@/utils/copyImage'

export type { CopyImageMeta }

let copyInFlight = false

/**
 * 复制图片到系统剪贴板并给出顶部加载转圈反馈：
 * 大图、动图或需要重编码的非 PNG 格式立即显示提示，小图超过 120ms 再显示以避免闪屏。
 */
export async function copyImageWithFeedback(
  fileId: number,
  meta?: CopyImageMeta | null,
  opts?: { successText?: string; suppressSuccessToast?: boolean }
): Promise<boolean> {
  if (copyInFlight) return false
  copyInFlight = true
  const toast = useToastStore()
  const loadingText = formatCopyLoadingText(meta)
  let loadingSeq: number | null = null
  let delayTimer: ReturnType<typeof setTimeout> | null = null

  if (shouldShowCopyLoadingImmediately(meta)) {
    loadingSeq = toast.showLoading(loadingText)
  } else {
    delayTimer = setTimeout(() => {
      delayTimer = null
      loadingSeq = toast.showLoading(loadingText)
    }, COPY_LOADING_DELAY_MS)
  }

  try {
    await copyImageToClipboard(fileId)
    if (delayTimer) {
      clearTimeout(delayTimer)
      delayTimer = null
    }
    if (opts?.suppressSuccessToast) {
      if (loadingSeq !== null) toast.dismissIf(loadingSeq)
    } else {
      toast.show(opts?.successText ?? '已复制到剪贴板')
    }
    return true
  } catch (err) {
    if (delayTimer) {
      clearTimeout(delayTimer)
      delayTimer = null
    }
    toast.show(err instanceof Error ? err.message : String(err), 'error')
    return false
  } finally {
    if (delayTimer) {
      clearTimeout(delayTimer)
    }
    copyInFlight = false
  }
}
