import type { InboxIngestResultVO, InboxIngestStateVO } from '@shared/api'
import { unwrap } from './request'

// 随手存：将本地文件路径摄入暂存箱
export function inboxIngestFiles(paths: string[]): Promise<InboxIngestResultVO> {
  return unwrap(window.api.inbox.ingestFiles(paths))
}

// 随手存：从系统剪贴板读取图片并摄入暂存箱
export function inboxIngestClipboard(): Promise<InboxIngestResultVO> {
  return unwrap(window.api.inbox.ingestClipboard())
}

// 随手存：从网页图片 URL 或 data:image/... 落盘摄入暂存箱
export function inboxIngestUrl(url: string): Promise<InboxIngestResultVO> {
  return unwrap(window.api.inbox.ingestUrl(url))
}

// 获取当前暂存箱摄入队列状态
export function fetchInboxState(): Promise<InboxIngestStateVO> {
  return unwrap(window.api.inbox.getState())
}

// 在系统文件管理器中打开暂存箱目录
export function openInboxFolder(): Promise<void> {
  return unwrap(window.api.inbox.openFolder())
}

// 订阅暂存箱摄入进度推送
export function onInboxState(listener: (state: InboxIngestStateVO) => void): () => void {
  return window.api.inbox.onState(listener)
}

// 桌面悬浮窗：唤起主窗口并切到暂存箱视图
export function dockOpenInbox(): Promise<void> {
  return unwrap(window.api.dock.openInbox())
}

// 桌面悬浮窗：自由拖动控制
export function dockDragStart(): Promise<void> {
  return unwrap(window.api.dock.dragStart())
}

export function dockDragMove(): Promise<void> {
  return unwrap(window.api.dock.dragMove())
}

export function dockDragEnd(): Promise<void> {
  return unwrap(window.api.dock.dragEnd())
}

// 桌面悬浮窗：主题与插画解码并提交首帧后通知主进程就绪
export function dockReady(): Promise<void> {
  return unwrap(window.api.dock.ready())
}

// 桌面悬浮窗：确认当次显窗帧已绘制完成，可安全抬高不透明度
export function dockConfirmReveal(seq: number): Promise<void> {
  return unwrap(window.api.dock.confirmReveal(seq))
}

// 订阅「从桌面悬浮窗打开暂存箱」事件
export function onDockOpenInbox(listener: () => void): () => void {
  return window.api.dock.onOpenInbox(listener)
}

// 订阅桌面悬浮窗主题同步事件
export function onDockSyncTheme(listener: () => void): () => void {
  return window.api.dock.onSyncTheme(listener)
}

// 订阅桌面悬浮窗完成勾闪烁事件（如全局快捷键或右键粘贴存图成功）
export function onDockFlashDone(listener: () => void): () => void {
  return window.api.dock.onFlashDone(listener)
}

// 订阅主进程「准备显示桌面悬浮窗，等待绘制确认」事件
export function onDockPrepareReveal(listener: (seq: number) => void): () => void {
  return window.api.dock.onPrepareReveal(listener)
}
