import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { ColorBucket } from '@shared/api'
import type { ScanFormat } from '@shared/settings'
import { MEDIA_POLICY } from '../../config/runtimePolicy'
import { getLogger } from '../../common/logger'
import type { ExifInfo } from './exifInfo'
import { analyzeImage, hashBuffer, hashFile, READ_ONCE_LIMIT, type ImageAnalysis } from './imageProbe'

const log = getLogger('scan')

export type MediaWorkerOp = 'probeAndAnalyze' | 'hashFile'
export type MediaExecutionMode = 'auto' | 'worker' | 'inline'

export interface MediaWorkerRequest {
  id: number
  op: MediaWorkerOp
  filePath: string
  format?: ScanFormat
  thumbPath?: string | null
  readOnceLimit?: number
}

export interface MediaAnalysisDTO {
  width: number | null
  height: number | null
  exif: ExifInfo | null
  takenAtMs: number | null
  thumbnail: boolean
  dominantColors: ColorBucket[]
}

export type MediaWorkerResponse =
  | { id: number; ok: true; op: 'hashFile'; hash: string }
  | { id: number; ok: true; op: 'probeAndAnalyze'; hash: string; analysis: MediaAnalysisDTO }
  | { id: number; ok: false; error: string }

export interface ProbeAndAnalyzeResult {
  hash: string
  analysis: ImageAnalysis
}

export interface WorkerLike {
  on(event: 'message', listener: (value: MediaWorkerResponse) => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  postMessage(value: MediaWorkerRequest): void
  terminate(): Promise<number>
}

export interface MediaWorkerPoolConfig {
  mode?: MediaExecutionMode
  workerPath?: string
  workerFactory?: (workerPath: string) => WorkerLike
}

interface PendingTask {
  req: MediaWorkerRequest
  resolve: (res: MediaWorkerResponse) => void
  reject: (err: Error) => void
  timeoutTimer: ReturnType<typeof setTimeout> | null
  settled: boolean
}

interface PoolSlot {
  worker: WorkerLike
  busyTask: PendingTask | null
  idleTimer: ReturnType<typeof setTimeout> | null
  terminated: boolean
}

const currentDir = fileURLToPath(new URL('.', import.meta.url))
const DEFAULT_WORKER_PATH = join(currentDir, 'mediaWorker.js')

let poolMode: MediaExecutionMode = 'auto'
let customWorkerPath: string | null = null
let customWorkerFactory: ((workerPath: string) => WorkerLike) | null = null
let nextTaskId = 1
const slots: PoolSlot[] = []
const pendingQueue: PendingTask[] = []

function resolvedWorkerPath(): string {
  return customWorkerPath ?? DEFAULT_WORKER_PATH
}

function shouldUseWorker(): boolean {
  if (poolMode === 'inline') {
    return false
  }
  if (poolMode === 'auto' && process.env.VITEST && !customWorkerFactory && !customWorkerPath) {
    return false
  }
  if (customWorkerFactory) {
    return true
  }
  return existsSync(resolvedWorkerPath())
}

function createWorkerInstance(): WorkerLike {
  const path = resolvedWorkerPath()
  if (customWorkerFactory) {
    return customWorkerFactory(path)
  }
  return new Worker(path)
}

function clearIdleTimer(slot: PoolSlot): void {
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer)
    slot.idleTimer = null
  }
}

function clearTaskTimeout(task: PendingTask): void {
  if (task.timeoutTimer) {
    clearTimeout(task.timeoutTimer)
    task.timeoutTimer = null
  }
}

function removeSlot(slot: PoolSlot): void {
  clearIdleTimer(slot)
  const idx = slots.indexOf(slot)
  if (idx >= 0) {
    slots.splice(idx, 1)
  }
}

