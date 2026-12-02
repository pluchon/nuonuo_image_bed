import type { FileOpsEngine } from './fileOpsEngine'
import type { MediaEngine } from './mediaEngine'
import type { RatingEngine } from './ratingEngine'
import type { SearchIndex } from './searchIndex'
import type { StorageEngine } from './storageEngine'

export type { MediaAnalyzeRequest, MediaAnalyzeResult, MediaEngine, MediaPoolStats } from './mediaEngine'
export type { StorageEngine, StorageTxToken } from './storageEngine'
export type { SearchDirScopeDto, SearchHitDto, SearchIndex, SearchQueryDto } from './searchIndex'
export type { FileOpExecutionResult, FileOpsEngine } from './fileOpsEngine'
export type { RatingCharacterHintDto, RatingEngine, RatingLabel, RatingRequestDto, RatingResultDto } from './ratingEngine'

/**
 * 五大纯 TS 引擎端口集合，由唯一装配根 `container.ts` 构造并注入运行时生命周期。
 */
export interface EnginePorts {
  media: MediaEngine
  storage: StorageEngine
  search: SearchIndex
  fileOps: FileOpsEngine
  rating: RatingEngine
}
