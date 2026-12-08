import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { getDatabase, type AppDatabase } from '../db/client'
import { aiJob, image, imageAiResult } from '../db/schema'
import {
  fillDescription,
  LOOK_CONTENT_REJECTED,
  type AiResultEntity,
  type ExistingLookContext,
  type FieldState
} from './aiResultShared'

// 手工归档到类目录时，同步结束残留的待确认「放进类目录」建议，避免图片仍滞留在 AI 建议状态
export async function acceptPendingOrganizeDir(tx: Pick<AppDatabase, 'update'>, imageIds: number[]): Promise<void> {
  if (imageIds.length === 0) return
  await tx
    .update(imageAiResult)
    .set({ fieldStatus: sql`jsonb_set(coalesce(${imageAiResult.fieldStatus}, '{}'::jsonb), '{dir}', '"ACCEPTED"'::jsonb)` })
    .where(
      and(
        inArray(imageAiResult.imageId, imageIds),
        eq(imageAiResult.deleteState, 0),
        eq(imageAiResult.kind, 'ORGANIZE'),
        sql`${imageAiResult.fieldStatus}->>'dir' = 'PENDING'`
      )
    )
}

// 单张看图被前置审核拦截时，原子结束看图任务并写入 R-18 和待复核建议。
export async function markRejectedImageForReview(jobId: number, model: string): Promise<boolean> {
  return getDatabase().db.transaction(async (tx) => {
    const [job] = await tx
      .update(aiJob)
      .set({ status: 'CANCELLED', error: LOOK_CONTENT_REJECTED, remoteId: null, payload: null, finishedAt: new Date() })
      .where(and(eq(aiJob.id, jobId), eq(aiJob.kind, 'LOOK'), eq(aiJob.status, 'RUNNING')))
      .returning({ imageId: aiJob.imageId })
    if (!job?.imageId) return false

    const [previous] = await tx
      .select({ id: imageAiResult.id })
      .from(imageAiResult)
      .where(and(eq(imageAiResult.imageId, job.imageId), eq(imageAiResult.deleteState, 0), sql`${imageAiResult.fieldStatus}->>'r18Review' is not null`))
      .limit(1)
    if (previous) return false

    const [flagged] = await tx
      .update(image)
      .set({ isR18: true })
      .where(and(eq(image.id, job.imageId), eq(image.isR18, false), eq(image.deleteState, 0)))
      .returning({ id: image.id })
    if (!flagged) return false

    await tx
      .insert(imageAiResult)
      .values({ imageId: flagged.id, kind: 'IDENTIFY', origin: 'NONO', model, result: {}, fieldStatus: { r18Review: 'PENDING' } })
    return true
  })
}

export async function saveExternalResult(row: typeof imageAiResult.$inferInsert, description: string): Promise<boolean> {
  return getDatabase().db.transaction(async (tx) => {
    const filled = await fillDescription(tx, row.imageId, description)
    if (!filled && !Object.keys(row.fieldStatus ?? {}).length) return false
    await tx.insert(imageAiResult).values(row)
    return true
  })
}

// 一张图的全部建议（先来的在前）
export async function findResultsOf(imageId: number): Promise<AiResultEntity[]> {
  const { db } = getDatabase()
  return db
    .select()
    .from(imageAiResult)
    .where(and(eq(imageAiResult.imageId, imageId), eq(imageAiResult.deleteState, 0)))
    .orderBy(asc(imageAiResult.id))
}

// 改一条建议里各项的状态
export async function updateFieldStatus(id: number, fieldStatus: Record<string, FieldState>): Promise<void> {
  const { db } = getDatabase()
  await db.update(imageAiResult).set({ fieldStatus }).where(eq(imageAiResult.id, id))
}

export async function countSuggestionRefreshes(imageId: number): Promise<number> {
  const { db } = getDatabase()
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(aiJob)
    .where(
      and(
        eq(aiJob.kind, 'LOOK'),
        eq(aiJob.imageId, imageId),
        eq(aiJob.deleteState, 0),
        inArray(aiJob.status, ['QUEUED', 'RUNNING', 'DONE']),
        sql`${aiJob.payload}->>'refreshSuggestion' = 'true'`
      )
    )
  return Number(row?.n ?? 0)
}

export async function findPendingIdentifyAttempt(imageId: number): Promise<ExistingLookContext | null> {
  const { pg } = getDatabase()
  const res = await pg.query<{ result: Record<string, unknown> | null; field_status: Record<string, FieldState> | null }>(
    `SELECT a.result, a.field_status
       FROM image_ai_result a
       JOIN image i ON i.id = a.image_id
      WHERE a.image_id = $1
        AND a.delete_state = 0
        AND a.kind = 'IDENTIFY'
        AND i.delete_state = 0
        AND i.is_r18 = false
      ORDER BY a.id ASC`,
    [imageId]
  )
  let displayName: string | null = null
  let source: string | null = null
  const characters: string[] = []
  const works: string[] = []
  const tags: string[] = []
  for (const row of res.rows) {
    const status = row.field_status ?? {}
    const result = row.result ?? {}
    if (status.name === 'PENDING' && !displayName && typeof result.name === 'string' && result.name.trim()) {
      displayName = result.name.trim()
    }
    if (status.who === 'PENDING' && typeof result.character === 'string' && result.character.trim() && !characters.includes(result.character.trim())) {
      characters.push(result.character.trim())
    }
    if (status.work === 'PENDING' && typeof result.work === 'string' && result.work.trim() && !works.includes(result.work.trim())) {
      works.push(result.work.trim())
    }
    if (status.src === 'PENDING' && !source && typeof result.source === 'string' && result.source.trim()) {
      source = result.source.trim()
    }
    for (const [key, state] of Object.entries(status)) {
      if (state === 'PENDING' && key.startsWith('tag:')) {
        const tagName = key.slice(4).trim()
        if (tagName && !tags.includes(tagName)) {
          tags.push(tagName)
        }
      }
    }
  }
  if (!displayName && !source && characters.length === 0 && works.length === 0 && tags.length === 0) {
    return null
  }
  return { displayName, source, characters, works, tags, categoryDir: null }
}

