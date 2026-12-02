import { setImmediate as yieldToIpc } from 'node:timers/promises'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { LOOK_KEY_HINT, type ReorganizeEstimateVO, type ReorganizeRelookResultVO } from '@shared/api'
import { ORGANIZE_COST, readCloudCredentials } from '../../config/cloudConfig'
import { BizError } from '../../common/bizError'
import { getLogger } from '../../common/logger'
import { getDatabase } from '../../db/client'
import { col } from '../../db/sqlUtil'
import { aiJob, image } from '../../db/schema'
import { findLookInfo, hasPendingSuggestion, LOOK_CONTENT_REJECTED } from '../../repositories/aiResultRepository'
import { cloudAllowedSql, hasOpenLookSql, ratingCandidateSql } from '../../repositories/imagePredicates'
import { isRatingBusy } from '../rating/ratingService'
import { pushLookState, scheduleLook } from './lookService'
import { assertIdleForReorganize, DB_CHUNK, organizedBaseWhereSql, organizedWhereSql } from './reorganizeShared'

const log = getLogger('reorganize')
const ESTIMATE_BATCH_SIZE = 256

// 重新整理前的估算：已整理图片数、重新看图张数、预估 token/花费、待分级及暂不可重看诊断数
export async function estimateReorganize(signal?: AbortSignal): Promise<ReorganizeEstimateVO> {
  const { db } = getDatabase()
  let cursor = 0
  let organizedCount = 0
  let toLook = 0
  let ratingLeft = 0
  let pendingSuggestionCount = 0
  let blockedByRatingCount = 0
  let inQueueCount = 0

  for (;;) {
    signal?.throwIfAborted()
    const {
      rows: [row]
    } = await db.execute<{
      last_id: number
      size: number
      organized_count: number
      to_look: number
      rating_left: number
      pending_suggestion_count: number
      blocked_by_rating_count: number
      in_queue_count: number
    }>(sql`select max(id) as last_id,
        count(*)::int as size,
        count(*) filter (where ${organizedWhereSql})::int as organized_count,
        count(*) filter (where ${organizedWhereSql} and ${cloudAllowedSql} and not ${hasOpenLookSql})::int as to_look,
        count(*) filter (where ${organizedWhereSql} and ${ratingCandidateSql})::int as rating_left,
        count(*) filter (where ${organizedBaseWhereSql} and ${hasPendingSuggestion})::int as pending_suggestion_count,
        count(*) filter (where ${organizedWhereSql} and ${col(image.ratingSource)} is not null and not ${cloudAllowedSql})::int as blocked_by_rating_count,
        count(*) filter (where ${organizedWhereSql} and ${cloudAllowedSql} and ${hasOpenLookSql})::int as in_queue_count
      from (select * from ${image} where id > ${cursor} order by id limit ${ESTIMATE_BATCH_SIZE}) as image`)

    organizedCount += Number(row?.organized_count ?? 0)
    toLook += Number(row?.to_look ?? 0)
    ratingLeft += Number(row?.rating_left ?? 0)
    pendingSuggestionCount += Number(row?.pending_suggestion_count ?? 0)
    blockedByRatingCount += Number(row?.blocked_by_rating_count ?? 0)
    inQueueCount += Number(row?.in_queue_count ?? 0)

    if (!row || Number(row.size) < ESTIMATE_BATCH_SIZE) {
      const realtime = Math.min(toLook, ORGANIZE_COST.realtimeMax)
      const yuan =
        realtime * ORGANIZE_COST.realtimeYuanPerImage + (toLook - realtime + ratingLeft) * ORGANIZE_COST.batchYuanPerImage
      return {
        organizedCount,
        toLook,
        tokens: (toLook + ratingLeft) * ORGANIZE_COST.tokensPerImage,
        yuan: Math.round(yuan * 100) / 100,
        ratingLeft,
        pendingSuggestionCount,
        blockedByRatingCount,
        inQueueCount
      }
    }
    cursor = Number(row.last_id)
    await yieldToIpc()
  }
}

