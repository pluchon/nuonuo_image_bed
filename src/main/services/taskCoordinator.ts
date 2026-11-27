// 后台任务协调器：集中维护运行态与互斥优先级谓词，替代散落在主进程中的闭包状态判断

export interface TaskCoordinatorState {
  scanning: boolean
  rating: boolean
  looking: boolean
  answering: boolean
  organizing: boolean
  reorganizing: boolean
  embedding: boolean
  suspended: boolean
  closing: boolean
  queueingAfterRating: boolean
}

export type TaskActivityKey =
  | 'scanning'
  | 'rating'
  | 'looking'
  | 'answering'
  | 'organizing'
  | 'reorganizing'
  | 'embedding'

export interface TaskStateProbes {
  isScanning?: () => boolean
  isRating?: () => boolean
  isLooking?: () => boolean
  isAnswering?: () => boolean
  isOrganizing?: () => boolean
  isReorganizing?: () => boolean
  isEmbedding?: () => boolean
}

export interface TaskCoordinator {
  canRunAutoScan(): boolean
  canRunRating(): boolean
  canRunLook(): boolean
  canRunEmbedding(): boolean
  canRunDream(): boolean
  hasMoreLookLater(): boolean
  setTaskActive(key: TaskActivityKey, active: boolean): void
  setSuspended(suspended: boolean): void
  setClosing(closing: boolean): void
  markQueueingAfterRating(active: boolean): void
  snapshot(): TaskCoordinatorState
}

/** 判断当前状态下是否允许自动扫描（批量整理与重新整理期间让路）。 */
export function canRunAutoScan(state: TaskCoordinatorState): boolean {
  return !state.closing && !state.suspended && !state.organizing && !state.reorganizing
}

/** 判断当前状态下是否允许执行本地分级（扫描进行中让路）。 */
export function canRunRating(state: TaskCoordinatorState): boolean {
  return !state.closing && !state.suspended && !state.scanning
}

/** 判断当前状态下是否允许执行云端看图（扫描进行中让路）。 */
export function canRunLook(state: TaskCoordinatorState): boolean {
  return !state.closing && !state.suspended && !state.scanning
}

/** 判断本地分级是否仍在进行、后续还会有图进入补图批量队列。 */
export function hasMoreLookLater(state: TaskCoordinatorState): boolean {
  return !state.closing && state.rating
}

/** 判断当前状态下是否允许补充语义向量（扫描、分级、对话及分级后排队窗口期间让路）。 */
export function canRunEmbedding(state: TaskCoordinatorState): boolean {
  return !state.closing && !state.suspended && !state.scanning && !state.rating && !state.answering && !state.queueingAfterRating
}

/** 判断当前状态下是否处于后台空闲、允许执行做梦整理。 */
export function canRunDream(state: TaskCoordinatorState): boolean {
  return (
    !state.closing &&
    !state.suspended &&
    !state.scanning &&
    !state.rating &&
    !state.looking &&
    !state.answering &&
    !state.embedding &&
    !state.organizing &&
    !state.reorganizing &&
    !state.queueingAfterRating
  )
}

/** 创建后台任务协调器实例；可传入实时探针读取各服务状态，也支持显式切换状态。 */
export function createTaskCoordinator(probes: TaskStateProbes = {}): TaskCoordinator {
  const internal: Record<TaskActivityKey, boolean> = {
    scanning: false,
    rating: false,
    looking: false,
    answering: false,
    organizing: false,
    reorganizing: false,
    embedding: false
  }
  let suspended = false
  let closing = false
  let queueingAfterRatingCount = 0

  function snapshot(): TaskCoordinatorState {
    return {
      scanning: probes.isScanning ? probes.isScanning() : internal.scanning,
      rating: probes.isRating ? probes.isRating() : internal.rating,
      looking: probes.isLooking ? probes.isLooking() : internal.looking,
      answering: probes.isAnswering ? probes.isAnswering() : internal.answering,
      organizing: probes.isOrganizing ? probes.isOrganizing() : internal.organizing,
      reorganizing: probes.isReorganizing ? probes.isReorganizing() : internal.reorganizing,
      embedding: probes.isEmbedding ? probes.isEmbedding() : internal.embedding,
      suspended,
      closing,
      queueingAfterRating: queueingAfterRatingCount > 0
    }
  }

  return {
    canRunAutoScan: () => canRunAutoScan(snapshot()),
    canRunRating: () => canRunRating(snapshot()),
    canRunLook: () => canRunLook(snapshot()),
    canRunEmbedding: () => canRunEmbedding(snapshot()),
    canRunDream: () => canRunDream(snapshot()),
    hasMoreLookLater: () => hasMoreLookLater(snapshot()),
    setTaskActive(key, active) {
      internal[key] = active
    },
    setSuspended(value) {
      suspended = value
    },
    setClosing(value) {
      closing = value
    },
    markQueueingAfterRating(active) {
      queueingAfterRatingCount = active ? queueingAfterRatingCount + 1 : Math.max(0, queueingAfterRatingCount - 1)
    },
    snapshot
  }
}
