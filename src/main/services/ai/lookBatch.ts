// 诺诺看图批量推理调度、滚动微批窗口、JSONL 打包上传、轮询对账与硬取消
import { createReadStream } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BAILIAN_CONFIG } from '../../config/cloudConfig'
import { PIPELINE_POLICY } from '../../config/runtimePolicy'
import { BizError } from '../../common/bizError'
import { getLogger } from '../../common/logger'
import { bumpLibraryVersion } from '../../common/readCache'
import { isDatabaseOpen } from '../../db/client'
import { readSetting, upsertSettings } from '../../repositories/appSettingRepository'
import {
  allowedLookImages,
  attachLookBatch,
  countInflightLookBatches,
  failLookBatch,
  findExistingLookContext,
  findLookInfo,
  findOpenLookJobs,
  lookBatchFileId,
  LOOK_BACKLOG_PRIORITY,
  LOOK_BATCH_PRIORITY,
  LOOK_CONTENT_REJECTED,
  markRejectedImageForReview,
  pauseLookBatch,
  preferBatchForLookJobs,
  rememberLookBatch,
  requeuePausedLookBatch,
  resumesAfterLookCancel,
  updateJob,
  type AiJobEntity
} from '../../repositories/aiResultRepository'
import { getBailianClient, recordBatchUsage } from './bailianClient'
import {
  batchSubmitKey,
  isCloudAvailable,
  recordCloudFailure,
  recordCloudSuccess,
  releaseBatchSubmit,
  resetBatchSubmits,
  resetCloudCircuit,
  tryAcquireBatchSubmit
} from './budgetGuard'
import { type LocalClues, type localClues } from './localClues'
import { LOOK_RULES, lookTail } from './lookPrompt'
import { profileOfConversation } from './profileService'

const log = getLogger('look')

export const BATCH_RETRY_MS = PIPELINE_POLICY.batchRetryMs
const BATCH_READ_TIMEOUT_MS = 20_000
const BATCH_CANCEL_TIMEOUT_MS = 10_000
const BATCH_CONFIRM_WINDOW_MS = 5 * 60_000
// 批量缩到 1024 控制文件体积
const BATCH_LONG_EDGE = 1024
const CANCELLING_BATCHES_KEY = 'ai.look.cancellingBatches'
const TERMINAL_BATCH_STATUSES = new Set(['cancelled', 'completed', 'failed', 'expired'])

export type CloudLookError = { code?: string; type?: string; status?: number; message?: string; name?: string }

export interface LookErrorClassification {
  message: string
  inputImageRejected?: true
}

export type LookImageInfo = NonNullable<Awaited<ReturnType<typeof findLookInfo>>>
export type LookVisualHints = NonNullable<Parameters<typeof localClues>[2]>['visualHints']

export interface LookBatchHostConfig {
  tempDir: string
  canRun: () => boolean
  onSuggested: () => void
  onR18?: (count: number) => void
  moreLater?: () => boolean
}

export interface LookBatchContext {
  getConfig: () => LookBatchHostConfig | null
  isStopping: () => boolean
  isSuspended: () => boolean
  isCloudReady: () => boolean
  isRealtimeRunning: (jobId: number) => boolean
  getAbortSignal: () => AbortSignal
  getRunAbortSignal: () => AbortSignal
  getCancelGeneration: () => number
  pushState: () => Promise<void>
  scheduleLook: () => void
  fillRealtime: () => Promise<void>
  imageDataUrl: (info: LookImageInfo, longEdge?: number) => Promise<string | null>
  cluesOf: (info: LookImageInfo, visualHints?: LookVisualHints) => LocalClues
  loadCanonicalTags: () => Promise<Map<string, string>>
  saveLookResult: (
    jobId: number,
    imageId: number,
    content: unknown,
    clues: LocalClues,
    sources: string[] | null,
    model: string,
    usage: unknown,
    knownTags?: Map<string, string>,
    precomputed?: undefined,
    supersedePendingIdentify?: boolean,
    jobGeneration?: number
  ) => Promise<boolean>
  classifyError: (err: unknown) => LookErrorClassification
}

export interface LookBatchManager {
  scheduleSubmission: () => void
  schedulePoll: (ms: number) => void
  clearPollTimer: () => void
  isPacking: (jobId: number) => boolean
  getPackingIds: () => number[]
  isRetryingBatch: (batchId: string) => boolean
  changeBatchKey: <T>(save: () => Promise<T>) => Promise<T>
  cancelRemoteBatches: (remoteIds: string[], pendingFileIds: string[]) => Promise<void>
  resumePendingCancellations: () => Promise<void>
  cancelOnExit: () => Promise<void>
}

interface PendingCancelFile {
  fileId: string
  createdAt: number
}