function evictSlot(slot: PoolSlot, failReason?: Error): void {
  if (slot.terminated) return
  slot.terminated = true
  removeSlot(slot)
  const task = slot.busyTask
  slot.busyTask = null
  if (task && !task.settled) {
    clearTaskTimeout(task)
    task.settled = true
    task.reject(failReason ?? new Error('媒体工作线程异常退出'))
  }
  void slot.worker.terminate().catch(() => undefined)
  pumpQueue()
}

function scheduleIdleTerminate(slot: PoolSlot): void {
  clearIdleTimer(slot)
  const idleMs = Math.max(0, MEDIA_POLICY.workerIdleMs)
  slot.idleTimer = setTimeout(() => {
    slot.idleTimer = null
    if (!slot.busyTask && !slot.terminated) {
      slot.terminated = true
      removeSlot(slot)
      void slot.worker.terminate().catch(() => undefined)
    }
  }, idleMs)
  slot.idleTimer.unref?.()
}

function spawnSlot(): PoolSlot {
  const worker = createWorkerInstance()
  const slot: PoolSlot = {
    worker,
    busyTask: null,
    idleTimer: null,
    terminated: false
  }
  worker.on('message', (res) => {
    if (slot.terminated) return
    const task = slot.busyTask
    if (!task || task.req.id !== res.id || task.settled) {
      return
    }
    clearTaskTimeout(task)
    task.settled = true
    slot.busyTask = null
    if (res.ok) {
      task.resolve(res)
    } else {
      task.reject(new Error(res.error || '媒体处理失败'))
    }
    pumpQueue()
    if (!slot.busyTask && !slot.terminated && slots.includes(slot)) {
      scheduleIdleTerminate(slot)
    }
  })
  worker.on('error', (err) => {
    log.warn('媒体工作线程出错，自动剔除并恢复', err)
    evictSlot(slot, err instanceof Error ? err : new Error(String(err)))
  })
  worker.on('exit', (code) => {
    if (!slot.terminated) {
      evictSlot(slot, new Error(`媒体工作线程退出（code=${code}）`))
    }
  })
  slots.push(slot)
  return slot
}

function dispatchToSlot(slot: PoolSlot, task: PendingTask): void {
  clearIdleTimer(slot)
  slot.busyTask = task
  const timeoutMs = Math.max(1, MEDIA_POLICY.taskTimeoutMs)
  task.timeoutTimer = setTimeout(() => {
    if (task.settled) return
    log.warn(`媒体处理任务超时（${timeoutMs}ms）：${task.req.filePath}`)
    evictSlot(slot, new Error(`媒体处理任务超时（${timeoutMs}ms）`))
  }, timeoutMs)
  task.timeoutTimer.unref?.()
  try {
    slot.worker.postMessage(task.req)
  } catch (err) {
    evictSlot(slot, err instanceof Error ? err : new Error(String(err)))
  }
}

function pumpQueue(): void {
  const maxWorkers = Math.max(1, MEDIA_POLICY.workerCount)
  while (pendingQueue.length > 0) {
    let target = slots.find((s) => !s.busyTask && !s.terminated)
    if (!target && slots.length < maxWorkers) {
      try {
        target = spawnSlot()
      } catch (err) {
        const failed = pendingQueue.shift()
        if (failed && !failed.settled) {
          clearTaskTimeout(failed)
          failed.settled = true
          failed.reject(err instanceof Error ? err : new Error(String(err)))
        }
        continue
      }
    }
    if (!target) {
      break
    }
    const next = pendingQueue.shift()!
    if (next.settled) continue
    dispatchToSlot(target, next)
  }
}

function enqueueWorkerTask(req: Omit<MediaWorkerRequest, 'id'>): Promise<MediaWorkerResponse> {
  return new Promise((resolve, reject) => {
    const task: PendingTask = {
      req: { ...req, id: nextTaskId++ },
      resolve,
      reject,
      timeoutTimer: null,
      settled: false
    }
    pendingQueue.push(task)
    pumpQueue()
  })
}

