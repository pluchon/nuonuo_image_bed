import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

interface FakeSent {
  channel: string
  args: unknown[]
}

const dockState = vi.hoisted(() => ({
  createdWindows: [] as Array<{
    options: Record<string, unknown>
    visible: boolean
    opacity: number
    destroyed: boolean
    bounds: { x: number; y: number; width: number; height: number }
    sent: FakeSent[]
    showInactiveCount: number
    hideCount: number
    destroyCount: number
    opacityHistory: number[]
    isVisible: () => boolean
    isDestroyed: () => boolean
    getBounds: () => { x: number; y: number; width: number; height: number }
    setBounds: (b: { x: number; y: number; width: number; height: number }) => void
    setOpacity: (v: number) => void
    setAlwaysOnTop: () => void
    showInactive: () => void
    hide: () => void
    destroy: () => void
    on: () => void
    loadURL: () => Promise<void>
    loadFile: () => Promise<void>
    webContents: { isDestroyed: () => boolean; send: (channel: string, ...args: unknown[]) => void }
  }>
}))

vi.mock('electron', () => ({
  app: { quit: vi.fn() },
  Tray: class {},
  Menu: { buildFromTemplate: () => ({}) },
  nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
  BrowserWindow: class {
    visible = false
    opacity: number
    destroyed = false
    bounds: { x: number; y: number; width: number; height: number }
    sent: FakeSent[] = []
    showInactiveCount = 0
    hideCount = 0
    destroyCount = 0
    opacityHistory: number[] = []
    options: Record<string, unknown>
    webContents: { isDestroyed: () => boolean; send: (channel: string, ...args: unknown[]) => void }
    constructor(opts: Record<string, unknown>) {
      this.options = opts
      this.opacity = typeof opts.opacity === 'number' ? opts.opacity : 1
      this.bounds = {
        x: Number(opts.x ?? 0),
        y: Number(opts.y ?? 0),
        width: Number(opts.width ?? 120),
        height: Number(opts.height ?? 90)
      }
      this.webContents = {
        isDestroyed: () => this.destroyed,
        send: (channel: string, ...args: unknown[]) => {
          this.sent.push({ channel, args })
        }
      }
      dockState.createdWindows.push(this)
    }
    isVisible = () => this.visible
    isDestroyed = () => this.destroyed
    getBounds = () => ({ ...this.bounds })
    setBounds = (b: { x: number; y: number; width: number; height: number }) => {
      this.bounds = { ...b }
    }
    setOpacity = (v: number) => {
      this.opacity = v
      this.opacityHistory.push(v)
    }
    setAlwaysOnTop = () => undefined
    showInactive = () => {
      this.showInactiveCount += 1
      this.visible = true
    }
    hide = () => {
      this.hideCount += 1
      this.visible = false
    }
    destroy = () => {
      this.destroyCount += 1
      this.destroyed = true
      this.visible = false
    }
    on = () => undefined
    loadURL = async () => undefined
    loadFile = async () => undefined
  },
  globalShortcut: { register: () => true, unregister: () => undefined },
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
    on: () => undefined,
    removeListener: () => undefined
  }
}))

import { IpcEvent } from '../../src/shared/api'
import { clampDockPosition, loadDockPosition, saveDockPosition } from '../../src/main/window/dockPosition'
import {
  attachDropDock,
  computeDockBounds,
  confirmDropDockReveal,
  destroyDropDock,
  markDropDockReady,
  syncDropDockSetting
} from '../../src/main/window/dropDockWindow'

function makeFakeMainWindow() {
  const listeners = new Map<string, Set<() => void>>()
  let visible = true
  let minimized = false
  return {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    getBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }),
    getNormalBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }),
    on: (ev: string, fn: () => void) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set())
      listeners.get(ev)!.add(fn)
    },
    removeListener: (ev: string, fn: () => void) => {
      listeners.get(ev)?.delete(fn)
    },
    triggerMinimize: () => {
      minimized = true
      for (const fn of listeners.get('minimize') ?? []) fn()
    },
    triggerRestore: () => {
      visible = true
      minimized = false
      for (const fn of listeners.get('restore') ?? []) fn()
    }
  }
}

