import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  formatCopyLoadingText,
  shouldShowCopyLoadingImmediately,
  type CopyImageMeta
} from '../../src/renderer/src/utils/copyImage'

const mockFiles = vi.hoisted(() => ({
  copyImageToClipboard: vi.fn<() => Promise<void>>()
}))

vi.mock('@/api/files', () => ({
  copyImageToClipboard: mockFiles.copyImageToClipboard
}))

const copyUtilPath = '../../src/renderer/src/utils/copyImage.ts'
vi.mock('@/utils/copyImage', async () => await import(copyUtilPath))

const toastModulePath = '../../src/renderer/src/stores/toast.ts'
const copyFeedbackPath = '../../src/renderer/src/composables/copyImage.ts'

type ToastStore = {
  visible: boolean
  kind: 'ok' | 'error' | 'loading'
  text: string
  seq: number
  showLoading: (text: string) => number
  dismissIf: (seq: number) => void
  show: (text: string, kind?: 'ok' | 'error' | 'loading') => void
}

let useToastStoreFn!: () => ToastStore
let copyImageWithFeedback!: (
  fileId: number,
  meta?: CopyImageMeta | null,
  opts?: { successText?: string; suppressSuccessToast?: boolean }
) => Promise<boolean>

beforeEach(async () => {
  setActivePinia(createPinia())
  mockFiles.copyImageToClipboard.mockReset()
  vi.useFakeTimers()
  const toastMod = (await import(toastModulePath)) as { useToastStore: () => ToastStore }
  useToastStoreFn = toastMod.useToastStore
  vi.doMock('@/stores/toast', () => ({ useToastStore: useToastStoreFn }))
  const copyMod = (await import(copyFeedbackPath)) as {
    copyImageWithFeedback: typeof copyImageWithFeedback
  }
  copyImageWithFeedback = copyMod.copyImageWithFeedback
})

afterEach(() => {
  vi.useRealTimers()
})

describe('copyImageWithFeedback & loading toast', () => {
  it('按格式与尺寸准确生成复制提示语与即时展示判定', () => {
    expect(formatCopyLoadingText({ format: 'GIF', byteSize: 512_000 })).toBe('正在复制动图…')
    expect(shouldShowCopyLoadingImmediately({ format: 'GIF', byteSize: 512_000 })).toBe(true)

    expect(formatCopyLoadingText({ format: 'JPG', byteSize: 4 * 1024 * 1024 })).toBe('正在复制该大图片…')
    expect(shouldShowCopyLoadingImmediately({ format: 'JPG', byteSize: 4 * 1024 * 1024 })).toBe(true)

    expect(formatCopyLoadingText({ format: 'PNG', width: 2560, height: 1600, byteSize: 900_000 })).toBe('正在复制该大图片…')
    expect(shouldShowCopyLoadingImmediately({ format: 'PNG', width: 2560, height: 1600 })).toBe(true)

    expect(formatCopyLoadingText({ format: 'WEBP', byteSize: 400_000, width: 1200, height: 800 })).toBe('正在复制 WEBP 图片…')
    expect(shouldShowCopyLoadingImmediately({ format: 'WEBP', byteSize: 400_000 })).toBe(true)

    expect(formatCopyLoadingText({ format: 'WEBP', byteSize: 6 * 1024 * 1024 })).toBe('正在复制该大图片（WEBP）…')
    expect(formatCopyLoadingText({ format: 'PNG', byteSize: 120_000, width: 640, height: 480 })).toBe('正在复制图片…')
    expect(shouldShowCopyLoadingImmediately({ format: 'PNG', byteSize: 120_000, width: 640, height: 480 })).toBe(false)
  })

  it('loading 提示不会 5 秒自动消失，大图复制完成后转为成功提示', async () => {
    const toast = useToastStoreFn()
    let resolveCopy!: () => void
    mockFiles.copyImageToClipboard.mockImplementation(
      () => new Promise<void>((resolve) => {
        resolveCopy = resolve
      })
    )

    const task = copyImageWithFeedback(12, { format: 'JPG', byteSize: 5 * 1024 * 1024 }, { successText: '已复制到剪贴板' })
    expect(toast.visible).toBe(true)
    expect(toast.kind).toBe('loading')
    expect(toast.text).toBe('正在复制该大图片…')

    vi.advanceTimersByTime(6000)
    expect(toast.visible).toBe(true)
    expect(toast.kind).toBe('loading')

    resolveCopy()
    expect(await task).toBe(true)
    expect(toast.kind).toBe('ok')
    expect(toast.text).toBe('已复制到剪贴板')

    vi.advanceTimersByTime(5000)
    expect(toast.visible).toBe(false)
  })

  it('小图在 120ms 内完成不闪烁 loading，超过 120ms 才展示 loading', async () => {
    const toast = useToastStoreFn()
    let resolveFast!: () => void
    mockFiles.copyImageToClipboard.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        resolveFast = resolve
      })
    )
    const fastTask = copyImageWithFeedback(1, { format: 'PNG', byteSize: 50_000, width: 320, height: 240 })
    expect(toast.visible).toBe(false)
    vi.advanceTimersByTime(50)
    expect(toast.visible).toBe(false)
    resolveFast()
    await fastTask
    expect(toast.kind).toBe('ok')

    let resolveSlow!: () => void
    mockFiles.copyImageToClipboard.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        resolveSlow = resolve
      })
    )
    const slowTask = copyImageWithFeedback(2, { format: 'PNG', byteSize: 50_000, width: 320, height: 240 })
    vi.advanceTimersByTime(125)
    expect(toast.visible).toBe(true)
    expect(toast.kind).toBe('loading')
    expect(toast.text).toBe('正在复制图片…')
    resolveSlow()
    await slowTask
    expect(toast.kind).toBe('ok')
  })
})
