import { and, asc, desc, eq, gte, inArray, isNull, notInArray, or, sql } from 'drizzle-orm'
import { getDatabase } from '../db/client'
import { aiJob, image, imageAiResult } from '../db/schema'
import { col } from '../db/sqlUtil'
import {
  fillDescription,
  insertLookRows,
  LOOK_BACKLOG_PRIORITY,
  LOOK_BATCH_PRIORITY,
  LOOK_CONTENT_REJECTED,
  lookCandidateWhere,
  type AiJobEntity
} from './aiResultShared'

export function lookBatchFileId(job: AiJobEntity): string | null {
  const payload = job.payload as { lookBatchFileId?: unknown } | null
  return typeof payload?.lookBatchFileId === 'string' ? payload.lookBatchFileId : null
}

export function resumesAfterLookCancel(job: AiJobEntity): boolean {
  return (job.payload as { resumeOnCancel?: boolean } | null)?.resumeOnCancel === true
}

// 兼容旧版已经转入 AI 建议、仍留在看图失败列表里的图片。
export async function archiveReviewedLookFailures(): Promise<void> {
  await getDatabase()
    .db.update(aiJob)
    .set({ status: 'CANCELLED' })
    .where(
      and(
        eq(aiJob.kind, 'LOOK'),
        eq(aiJob.deleteState, 0),
        eq(aiJob.status, 'FAILED'),
        eq(aiJob.error, LOOK_CONTENT_REJECTED),
        sql`exists (select 1 from ${imageAiResult}
          where ${col(imageAiResult.imageId)} = ${col(aiJob.imageId)} and ${col(imageAiResult.deleteState)} = 0
          and ${col(imageAiResult.fieldStatus)}->>'r18Review' is not null)`
      )
    )
}

// 建议和任务完成状态同时落盘，避免重启后重复处理已收到的结果。
export async function completeLookJob(
  id: number,
  row: typeof imageAiResult.$inferInsert,
  description: string,
  supersedePendingIdentify = false
): Promise<boolean> {
  return getDatabase().db.transaction(async (tx) => {
    const changed = await tx
      .update(aiJob)
      .set({
        status: 'DONE',
        error: null,
        finishedAt: new Date(),
        payload: sql`CASE WHEN ${aiJob.payload}->>'refreshSuggestion' = 'true' THEN ${aiJob.payload} ELSE NULL END`
      })
      .where(and(eq(aiJob.id, id), eq(aiJob.kind, 'LOOK'), eq(aiJob.status, 'RUNNING')))
      .returning({ id: aiJob.id })
    if (changed.length === 0) return false
    if (supersedePendingIdentify) {
      await tx
        .update(imageAiResult)
        .set({ deleteState: 1 })
        .where(
          and(
            eq(imageAiResult.imageId, row.imageId),
            eq(imageAiResult.deleteState, 0),
            eq(imageAiResult.kind, 'IDENTIFY'),
            sql`coalesce(${imageAiResult.fieldStatus}->>'r18Review', '') <> 'PENDING'`,
            sql`exists (
              select 1 from jsonb_each_text(coalesce(${imageAiResult.fieldStatus}, '{}'::jsonb)) as f
              where f.value = 'PENDING'
            )`
          )
        )
    }
    await tx.insert(imageAiResult).values(row)
    await fillDescription(tx, row.imageId, description)
    return true
  })
}

// 查找符合条件的新图并在同一个事务里入队，防止分级、扫描和整理回调同时排入同一张图。
export async function enqueueNewLookJobs(since: Date, limit: number, priority = 0): Promise<number> {
  const { db } = getDatabase()
  return db.transaction(async (tx) => {
    const rows = await tx.select({ id: image.id }).from(image).where(lookCandidateWhere(since, false)).orderBy(asc(image.id)).limit(limit)
    await insertLookRows(
      tx,
      rows.map(({ id }) => id),
      priority
    )
    return rows.length
  })
}

