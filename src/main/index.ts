import { app, BrowserWindow, nativeTheme, powerMonitor, screen, shell } from 'electron'
import { mkdir, rename } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ThemeMode } from '@shared/api'
import { createAppContainer } from './bootstrap/container'
import { getLogger, initLogger } from './common/logger'
import { buildDataPaths, resolveDataRoot } from './config/paths'
import { registerIpcHandlers } from './ipc'
import { handleLtmProtocol, registerLtmSchemePrivileges } from './protocol/ltmProtocol'
import type { DatabaseLocation } from './services/databaseService'
import { originalPathOf } from './services/galleryService'
import { getSettings } from './services/settingsService'
import { attachDropDock, destroyDropDock } from './window/dropDockWindow'
import { unregisterQuickSaveShortcut } from './window/quickSaveShortcut'
import { attachCloseBehavior, markQuitting, showWindow } from './window/trayControl'
import { windowBackground } from './window/windowControl'
import {
  centeredBoundsInWorkArea,
  loadWindowState,
  MIN_HEIGHT,
  MIN_WIDTH,
  parseWindowBoundsEnv,
  pickSecondaryWorkArea,
  trackWindowState
} from './window/windowState'

const currentDir = fileURLToPath(new URL('.', import.meta.url))

// 数据目录必须在 requestSingleInstanceLock 之前固定：设了 LTM_DATA_DIR 时单实例锁跟着隔离
const dataRoot = resolveDataRoot(process.env, app.getPath('appData'))
app.setPath('userData', dataRoot)
const paths = buildDataPaths(dataRoot, process.env)
const isDev = Boolean(process.env.ELECTRON_RENDERER_URL)
initLogger(paths.logs, isDev, process.env)
const log = getLogger('main')

const dbLocation: DatabaseLocation = {
  pgdata: paths.pgdata,
  lockFile: paths.lockFile,
  migrationsFolder: join(app.getAppPath(), 'drizzle')
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }
}

// 放进回收站的方式：正常走系统回收站；测试设了 LTM_FAKE_TRASH_DIR 时挪进隔离目录
function trashFunction(): (path: string) => Promise<void> {
  const fake = process.env.LTM_FAKE_TRASH_DIR
  if (!fake) {
    return (path) => shell.trashItem(path)
  }
  return async (path) => {
    await mkdir(fake, { recursive: true })
    await rename(path, join(fake, `${Date.now()}-${basename(path)}`))
  }
}

const container = createAppContainer({
  paths,
  dbLocation,
  workerPath: join(currentDir, 'ratingWorker.js'),
  broadcast,
  trash: trashFunction(),
  isMachineIdle: () =>
    !powerMonitor.isOnBatteryPower() &&
    (BrowserWindow.getAllWindows().every((w) => !w.isFocused()) || powerMonitor.getSystemIdleTime() >= 60)
})

registerLtmSchemePrivileges()

process.on('uncaughtException', (err) => log.error('未捕获的异常', err))
process.on('unhandledRejection', (reason) => log.error('未处理的 Promise 拒绝', reason))

let mainWindow: BrowserWindow | null = null

async function initialTheme(dbReady: boolean): Promise<ThemeMode> {
  if (!dbReady) return 'light'
  try {
    const { appearance } = await getSettings()
    return appearance === 'system' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : appearance
  } catch (err) {
    log.warn('读取外观设置失败，按浅色启动', err)
    return 'light'
  }
}

