import { cpus } from 'node:os'

// 看图、批量推理与整理流水线的集中运行策略（支持单测按需覆写与重置）
export type CancelPartialResultPolicy = 'discard' | 'keep'

export interface PipelinePolicy {
  realtimeConcurrency: number
  realtimeThreshold: number
  batchChunkSize: number
  maxInflightBatches: number
  batchPollMs: number
  batchRetryMs: number
  cancelPartialResultPolicy: CancelPartialResultPolicy
  earlyPlanMinUncategorized: number
}

export const DEFAULT_PIPELINE_POLICY: Readonly<PipelinePolicy> = {
  realtimeConcurrency: 3,
  realtimeThreshold: 50,
  batchChunkSize: 50,
  maxInflightBatches: 2,
  batchPollMs: 30_000,
  batchRetryMs: 15_000,
  cancelPartialResultPolicy: 'discard',
  earlyPlanMinUncategorized: 20
}

export const PIPELINE_POLICY: PipelinePolicy = { ...DEFAULT_PIPELINE_POLICY }

/** 测试辅助：局部覆写运行策略 */
export function setPipelinePolicy(patch: Partial<PipelinePolicy>): void {
  Object.assign(PIPELINE_POLICY, patch)
}

/** 测试辅助：恢复默认运行策略 */
export function resetPipelinePolicy(): void {
  Object.assign(PIPELINE_POLICY, DEFAULT_PIPELINE_POLICY)
}

// 扫描解码 worker_threads 池集中策略
export interface MediaPolicy {
  workerCount: number
  workerIdleMs: number
  taskTimeoutMs: number
}

export const DEFAULT_MEDIA_POLICY: Readonly<MediaPolicy> = {
  workerCount: Math.min(4, Math.max(2, Math.floor(cpus().length / 4))),
  workerIdleMs: 60_000,
  taskTimeoutMs: 60_000
}

export const MEDIA_POLICY: MediaPolicy = { ...DEFAULT_MEDIA_POLICY }

/** 测试辅助：局部覆写媒体处理 Worker 池策略 */
export function setMediaPolicy(patch: Partial<MediaPolicy>): void {
  Object.assign(MEDIA_POLICY, patch)
}

/** 测试辅助：恢复默认媒体处理 Worker 池策略 */
export function resetMediaPolicy(): void {
  Object.assign(MEDIA_POLICY, DEFAULT_MEDIA_POLICY)
}

// 缩略图协议内存 LRU 缓存集中策略
export interface ThumbCachePolicy {
  maxBytes: number
  maxEntries: number
  maxSingleBytes: number
}

export const DEFAULT_THUMB_CACHE_POLICY: Readonly<ThumbCachePolicy> = {
  maxBytes: 48 * 1024 * 1024,
  maxEntries: 1200,
  maxSingleBytes: 256 * 1024
}

export const THUMB_CACHE_POLICY: ThumbCachePolicy = { ...DEFAULT_THUMB_CACHE_POLICY }

/** 测试辅助：局部覆写缩略图内存缓存策略 */
export function setThumbCachePolicy(patch: Partial<ThumbCachePolicy>): void {
  Object.assign(THUMB_CACHE_POLICY, patch)
}

/** 测试辅助：恢复默认缩略图内存缓存策略 */
export function resetThumbCachePolicy(): void {
  Object.assign(THUMB_CACHE_POLICY, DEFAULT_THUMB_CACHE_POLICY)
}

// 云端防重复计费、熔断与单轮调用预算集中策略
export interface BudgetPolicy {
  circuitBaseMs: number
  circuitMaxMs: number
  circuitFailureThreshold: number
  maxModelCallsPerTurn: number
  batchSubmitDedupMs: number
}

export const DEFAULT_BUDGET_POLICY: Readonly<BudgetPolicy> = {
  circuitBaseMs: 30_000,
  circuitMaxMs: 60_000,
  circuitFailureThreshold: 3,
  maxModelCallsPerTurn: 12,
  batchSubmitDedupMs: 5_000
}

export const BUDGET_POLICY: BudgetPolicy = { ...DEFAULT_BUDGET_POLICY }

/** 测试辅助：局部覆写预算与熔断策略 */
export function setBudgetPolicy(patch: Partial<BudgetPolicy>): void {
  Object.assign(BUDGET_POLICY, patch)
}

/** 测试辅助：恢复默认预算与熔断策略 */
export function resetBudgetPolicy(): void {
  Object.assign(BUDGET_POLICY, DEFAULT_BUDGET_POLICY)
}

// 助手常驻前缀的标签轮廓上限：渐进披露，避免全库标签挤占纯聊天上下文
export const PROFILE_VOCAB_PREVIEW_MAX = 30
export const PROFILE_CATEGORY_PREVIEW_MAX = 8

// 对话双轨采样预设：日常自由聊天用稳态高人味采样（低惩罚避免排斥示范口语），仅结构化强制工具/纠偏步切克制收敛
export const CHAT_SAMPLING = {
  conversational: {
    temperature: 0.82,
    topP: 0.92,
    presencePenalty: 0.05,
    frequencyPenalty: 0.05
  },
  focused: {
    temperature: 0.35,
    topP: 0.9,
    presencePenalty: 0.1,
    frequencyPenalty: 0
  }
} as const

// 随手存（暂存箱）摄入集中策略
export interface InboxPolicy {
  recentMax: number
  maxSuffix: number
  webFetchTimeoutMs: number
  webMaxBytes: number
}

export const DEFAULT_INBOX_POLICY: Readonly<InboxPolicy> = {
  recentMax: 3,
  maxSuffix: 999,
  webFetchTimeoutMs: 10_000,
  webMaxBytes: 25 * 1024 * 1024
}

export const INBOX_POLICY: InboxPolicy = { ...DEFAULT_INBOX_POLICY }

/** 测试辅助：局部覆写随手存策略 */
export function setInboxPolicy(patch: Partial<InboxPolicy>): void {
  Object.assign(INBOX_POLICY, patch)
}

/** 测试辅助：恢复默认随手存策略 */
export function resetInboxPolicy(): void {
  Object.assign(INBOX_POLICY, DEFAULT_INBOX_POLICY)
}
