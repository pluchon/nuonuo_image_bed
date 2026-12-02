import type { RatingProgressVO } from '@shared/api'

/**
 * 本地安全分级四档标签。
 */
export type RatingLabel = 'general' | 'sensitive' | 'questionable' | 'explicit'

/**
 * 角色置信度提示 DTO。
 */
export interface RatingCharacterHintDto {
  name: string
  score: number
}

/**
 * 单张图片本地推理输入 DTO（纯路径或可选图像字节视图，零 Electron/ONNX 类型泄漏）。
 */
export interface RatingRequestDto {
  filePath: string
  modelDir: string
  threads: number
  bytes?: Uint8Array
}

/**
 * 单张图片本地安全分级与视觉标签推理结果 DTO。
 */
export interface RatingResultDto {
  scores: Record<RatingLabel, number>
  tags: string[]
  characters: RatingCharacterHintDto[]
}

/**
 * 本地安全分级与标签推理引擎端口（RatingEngine Port）。
 *
 * - **异步边界**：推理调度、紧急插队与进程生命周期控制为异步边界；
 *   默认 TS 实现运行在独立 Electron `utilityProcess`（`ratingWorker`）+ `onnxruntime-node` CPU-only 限线程模式（3~4 线程护核显）。
 * - **Rust / NAPI-RS 演进约定**：未来可对接基于 Rust `ort`（ONNX Runtime）封装的 `.node` NAPI-RS Adapter，
 *   继续遵守单图串行与 CPU 线程上限策略，防止核显设备高并发卡死。
 */
export interface RatingEngine {
  /** 查询当前是否正在执行本地安全分级任务。 */
  isBusy(): boolean
  /** 获取当前一轮分级进度快照。 */
  getProgress(): RatingProgressVO
  /** 触发一轮本地分级后台调度（由协调器互斥条件门控）。 */
  schedule(): void
  /** 将指定图片插入分级优先队列并按需启动调度。 */
  prioritize(imageId: number): Promise<void>
  /** 重置异常退出后的降级计数（如系统休眠唤醒或库恢复后）。 */
  resetDegradation(): void
  /** 优雅停止当前分级任务与工作进程并等待资源释放。 */
  stop(): Promise<void>
}