afterEach(() => {
  destroyDropDock()
  syncDropDockSetting(false)
  dockState.createdWindows.length = 0
  vi.useRealTimers()
})

describe('dropDockWindow computeDockBounds & position persistence', () => {
  it('主屏右下角固定为 120x90 并保留 16px 安全边距', () => {
    const primary = { x: 0, y: 0, width: 1920, height: 1040 }
    expect(computeDockBounds(primary)).toEqual({ x: 1784, y: 934, width: 120, height: 90 })
  })

  it('副屏或负坐标工作区同样准确泊在右下角', () => {
    const secondary = { x: -1920, y: 80, width: 1920, height: 1000 }
    expect(computeDockBounds(secondary)).toEqual({ x: -136, y: 974, width: 120, height: 90 })
  })

  it('自定义拖拽位置按最近显示器工作区完整钳制', () => {
    const areas = [
      { x: 0, y: 0, width: 1920, height: 1040 },
      { x: 1920, y: 0, width: 1920, height: 1040 }
    ]
    expect(clampDockPosition({ x: -30, y: -20 }, areas)).toEqual({ x: 0, y: 0, width: 120, height: 90 })
    expect(clampDockPosition({ x: 2200, y: 500 }, areas)).toEqual({ x: 2200, y: 500, width: 120, height: 90 })
    expect(clampDockPosition({ x: 3900, y: 1200 }, areas)).toEqual({ x: 3720, y: 950, width: 120, height: 90 })
  })

  it('dockPosition 原子落盘并在重置时清理文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ltm-dock-pos-'))
    const file = join(dir, 'dock-position.json')
    try {
      expect(loadDockPosition(file)).toBeNull()
      saveDockPosition(file, { x: 420.6, y: 310.2 })
      expect(loadDockPosition(file)).toEqual({ x: 421, y: 310 })
      saveDockPosition(file, null)
      expect(loadDockPosition(file)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('主窗可见时后台静默预热，最小化两阶段零闪显窗且还原时作废过期序号', () => {
    vi.useFakeTimers()
    const main = makeFakeMainWindow()
    attachDropDock(main as never)
    syncDropDockSetting(true)

    expect(dockState.createdWindows).toHaveLength(0)
    vi.advanceTimersByTime(650)
    expect(dockState.createdWindows).toHaveLength(1)

    const dock = dockState.createdWindows[0]
    expect(dock.options.show).toBe(false)
    expect(dock.options.opacity).toBe(0)
    expect(dock.visible).toBe(false)
    expect(dock.opacity).toBe(0)

    markDropDockReady()
    expect(dock.visible).toBe(false)

    // 首次最小化：240ms 防抖后以 opacity 0 showInactive，等待绘制确认再设为 opacity 1
    main.triggerMinimize()
    expect(dock.visible).toBe(false)
    vi.advanceTimersByTime(240)
    expect(dock.visible).toBe(true)
    expect(dock.opacity).toBe(0)

    const prepareMsg = dock.sent.filter((m) => m.channel === IpcEvent.dockPrepareReveal).pop()
    expect(prepareMsg).toBeTruthy()
    const firstSeq = prepareMsg!.args[0] as number
    confirmDropDockReveal(firstSeq)
    expect(dock.opacity).toBe(1)

    // 还原时先归零透明度再隐藏；期间再次触发旧序号确认不会重新显窗
    main.triggerRestore()
    expect(dock.opacity).toBe(0)
    expect(dock.visible).toBe(false)
    confirmDropDockReveal(firstSeq)
    expect(dock.opacity).toBe(0)
    expect(dock.visible).toBe(false)

    // 再次最小化：只发新序号，等待双帧确认后重新呈现，绝不复用旧窗口脏帧
    main.triggerMinimize()
    vi.advanceTimersByTime(240)
    expect(dock.visible).toBe(true)
    expect(dock.opacity).toBe(0)
    const secondSeq = dock.sent.filter((m) => m.channel === IpcEvent.dockPrepareReveal).pop()!.args[0] as number
    expect(secondSeq).toBeGreaterThan(firstSeq)
    confirmDropDockReveal(firstSeq)
    expect(dock.opacity).toBe(0)
    confirmDropDockReveal(secondSeq)
    expect(dock.opacity).toBe(1)
  })
})