// 看图队列卡片里每行要的：名字、缩略图哈希（一次查完，不逐张查）
export async function findLookBriefs(imageIds: number[]): Promise<Map<number, { name: string; hash: string }>> {
  if (imageIds.length === 0) {
    return new Map()
  }
  const { pg } = getDatabase()
  const res = await pg.query<{ id: number; content_hash: string; display_name: string | null; rel_path: string | null }>(
    `SELECT i.id, i.content_hash, i.display_name, f.rel_path
       FROM image i
       LEFT JOIN LATERAL (SELECT rel_path FROM image_file WHERE image_id = i.id AND delete_state = 0 AND status = 'NORMAL' ORDER BY id LIMIT 1) f ON true
      WHERE i.id = ANY($1::bigint[]) AND i.delete_state = 0`,
    [imageIds]
  )
  return new Map(res.rows.map((r) => [Number(r.id), { name: r.display_name ?? r.rel_path?.split('\\').pop() ?? '', hash: r.content_hash }]))
}

// 手动看图：同一张图已有活动任务时复用它。
export async function insertLookJobs(imageIds: number[], priority = 0): Promise<void> {
  if (imageIds.length === 0) {
    return
  }
  const { db } = getDatabase()
  await db.transaction(async (tx) => {
    const active = await tx
      .select({ imageId: aiJob.imageId })
      .from(aiJob)
      .where(and(eq(aiJob.kind, 'LOOK'), eq(aiJob.deleteState, 0), inArray(aiJob.status, ['QUEUED', 'RUNNING', 'FAILED']), inArray(aiJob.imageId, imageIds)))
    const queued = new Set(active.map(({ imageId }) => imageId))
    await insertLookRows(
      tx,
      [...new Set(imageIds)].filter((id) => !queued.has(id)),
      priority
    )
  })
}

// 总数包含整理开始时尚未完成及之后加入的任务；已看数量只统计成功的任务。
export async function countLookProgress(from: Date): Promise<{ done: number; total: number }> {
  const { db } = getDatabase()
  const open = inArray(aiJob.status, ['QUEUED', 'RUNNING'])
  const [row] = await db
    .select({ total: sql<number>`count(*)::int`, done: sql<number>`count(*) filter (where ${eq(aiJob.status, 'DONE')})::int` })
    .from(aiJob)
    .where(and(eq(aiJob.kind, 'LOOK'), eq(aiJob.deleteState, 0), or(gte(aiJob.createTime, from), gte(aiJob.finishedAt, from), open)))
  return { done: Number(row?.done ?? 0), total: Number(row?.total ?? 0) }
}

// 队列里还在的（排队、进行中、失败的），优先级高的、先排的在前
export async function findOpenLookJobs(): Promise<AiJobEntity[]> {
  const { db } = getDatabase()
  return db
    .select()
    .from(aiJob)
    .where(and(eq(aiJob.kind, 'LOOK'), eq(aiJob.deleteState, 0), inArray(aiJob.status, ['QUEUED', 'RUNNING', 'FAILED'])))
    .orderBy(desc(aiJob.priority), asc(aiJob.id))
}

export async function updateJob(
  id: number,
  patch: Partial<Pick<AiJobEntity, 'status' | 'error' | 'attempts' | 'remoteId' | 'startedAt' | 'finishedAt' | 'priority'>>
): Promise<void> {
  const { db } = getDatabase()
  await db.update(aiJob).set(patch).where(eq(aiJob.id, id))
}

// 只重排仍然失败或等待的任务，防止滞后的界面操作重新提交进行中或已完成的请求。
export async function requeueLookJob(id: number, priority?: number): Promise<void> {
  const failed = eq(aiJob.status, 'FAILED')
  await getDatabase()
    .db.update(aiJob)
    .set({
      status: 'QUEUED',
      remoteId: null,
      payload: sql`CASE WHEN ${aiJob.payload}->>'refreshSuggestion' = 'true' THEN ${aiJob.payload} WHEN ${aiJob.payload}->>'reorganize' = 'true' THEN '{"reorganize":true}'::jsonb ELSE NULL END`,
      error: null,
      startedAt: null,
      finishedAt: null,
      priority
    })
    .where(
      and(
        eq(aiJob.id, id),
        eq(aiJob.kind, 'LOOK'),
        eq(aiJob.deleteState, 0),
        priority === undefined ? failed : or(failed, and(eq(aiJob.status, 'QUEUED'), isNull(aiJob.remoteId)))
      )
    )
}

