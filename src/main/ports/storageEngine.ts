import type { AppSettings, DbBootState } from '@shared/api'

/**
 * 事务不透明令牌（纯 TS 品牌标记，严禁向业务层泄漏 Drizzle 或 PGlite 实例类型）。
 */
export interface StorageTxToken {
  readonly __storageTxBrand?: unique symbol
}

/**
 * 持久化存储引擎端口（StorageEngine Port）。
 *
 * - **异步边界**：数据库事务、设置读写与快照导出均为异步 Promise 边界，
 *   默认 TS 实现运行在主进程唯一 PGlite + Drizzle ORM 连接上，保证强一致 ACID 事务与 `version` 乐观锁。
 * - **Rust / NAPI-RS 演进约定**：主进程 PGlite 事务边界保持不变，未来可对大批量只读快照导出
 *   或高吞吐索引校验提供 Rust NAPI-RS `.node` 加速 Adapter，通过 `container.ts` 局部替换。
 */
export interface StorageEngine {
  /** 读取当前数据库启动状态（NOT_OPENED / READY / LOCKED / BROKEN）。 */
  getBootState(): DbBootState
  /** 判断持久化存储连接是否已就绪。 */
  isOpen(): boolean
  /** 读取当前完整应用设置 DTO。 */
  getSettings(): Promise<AppSettings>
  /** 校验并持久化设置补丁，返回更新后的完整设置 DTO。 */
  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings>
  /** 在单一 ACID 事务边界内执行回调，传递不透明事务令牌。 */
  runTransaction<T>(fn: (tx: StorageTxToken) => Promise<T>): Promise<T>
  /** 将当前数据库状态导出为 gzip tar 归档二进制流。 */
  dumpDataArchive(): Promise<Uint8Array>
}