// 单图：交给诺诺带着已有信息重看一遍，结果进入“AI 建议”
export async function relookSingleImage(imageId: number): Promise<ReorganizeRelookResultVO> {
  if (!Number.isInteger(imageId) || imageId <= 0) {
    throw new BizError('BAD_REQUEST', '图片编号不正确')
  }
  if (!readCloudCredentials().dashscopeApiKey) {
    throw new BizError('DEPENDENCY_FAILED', LOOK_KEY_HINT)
  }
  await assertIdleForReorganize()
  if (isRatingBusy()) {
    throw new BizError('CONFLICT', '本地分级还在进行，判完才能让诺诺重新看')
  }
  const info = await findLookInfo(imageId)
  if (!info) {
    throw new BizError('NOT_FOUND', '这张图已经不在图库里了')
  }
  if (info.isR18) {
    throw new BizError('CONFLICT', 'R-18 图不发给云端')
  }
  if (!info.cloudAllowed) {
    throw new BizError('CONFLICT', '本地分级还没判完这张，判完再让诺诺重新看')
  }

  const { db } = getDatabase()
  await db.transaction(async (tx) => {
    const {
      rows: [openRow]
    } = await tx.execute<{ busy: boolean }>(
      sql`select ${hasOpenLookSql} as busy from ${image} where ${col(image.id)} = ${imageId}`
    )
    if (openRow?.busy) {
      throw new BizError('CONFLICT', '这张图正在看图队列中，请稍候')
    }
    await tx
      .update(aiJob)
      .set({ status: 'CANCELLED', remoteId: null })
      .where(
        and(
          eq(aiJob.kind, 'LOOK'),
          eq(aiJob.status, 'FAILED'),
          eq(aiJob.imageId, imageId),
          sql`${aiJob.error} is distinct from ${LOOK_CONTENT_REJECTED}`
        )
      )
    await tx.insert(aiJob).values({
      kind: 'LOOK',
      imageId,
      priority: 8,
      payload: { reorganize: true }
    })
  })

  log.info(`单图重新 AI 整理：已将图片 ${imageId} 排入诺诺重看`)
  await pushLookState()
  scheduleLook()
  return { enqueued: 1 }
}

// 模式 2：已整理图片携带已有信息上下文重新看图，结果进“AI 建议”
export async function startReorganizeRelook(): Promise<ReorganizeRelookResultVO> {
  if (!readCloudCredentials().dashscopeApiKey) {
    throw new BizError('DEPENDENCY_FAILED', LOOK_KEY_HINT)
  }
  await assertIdleForReorganize()
  if (isRatingBusy()) {
    throw new BizError('CONFLICT', '本地分级还在进行，判完才能重新整理')
  }

  const { db } = getDatabase()
  const enqueued = await db.transaction(async (tx) => {
    const {
      rows: [ratingRow]
    } = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from ${image} where ${organizedWhereSql} and ${ratingCandidateSql}`
    )
    const ratingLeft = Number(ratingRow?.n ?? 0)
    if (ratingLeft > 0) {
      throw new BizError('CONFLICT', `本地分级还剩 ${ratingLeft.toLocaleString('zh-CN')} 张，判完才能重新整理`)
    }

    const candidatesRes = await tx.execute<{ id: number }>(
      sql`select ${col(image.id)} as id from ${image}
          where ${organizedWhereSql} and ${cloudAllowedSql} and not ${hasOpenLookSql}
          order by ${col(image.id)} asc`
    )
    const ids = candidatesRes.rows.map((r) => Number(r.id))
    if (ids.length === 0) {
      return 0
    }

    for (let i = 0; i < ids.length; i += DB_CHUNK) {
      const chunk = ids.slice(i, i + DB_CHUNK)
      await tx
        .update(aiJob)
        .set({ status: 'CANCELLED', remoteId: null })
        .where(
          and(
            eq(aiJob.kind, 'LOOK'),
            eq(aiJob.status, 'FAILED'),
            inArray(aiJob.imageId, chunk),
            sql`${aiJob.error} is distinct from ${LOOK_CONTENT_REJECTED}`
          )
        )
    }

    for (let i = 0; i < ids.length; i += 500) {
      await tx.insert(aiJob).values(
        ids.slice(i, i + 500).map((imageId) => ({
          kind: 'LOOK' as const,
          imageId,
          priority: 0,
          payload: { reorganize: true }
        }))
      )
    }
    return ids.length
  })

  if (enqueued > 0) {
    log.info(`重新 AI 整理：排进 ${enqueued} 张参考上下文重看`)
    await pushLookState()
    scheduleLook()
  }
  return { enqueued }
}
