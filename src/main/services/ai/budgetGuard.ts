import { BizError } from '../../common/bizError'
import { BUDGET_POLICY, type BudgetPolicy } from '../../config/runtimePolicy'

export type CloudScope = 'look' | 'chat' | 'global' | (string & {})

export interface CloudCircuitState {
  open: boolean
  consecutiveFailures: number
  openCount: number
  openUntil: number
  remainingMs: number
}

export interface BudgetGuardOptions {
  now?: () => number
  getPolicy?: () => BudgetPolicy
}

export interface BudgetGuard {
  assertCloudAvailable: (scope?: CloudScope) => void
  isCloudAvailable: (scope?: CloudScope) => boolean
  getCloudCircuitState: (scope?: CloudScope) => CloudCircuitState
  recordCloudSuccess: (scope?: CloudScope) => void
  recordCloudFailure: (scope?: CloudScope, status?: number | null, err?: unknown) => void
  resetCloudCircuit: (scope?: CloudScope) => void
  tryAcquireBatchSubmit: (key: string) => boolean
  releaseBatchSubmit: (key: string, keepDedupWindow?: boolean) => void
  resetBatchSubmits: () => void
  reset: () => void
}

interface CircuitEntry {
  consecutiveFailures: number
  openCount: number
  openUntil: number
}

interface BatchSubmitEntry {
  inFlight: boolean
  cooldownUntil: number
}

const MAX_STALE_BATCH_KEYS = 64

/** 判断异常是否为主动取消（不应计入云端熔断失败） */
export function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; code?: unknown }
  return e.name === 'AbortError' || e.name === 'APIUserAbortError' || e.code === 'ABORT_ERR'
}

/** 从云端异常对象中提取 HTTP 状态码 */
export function readCloudErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined
  const obj = err as { status?: unknown; error?: { status?: unknown } }
  if (typeof obj.status === 'number' && Number.isFinite(obj.status)) return obj.status
  if (typeof obj.error?.status === 'number' && Number.isFinite(obj.error.status)) return obj.error.status
  return undefined
}

/** 根据同一批 imageIds 生成稳定的幂等提交键 */
export function batchSubmitKey(imageIds: readonly number[]): string {
  const normalized = [...new Set(imageIds.filter((id) => Number.isInteger(id) && id > 0))].sort((a, b) => a - b)
  return normalized.length > 0 ? `look-batch:${normalized.join(',')}` : ''
}

/** 追踪单轮对话的模型调用次数，超上限抛出受控 BizError 防止异常死循环计费 */
export class TurnCallBudget {
  readonly maxCalls: number
  private usedCalls = 0

  constructor(maxCalls = BUDGET_POLICY.maxModelCallsPerTurn) {
    if (!Number.isInteger(maxCalls) || maxCalls < 1) {
      throw new BizError('BAD_REQUEST', '单轮模型调用上限必须为正整数')
    }
    this.maxCalls = maxCalls
  }

  get used(): number {
    return this.usedCalls
  }

  get remaining(): number {
    return Math.max(0, this.maxCalls - this.usedCalls)
  }

  consume(count = 1): number {
    if (!Number.isInteger(count) || count < 1) {
      throw new BizError('BAD_REQUEST', '调用次数扣减必须为正整数')
    }
    if (this.usedCalls + count > this.maxCalls) {
      throw new BizError(
        'DEPENDENCY_FAILED',
        `单轮模型调用次数已达上限（${this.maxCalls} 次），已自动终止以防止异常循环计费`
      )
    }
    this.usedCalls += count
    return this.usedCalls
  }

  reset(): void {
    this.usedCalls = 0
  }
}

