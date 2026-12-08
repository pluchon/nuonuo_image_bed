import { join } from 'node:path'
import type { DbBootState } from '@shared/api'
import { createDefaultEnginePorts } from '../adapters/tsEngines'
import { createEventBus, type MainAppEvents, type TypedEventBus } from '../common/eventBus'
import { getLogger } from '../common/logger'
import { bumpLibraryVersion } from '../common/readCache'
import type { DataPaths } from '../config/paths'
import type { EnginePorts } from '../ports'
import { clearThumbProtocolCache } from '../protocol/ltmProtocol'
import { findActiveRootsByKind } from '../repositories/libraryRootRepository'
import { initAiCredentialSettings, waitForAiCredentialSaves } from '../services/aiCredentialSettings'
import { isAnswering } from '../services/ai/assistantService'
import { startDreaming, stopDreaming } from '../services/ai/dreamService'
import { isEmbedBusy, scheduleEmbedding, stopEmbedding } from '../services/ai/embeddingService'
import { isLookBusy, pauseLookForSuspend, resumeLookAfterSuspend, stopLook } from '../services/ai/lookService'
import { isOrganizing, restoreOrganize, resumeOrganize } from '../services/ai/organizeService'
import { isResettingOrganized } from '../services/ai/reorganizeService'
import { ensureCategoryRoot } from '../services/categoryHome'
import { whenInboxIdle } from '../services/inbox/inboxService'
import { bootDatabase, shutdownDatabase, type DatabaseLocation } from '../services/databaseService'
import { flushPendingDeletes, recoverFileOps, settleFileOps } from '../services/fileOps/fileOpsService'
import {
  getScanState,
  resumeScan,
  runQueuedScans,
  startScan,
  stopScan,
  stopScanAndWait,
  whenScanIdle
} from '../services/scan/scanService'
import { getSettings } from '../services/settingsService'
import { pruneBackgrounds, rotateAutoSnapshot } from '../services/systemService'
import { createTaskCoordinator, type TaskCoordinator } from '../services/taskCoordinator'
import { applySystemSettings } from '../window/systemSettings'
import { configureDomainServices, wireAppEventBus } from './serviceWiring'

const log = getLogger('container')
const SHUTDOWN_TIMEOUT_MS = 12_000
const SNAPSHOT_DELAY_MS = 15_000

export interface AppContainerOptions {
  paths: DataPaths
  dbLocation: DatabaseLocation
  workerPath: string
  broadcast: (channel: string, payload: unknown) => void
  trash: (path: string) => Promise<void>
  isMachineIdle: () => boolean
  engines?: Partial<EnginePorts>
  env?: NodeJS.ProcessEnv
}

export interface AppContainer {
  readonly ports: EnginePorts
  readonly eventBus: TypedEventBus<MainAppEvents>
  readonly coordinator: TaskCoordinator
  boot(): Promise<DbBootState>
  configureServices(): void
  restoreLibrary(): Promise<void>
  resumeLibraryServices(): Promise<void>
  onDatabaseReady(): Promise<void>
  handleSuspend(): void
  handleResume(): void
  stopServicesForRestore(): Promise<void>
  startServicesAfterRestore(): Promise<void>
  shutdown(): Promise<void>
  dispose(): void
}