// 在请求创建批次前保存已上传的文件 ID。连接中断时，可用它查询云端是否已经创建批次。
export async function rememberLookBatch(ids: number[], fileId: string): Promise<boolean> {
  if (ids.length === 0) return false
  return getDatabase().db.transaction(async (tx) => {
    const queued = await tx.select({ id: aiJob.id }).from(aiJob).where(and(inArray(aiJob.id, ids), eq(aiJob.status, 'QUEUED')))
    if (queued.length !== ids.length) return false
    await tx
      .update(aiJob)
      .set({
        status: 'RUNNING',
        payload: sql`jsonb_set(coalesce(${aiJob.payload}, '{}'::jsonb), '{lookBatchFileId}', to_jsonb(${fileId}::text), true)`,
        startedAt: new Date()
      })
      .where(inArray(aiJob.id, ids))
    return true
  })
}

export async function preferBatchForLookJobs(ids: number[]): Promise<void> {
  if (ids.length === 0) return
  await getDatabase()
    .db.update(aiJob)
    .set({ priority: LOOK_BATCH_PRIORITY })
    .where(and(inArray(aiJob.id, ids), eq(aiJob.priority, 0), eq(aiJob.status, 'QUEUED')))
}

export async function attachLookBatch(ids: number[], remoteId: string): Promise<void> {
  if (ids.length === 0) return
  await getDatabase()
    .db.update(aiJob)
    .set({
      remoteId,
      payload: sql`CASE WHEN ${aiJob.payload} IS NULL OR (${aiJob.payload} - 'lookBatchFileId') = '{}'::jsonb THEN NULL ELSE (${aiJob.payload} - 'lookBatchFileId') END`
    })
    .where(inArray(aiJob.id, ids))
}

export async function failLookBatch(ids: number[], error: string): Promise<void> {
  if (ids.length === 0) return
  await getDatabase()
    .db.update(aiJob)
    .set({
      status: 'FAILED',
      error,
      remoteId: null,
      payload: sql`CASE WHEN ${aiJob.payload} IS NULL OR ((${aiJob.payload} - 'lookBatchFileId') - 'resumeOnCancel') = '{}'::jsonb THEN NULL ELSE ((${aiJob.payload} - 'lookBatchFileId') - 'resumeOnCancel') END`,
      finishedAt: new Date()
    })
    .where(inArray(aiJob.id, ids))
}

export async function pauseLookBatch(remoteId: string): Promise<void> {
  await getDatabase()
    .db.update(aiJob)
    .set({
      payload: sql`jsonb_set(coalesce(${aiJob.payload}, '{}'::jsonb), '{resumeOnCancel}', 'true'::jsonb, true)`
    })
    .where(and(eq(aiJob.kind, 'LOOK'), eq(aiJob.remoteId, remoteId), eq(aiJob.status, 'RUNNING')))
}

export async function requeuePausedLookBatch(ids: number[]): Promise<void> {
  if (ids.length === 0) return
  await getDatabase()
    .db.update(aiJob)
    .set({
      status: 'QUEUED',
      error: null,
      remoteId: null,
      payload: sql`CASE WHEN ${aiJob.payload} IS NULL OR (${aiJob.payload} - 'resumeOnCancel') = '{}'::jsonb THEN NULL ELSE (${aiJob.payload} - 'resumeOnCancel') END`,
      startedAt: null,
      finishedAt: null,
      priority: sql`CASE WHEN ${aiJob.priority} = 0 THEN ${LOOK_BATCH_PRIORITY} ELSE ${aiJob.priority} END`
    })
    .where(inArray(aiJob.id, ids))
}