interface CancellingBatchesStore {
  batchIds: string[]
  pendingFileIds: PendingCancelFile[]
}

function combineSignals(...signals: AbortSignal[]): AbortSignal {
  if (signals.some((s) => s.aborted)) {
    const controller = new AbortController()
    controller.abort()
    return controller.signal
  }
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(signals)
  }
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  for (const s of signals) {
    s.addEventListener('abort', onAbort, { once: true })
  }
  return controller.signal
}

function groupLookJobs(jobs: AiJobEntity[], keyOf: (job: AiJobEntity) => string | null): Map<string, AiJobEntity[]> {
  const groups = new Map<string, AiJobEntity[]>()
  for (const job of jobs) {
    const key = keyOf(job)
    if (key) {
      const group = groups.get(key) ?? []
      group.push(job)
      groups.set(key, group)
    }
  }
  return groups
}

function parseCancellingStore(raw: unknown): CancellingBatchesStore {
  if (Array.isArray(raw)) {
    const batchIds = [...new Set(raw.filter((v): v is string => typeof v === 'string' && v.trim() !== ''))]
    return { batchIds, pendingFileIds: [] }
  }
  if (!raw || typeof raw !== 'object') {
    return { batchIds: [], pendingFileIds: [] }
  }
  const obj = raw as { batchIds?: unknown; pendingFileIds?: unknown }
  const batchIds = Array.isArray(obj.batchIds)
    ? [...new Set(obj.batchIds.filter((v): v is string => typeof v === 'string' && v.trim() !== ''))]
    : []
  const fileMap = new Map<string, number>()
  if (Array.isArray(obj.pendingFileIds)) {
    for (const item of obj.pendingFileIds) {
      if (typeof item === 'string' && item.trim()) {
        fileMap.set(item, Date.now())
      } else if (item && typeof item === 'object') {
        const entry = item as { fileId?: unknown; createdAt?: unknown }
        if (typeof entry.fileId === 'string' && entry.fileId.trim()) {
          fileMap.set(entry.fileId, typeof entry.createdAt === 'number' ? entry.createdAt : Date.now())
        }
      }
    }
  }
  return {
    batchIds,
    pendingFileIds: [...fileMap.entries()].map(([fileId, createdAt]) => ({ fileId, createdAt }))
  }
}

/**
 * 创建看图批量调度管理器，负责滚动微批打包上传、轮询对账、主动撤批与退出取消。
 */