async function waitUntilIdle(ready: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!ready() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/**
 * 唯一应用装配根：构造五大引擎端口、强类型事件总线与后台任务协调器，
 * 统一装配各领域服务生命周期、事件广播及恢复/退出流程。
 */
export function createAppContainer(options: AppContainerOptions): AppContainer {
  const env = options.env ?? process.env
  const { paths, dbLocation, broadcast, trash, isMachineIdle, workerPath } = options
  const ports: EnginePorts = { ...createDefaultEnginePorts({ trash }), ...options.engines }
  const eventBus = createEventBus<MainAppEvents>()

  const coordinator = createTaskCoordinator({
    isScanning: () => getScanState().progress !== null,
    isRating: () => ports.rating.isBusy(),
    isLooking: isLookBusy,
    isAnswering,
    isOrganizing,
    isReorganizing: isResettingOrganized,
    isEmbedding: isEmbedBusy
  })

  let snapshotTimer: ReturnType<typeof setTimeout> | null = null
  let wired = false

  function clearAutoSnapshotTimer(): void {
    if (snapshotTimer) {
      clearTimeout(snapshotTimer)
      snapshotTimer = null
    }
  }

  function scheduleAutoSnapshot(): void {
    const snap = coordinator.snapshot()
    if (snap.closing || snap.suspended || snapshotTimer || env.LTM_FAKE_TRASH_DIR) return
    snapshotTimer = setTimeout(() => {
      snapshotTimer = null
      const current = coordinator.snapshot()
      if (!current.closing && !current.suspended) {
        void rotateAutoSnapshot(join(paths.root, 'snapshots')).catch((err: unknown) => log.warn('自动快照失败', err))
      }
    }, SNAPSHOT_DELAY_MS)
    snapshotTimer.unref()
  }

  function configureServices(): void {
    if (!wired) {
      wired = true
      wireAppEventBus({ ports, eventBus, coordinator, broadcast })
    }
    configureDomainServices({
      paths,
      workerPath,
      env,
      ports,
      eventBus,
      coordinator,
      broadcast,
      trash,
      isMachineIdle,
      restoreHooks: { stopServices: stopServicesForRestore, startServices: startServicesAfterRestore }
    })
  }

  async function autoScanOnStart(): Promise<void> {
    try {
      if ((await ports.storage.getSettings()).autoScan) {
        startScan(null, true)
      } else {
        const [registered] = await findActiveRootsByKind('CATEGORY')
        const category = await ensureCategoryRoot(paths.categoryHomeOverride)
        if (!registered && category) startScan(category.id, true)
      }
    } catch (err) {
      log.warn('启动时初始化扫描失败', err)
    }
  }

  async function restoreLibrary(): Promise<void> {
    await recoverFileOps().catch((err: unknown) => log.error('补做上次的文件操作失败', err))
    await getSettings()
      .then(async (s) => {
        applySystemSettings(s, {})
        await pruneBackgrounds(paths.backgrounds, s.customBackground)
      })
      .catch((err: unknown) => log.warn('读取关闭窗口设置失败，按退出应用处理', err))
    await restoreOrganize().catch((err: unknown) => log.error('恢复整理状态失败', err))
  }

  async function resumeLibraryServices(): Promise<void> {
    if (coordinator.snapshot().closing || coordinator.snapshot().suspended) return
    const scanResumed = await resumeScan().catch((err: unknown) => {
      log.warn('接着上次的扫描失败', err)
      return false
    })
    if (!scanResumed) await autoScanOnStart()
    await ports.fileOps.syncWatching().catch((err: unknown) => log.warn('同步目录监听失败', err))
    ports.rating.schedule()
    await import('../services/ai/lookService').then(({ initLook }) => initLook()).catch((err: unknown) => log.error('看图队列启动失败', err))
    if (coordinator.snapshot().closing || coordinator.snapshot().suspended) return
    await resumeOrganize().catch((err: unknown) => log.error('继续一键整理失败', err))
    startDreaming({ isBusy: () => !coordinator.canRunDream() })
    scheduleEmbedding()
    scheduleAutoSnapshot()
  }

  async function stopServicesForRestore(): Promise<void> {
    clearAutoSnapshotTimer()
    coordinator.setSuspended(true)
    await ports.fileOps.stopWatching().catch((err: unknown) => log.warn('恢复前停止目录监听失败', err))
    await flushPendingDeletes().catch((err: unknown) => log.warn('恢复前执行删除失败', err))
    await settleFileOps().catch((err: unknown) => log.warn('恢复前等待文件操作失败', err))
    await whenInboxIdle().catch((err: unknown) => log.warn('恢复前等待随手存完成失败', err))
    stopScan()
    await whenScanIdle().catch((err: unknown) => log.warn('恢复前等待扫描结束失败', err))
    await stopDreaming().catch((err: unknown) => log.warn('恢复前停止做梦失败', err))
    pauseLookForSuspend()
    await waitUntilIdle(() => !ports.rating.isBusy() && !isLookBusy() && !isEmbedBusy() && !isAnswering())
    await waitForAiCredentialSaves().catch((err: unknown) => log.warn('恢复前等待保存凭证失败', err))
  }

  async function startServicesAfterRestore(): Promise<void> {
    coordinator.setSuspended(false)
    bumpLibraryVersion()
    ports.fileOps.invalidateRootCache()
    ports.search.invalidateCache()
    clearThumbProtocolCache()
    await restoreLibrary()
    resumeLookAfterSuspend()
    ports.rating.resetDegradation()
    await resumeLibraryServices()
  }

  function handleSuspend(): void {
    log.info('系统进入休眠，暂停后台监听与看图调度')
    coordinator.setSuspended(true)
    eventBus.emit('system:suspended', true)
    pauseLookForSuspend()
    void ports.fileOps.stopWatching()
  }

  function handleResume(): void {
    log.info('系统已唤醒，恢复后台监听与任务调度')
    coordinator.setSuspended(false)
    eventBus.emit('system:suspended', false)
    ports.fileOps.invalidateRootCache()
    void ports.fileOps.syncWatching()
    resumeLookAfterSuspend()
    ports.rating.resetDegradation()
    ports.rating.schedule()
    scheduleEmbedding()
    runQueuedScans()
    void resumeOrganize()
  }

  async function boot(): Promise<DbBootState> {
    const [state] = await Promise.all([bootDatabase(dbLocation), initAiCredentialSettings(paths.root)])
    configureServices()
    return state
  }

  async function shutdown(): Promise<void> {
    if (coordinator.snapshot().closing) return
    coordinator.setClosing(true)
    clearAutoSnapshotTimer()
    const lookingStopped = stopLook().catch((err: unknown) => log.warn('退出前停止看图失败', err))
    const embeddingStopped = stopEmbedding().catch((err: unknown) => log.warn('退出前停止向量索引失败', err))
    const stopWorkers = ports.fileOps
      .stopWatching()
      .then(() => flushPendingDeletes())
      .catch((err: unknown) => log.error('退出前执行删除失败', err))
      .then(() => stopScanAndWait())
      .catch((err: unknown) => log.error('停止扫描失败', err))
      .then(() => whenInboxIdle())
      .catch((err: unknown) => log.error('等待随手存完成失败', err))
      .then(() => stopDreaming())
      .then(() => ports.rating.stop())
      .catch((err: unknown) => log.error('停止本地分级失败', err))
      .then(() => lookingStopped)
      .then(() => embeddingStopped)
      .then(waitForAiCredentialSaves)
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null
    const deadline = new Promise<void>((resolve) => {
      deadlineTimer = setTimeout(() => {
        log.warn(`退出前等待后台任务超时（${SHUTDOWN_TIMEOUT_MS}ms），强制继续关闭数据库`)
        resolve()
      }, SHUTDOWN_TIMEOUT_MS)
    })
    try {
      await Promise.race([stopWorkers, deadline])
    } finally {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer)
        deadlineTimer = null
      }
    }
    await shutdownDatabase(paths.lockFile).catch((err: unknown) => log.error('关闭数据库失败', err))
    eventBus.clear()
  }

  function dispose(): void {
    clearAutoSnapshotTimer()
    eventBus.clear()
    wired = false
  }

  return {
    ports,
    eventBus,
    coordinator,
    boot,
    configureServices,
    restoreLibrary,
    resumeLibraryServices,
    onDatabaseReady: async () => {
      await restoreLibrary()
      await resumeLibraryServices()
    },
    handleSuspend,
    handleResume,
    stopServicesForRestore,
    startServicesAfterRestore,
    shutdown,
    dispose
  }
}
