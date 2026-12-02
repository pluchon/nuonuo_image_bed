/**
 * 文件操作执行结果 DTO。
 */
export interface FileOpExecutionResult {
  ok: boolean
  error?: string
}

/**
 * 文件系统与监听引擎端口（FileOpsEngine Port）。
 *
 * - **异步边界**：目录探测、原子写盘、同盘硬链接/独占发布、回收站删除与文件监听同步均为异步边界，
 *   默认 TS 实现集成 `retryOnWinBusy`（EBUSY/EPERM/EACCES 退避重试）与 `.tmp -> rename` 原子写协议。
 * - **Rust / NAPI-RS 演进约定**：未来可将万图目录全量遍历、增量对比与并发 blake3/sha256 校验替换为
 *   Rust `walkdir` / `ignore` + `blake3` `.node` NAPI-RS Adapter，保持上层队列与 WAL 日志契约不变。
 */
export interface FileOpsEngine {
  /** 先写临时文件再原子重命名覆盖目标文件，防止断电写坏。 */
  atomicWrite(targetPath: string, bytes: Uint8Array): Promise<void>
  /** 独占发布文件到目标路径（同盘优先硬链接），目标已存在时拒绝覆盖。 */
  publishExclusive(fromPath: string, toPath: string): Promise<void>
  /** 将指定路径移入系统回收站（或测试隔离目录）。 */
  trashPath(targetPath: string): Promise<void>
  /** 在串行文件操作队列中执行磁盘变更任务，自动静默内部变更监听。 */
  enqueue<T>(task: () => Promise<T>): Promise<T>
  /** 实时核验目标目录当前是否在线可访问。 */
  isDirOnline(dirPath: string): Promise<boolean>
  /** 使指定根目录（或全部根目录）的在线状态缓存失效。 */
  invalidateRootCache(rootId?: number): void
  /** 按当前数据库激活目录同步文件系统监听器。 */
  syncWatching(): Promise<void>
  /** 停止所有正在运行的文件系统监听器。 */
  stopWatching(): Promise<void>
}
