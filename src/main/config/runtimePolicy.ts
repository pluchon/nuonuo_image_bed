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
