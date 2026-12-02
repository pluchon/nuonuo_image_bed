import type { ColorBucket, ExifInfoVO } from '@shared/api'
import type { ScanFormat } from '@shared/settings'

/**
 * 图片解码与探测请求 DTO（仅含纯原始类型与可选二进制视图，零 Sharp/Electron 依赖）。
 */
export interface MediaAnalyzeRequest {
  filePath: string
  format: ScanFormat
  thumbPath: string | null
  readOnceLimit?: number
  bytes?: Uint8Array
}

/**
 * 图片元信息、缩略图落盘状态与主色调提取结果 DTO。
 */
export interface MediaAnalyzeResult {
  hash: string
  width: number | null
  height: number | null
  exif: ExifInfoVO | null
  takenAtMs: number | null
  thumbnail: boolean
  dominantColors: ColorBucket[]
}

/**
 * 媒体处理池运行时观测快照 DTO。
 */
export interface MediaPoolStats {
  activeWorkers: number
  busyWorkers: number
  queuedTasks: number
}

/**
 * 媒体处理引擎端口（MediaEngine Port）。
 *
 * - **异步边界**：所有解码、EXIF 解析、缩略图编码、SHA-256 哈希与主色调量化均为异步操作，
 *   默认 TS 实现卸载至 `worker_threads` 池（`mediaWorkerPool`），避免阻塞 Electron 主进程事件循环。
 * - **Rust / NAPI-RS 演进约定**：未来可在 `container.ts` 中注入基于 Rust `image` + `fast_image_resize`
 *   + SIMD 哈希编译的 `.node` NAPI-RS Adapter，直接实现本接口而无需改动任何上层扫描或业务代码。
 */
export interface MediaEngine {
  /** 探测文件哈希、尺寸、EXIF 信息、主色调并按需生成缩略图。 */
  probeAndAnalyze(req: MediaAnalyzeRequest): Promise<MediaAnalyzeResult>
  /** 计算指定路径文件的 SHA-256 十六进制摘要。 */
  hashFile(filePath: string, readOnceLimit?: number): Promise<string>
  /** 读取当前工作池活跃度与排队统计（可选实现）。 */
  getStats?(): MediaPoolStats
  /** 优雅终止工作线程并拒绝尚未完成的排队任务。 */
  shutdown(): Promise<void>
}
