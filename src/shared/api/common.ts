// 通用 IPC 响应结构、窗口通道与基础状态类型
export type { AppSettings } from '../settings'

// 统一响应：成功带 data，失败带错误码与可展示的信息
export type ApiResponse<T> = { ok: true; data: T } | { ok: false; code: ApiErrorCode; message: string }

// 错误码：区分参数错误、业务冲突、外部依赖失败与未知错误
export type ApiErrorCode = 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'CANCELLED' | 'DEPENDENCY_FAILED' | 'INTERNAL'

// 窗口控制 IPC 通道
export const WINDOW_IPC_CHANNELS = {
  windowSetTheme: 'window:setTheme',
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggleMaximize',
  windowClose: 'window:close',
  dockOpenInbox: 'dock:openInbox',
  dockDragStart: 'dock:dragStart',
  dockDragMove: 'dock:dragMove',
  dockDragEnd: 'dock:dragEnd',
  dockReady: 'dock:ready',
  dockConfirmReveal: 'dock:confirmReveal'
} as const

// 主进程主动推给渲染进程的事件
export const IpcEvent = {
  aiCompaction: 'ai:compaction',
  aiStream: 'ai:stream',
  // 扫描状态变化：开始、进度、结束都推同一个结构
  scanState: 'scan:state',
  // 一批文件操作真正执行完（删除进回收站之后），带上失败的数量和原因
  fileOpDone: 'fileOp:done',
  // 本地分级把一些图判成了 R-18（带张数）：界面刷新计数和网格
  ratingR18: 'rating:r18',
  // 看图队列变了（带完整状态）
  lookState: 'look:state',
  // 有新的 AI 建议：界面刷新“AI 建议”计数
  aiSuggested: 'ai:suggested',
  // 本地分级的进度
  ratingProgress: 'rating:progress',
  // 一键整理的状态变了
  organizeState: 'organize:state',
  // 随手存摄入进度变化
  inboxState: 'inbox:state',
  // 从桌面悬浮窗点击打开暂存箱
  dockOpenInbox: 'dock:openInbox',
  // 通知桌面悬浮窗同步主题与外观设置
  dockSyncTheme: 'dock:syncTheme',
  // 全局快捷键或悬浮窗粘贴存图成功时闪烁完成标识
  dockFlashDone: 'dock:flashDone',
  // 通知桌面悬浮窗提交一次双帧绘制后再抬高不透明度，消除冷/热切出首帧白闪
  dockPrepareReveal: 'dock:prepareReveal'
} as const

// 实际生效的明暗（“跟随系统”已经解析过）
export type ThemeMode = 'light' | 'dark'

// 图库数据库状态：还没打开 / 正常 / 被另一个进程占用 / 打不开（损坏或迁移失败）
export type DbBootState = 'NOT_OPENED' | 'READY' | 'LOCKED' | 'BROKEN'

// 缩略图状态：已生成 / 还没生成 / 生成失败（无法预览）
export type ThumbState = 'READY' | 'PENDING' | 'FAILED'
