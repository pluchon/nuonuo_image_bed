// 主进程与渲染进程共用的 IPC 契约 barrel re-export：按领域拆分为 ./api/{common,system,gallery,ai}
import { AI_IPC_CHANNELS } from './api/ai'
import { WINDOW_IPC_CHANNELS } from './api/common'
import { GALLERY_IPC_CHANNELS } from './api/gallery'
import { SYSTEM_IPC_CHANNELS } from './api/system'

// IPC 通道名（合并各领域通道，保持既有键位完全兼容）
export const IpcChannel = {
  ...SYSTEM_IPC_CHANNELS,
  ...GALLERY_IPC_CHANNELS,
  ...AI_IPC_CHANNELS,
  ...WINDOW_IPC_CHANNELS
} as const

export * from './api/common'
export * from './api/system'
export * from './api/gallery'
export * from './api/ai'
