import { join } from 'node:path'
import { IpcEvent } from '@shared/api'
import type { MainAppEvents, TypedEventBus } from '../common/eventBus'
import { getLogger } from '../common/logger'
import type { DataPaths } from '../config/paths'
import { configureSystemRestoreHooks, type SystemRestoreHooks } from '../ipc/systemIpc'
import type { EnginePorts } from '../ports'
import { scheduleEmbedding } from '../services/ai/embeddingService'
import { configureEmbedding } from '../services/ai/embeddingService'
import { configureLook, enqueueNewImages, scheduleLook } from '../services/ai/lookService'
import { checkLooking, configureOrganize, onLookResult, onRatingBatch } from '../services/ai/organizeService'
import { configureFileOps } from '../services/fileOps/fileOpsService'
import { configureFolderOps } from '../services/fileOps/folderOpsService'
import { configureTransfer } from '../services/fileOps/transferService'
import { configureInbox } from '../services/inbox/inboxService'
import { configureRating, thresholdFromEnv } from '../services/rating/ratingService'
import { configureScan, isScanningRoot, onScanState, requeueScan, runQueuedScans } from '../services/scan/scanService'
import { configureWatch } from '../services/scan/watchService'
import type { TaskCoordinator } from '../services/taskCoordinator'

const log = getLogger('container')

export interface ServiceWiringDeps {
  paths: DataPaths
  workerPath: string
  env: NodeJS.ProcessEnv
  ports: EnginePorts
  eventBus: TypedEventBus<MainAppEvents>
  coordinator: TaskCoordinator
  broadcast: (channel: string, payload: unknown) => void
  trash: (path: string) => Promise<void>
  isMachineIdle: () => boolean
  restoreHooks: SystemRestoreHooks
}

/**
 * 绑定 EventBus 跨服务事件转发与窗口广播订阅。
 */
export function wireAppEventBus(deps: Pick<ServiceWiringDeps, 'ports' | 'eventBus' | 'coordinator' | 'broadcast'>): void {
  const { ports, eventBus, coordinator, broadcast } = deps
  let scanning = false

  eventBus.on('scan:state', (state) => {
    broadcast(IpcEvent.scanState, state)
    if (scanning && !state.progress) {
      ports.fileOps.invalidateRootCache()
      void ports.fileOps.syncWatching()
      if (coordinator.canRunRating()) ports.rating.schedule()
      if (coordinator.canRunLook()) scheduleLook()
    }
    scanning = state.progress !== null
  })
  eventBus.on('rating:r18', (count) => broadcast(IpcEvent.ratingR18, count))
  eventBus.on('rating:progress', (progress) => broadcast(IpcEvent.ratingProgress, progress))
  eventBus.on('look:state', (state) => {
    broadcast(IpcEvent.lookState, state)
    if (coordinator.canRunEmbedding()) scheduleEmbedding()
    void checkLooking().catch((err: unknown) => log.error('一键整理检查看图进度失败', err))
  })
  eventBus.on('ai:suggested', () => broadcast(IpcEvent.aiSuggested, null))
  eventBus.on('organize:state', (state) => {
    broadcast(IpcEvent.organizeState, state)
    runQueuedScans()
  })
  eventBus.on('fileOp:done', (result) => broadcast(IpcEvent.fileOpDone, result))
  eventBus.on('inbox:state', (state) => broadcast(IpcEvent.inboxState, state))
  eventBus.on('library:invalidated', () => ports.search.invalidateCache())
}

/**
 * 装配各领域后台服务并接入 EventBus。
 */
export function configureDomainServices(deps: ServiceWiringDeps): void {
  const { paths, workerPath, env, ports, eventBus, coordinator, trash, isMachineIdle, restoreHooks } = deps
  configureScan({
    thumbsDir: paths.thumbs,
    categoryHomeOverride: paths.categoryHomeOverride,
    canRunAuto: () => coordinator.canRunAutoScan()
  })
  configureInbox({
    thumbsDir: paths.thumbs,
    inboxHomeOverride: paths.inboxHomeOverride ?? null,
    onState: (state) => eventBus.emit('inbox:state', state),
    prioritizeRating: (imageId) => ports.rating.prioritize(imageId)
  })
  configureRating({
    modelsRoot: paths.models,
    thumbsDir: paths.thumbs,
    workerPath,
    canRun: () => coordinator.canRunRating(),
    threshold: thresholdFromEnv(env.LTM_R18_THRESHOLD),
    onR18: (count) => eventBus.emit('rating:r18', count),
    onProgress: (p) => eventBus.emit('rating:progress', p),
    machineIdle: isMachineIdle,
    onBatch: () => {
      void enqueueNewImages().catch((err: unknown) => log.error('排看图队列失败', err))
      void onRatingBatch().catch((err: unknown) => log.error('一键整理补图失败', err))
    },
    onDone: () => {
      coordinator.markQueueingAfterRating(true)
      void enqueueNewImages()
        .catch((err: unknown) => log.error('排看图队列失败', err))
        .finally(() => {
          coordinator.markQueueingAfterRating(false)
          if (coordinator.canRunEmbedding()) scheduleEmbedding()
        })
      void onRatingBatch().catch((err: unknown) => log.error('一键整理补图失败', err))
    }
  })
  configureEmbedding({
    thumbsDir: paths.thumbs,
    tempDir: join(paths.root, 'tmp'),
    canRun: () => coordinator.canRunEmbedding()
  })
  configureLook({
    thumbsDir: paths.thumbs,
    tempDir: join(paths.root, 'tmp'),
    canRun: () => coordinator.canRunLook(),
    moreLater: () => coordinator.hasMoreLookLater(),
    onState: (state) => eventBus.emit('look:state', state),
    onSuggested: () => {
      eventBus.emit('ai:suggested', null)
      onLookResult()
    },
    onR18: (count) => eventBus.emit('rating:r18', count)
  })
  configureOrganize({
    onState: (state) => eventBus.emit('organize:state', state),
    onSuggested: () => eventBus.emit('ai:suggested', null)
  })
  onScanState((state) => eventBus.emit('scan:state', state))
  configureWatch(requeueScan, isScanningRoot)
  configureFileOps({ trash, onDone: (res) => eventBus.emit('fileOp:done', res) })
  configureTransfer(paths.categoryHomeOverride)
  configureFolderOps(paths.categoryHomeOverride)
  configureSystemRestoreHooks(restoreHooks)
}