/** 创建可注入时钟的云端熔断与批量幂等状态器 */
export function createBudgetGuard(options: BudgetGuardOptions = {}): BudgetGuard {
  const now = options.now ?? (() => Date.now())
  const getPolicy = options.getPolicy ?? (() => BUDGET_POLICY)
  const circuits = new Map<string, CircuitEntry>()
  const batchSubmits = new Map<string, BatchSubmitEntry>()

  function getCloudCircuitState(scope: CloudScope = 'global'): CloudCircuitState {
    const entry = circuits.get(scope)
    if (!entry) {
      return { open: false, consecutiveFailures: 0, openCount: 0, openUntil: 0, remainingMs: 0 }
    }
    const remainingMs = Math.max(0, entry.openUntil - now())
    return {
      open: remainingMs > 0,
      consecutiveFailures: entry.consecutiveFailures,
      openCount: entry.openCount,
      openUntil: entry.openUntil,
      remainingMs
    }
  }

  function isCloudAvailable(scope: CloudScope = 'global'): boolean {
    return !getCloudCircuitState(scope).open
  }

  function assertCloudAvailable(scope: CloudScope = 'global'): void {
    const state = getCloudCircuitState(scope)
    if (state.open) {
      const waitSec = Math.max(1, Math.ceil(state.remainingMs / 1000))
      throw new BizError('DEPENDENCY_FAILED', `云端服务暂时限流或不可用，已开启保护性熔断（约 ${waitSec} 秒后重试）`)
    }
  }

  function recordCloudSuccess(scope: CloudScope = 'global'): void {
    circuits.delete(scope)
  }

  function recordCloudFailure(scope: CloudScope = 'global', status?: number | null, err?: unknown): void {
    if (isAbortLikeError(err)) return
    const effectiveStatus = typeof status === 'number' && Number.isFinite(status) ? status : readCloudErrorStatus(err)
    if (effectiveStatus !== 429 && !(typeof effectiveStatus === 'number' && effectiveStatus >= 500)) {
      return
    }
    const currentNow = now()
    const policy = getPolicy()
    const entry = circuits.get(scope) ?? { consecutiveFailures: 0, openCount: 0, openUntil: 0 }
    entry.consecutiveFailures += 1
    const threshold = Math.max(1, policy.circuitFailureThreshold)
    if (entry.consecutiveFailures >= threshold && entry.openUntil <= currentNow) {
      entry.openCount += 1
      const rawDuration = policy.circuitBaseMs * 2 ** (entry.openCount - 1)
      const duration = Math.min(Math.max(0, policy.circuitMaxMs), Math.max(0, rawDuration))
      entry.openUntil = currentNow + duration
    }
    circuits.set(scope, entry)
  }

  function resetCloudCircuit(scope?: CloudScope): void {
    if (scope !== undefined) {
      circuits.delete(scope)
      return
    }
    circuits.clear()
  }

  function pruneExpiredBatchSubmits(currentNow: number): void {
    if (batchSubmits.size <= MAX_STALE_BATCH_KEYS) return
    for (const [k, entry] of batchSubmits) {
      if (!entry.inFlight && entry.cooldownUntil <= currentNow) {
        batchSubmits.delete(k)
      }
    }
  }

  function tryAcquireBatchSubmit(key: string): boolean {
    if (!key) return false
    const currentNow = now()
    const existing = batchSubmits.get(key)
    if (existing) {
      if (existing.inFlight || existing.cooldownUntil > currentNow) {
        return false
      }
    }
    batchSubmits.set(key, { inFlight: true, cooldownUntil: 0 })
    pruneExpiredBatchSubmits(currentNow)
    return true
  }

  function releaseBatchSubmit(key: string, keepDedupWindow = true): void {
    if (!key) return
    const existing = batchSubmits.get(key)
    if (!existing) return
    if (!keepDedupWindow) {
      batchSubmits.delete(key)
      return
    }
    const windowMs = Math.max(0, getPolicy().batchSubmitDedupMs)
    if (windowMs === 0) {
      batchSubmits.delete(key)
      return
    }
    existing.inFlight = false
    existing.cooldownUntil = now() + windowMs
  }

  function resetBatchSubmits(): void {
    batchSubmits.clear()
  }

  function reset(): void {
    circuits.clear()
    batchSubmits.clear()
  }

  return {
    assertCloudAvailable,
    isCloudAvailable,
    getCloudCircuitState,
    recordCloudSuccess,
    recordCloudFailure,
    resetCloudCircuit,
    tryAcquireBatchSubmit,
    releaseBatchSubmit,
    resetBatchSubmits,
    reset
  }
}

const defaultBudgetGuard = createBudgetGuard()

export const assertCloudAvailable = defaultBudgetGuard.assertCloudAvailable
export const isCloudAvailable = defaultBudgetGuard.isCloudAvailable
export const getCloudCircuitState = defaultBudgetGuard.getCloudCircuitState
export const recordCloudSuccess = defaultBudgetGuard.recordCloudSuccess
export const recordCloudFailure = defaultBudgetGuard.recordCloudFailure
export const resetCloudCircuit = defaultBudgetGuard.resetCloudCircuit
export const tryAcquireBatchSubmit = defaultBudgetGuard.tryAcquireBatchSubmit
export const releaseBatchSubmit = defaultBudgetGuard.releaseBatchSubmit
export const resetBatchSubmits = defaultBudgetGuard.resetBatchSubmits
export const resetBudgetGuard = defaultBudgetGuard.reset