async function readAndHashInline(filePath: string, readOnceLimit: number): Promise<{ hash: string; data: Buffer | null }> {
  const info = await stat(filePath)
  const data = info.size <= readOnceLimit ? await readFile(filePath) : null
  const hash = data ? hashBuffer(data) : await hashFile(filePath)
  return { hash, data }
}

/** 计算文件 SHA-256 哈希；在支持 worker_threads 产物的环境下卸载到后台池 */
export async function hashFileInPool(filePath: string, readOnceLimit = READ_ONCE_LIMIT): Promise<string> {
  if (!shouldUseWorker()) {
    const { hash } = await readAndHashInline(filePath, readOnceLimit)
    return hash
  }
  const res = await enqueueWorkerTask({ op: 'hashFile', filePath, readOnceLimit })
  if (res.ok && res.op === 'hashFile') {
    return res.hash
  }
  throw new Error('媒体工作线程返回了不匹配的哈希结果')
}

/** 在后台 worker_threads 池（或单测降级模式）完成文件哈希、解码、缩略图生成与主色调提取 */
export async function probeAndAnalyzeInPool(
  filePath: string,
  format: ScanFormat,
  thumbPath: string | null,
  readOnceLimit = READ_ONCE_LIMIT
): Promise<ProbeAndAnalyzeResult> {
  if (!shouldUseWorker()) {
    const { hash, data } = await readAndHashInline(filePath, readOnceLimit)
    const analysis = await analyzeImage(filePath, format, thumbPath, data)
    return { hash, analysis }
  }
  const res = await enqueueWorkerTask({ op: 'probeAndAnalyze', filePath, format, thumbPath, readOnceLimit })
  if (res.ok && res.op === 'probeAndAnalyze') {
    return {
      hash: res.hash,
      analysis: {
        width: res.analysis.width,
        height: res.analysis.height,
        exif: res.analysis.exif,
        takenAt: res.analysis.takenAtMs !== null ? new Date(res.analysis.takenAtMs) : null,
        thumbnail: res.analysis.thumbnail,
        dominantColors: res.analysis.dominantColors
      }
    }
  }
  throw new Error('媒体工作线程返回了不匹配的分析结果')
}

/** 立即终止所有工作线程并清理排队任务（用于退出或停止扫描时释放内存） */
export async function shutdownMediaWorkers(): Promise<void> {
  while (pendingQueue.length > 0) {
    const queued = pendingQueue.shift()!
    if (!queued.settled) {
      clearTaskTimeout(queued)
      queued.settled = true
      queued.reject(new Error('媒体工作池已关闭'))
    }
  }
  const closing = slots.splice(0, slots.length)
  await Promise.all(
    closing.map(async (slot) => {
      slot.terminated = true
      clearIdleTimer(slot)
      const task = slot.busyTask
      slot.busyTask = null
      if (task && !task.settled) {
        clearTaskTimeout(task)
        task.settled = true
        task.reject(new Error('媒体工作池已关闭'))
      }
      await slot.worker.terminate().catch(() => undefined)
    })
  )
}

/** 测试与可观测辅助：读取当前池状态 */
export function getMediaWorkerPoolStats(): { activeWorkers: number; busyWorkers: number; queuedTasks: number } {
  return {
    activeWorkers: slots.length,
    busyWorkers: slots.filter((s) => s.busyTask !== null).length,
    queuedTasks: pendingQueue.length
  }
}

/** 测试辅助：配置执行策略或注入自定义 Worker 工厂 */
export function configureMediaWorkerPool(config: MediaWorkerPoolConfig): void {
  if (config.mode !== undefined) poolMode = config.mode
  if (config.workerPath !== undefined) customWorkerPath = config.workerPath
  if (config.workerFactory !== undefined) customWorkerFactory = config.workerFactory
}

/** 测试辅助：恢复默认执行策略 */
export function resetMediaWorkerPool(): void {
  poolMode = 'auto'
  customWorkerPath = null
  customWorkerFactory = null
}
