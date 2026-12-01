// 系统、设置、缓存与备份恢复 IPC 契约
export const SYSTEM_IPC_CHANNELS = {
  systemGetBootState: 'system:getBootState',
  systemRetryDatabase: 'system:retryDatabase',
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  settingsGetAiCredentials: 'settings:getAiCredentials',
  settingsSaveAiCredentials: 'settings:saveAiCredentials',
  settingsPickBackground: 'settings:pickBackground',
  systemDataInfo: 'system:dataInfo',
  systemOpenDataDir: 'system:openDataDir',
  systemCleanCache: 'system:cleanCache',
  systemExportBackup: 'system:exportBackup',
  systemListSnapshots: 'system:listSnapshots',
  systemRestoreBackup: 'system:restoreBackup',
  systemPickFolder: 'system:pickFolder'
} as const

// 设置里“数据与缓存”“关于”要的信息
export interface DataInfoVO {
  dataDir: string
  // 缩略图缓存的总大小（字节）
  cacheBytes: number
  version: string
  // 类目录现在的位置；由环境变量指定时不能在设置里改
  categoryHome: string
}

// 清理缩略图缓存的结果
export interface CacheCleanVO {
  removed: number
  freedBytes: number
}

// 自动快照元数据
export interface AutoSnapshotVO {
  name: string
  createdAt: string
  byteSize: number
}

// 恢复备份来源：指定自动快照或弹窗选择文件
export type RestoreBackupDTO = { kind: 'snapshot'; name: string } | { kind: 'pick' }