// 统计当前云端在途（或已上传文件待确认）的独立批次数，用于滚动微批窗口限流
export async function countInflightLookBatches(): Promise<number> {
  const { pg } = getDatabase()
  const res = await pg.query<{ n: number }>(
    `SELECT count(DISTINCT CASE
         WHEN remote_id IS NOT NULL AND remote_id <> '' THEN 'r:' || remote_id
         WHEN payload->>'lookBatchFileId' IS NOT NULL AND payload->>'lookBatchFileId' <> '' THEN 'f:' || (payload->>'lookBatchFileId')
         ELSE NULL
       END)::int AS n
     FROM ai_job
     WHERE kind = 'LOOK' AND delete_state = 0 AND status = 'RUNNING'`
  )
  return Number(res.rows[0]?.n ?? 0)
}

// 取消全部待看/进行中/失败的看图任务，抹除重启恢复标记并返回在途云端批次标识供异步撤销
export async function cancelAllOpenLookJobs(): Promise<{ cancelled: number; remoteIds: string[]; pendingFileIds: string[] }> {
  const { db } = getDatabase()
  return db.transaction(async (tx) => {
    const running = await tx
      .select({ remoteId: aiJob.remoteId, payload: aiJob.payload })
      .from(aiJob)
      .where(and(eq(aiJob.kind, 'LOOK'), eq(aiJob.deleteState, 0), eq(aiJob.status, 'RUNNING')))
    const remoteSet = new Set<string>()
    const pendingFileSet = new Set<string>()
    for (const row of running) {
      if (row.remoteId) {
        remoteSet.add(row.remoteId)
      } else {
        const fileId = (row.payload as { lookBatchFileId?: unknown } | null)?.lookBatchFileId
        if (typeof fileId === 'string' && fileId) {
          pendingFileSet.add(fileId)
        }
      }
    }
    const updated = await tx
      .update(aiJob)
      .set({ status: 'CANCELLED', finishedAt: new Date(), remoteId: null, payload: null })
      .where(and(eq(aiJob.kind, 'LOOK'), eq(aiJob.deleteState, 0), inArray(aiJob.status, ['QUEUED', 'RUNNING', 'FAILED'])))
      .returning({ id: aiJob.id })
    return {
      cancelled: updated.length,
      remoteIds: [...remoteSet],
      pendingFileIds: [...pendingFileSet]
    }
  })
}

// 取消排队中和失败的（已经发出去的那几张做完为止）
export async function cancelOpenLookJobs(exclude: number[]): Promise<number> {
  const { db } = getDatabase()
  const rows = await db
    .update(aiJob)
    .set({ status: 'CANCELLED', finishedAt: new Date() })
    .where(and(eq(aiJob.kind, 'LOOK'), inArray(aiJob.status, ['QUEUED', 'FAILED']), isNull(aiJob.remoteId), exclude.length ? notInArray(aiJob.id, exclude) : undefined))
    .returning({ id: aiJob.id })
  return rows.length
}

// 取消还没交出去的补图（一键整理停下时）
export async function cancelBacklogJobs(): Promise<number> {
  const { db } = getDatabase()
  const rows = await db
    .update(aiJob)
    .set({ status: 'CANCELLED', finishedAt: new Date() })
    .where(and(eq(aiJob.kind, 'LOOK'), eq(aiJob.status, 'QUEUED'), isNull(aiJob.remoteId), eq(aiJob.priority, LOOK_BACKLOG_PRIORITY)))
    .returning({ id: aiJob.id })
  return rows.length
}

// 仅将上次中断的实时看图放回队列。已提交和待确认提交结果的批次由轮询恢复。
export async function requeueRunningLookJobs(): Promise<void> {
  const { db } = getDatabase()
  await db
    .update(aiJob)
    .set({ status: 'QUEUED', startedAt: null })
    .where(and(eq(aiJob.kind, 'LOOK'), eq(aiJob.status, 'RUNNING'), isNull(aiJob.remoteId), sql`(${aiJob.payload}->>'lookBatchFileId') IS NULL`))
}
