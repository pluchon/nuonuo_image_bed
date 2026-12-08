import { BrowserWindow, screen, type Rectangle } from 'electron'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { IpcEvent } from '@shared/api'
import { getLogger } from '../common/logger'
import {
  clampDockPosition,
  computeDefaultDockBounds,
  loadDockPosition,
  saveDockPosition,
  type DockPoint
} from './dockPosition'
import { isQuitting, showWindow } from './trayControl'

export { computeDefaultDockBounds as computeDockBounds }

const log = getLogger('drop-dock')
const currentDir = fileURLToPath(new URL('.', import.meta.url))
const MINIMIZE_SHOW_DELAY_MS = 240
const PREWARM_DELAY_MS = 600
const REVEAL_FALLBACK_MS = 150

let mainWindow: BrowserWindow | null = null
let dockWindow: BrowserWindow | null = null
let enabled = false
let mainShownOnce = false
let dockContentReady = false
let revealed = false
let revealSeq = 0
let positionFilePath: string | null = null
let customPosition: DockPoint | null = null
let dragState: { startCursor: DockPoint; startBounds: Rectangle } | null = null
let showTimer: ReturnType<typeof setTimeout> | null = null
let prewarmTimer: ReturnType<typeof setTimeout> | null = null
let revealFallbackTimer: ReturnType<typeof setTimeout> | null = null
let detachMainListeners: (() => void) | null = null
let detachScreenListeners: (() => void) | null = null

function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
  if (timer) clearTimeout(timer)
  return null
}

function clearTimers(): void {
  showTimer = clearTimer(showTimer)
  prewarmTimer = clearTimer(prewarmTimer)
  revealFallbackTimer = clearTimer(revealFallbackTimer)
}

function sameBounds(a: Rectangle, b: Rectangle): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function applyDockBounds(win: BrowserWindow): void {
  const target = resolveDockBounds()
  if (!sameBounds(win.getBounds(), target)) win.setBounds(target)
}

function resolveWorkArea(): Rectangle {
  if (mainWindow && !mainWindow.isDestroyed()) {
    // Windows 最小化时 getBounds() 可能落在 (-32000, -32000)，改用正常边界匹配所在显示器
    const bounds = mainWindow.isMinimized() ? mainWindow.getNormalBounds() : mainWindow.getBounds()
    return screen.getDisplayMatching(bounds).workArea
  }
  return screen.getPrimaryDisplay().workArea
}

function resolveDockBounds(): Rectangle {
  if (customPosition) {
    const clamped = clampDockPosition(customPosition, screen.getAllDisplays().map((d) => d.workArea))
    if (clamped) return clamped
  }
  return computeDefaultDockBounds(resolveWorkArea())
}

function canPrewarm(): boolean {
  if (isQuitting() || process.env.LTM_E2E_HIDDEN === '1') return false
  return enabled && mainShownOnce && Boolean(mainWindow && !mainWindow.isDestroyed())
}

function shouldShowDock(): boolean {
  if (!canPrewarm() || !mainWindow || mainWindow.isDestroyed()) return false
  return !mainWindow.isVisible() || mainWindow.isMinimized()
}

function schedulePrewarm(): void {
  if (!canPrewarm()) {
    prewarmTimer = clearTimer(prewarmTimer)
    return
  }
  if ((dockWindow && !dockWindow.isDestroyed()) || prewarmTimer) return
  prewarmTimer = setTimeout(() => {
    prewarmTimer = null
    if (canPrewarm()) ensureDockWindow()
  }, PREWARM_DELAY_MS)
}

function repositionIfVisible(): void {
  if (!dockWindow || dockWindow.isDestroyed() || !dockWindow.isVisible()) return
  applyDockBounds(dockWindow)
}

function hideDock(): void {
  showTimer = clearTimer(showTimer)
  revealFallbackTimer = clearTimer(revealFallbackTimer)
  revealSeq += 1
  revealed = false
  dragState = null
  if (!dockWindow || dockWindow.isDestroyed()) return
  dockWindow.setOpacity(0)
  if (dockWindow.isVisible()) dockWindow.hide()
}

