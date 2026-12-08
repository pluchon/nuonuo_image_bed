import { and, eq, gte, inArray, or, sql, type SQL } from 'drizzle-orm'
import { type AppDatabase } from '../db/client'
import { aiJob, image, imageAiResult, imageTag } from '../db/schema'
import { col } from '../db/sqlUtil'
import { inLibraryRootSql } from './imagePredicates'

export type AiResultEntity = typeof imageAiResult.$inferSelect
export type AiJobEntity = typeof aiJob.$inferSelect
export type FieldState = 'PENDING' | 'ACCEPTED' | 'REJECTED'

export const LOOK_BACKLOG_PRIORITY = -1
export const LOOK_BATCH_PRIORITY = -2
export const LOOK_CONTENT_REJECTED = '云端内容审核未通过'

export const CLOUD_ALLOWED_RAW_SQL =
  "NOT i.is_r18 AND (i.rating_source = 'MANUAL' OR (i.rating_source = 'MODEL' AND i.rating IN ('GENERAL', 'SENSITIVE')))"

export interface ExistingLookContext {
  displayName: string | null
  source: string | null
  characters: string[]
  works: string[]
  tags: string[]
  categoryDir: string | null
}

export interface OrganizeTerms {
  imageId: number
  characters: string[]
  works: string[]
  tags: string[]
}

export type LookInfo = {
  id: number
  contentHash: string
  displayName: string | null
  exif: unknown
  visualFeatures: typeof image.$inferSelect.visualFeatures
  isR18: boolean
  // 上云闸门放行：本地模型判过且不是明显 R-18，或你手动关过 R-18
  cloudAllowed: boolean
  relPath: string | null
  rootPath: string | null
  width: number | null
  height: number | null
  byteSize: number
}

// 这张图还有没处理的建议
export const hasPendingSuggestion = sql<boolean>`exists (select 1 from ${imageAiResult}
  where ${col(imageAiResult.imageId)} = ${col(image.id)} and ${col(imageAiResult.deleteState)} = 0
  and exists (select 1 from jsonb_each_text(coalesce(${col(imageAiResult.fieldStatus)}, '{}'::jsonb)) as f
              where f.value = 'PENDING' and (not ${col(image.isR18)} or f.key <> 'dir')))`

export const hasPendingR18Review = sql<boolean>`exists (select 1 from ${imageAiResult}
  where ${col(imageAiResult.imageId)} = ${col(image.id)} and ${col(imageAiResult.deleteState)} = 0
  and ${col(imageAiResult.fieldStatus)}->>'r18Review' = 'PENDING')`

// 能排进看图队列的条件
export function lookCandidateWhere(since: Date, again: boolean): SQL | undefined {
  const accepted = sql`exists (select 1 from ${imageTag} where ${col(imageTag.imageId)} = ${col(image.id)} and ${col(imageTag.deleteState)} = 0 and ${col(imageTag.status)} = 'ACCEPTED')`
  const live = again
    ? sql` and (${col(aiJob.status)} in ('QUEUED', 'RUNNING', 'DONE') or (${col(aiJob.status)} in ('FAILED', 'CANCELLED') and ${col(aiJob.error)} = ${LOOK_CONTENT_REJECTED}))`
    : sql``
  const queued = sql`exists (select 1 from ${aiJob} where ${col(aiJob.imageId)} = ${col(image.id)} and ${col(aiJob.kind)} = 'LOOK'${live})`
  return and(
    eq(image.deleteState, 0),
    inLibraryRootSql,
    eq(image.isR18, false),
    gte(image.createTime, since),
    or(eq(image.ratingSource, 'MANUAL'), and(eq(image.ratingSource, 'MODEL'), inArray(image.rating, ['GENERAL', 'SENSITIVE']))),
    sql`not ${accepted}`,
    sql`not ${queued}`
  )
}

// 外部结果与看图队列都只补充空白描述，保留已经确认的内容。
export async function fillDescription(tx: Pick<AppDatabase, 'update'>, id: number, description: string): Promise<boolean> {
  if (!description) return false
  const changed = await tx.update(image).set({ description }).where(and(eq(image.id, id), sql`${image.description} is null`)).returning({ id: image.id })
  return changed.length > 0
}

export async function insertLookRows(db: Pick<AppDatabase, 'insert'>, ids: number[], priority: number): Promise<void> {
  for (let offset = 0; offset < ids.length; offset += 500) {
    await db.insert(aiJob).values(ids.slice(offset, offset + 500).map((imageId) => ({ kind: 'LOOK' as const, imageId, priority })))
  }
}

export function parentDirOf(relPath: string | null | undefined): string | null {
  if (!relPath) return null
  const parts = relPath.split(/[/\\]/).map((s) => s.trim()).filter(Boolean)
  if (parts.length <= 1) return null
  parts.pop()
  return parts.join('/') || null
}
