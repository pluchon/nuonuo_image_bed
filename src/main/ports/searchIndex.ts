import type { ColorBucket, GalleryItemVO, GalleryListVO, GalleryQueryDTO } from '@shared/api'

/**
 * 目录检索作用域 DTO（纯值类型）。
 */
export interface SearchDirScopeDto {
  rootId: number
  prefix: string
}

/**
 * 复合检索条件 DTO（用于标签、关键词、视觉特征与向量混合召回）。
 */
export interface SearchQueryDto {
  ids?: number[]
  tagGroups: number[][]
  preferredTagGroups?: number[][]
  keywordGroups: string[][]
  orientation?: 'portrait' | 'landscape' | 'square'
  colors?: ColorBucket[]
  recentDays?: number
  untagged?: boolean
  dirs?: SearchDirScopeDto[]
  includeOrganized?: boolean
  r18: 'exclude' | 'only'
  vector?: {
    values: number[]
    model: string
    minSimilarity: number
    contrast?: { values: number[][]; minMargin: number }
  }
}

/**
 * 检索命中结果 DTO。
 */
export interface SearchHitDto {
  ids: number[]
  total: number
  tagMatchedIds?: number[]
}

/**
 * 检索索引引擎端口（SearchIndex Port）。
 *
 * - **异步边界**：所有图库列表筛选、多位置聚合、向量召回与排序均为异步边界，
 *   默认 TS 实现基于 PGlite `DISTINCT ON` + `jsonb` + `pgvector` 与内存版本缓存。
 * - **Rust / NAPI-RS 演进约定**：未来可将高频标签倒排、主色调与局部向量近邻检索替换为
 *   Rust `tantivy` / `usearch` 内存索引 `.node` NAPI-RS Adapter，在 `container.ts` 无感切换。
 */
export interface SearchIndex {
  /** 按视图与复合条件查询网格列表（含代表文件挑选与缓存）。 */
  listGallery(query: GalleryQueryDTO): Promise<GalleryListVO>
  /** 按指定图片 id 顺序投影网格项 DTO，自动过滤无权或失效项。 */
  itemsOfImages(
    imageIds: number[],
    options?: { includeR18?: boolean; dirs?: SearchDirScopeDto[]; includeOrganized?: boolean }
  ): Promise<GalleryItemVO[]>
  /** 失效检索结果与目录在线状态缓存。 */
  invalidateCache(): void
}