function beginRevealDock(): void {
  if (!shouldShowDock()) return
  const win = ensureDockWindow()
  if (!dockContentReady || win.isDestroyed()) return
  applyDockBounds(win)
  if (revealed && win.isVisible()) return
  revealSeq += 1
  const seq = revealSeq
  revealFallbackTimer = clearTimer(revealFallbackTimer)
  win.setOpacity(0)
  if (!win.isVisible()) win.showInactive()
  if (!win.webContents.isDestroyed()) win.webContents.send(IpcEvent.dockPrepareReveal, seq)
  revealFallbackTimer = setTimeout(() => confirmDropDockReveal(seq), REVEAL_FALLBACK_MS)
}

function syncVisibility(delayed = false): void {
  if (!shouldShowDock()) {
    hideDock()
    schedulePrewarm()
    return
  }
  prewarmTimer = clearTimer(prewarmTimer)
  ensureDockWindow()
  if (!delayed) {
    showTimer = clearTimer(showTimer)
    beginRevealDock()
    return
  }
  if (showTimer || revealed) return
  showTimer = setTimeout(() => {
    showTimer = null
    beginRevealDock()
  }, MINIMIZE_SHOW_DELAY_MS)
}

function ensureDockWindow(): BrowserWindow {
  if (dockWindow && !dockWindow.isDestroyed()) return dockWindow
  dockContentReady = false
  revealed = false
  const win = new BrowserWindow({
    ...resolveDockBounds(),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    hasShadow: false,
    opacity: 0,
    show: false,
    webPreferences: {
      preload: join(currentDir, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win.setOpacity(0)
  win.setAlwaysOnTop(true, 'floating')
  win.on('closed', () => {
    if (dockWindow !== win) return
    revealFallbackTimer = clearTimer(revealFallbackTimer)
    dockWindow = null
    dockContentReady = false
    revealed = false
    dragState = null
  })
  if (process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(process.env.ELECTRON_RENDERER_URL)
    url.searchParams.set('mode', 'dock')
    void win.loadURL(url.toString())
  } else {
    void win.loadFile(join(currentDir, '../renderer/index.html'), { query: { mode: 'dock' } })
  }
  dockWindow = win
  return win
}

// 渲染端完成主题注入与插画首帧提交后通知主进程，再按当前显隐意图决定是否展示
export function markDropDockReady(): void {
  dockContentReady = true
  if (shouldShowDock() && !showTimer) beginRevealDock()
}

// 确认当次显窗两帧合成已提交后才把透明窗口不透明度抬高到 1
export function confirmDropDockReveal(seq: number): void {
  if (seq !== revealSeq || !shouldShowDock() || !dockContentReady) return
  if (!dockWindow || dockWindow.isDestroyed() || !dockWindow.isVisible()) return
  revealFallbackTimer = clearTimer(revealFallbackTimer)
  revealed = true
  dockWindow.setOpacity(1)
}

function bindMainWindow(win: BrowserWindow): void {
  detachMainListeners?.()
  const onShow = (): void => {
    mainShownOnce = true
    syncVisibility(false)
  }
  const onHideOrMinimize = (): void => {
    syncVisibility(true)
  }
  win.on('show', onShow)
  win.on('restore', onShow)
  win.on('hide', onHideOrMinimize)
  win.on('minimize', onHideOrMinimize)
  detachMainListeners = () => {
    if (!win.isDestroyed()) {
      win.removeListener('show', onShow)
      win.removeListener('restore', onShow)
      win.removeListener('hide', onHideOrMinimize)
      win.removeListener('minimize', onHideOrMinimize)
    }
    detachMainListeners = null
  }
}

function bindScreenListeners(): void {
  detachScreenListeners?.()
  const onDisplayChange = (): void => repositionIfVisible()
  screen.on('display-metrics-changed', onDisplayChange)
  screen.on('display-added', onDisplayChange)
  screen.on('display-removed', onDisplayChange)
  detachScreenListeners = () => {
    screen.removeListener('display-metrics-changed', onDisplayChange)
    screen.removeListener('display-added', onDisplayChange)
    screen.removeListener('display-removed', onDisplayChange)
    detachScreenListeners = null
  }
}

// 绑定主窗口生命周期：主窗首次显示后才启用随手存浮窗，最小化或藏入托盘时防抖显示，回到前台立即隐藏
export function attachDropDock(win: BrowserWindow, positionFile?: string): void {
  mainWindow = win
  mainShownOnce = !win.isDestroyed() && win.isVisible()
  positionFilePath = positionFile ?? null
  customPosition = positionFilePath ? loadDockPosition(positionFilePath) : null
  bindMainWindow(win)
  bindScreenListeners()
  syncVisibility(false)
}

// 同步设置中的“桌面随手存浮窗”开关
export function syncDropDockSetting(nextEnabled: boolean): void {
  enabled = Boolean(nextEnabled)
  syncVisibility(false)
  if (enabled && dockWindow && !dockWindow.isDestroyed() && dockContentReady && !dockWindow.webContents.isDestroyed()) {
    dockWindow.webContents.send(IpcEvent.dockSyncTheme)
  }
}

// 从浮窗唤醒主窗口并跳转到暂存箱视图
export function openMainInboxFromDock(): void {
  const target = mainWindow
  if (!target || target.isDestroyed()) {
    return
  }
  showWindow(target)
  syncVisibility()
  if (!target.webContents.isDestroyed()) {
    target.webContents.send(IpcEvent.dockOpenInbox)
  }
}

// 悬浮小窗自由拖动：用屏幕鼠标坐标计算位移，规避 Windows DPI 缩放漂移
export function startDropDockDrag(): void {
  if (!dockWindow || dockWindow.isDestroyed()) {
    return
  }
  dragState = {
    startCursor: screen.getCursorScreenPoint(),
    startBounds: dockWindow.getBounds()
  }
}

export function moveDropDockDrag(): void {
  if (!dragState || !dockWindow || dockWindow.isDestroyed()) {
    return
  }
  const cursor = screen.getCursorScreenPoint()
  const rawPos: DockPoint = {
    x: dragState.startBounds.x + (cursor.x - dragState.startCursor.x),
    y: dragState.startBounds.y + (cursor.y - dragState.startCursor.y)
  }
  const clamped = clampDockPosition(
    rawPos,
    screen.getAllDisplays().map((d) => d.workArea)
  )
  if (clamped) {
    dockWindow.setBounds(clamped)
  }
}

export function endDropDockDrag(): void {
  if (!dragState) {
    return
  }
  dragState = null
  if (!dockWindow || dockWindow.isDestroyed()) {
    return
  }
  const b = dockWindow.getBounds()
  customPosition = { x: b.x, y: b.y }
  if (positionFilePath) {
    saveDockPosition(positionFilePath, { x: b.x, y: b.y })
  }
}

export function flashDropDockDone(): void {
  if (dockWindow && !dockWindow.isDestroyed() && dockContentReady && dockWindow.isVisible() && !dockWindow.webContents.isDestroyed()) {
    dockWindow.webContents.send(IpcEvent.dockFlashDone)
  }
}

// 退出或主窗口关闭时彻底销毁浮窗并清理监听
export function destroyDropDock(): void {
  clearTimers()
  revealSeq += 1
  detachMainListeners?.()
  detachScreenListeners?.()
  mainWindow = null
  mainShownOnce = false
  dockContentReady = false
  revealed = false
  dragState = null
  if (dockWindow && !dockWindow.isDestroyed()) {
    try {
      dockWindow.destroy()
    } catch (err) {
      log.warn('销毁随手存浮窗失败', err)
    }
  }
  dockWindow = null
}