function createMainWindow(theme: ThemeMode): BrowserWindow {
  const iconPath = join(app.getAppPath(), 'resources', process.platform === 'win32' ? 'icon.ico' : 'icon.png')
  const stateFile = join(paths.root, 'window-state.json')
  const displays = screen.getAllDisplays()
  const envBounds = parseWindowBoundsEnv(process.env.LTM_WINDOW_BOUNDS)
  const secondaryArea =
    !envBounds && process.env.LTM_DISPLAY === 'secondary'
      ? pickSecondaryWorkArea(displays, screen.getPrimaryDisplay().id)
      : null
  const overrideBounds = envBounds ?? (secondaryArea ? centeredBoundsInWorkArea(secondaryArea) : null)
  const skipStateMemory = Boolean(overrideBounds) || process.env.LTM_DISPLAY === 'secondary'
  const saved = overrideBounds
    ? null
    : loadWindowState(
        stateFile,
        displays.map((d) => d.workArea)
      )
  const bounds = overrideBounds
    ? overrideBounds
    : saved
      ? { width: saved.width, height: saved.height, ...(saved.x !== null && saved.y !== null ? { x: saved.x, y: saved.y } : {}) }
      : { width: 1280, height: 820, useContentSize: true }
  const win = new BrowserWindow({
    ...bounds,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    autoHideMenuBar: true,
    title: '诺诺的图床',
    icon: iconPath,
    backgroundColor: windowBackground(theme),
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: join(currentDir, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win.once('ready-to-show', () => {
    if (!skipStateMemory && saved?.maximized) win.maximize()
    win.show()
  })
  if (!skipStateMemory) {
    trackWindowState(win, stateFile)
  }
  attachCloseBehavior(win, iconPath)
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })
  let crashReloadTimes: number[] = []
  let reloadTimer: ReturnType<typeof setTimeout> | null = null
  win.on('closed', () => {
    if (reloadTimer) {
      clearTimeout(reloadTimer)
      reloadTimer = null
    }
    if (mainWindow === win) {
      mainWindow = null
    }
    destroyDropDock()
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    log.error(`渲染进程退出：${details.reason}（${details.exitCode}）`)
    if (details.reason === 'clean-exit' || container.coordinator.snapshot().closing || win.isDestroyed()) {
      return
    }
    const now = Date.now()
    crashReloadTimes = crashReloadTimes.filter((t) => now - t < 60_000)
    if (crashReloadTimes.length >= 2) {
      log.error('渲染进程 60 秒内连续异常退出超过 2 次，停止自动重载')
      return
    }
    crashReloadTimes.push(now)
    if (reloadTimer) clearTimeout(reloadTimer)
    reloadTimer = setTimeout(() => {
      reloadTimer = null
      if (!container.coordinator.snapshot().closing && !win.isDestroyed()) {
        log.info('尝试自动重载渲染进程')
        win.webContents.reload()
      }
    }, 800)
  })
  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(currentDir, '../renderer/index.html'))
  }
  return win
}

async function bootstrap(): Promise<void> {
  log.info(`启动，数据目录：${paths.root}`)
  const state = await container.boot()
  handleLtmProtocol(paths.thumbs, paths.backgrounds, originalPathOf)
  registerIpcHandlers(paths, dbLocation, () => container.onDatabaseReady())
  if (state === 'READY') await container.restoreLibrary()
  mainWindow = createMainWindow(await initialTheme(state === 'READY'))
  attachDropDock(mainWindow, join(paths.root, 'dock-position.json'))
  powerMonitor.on('suspend', () => container.handleSuspend())
  powerMonitor.on('resume', () => container.handleResume())
  powerMonitor.on('shutdown', () => {
    log.info('系统即将关机，准备退出')
    markQuitting()
    app.quit()
  })
  if (state === 'READY') await container.resumeLibraryServices()
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      showWindow(mainWindow)
    }
  })
  app.whenReady().then(bootstrap).catch((err: unknown) => log.error('应用启动失败', err))
} else {
  app.exit(0)
}

app.on('window-all-closed', () => app.quit())
app.on('before-quit', () => {
  markQuitting()
  unregisterQuickSaveShortcut()
  destroyDropDock()
})

app.on('will-quit', (event) => {
  if (container.coordinator.snapshot().closing) {
    return
  }
  event.preventDefault()
  void container.shutdown().finally(() => app.exit(0))
})
