import { readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IpcEvent, type FileOpDoneVO, type RatingProgressVO, type ScanStateVO } from '../../src/shared/api'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import { createEventBus, type MainAppEvents } from '../../src/main/common/eventBus'
import type { EnginePorts } from '../../src/main/ports'

vi.mock('electron', () => ({
  app: { getVersion: () => '0.0.0', getPath: () => tmpdir() },
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: () => [] },
  ClipboardItem: class {},
  clipboard: {},
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  ipcMain: { handle: vi.fn() },
  nativeImage: {},
  net: { fetch: vi.fn() },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { trashItem: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
  utilityProcess: { fork: vi.fn() }
}))

const { createAppContainer } = await import('../../src/main/bootstrap/container')

const PORTS_DIR = resolve('src/main/ports')
const FORBIDDEN_PORT_IMPORTS = [
  'drizzle-orm',
  'sharp',
  '@electric-sql/pglite',
  'electron',
  'openai',
  'node:',
  '../services',
  '../repositories',
  '../db',
  '../common',
  '../config',
  '../ipc',
  '../window'
]

function countLines(relPath: string): number {
  const content = readFileSync(resolve(relPath), 'utf8')
  return content.split(/\r?\n/).length
}

describe('P2 架构边界与 Engine Ports 契约', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('src/main/ports/* 保持纯 TS 与 @shared/* 边界，零重依赖或框架类型导入', () => {
    const files = readdirSync(PORTS_DIR).filter((name) => name.endsWith('.ts'))
    expect(files.sort()).toEqual([
      'fileOpsEngine.ts',
      'index.ts',
      'mediaEngine.ts',
      'ratingEngine.ts',
      'searchIndex.ts',
      'storageEngine.ts'
    ])

    for (const file of files) {
      const source = readFileSync(join(PORTS_DIR, file), 'utf8')
      const imports = [...source.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
      for (const spec of imports) {
        for (const banned of FORBIDDEN_PORT_IMPORTS) {
          expect(spec.includes(banned), `${file} 不得导入 ${spec}`).toBe(false)
        }
        expect(spec.startsWith('@shared/') || spec.startsWith('./'), `${file} 仅允许导入 @shared/* 或同级 port: ${spec}`).toBe(true)
      }
    }
  })

  it('src/main/index.ts ≤ 250 行且四大拆分模块子文件均 ≤ 350 行', () => {
    expect(countLines('src/main/index.ts')).toBeLessThanOrEqual(250)

    const splitModules = [
      'src/main/bootstrap/container.ts',
      'src/main/bootstrap/serviceWiring.ts',
      'src/main/adapters/tsEngines.ts',
      'src/main/common/eventBus.ts',
      'src/main/repositories/aiResultShared.ts',
      'src/main/repositories/lookJobRepository.ts',
      'src/main/repositories/aiSuggestionRepository.ts',
      'src/main/repositories/organizeQueryRepository.ts',
      'src/main/repositories/aiResultRepository.ts',
      'src/main/services/galleryFilter.ts',
      'src/main/services/rootHealthCache.ts',
      'src/main/services/galleryService.ts',
      'src/main/services/backupArchive.ts',
      'src/main/services/snapshotService.ts',
      'src/main/services/systemService.ts',
      'src/main/services/ai/reorganizeShared.ts',
      'src/main/services/ai/reorganizeReset.ts',
      'src/main/services/ai/reorganizeRelook.ts',
      'src/main/services/ai/reorganizeService.ts'
    ]
    for (const file of splitModules) {
      expect(countLines(file), `${file} 超过 350 行红线`).toBeLessThanOrEqual(350)
    }
  })

  it('TypedEventBus 支持 on / once / emit / clear 及安全取消订阅', () => {
    const bus = createEventBus<MainAppEvents>()
    const seen: number[] = []
    let onceCount = 0

    const off = bus.on('rating:r18', (count) => {
      seen.push(count)
    })
    bus.once('rating:r18', () => {
      onceCount += 1
    })

    expect(bus.listenerCount('rating:r18')).toBe(2)
    bus.emit('rating:r18', 2)
    bus.emit('rating:r18', 5)
    expect(seen).toEqual([2, 5])
    expect(onceCount).toBe(1)
    expect(bus.listenerCount('rating:r18')).toBe(1)

    off()
    expect(bus.listenerCount('rating:r18')).toBe(0)

    bus.on('ai:suggested', () => undefined)
    bus.on('rating:r18', () => undefined)
    expect(bus.listenerCount()).toBe(2)
    bus.clear('rating:r18')
    expect(bus.listenerCount()).toBe(1)
    bus.clear()
    expect(bus.listenerCount()).toBe(0)
  })

  it('createAppContainer 支持自定义 EnginePorts 注入并通过 EventBus 解耦广播与调度', () => {
    const broadcast = vi.fn()
    const trash = vi.fn(async () => undefined)
    const ratingBusy = vi.fn(() => false)
    const ratingSchedule = vi.fn()
    const ratingResetDegradation = vi.fn()
    const ratingStop = vi.fn(async () => undefined)
    const invalidateRootCache = vi.fn()
    const syncWatching = vi.fn(async () => undefined)
    const stopWatching = vi.fn(async () => undefined)
    const invalidateSearchCache = vi.fn()

    const customEngines: Partial<EnginePorts> = {
      rating: {
        isBusy: ratingBusy,
        getProgress: () => ({ running: false, done: 0, total: 0 }),
        schedule: ratingSchedule,
        prioritize: vi.fn(async () => undefined),
        resetDegradation: ratingResetDegradation,
        stop: ratingStop
      },
      fileOps: {
        atomicWrite: vi.fn(async () => undefined),
        publishExclusive: vi.fn(async () => undefined),
        trashPath: trash,
        enqueue: async <T>(task: () => Promise<T>) => task(),
        isDirOnline: vi.fn(async () => true),
        invalidateRootCache,
        syncWatching,
        stopWatching
      },
      search: {
        listGallery: vi.fn(async () => ({ items: [] })),
        itemsOfImages: vi.fn(async () => []),
        invalidateCache: invalidateSearchCache
      },
      storage: {
        getBootState: () => 'READY',
        isOpen: () => true,
        getSettings: async () => ({ ...DEFAULT_SETTINGS }),
        updateSettings: async (patch) => ({ ...DEFAULT_SETTINGS, ...patch }),
        runTransaction: async (fn) => fn({}),
        dumpDataArchive: async () => new Uint8Array()
      }
    }

    const container = createAppContainer({
      paths: {
        root: join(tmpdir(), 'ltm-arch-test'),
        pgdata: join(tmpdir(), 'ltm-arch-test', 'pgdata'),
        thumbs: join(tmpdir(), 'ltm-arch-test', 'thumbs'),
        models: join(tmpdir(), 'ltm-arch-test', 'models'),
        logs: join(tmpdir(), 'ltm-arch-test', 'logs'),
        backgrounds: join(tmpdir(), 'ltm-arch-test', 'backgrounds'),
        lockFile: join(tmpdir(), 'ltm-arch-test', 'ltm.lock'),
        categoryHomeOverride: null
      },
      dbLocation: {
        pgdata: join(tmpdir(), 'ltm-arch-test', 'pgdata'),
        lockFile: join(tmpdir(), 'ltm-arch-test', 'ltm.lock'),
        migrationsFolder: resolve('drizzle')
      },
      workerPath: join(tmpdir(), 'ratingWorker.js'),
      broadcast,
      trash,
      isMachineIdle: () => false,
      engines: customEngines
    })

    container.configureServices()

    ratingBusy.mockReturnValue(true)
    expect(container.coordinator.snapshot().rating).toBe(true)
    ratingBusy.mockReturnValue(false)

    const progress: RatingProgressVO = { running: true, done: 3, total: 10 }
    container.eventBus.emit('rating:progress', progress)
    expect(broadcast).toHaveBeenCalledWith(IpcEvent.ratingProgress, progress)

    const fileOpDone: FileOpDoneVO = { batchId: 9, done: 2, failed: 0, error: null }
    container.eventBus.emit('fileOp:done', fileOpDone)
    expect(broadcast).toHaveBeenCalledWith(IpcEvent.fileOpDone, fileOpDone)

    const scanRunning: ScanStateVO = {
      progress: { rootName: 'pics', rootIds: [1], done: 1, total: 2, found: 1 },
      last: null
    }
    const scanIdle: ScanStateVO = { progress: null, last: null }
    container.eventBus.emit('scan:state', scanRunning)
    container.eventBus.emit('scan:state', scanIdle)

    expect(invalidateRootCache).toHaveBeenCalledTimes(1)
    expect(syncWatching).toHaveBeenCalledTimes(1)
    expect(ratingSchedule).toHaveBeenCalledTimes(1)

    container.eventBus.emit('library:invalidated', undefined)
    expect(invalidateSearchCache).toHaveBeenCalledTimes(1)

    container.handleSuspend()
    expect(container.coordinator.snapshot().suspended).toBe(true)
    expect(stopWatching).toHaveBeenCalledTimes(1)

    container.handleResume()
    expect(container.coordinator.snapshot().suspended).toBe(false)
    expect(ratingResetDegradation).toHaveBeenCalledTimes(1)
    expect(ratingSchedule).toHaveBeenCalledTimes(2)

    container.dispose()
    expect(container.eventBus.listenerCount()).toBe(0)
  })
})