export function createLookBatchManager(ctx: LookBatchContext): LookBatchManager {
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let pollDueAt = Number.POSITIVE_INFINITY
  let polling = false
  let pollAgain = false
  let batchRegistration: Promise<void> | null = null
  const retryingBatches = new Set<string>()
  const packingIds = new Set<number>()
  let submitting = false
  let submitAgain = false
  let changingBailianKey = false
  let cancelStoreLock: Promise<void> = Promise.resolve()
  let cancellingInFlight: Promise<void> | null = null

  function isCancelled(generation: number): boolean {
    return ctx.isStopping() || generation !== ctx.getCancelGeneration()
  }

  function clearPollTimer(): void {
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    pollDueAt = Number.POSITIVE_INFINITY
  }

  // 过一会儿查一次批量任务；已有更晚的定时器时允许更早延迟覆盖重排
  function schedulePoll(ms: number): void {
    if (ctx.isStopping() || ctx.isSuspended()) {
      return
    }
    const delayMs = Math.max(0, ms)
    const dueAt = Date.now() + delayMs
    if (pollTimer && dueAt >= pollDueAt) {
      return
    }
    if (pollTimer) {
      clearTimeout(pollTimer)
    }
    pollDueAt = dueAt
    pollTimer = setTimeout(() => {
      pollTimer = null
      pollDueAt = Number.POSITIVE_INFINITY
      void pollBatches().catch((err: unknown) => log.error('查询批量推理失败', err))
    }, delayMs)
  }

  async function readCancellingStore(): Promise<CancellingBatchesStore> {
    if (!isDatabaseOpen()) return { batchIds: [], pendingFileIds: [] }
    return parseCancellingStore(await readSetting<unknown>(CANCELLING_BATCHES_KEY))
  }

  function updateCancellingStore(mutator: (cur: CancellingBatchesStore) => CancellingBatchesStore): Promise<CancellingBatchesStore> {
    const run = cancelStoreLock.then(async () => {
      if (!isDatabaseOpen()) return { batchIds: [], pendingFileIds: [] }
      const current = await readCancellingStore()
      const next = mutator(current)
      await upsertSettings([{ key: CANCELLING_BATCHES_KEY, value: next }])
      return next
    })
    cancelStoreLock = run.then(() => undefined, () => undefined)
    return run
  }

  async function cancelOneRemoteBatch(client: ReturnType<typeof getBailianClient>, id: string): Promise<'done' | 'pending'> {
    const options = { timeout: BATCH_CANCEL_TIMEOUT_MS, signal: ctx.getAbortSignal() }
    const checkRetrieved = async (): Promise<'done' | 'pending'> => {
      try {
        const batch = await client.batches.retrieve(id, options)
        return TERMINAL_BATCH_STATUSES.has(batch.status) ? 'done' : 'pending'
      } catch (err) {
        const status = (err as { status?: number } | null)?.status
        if (status === 404) return 'done'
        throw err
      }
    }
    const attemptCancel = async () => client.batches.cancel(id, options)
    try {
      const cancelled = await attemptCancel()
      if (cancelled && typeof cancelled === 'object' && 'status' in cancelled) {
        const status = (cancelled as { status?: string }).status
        if (status && TERMINAL_BATCH_STATUSES.has(status)) return 'done'
        if (status === 'cancelling') return 'pending'
      }
      return await checkRetrieved()
    } catch (err) {
      const status = (err as { status?: number } | null)?.status
      if (status === 404) return 'done'
      if (!status || status === 408 || status === 429 || status >= 500) {
        try {
          const retried = await attemptCancel()
          if (retried && typeof retried === 'object' && 'status' in retried) {
            const retriedStatus = (retried as { status?: string }).status
            if (retriedStatus && TERMINAL_BATCH_STATUSES.has(retriedStatus)) return 'done'
            if (retriedStatus === 'cancelling') return 'pending'
          }
          return await checkRetrieved()
        } catch (retryErr) {
          const retryStatus = (retryErr as { status?: number } | null)?.status
          if (retryStatus === 404) return 'done'
          if (!retryStatus || retryStatus === 408 || retryStatus === 429 || retryStatus >= 500) {
            return 'pending'
          }
          return await checkRetrieved()
        }
      }
      return await checkRetrieved()
    }
  }

  async function processPendingCancellations(): Promise<boolean> {
    if (cancellingInFlight) {
      await cancellingInFlight
      const remaining = await readCancellingStore()
      return remaining.batchIds.length > 0 || remaining.pendingFileIds.length > 0
    }
    const run = (async () => {
      if (ctx.isStopping() || ctx.isSuspended() || !ctx.isCloudReady() || !isDatabaseOpen()) return
      let store = await readCancellingStore()
      if (store.batchIds.length === 0 && store.pendingFileIds.length === 0) return

      const client = getBailianClient()
      if (store.pendingFileIds.length > 0) {
        const unmatched = new Map(store.pendingFileIds.map((item) => [item.fileId, item.createdAt]))
        const earliest = Math.min(...unmatched.values())
        const newlyFound: string[] = []
        try {
          for await (const batch of client.batches.list({ limit: 100 }, { timeout: BATCH_READ_TIMEOUT_MS, signal: ctx.getAbortSignal() })) {
            if (ctx.isStopping()) return
            if (unmatched.has(batch.input_file_id)) {
              newlyFound.push(batch.id)
              unmatched.delete(batch.input_file_id)
            }
            if (unmatched.size === 0 || batch.created_at * 1000 < earliest - 60_000) break
          }
        } catch (err) {
          if (ctx.isStopping()) return
          log.warn('核对待取消批量上传文件失败，将重试', err)
        }
        const now = Date.now()
        store = await updateCancellingStore((cur) => {
          const mergedBatches = [...new Set([...cur.batchIds, ...newlyFound])]
          const resolvedIds = new Set(store.pendingFileIds.filter((f) => !unmatched.has(f.fileId)).map((f) => f.fileId))
          const nextPending = cur.pendingFileIds.filter(
            (item) => !resolvedIds.has(item.fileId) && now - item.createdAt < BATCH_CONFIRM_WINDOW_MS
          )
          return { batchIds: mergedBatches, pendingFileIds: nextPending }
        })
      }

      if (ctx.isStopping() || store.batchIds.length === 0) return

      const confirmedDone = new Set<string>()
      for (let offset = 0; offset < store.batchIds.length && !ctx.isStopping(); offset += 4) {
        const slice = store.batchIds.slice(offset, offset + 4)
        await Promise.all(
          slice.map(async (id) => {
            try {
              if ((await cancelOneRemoteBatch(client, id)) === 'done') {
                confirmedDone.add(id)
              }
            } catch (err) {
              if (!ctx.isStopping()) {
                log.warn(`撤销云端批量任务失败，将重试：${id}`, err)
              }
            }
          })
        )
      }

      if (confirmedDone.size > 0 && isDatabaseOpen()) {
        await updateCancellingStore((cur) => ({
          ...cur,
          batchIds: cur.batchIds.filter((id) => !confirmedDone.has(id))
        }))
      }
    })()
    cancellingInFlight = run
    try {
      await run
    } finally {
      if (cancellingInFlight === run) cancellingInFlight = null
    }
    const remaining = await readCancellingStore()
    return remaining.batchIds.length > 0 || remaining.pendingFileIds.length > 0
  }

  async function cancelRemoteBatches(remoteIds: string[], pendingFileIds: string[]): Promise<void> {
    const cleanRemote = [...new Set(remoteIds.filter((id) => typeof id === 'string' && id.trim() !== ''))]
    const cleanFiles = [...new Set(pendingFileIds.filter((id) => typeof id === 'string' && id.trim() !== ''))]
    if (cleanRemote.length === 0 && cleanFiles.length === 0) return
    if (!isDatabaseOpen()) return
    const now = Date.now()
    await updateCancellingStore((cur) => {
      const pendingMap = new Map(cur.pendingFileIds.map((item) => [item.fileId, item.createdAt]))
      for (const fileId of cleanFiles) {
        if (!pendingMap.has(fileId)) pendingMap.set(fileId, now)
      }
      return {
        batchIds: [...new Set([...cur.batchIds, ...cleanRemote])],
        pendingFileIds: [...pendingMap.entries()].map(([fileId, createdAt]) => ({ fileId, createdAt }))
      }
    })
    if (ctx.isStopping() || !ctx.isCloudReady()) return
    const hasPending = await processPendingCancellations()
    if (hasPending) {
      schedulePoll(PIPELINE_POLICY.batchRetryMs)
    }
  }

  async function resumePendingCancellations(): Promise<void> {
    if (ctx.isStopping() || ctx.isSuspended() || !ctx.isCloudReady() || !isDatabaseOpen()) return
    const hasPending = await processPendingCancellations()
    if (hasPending) {
      schedulePoll(PIPELINE_POLICY.batchRetryMs)
    }
  }

  // 一张图的批量请求（Chat Completions，带图，不联网）
  async function batchLine(job: AiJobEntity, instructions: string, generation: number): Promise<string | null> {
    const info = job.imageId ? await findLookInfo(job.imageId) : undefined
    if (isCancelled(generation)) return null
    if (!info || !info.cloudAllowed) {
      await updateJob(job.id, { status: 'CANCELLED', finishedAt: new Date() })
      return null
    }
    const url = await ctx.imageDataUrl(info, BATCH_LONG_EDGE)
    if (isCancelled(generation)) return null
    if (!url) {
      await updateJob(job.id, { status: 'FAILED', error: '读不到原图', finishedAt: new Date() })
      return null
    }
    const isReorganize = (job.payload as { reorganize?: boolean } | null)?.reorganize === true
    const existingContext = isReorganize ? await findExistingLookContext(info.id) : null
    if (isCancelled(generation)) return null
    const body = {
      model: BAILIAN_CONFIG.chatModel,
      enable_thinking: false,
      messages: [
        { role: 'system', content: instructions },
        {
          role: 'user',
          content: [
            { type: 'text', text: lookTail(ctx.cluesOf(info, info.visualFeatures ?? null), { existingContext }) },
            { type: 'image_url', image_url: { url } }
          ]
        }
      ]
    }
    return JSON.stringify({ custom_id: String(job.id), method: 'POST', url: '/v1/chat/completions', body })
  }

  async function registerLookBatch(
    client: ReturnType<typeof getBailianClient>,
    ids: number[],
    fileId: string,
    generation: number,
    signal: AbortSignal
  ): Promise<void> {
    if (isCancelled(generation)) return
    if (!(await rememberLookBatch(ids, fileId))) {
      if (!isCancelled(generation)) {
        submitAgain = true
      }
      return
    }
    if (isCancelled(generation)) return
    try {
      const batch = await client.batches.create(
        { input_file_id: fileId, endpoint: '/v1/chat/completions', completion_window: '24h' },
        { timeout: BATCH_READ_TIMEOUT_MS, signal }
      )
      recordCloudSuccess('look')
      if (isCancelled(generation)) {
        if (!ctx.isStopping()) {
          void cancelRemoteBatches([batch.id], []).catch((err: unknown) => log.warn('异步撤销已取消批次失败', err))
        }
        return
      }
      await attachLookBatch(ids, batch.id)
      log.info(`看图批量推理已提交：${batch.id}，${ids.length} 张`)
    } catch (err) {
      if (isCancelled(generation) || signal.aborted) {
        return
      }
      recordCloudFailure('look', undefined, err)
      // 请求超时也可能已在云端创建成功。使用上传文件 ID 对账，避免重复计费。
      log.warn('批量提交结果待确认，将核对云端任务', err)
      retryingBatches.add(fileId)
      schedulePoll(PIPELINE_POLICY.batchRetryMs)
    }
  }

  // 按微批大小逐批打包上传；退出或用户取消时立刻停下且绝不标 FAILED
  async function submitChunks(jobs: AiJobEntity[], generation: number, runSignal: AbortSignal): Promise<void> {
    const cfg = ctx.getConfig()
    if (!cfg || isCancelled(generation)) return
    // 百炼批量输入不享受上下文缓存。词表在本地归一化时读取，云端只保留整理习惯。
    const instructions = `${LOOK_RULES}\n\n${await profileOfConversation(null, false)}`
    if (isCancelled(generation)) return
    const chunkSize = Math.max(1, PIPELINE_POLICY.batchChunkSize)
    const signal = combineSignals(ctx.getAbortSignal(), runSignal)
    for (let i = 0; i < jobs.length && !isCancelled(generation); i += chunkSize) {
      const chunk = jobs.slice(i, i + chunkSize)
      let prepared: Array<{ job: AiJobEntity; line: string }> = []
      for (const j of chunk) {
        if (isCancelled(generation)) return
        const line = await batchLine(j, instructions, generation)
        if (isCancelled(generation)) return
        if (line) {
          prepared.push({ job: j, line })
        }
      }
      if (!prepared.length || isCancelled(generation)) {
        continue
      }
      const file = join(cfg.tempDir, `look-batch-${Date.now()}-${i}.jsonl`)
      try {
        await mkdir(cfg.tempDir, { recursive: true })
        if (isCancelled(generation)) return
        // 只有打包期间分级有变才重写本地文件；其余图片仍在本批提交。
        while (prepared.length && !isCancelled(generation)) {
          await writeFile(file, prepared.map((entry) => entry.line).join('\n'))
          if (isCancelled(generation)) return
          const allowed = await allowedLookImages(prepared.map((entry) => entry.job.imageId!))
          if (isCancelled(generation)) return
          const rejected = prepared.filter((entry) => !allowed.has(entry.job.imageId!))
          if (!rejected.length) break
          for (const { job } of rejected) {
            if (isCancelled(generation)) return
            await updateJob(job.id, { status: 'CANCELLED', finishedAt: new Date() })
          }
          prepared = prepared.filter((entry) => allowed.has(entry.job.imageId!))
        }
        if (isCancelled(generation) || !prepared.length) continue
        if (!isCloudAvailable('look')) break
        const imageIds = prepared.map((entry) => entry.job.imageId).filter((id): id is number => id !== null)
        const submitKey = batchSubmitKey(imageIds)
        if (submitKey && !tryAcquireBatchSubmit(submitKey)) {
          log.warn('检测到同一批看图任务在幂等窗口内重复提交，已跳过', { imageCount: imageIds.length })
          continue
        }
        let keepDedupWindow = true
        try {
          const client = getBailianClient()
          const upload = await client.files.create({ file: createReadStream(file), purpose: 'batch' }, { signal })
          if (isCancelled(generation)) {
            keepDedupWindow = false
            return
          }
          recordCloudSuccess('look')
          const registration = registerLookBatch(
            client,
            prepared.map((entry) => entry.job.id),
            upload.id,
            generation,
            signal
          )
          batchRegistration = registration
          try {
            await registration
          } finally {
            batchRegistration = null
          }
        } catch (err) {
          if (isCancelled(generation) || signal.aborted) {
            keepDedupWindow = false
          } else {
            recordCloudFailure('look', undefined, err)
          }
          throw err
        } finally {
          if (submitKey) {
            releaseBatchSubmit(submitKey, keepDedupWindow)
          }
        }
      } catch (err) {
        if (!isCancelled(generation) && !signal.aborted) {
          log.warn('上传批量看图文件失败', err)
          await failLookBatch(prepared.map((entry) => entry.job.id), '批量文件上传失败')
        }
      } finally {
        await rm(file, { force: true }).catch((err: unknown) => log.warn('清理看图批量临时文件失败', err))
      }
    }
  }

  // 把一批任务提交成批量推理（受滚动微批窗口限流，带图的请求单独成批）
  async function submitBatches(jobs: AiJobEntity[], generation: number, runSignal: AbortSignal): Promise<void> {
    if (changingBailianKey || !ctx.isCloudReady() || isCancelled(generation)) return
    jobs.forEach((j) => packingIds.add(j.id))
    try {
      await submitChunks(jobs, generation, runSignal)
    } finally {
      jobs.forEach((j) => packingIds.delete(j.id))
    }
    if (isCancelled(generation)) {
      return
    }
    await ctx.pushState()
    schedulePoll(PIPELINE_POLICY.batchPollMs)
    void ctx.fillRealtime().catch((err: unknown) => log.error('看图队列出错', err))
  }

  // 滚动微批窗口：超出实时阈值的图片先标为批量优先级静静留在本地 QUEUED，只按空闲窗口槽位提交微批
  async function submitQueued(): Promise<void> {
    const cfg = ctx.getConfig()
    if (ctx.isSuspended() || !cfg?.canRun() || changingBailianKey || !ctx.isCloudReady() || ctx.isStopping()) {
      return
    }
    const generation = ctx.getCancelGeneration()
    const runSignal = ctx.getRunAbortSignal()
    const queued = (await findOpenLookJobs()).filter(
      (j) => j.status === 'QUEUED' && !j.remoteId && !ctx.isRealtimeRunning(j.id) && !packingIds.has(j.id)
    )
    if (isCancelled(generation)) return

    const isRefreshJob = (j: AiJobEntity): boolean => (j.payload as { refreshSuggestion?: boolean } | null)?.refreshSuggestion === true
    const normal = queued.filter((j) => j.priority >= 0 && !isRefreshJob(j))
    const overflow = normal.slice(PIPELINE_POLICY.realtimeThreshold).filter((j) => j.priority === 0)
    if (overflow.length > 0) {
      // 超出实时阈值的任务全部转入批量优先级，防止剩余队列在等待槽位期间被实时并发吃掉
      await preferBatchForLookJobs(overflow.map((j) => j.id))
      if (isCancelled(generation)) return
    }

    const inflightBatches = await countInflightLookBatches()
    if (isCancelled(generation)) return
    let slots = Math.max(0, PIPELINE_POLICY.maxInflightBatches - inflightBatches)
    if (slots === 0) {
      return
    }

    const chunkSize = Math.max(1, PIPELINE_POLICY.batchChunkSize)
    const batchPool = [...queued.filter((j) => j.priority === LOOK_BATCH_PRIORITY && !isRefreshJob(j)), ...overflow]
    const batch = batchPool.slice(0, slots * chunkSize)
    if (batch.length > 0) {
      await submitBatches(batch, generation, runSignal)
      if (isCancelled(generation)) return
      slots = Math.max(0, PIPELINE_POLICY.maxInflightBatches - (await countInflightLookBatches()))
      if (slots === 0 || isCancelled(generation)) return
    }

    // 补图：攒够一批再交，分级判完了就把剩下的不满一批也交了（受剩余在途槽位限制）
    const backlog = queued.filter((j) => j.priority === LOOK_BACKLOG_PRIORITY)
    const ready = cfg.moreLater?.() ? Math.floor(backlog.length / chunkSize) * chunkSize : backlog.length
    const backlogToSubmit = backlog.slice(0, Math.min(ready, slots * chunkSize))
    if (backlogToSubmit.length > 0) {
      await submitBatches(backlogToSubmit, generation, runSignal)
    }
  }

  // 交批量同一时间只跑一路；跑着时又被叫到，跑完再来一轮（免得两路把同一批图各交一次）
  function scheduleSubmission(): void {
    if (submitting) {
      submitAgain = true
      return
    }
    submitting = true
    void (async () => {
      do {
        submitAgain = false
        await submitQueued()
      } while (submitAgain && !ctx.isStopping())
    })()
      .catch((err: unknown) => log.error('看图队列出错', err))
      .finally(() => {
        submitting = false
      })
  }

  async function reconcileLookBatches(groups: Map<string, AiJobEntity[]>, closing = false): Promise<boolean> {
    const unmatched = new Map(groups)
    const earliest = Math.min(...[...groups.values()].map(([job]) => job.startedAt?.getTime() ?? 0))
    const options = { timeout: BATCH_READ_TIMEOUT_MS, signal: closing ? undefined : ctx.getAbortSignal() }
    for await (const batch of getBailianClient().batches.list({ limit: 100 }, options)) {
      if (ctx.isStopping() && !closing) return true
      const jobs = unmatched.get(batch.input_file_id)
      if (jobs) {
        await attachLookBatch(jobs.map((job) => job.id), batch.id)
        unmatched.delete(batch.input_file_id)
        retryingBatches.delete(batch.input_file_id)
      }
      if (unmatched.size === 0 || batch.created_at * 1000 < earliest - 60_000) break
    }
    for (const [fileId, jobs] of unmatched) {
      if (Date.now() - (jobs[0].startedAt?.getTime() ?? 0) >= BATCH_CONFIRM_WINDOW_MS) {
        await failLookBatch(jobs.map((job) => job.id), '未查到提交的批量任务')
        unmatched.delete(fileId)
        retryingBatches.delete(fileId)
      }
    }
    return unmatched.size > 0
  }

  // 批次仍在处理时返回 true。批次结束后，只把没有可用结果的图片标成失败。
  async function pollBatch(id: string, jobs: AiJobEntity[], generation: number): Promise<boolean> {
    const discardCancelled = (): boolean => isCancelled(generation) && PIPELINE_POLICY.cancelPartialResultPolicy === 'discard'
    if (ctx.isStopping() || discardCancelled()) return false
    const client = getBailianClient()
    const options = { timeout: BATCH_READ_TIMEOUT_MS, signal: ctx.getAbortSignal() }
    const batch = await client.batches.retrieve(id, options)
    if (ctx.isStopping() || discardCancelled()) return false
    if (!TERMINAL_BATCH_STATUSES.has(batch.status)) {
      return true
    }
    const unresolved = new Map(jobs.map((job) => [String(job.id), job]))
    let saved = false
    let reviews = 0
    let canonical: Map<string, string> | undefined
    const files = [...new Set([batch.output_file_id, batch.error_file_id].filter((fileId): fileId is string => !!fileId))]
    const results = await Promise.allSettled(files.map(async (fileId) => (await client.files.content(fileId, options)).text()))
    if (ctx.isStopping() || discardCancelled()) return false
    const lines = results.flatMap((result) => (result.status === 'fulfilled' ? result.value.split('\n') : []))
    try {
      for (const line of lines) {
        if (ctx.isStopping() || discardCancelled()) {
          return false
        }
        if (!line.trim()) {
          continue
        }
        let row: {
          custom_id: string
          error?: CloudLookError
          response?: { status_code?: number; body?: CloudLookError & { choices?: Array<{ message?: { content?: unknown } }>; usage?: unknown; error?: CloudLookError } }
        }
        try {
          row = JSON.parse(line)
        } catch {
          continue
        }
        const job = unresolved.get(row?.custom_id)
        if (!job?.imageId) continue
        if (discardCancelled()) return false
        const body = row?.response?.body
        if (row.response?.status_code !== 200 || !body) {
          const failure = ctx.classifyError(body?.error ?? row.error ?? body)
          if (failure.inputImageRejected) {
            if (await markRejectedImageForReview(job.id, BAILIAN_CONFIG.chatModel)) {
              bumpLibraryVersion()
              reviews++
            }
            unresolved.delete(row.custom_id)
          } else if (failure.message === LOOK_CONTENT_REJECTED) {
            await failLookBatch([job.id], failure.message)
            unresolved.delete(row.custom_id)
          }
          continue
        }
        const usage = await recordBatchUsage({ kind: 'look', model: BAILIAN_CONFIG.chatModel, imageId: job.imageId }, body.usage)
        const info = await findLookInfo(job.imageId)
        if (discardCancelled()) return false
        if (info && !info.isR18) {
          canonical ??= await ctx.loadCanonicalTags()
          if (discardCancelled()) return false
          const done = await ctx.saveLookResult(
            job.id,
            job.imageId,
            body.choices?.[0]?.message?.content,
            ctx.cluesOf(info),
            null,
            BAILIAN_CONFIG.chatModel,
            usage,
            canonical,
            undefined,
            false,
            generation
          )
          saved ||= done
        } else {
          await updateJob(job.id, { status: 'CANCELLED', finishedAt: new Date() })
        }
        unresolved.delete(row.custom_id)
      }
    } finally {
      if (!ctx.isStopping() && !discardCancelled() && reviews > 0) ctx.getConfig()?.onR18?.(reviews)
      if (!ctx.isStopping() && !discardCancelled() && saved) ctx.getConfig()?.onSuggested()
    }
    if (ctx.isStopping() || discardCancelled() || unresolved.size === 0) return false
    const failedFile = results.find((result) => result.status === 'rejected')
    if (failedFile) throw failedFile.reason
    const toResume = [...unresolved.values()].filter((job) => batch.status === 'cancelled' && resumesAfterLookCancel(job)).map((job) => job.id)
    if (toResume.length > 0) await requeuePausedLookBatch(toResume)
    const failed = [...unresolved.values()].filter((job) => !toResume.includes(job.id)).map((job) => job.id)
    if (failed.length > 0) {
      await failLookBatch(failed, '批量推理没有返回结果')
    }
    return false
  }

  // 一个批次查询失败时继续查其余批次，下一轮再试未取回的结果；同时续跑未撤完的云端取消队列。
  async function pollBatches(): Promise<void> {
    if (ctx.isStopping() || ctx.isSuspended() || !ctx.isCloudReady()) {
      return
    }
    if (polling) {
      pollAgain = true
      return
    }
    polling = true
    let waiting = true
    let retry = false
    try {
      do {
        pollAgain = false
        waiting = true
        retry = false
        const cancelPending = await processPendingCancellations().catch((err: unknown) => {
          if (!ctx.isStopping()) {
            log.warn('轮询撤销云端看图批次失败，将重试', err)
          }
          return true
        })
        retry ||= cancelPending
        if (ctx.isStopping()) return

        const generation = ctx.getCancelGeneration()
        const open = (await findOpenLookJobs()).filter((job) => job.status === 'RUNNING')
        const pending = groupLookJobs(open, lookBatchFileId)
        waiting = false
        if (pending.size > 0) {
          try {
            waiting = await reconcileLookBatches(pending)
          } catch (err) {
            if (ctx.isStopping()) return
            retry = true
            pending.forEach((_jobs, fileId) => retryingBatches.add(fileId))
            log.warn('核对已提交看图批次失败，将重试', err)
          }
        }
        if (ctx.isStopping()) return
        const batches = groupLookJobs(pending.size ? (await findOpenLookJobs()).filter((job) => job.status === 'RUNNING') : open, (job) => job.remoteId)
        const groups = [...batches]
        for (let offset = 0; offset < groups.length && !ctx.isStopping(); offset += 4) {
          await Promise.all(
            groups.slice(offset, offset + 4).map(async ([id, jobs]) => {
              try {
                const pendingBatch = await pollBatch(id, jobs, generation)
                waiting ||= pendingBatch
                retryingBatches.delete(id)
              } catch (err) {
                if (ctx.isStopping()) return
                log.warn('查询看图批量结果失败，将继续查询', err)
                retryingBatches.add(id)
                retry = true
              }
            })
          )
          await ctx.pushState()
        }
        if (groups.length === 0 && pending.size > 0) {
          await ctx.pushState()
        }
        if (groups.length > 0 || pending.size > 0) ctx.scheduleLook()
      } while (pollAgain && !ctx.isStopping() && !ctx.isSuspended() && ctx.isCloudReady())
    } catch (err) {
      if (ctx.isStopping()) return
      retry = true
      throw err
    } finally {
      polling = false
      pollAgain = false
      if ((retry || waiting) && !ctx.isStopping() && !ctx.isSuspended() && ctx.isCloudReady()) {
        schedulePoll(retry ? PIPELINE_POLICY.batchRetryMs : PIPELINE_POLICY.batchPollMs)
      }
    }
  }

  // 云端批次需要用提交时的账号查询和取消。保存新密钥期间暂停提交，避免检查后又产生旧账号的批次。
  async function changeBatchKey<T>(save: () => Promise<T>): Promise<T> {
    changingBailianKey = true
    try {
      const hasRemote = isDatabaseOpen() && (await findOpenLookJobs()).some((job) =>
        job.status === 'RUNNING' && (job.remoteId || lookBatchFileId(job)))
      if (packingIds.size > 0 || hasRemote) {
        throw new BizError('CONFLICT', '请等批量看图结束后再更换百炼 API Key')
      }
      const res = await save()
      resetCloudCircuit()
      resetBatchSubmits()
      return res
    } finally {
      changingBailianKey = false
    }
  }

  async function cancelOnExit(): Promise<void> {
    await batchRegistration?.catch((err: unknown) => log.warn('退出时批量提交状态未能落盘', err))
    if (!isDatabaseOpen() || !ctx.isCloudReady()) return
    const open = (await findOpenLookJobs()).filter((job) => job.status === 'RUNNING')
    const pending = groupLookJobs(open, lookBatchFileId)
    if (pending.size > 0) {
      await reconcileLookBatches(pending, true).catch((err: unknown) => log.warn('退出时无法确认部分批量任务', err))
    }
    const active = pending.size ? (await findOpenLookJobs()).filter((job) => job.status === 'RUNNING') : open
    const ids = [...groupLookJobs(active, (job) => job.remoteId).keys()]
    if (ids.length === 0) return
    const client = getBailianClient()
    for (let offset = 0; offset < ids.length; offset += 8) {
      await Promise.all(
        ids.slice(offset, offset + 8).map(async (id) => {
          try {
            await pauseLookBatch(id)
            const options = { timeout: BATCH_CANCEL_TIMEOUT_MS }
            try {
              await client.batches.cancel(id, options)
            } catch (err) {
              const status = (err as { status?: number } | null)?.status
              // 取消是幂等操作，临时网络或服务故障时再请求一次。
              if (!status || status === 408 || status === 429 || status >= 500) {
                await client.batches.cancel(id, options)
              } else {
                const batch = await client.batches.retrieve(id, options)
                if (!['cancelling', 'cancelled', 'completed', 'failed', 'expired'].includes(batch.status)) throw err
              }
            }
          } catch (err) {
            log.warn(`退出时未能确认批量任务已停止：${id}`, err)
          }
        })
      )
    }
  }

  return {
    scheduleSubmission,
    schedulePoll,
    clearPollTimer,
    isPacking: (jobId: number) => packingIds.has(jobId),
    getPackingIds: () => [...packingIds],
    isRetryingBatch: (batchId: string) => retryingBatches.has(batchId),
    changeBatchKey,
    cancelRemoteBatches,
    resumePendingCancellations,
    cancelOnExit
  }
}
