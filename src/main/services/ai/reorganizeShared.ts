import { sql } from 'drizzle-orm'
import { BizError } from '../../common/bizError'
import { getDatabase } from '../../db/client'
import { image } from '../../db/schema'
import { col } from '../../db/sqlUtil'
import { hasPendingSuggestion } from '../../repositories/aiResultRepository'
import { hasAcceptedTagSql, hasNormalFileSql, inCategorySql } from '../../repositories/imagePredicates'
import { getScanState } from '../scan/scanService'
import { getOrganizeState, isOrganizing } from './organizeService'

export const DB_CHUNK = 1000

// 已整理基础集合：未删除、非 R-18、有活跃 NORMAL 文件，且已有已采用标签或在类目录中
export const organizedBaseWhereSql = sql`(
  ${col(image.deleteState)} = 0
  and ${col(image.isR18)} = false
  and ${hasNormalFileSql}
  and (${hasAcceptedTagSql} or ${inCategorySql})
)`

// 已整理图片：在上述基础上排除仍有待确认 AI 建议的图片（在“AI 建议”里先审完再参与重新整理）
export const organizedWhereSql = sql`(
  ${organizedBaseWhereSql}
  and not ${hasPendingSuggestion}
)`

let resettingOrganized = false

export function isResettingOrganized(): boolean {
  return resettingOrganized
}

export async function runWithResetLock<T>(task: () => Promise<T>): Promise<T> {
  resettingOrganized = true
  try {
    return await task()
  } finally {
    resettingOrganized = false
  }
}

export async function isReorganizeRelookBusy(): Promise<boolean> {
  const { pg } = getDatabase()
  const res = await pg.query<{ busy: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM ai_job
       WHERE kind = 'LOOK'
         AND delete_state = 0
         AND status IN ('QUEUED', 'RUNNING')
         AND payload->>'reorganize' = 'true'
     ) AS busy`
  )
  return res.rows[0]?.busy === true
}

export async function isReorganizeBusy(): Promise<boolean> {
  return resettingOrganized || (await isReorganizeRelookBusy())
}

export function assertIdleBaseForReorganize(): void {
  if (isOrganizing() || getOrganizeState().phase !== 'IDLE') {
    throw new BizError('CONFLICT', '正在一键整理，请先完成或停止')
  }
  if (getScanState().progress !== null) {
    throw new BizError('CONFLICT', '正在扫描，请稍后再试')
  }
}

export async function assertIdleForReorganize(): Promise<void> {
  assertIdleBaseForReorganize()
  if (await isReorganizeBusy()) {
    throw new BizError('CONFLICT', '正在重新整理，请先等待完成或停止当前队列')
  }
}