export async function enqueueSuggestionRefresh(
  imageId: number,
  refreshRound: number,
  forceThinking: boolean
): Promise<boolean> {
  const { db } = getDatabase()
  return db.transaction(async (tx) => {
    const [active] = await tx
      .select({ id: aiJob.id })
      .from(aiJob)
      .where(
        and(
          eq(aiJob.kind, 'LOOK'),
          eq(aiJob.imageId, imageId),
          eq(aiJob.deleteState, 0),
          inArray(aiJob.status, ['QUEUED', 'RUNNING'])
        )
      )
      .limit(1)
    if (active) {
      return false
    }
    await tx
      .update(aiJob)
      .set({ status: 'CANCELLED', remoteId: null, finishedAt: new Date() })
      .where(
        and(
          eq(aiJob.kind, 'LOOK'),
          eq(aiJob.imageId, imageId),
          eq(aiJob.deleteState, 0),
          eq(aiJob.status, 'FAILED'),
          sql`${aiJob.error} is distinct from ${LOOK_CONTENT_REJECTED}`
        )
      )
    await tx.insert(aiJob).values({
      kind: 'LOOK',
      imageId,
      priority: 0,
      payload: { refreshSuggestion: true, refreshRound, forceThinking }
    })
    return true
  })
}

// 写图片的出处
export async function updateSource(imageId: number, source: string | null): Promise<void> {
  const { db } = getDatabase()
  await db.update(image).set({ source }).where(eq(image.id, imageId))
}

// “AI 建议”视图里每张图的排序依据（最早一条待确认建议的 id，后来的排在后面）和建议放进的类目录
export async function findPendingSummary(): Promise<Map<number, { firstId: number; dir: string | null; existing: boolean }>> {
  const { pg } = getDatabase()
  const res = await pg.query<{ image_id: number; first_id: number; target: { dir?: string; existing?: boolean } | null }>(
    `SELECT a.image_id, min(a.id) AS first_id,
            (array_agg(a.result order by a.id) filter (where not i.is_r18 and a.kind = 'ORGANIZE' and a.field_status->>'dir' = 'PENDING'))[1] as target
       FROM image_ai_result a JOIN image i ON i.id = a.image_id
      WHERE a.delete_state = 0
        AND EXISTS (SELECT 1 FROM jsonb_each_text(coalesce(a.field_status, '{}'::jsonb)) f
                     WHERE f.value = 'PENDING' AND (NOT i.is_r18 OR f.key <> 'dir'))
      GROUP BY a.image_id`
  )
  return new Map(res.rows.map((r) => [Number(r.image_id), { firstId: Number(r.first_id), dir: r.target?.dir ?? null, existing: r.target?.existing === true }]))
}

// 批量修改多张图片仍处于 PENDING 的“放进类目录”建议目标
export async function retargetPendingOrganizeDir(imageIds: number[], dir: string, existing: boolean): Promise<number> {
  if (imageIds.length === 0) return 0
  const { pg } = getDatabase()
  const payload = JSON.stringify({ dir, ...(existing ? { existing: true } : {}) })
  const res = await pg.query(
    `UPDATE image_ai_result
        SET result = $2::jsonb
      WHERE image_id = ANY($1::bigint[])
        AND delete_state = 0
        AND kind = 'ORGANIZE'
        AND field_status->>'dir' = 'PENDING'`,
    [imageIds, payload]
  )
  return res.rowCount ?? 0
}

// 列出所有非 R-18 图片仍处于 PENDING 的“放进类目录”建议行（用于按现行目录本地重算）
export async function findPendingOrganizeDirRows(): Promise<Array<{ id: number; imageId: number; dir: string; existing: boolean }>> {
  const { pg } = getDatabase()
  const res = await pg.query<{ id: number; image_id: number; dir: string | null; existing: boolean | null }>(
    `SELECT a.id, a.image_id, a.result->>'dir' AS dir, coalesce((a.result->>'existing')::boolean, false) AS existing
       FROM image_ai_result a
       JOIN image i ON i.id = a.image_id
      WHERE a.delete_state = 0
        AND i.delete_state = 0
        AND i.is_r18 = false
        AND a.kind = 'ORGANIZE'
        AND a.field_status->>'dir' = 'PENDING'
      ORDER BY a.id ASC`
  )
  return res.rows.map((r) => ({
    id: Number(r.id),
    imageId: Number(r.image_id),
    dir: r.dir ?? '',
    existing: Boolean(r.existing)
  }))
}

// 更新单条“放进类目录”建议的目标路径与 existing 标记
export async function updateOrganizeResultDir(id: number, dir: string, existing: boolean): Promise<void> {
  const { db } = getDatabase()
  await db
    .update(imageAiResult)
    .set({ result: { dir, ...(existing ? { existing: true } : {}) } })
    .where(eq(imageAiResult.id, id))
}
