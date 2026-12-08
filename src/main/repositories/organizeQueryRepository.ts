import { setImmediate as yieldToIpc } from 'node:timers/promises'
import { and, asc, eq, sql } from 'drizzle-orm'
import { getDatabase } from '../db/client'
import { aiJob, image, imageAiResult } from '../db/schema'
import { upsertWorkflow, type WorkflowNext } from './aiWorkflowRepository'
import { ratingCandidate } from './imageRepository'
import {
  CLOUD_ALLOWED_RAW_SQL,
  insertLookRows,
  LOOK_CONTENT_REJECTED,
  lookCandidateWhere,
  parentDirOf,
  type ExistingLookContext,
  type LookInfo,
  type OrganizeTerms
} from './aiResultShared'

// 能排进看图队列的图有多少张（一键整理开始前的估算）
export async function countLookCandidates(since: Date, again = false): Promise<number> {
  const { db } = getDatabase()
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(image).where(lookCandidateWhere(since, again))
  return Number(row?.n ?? 0)
}

// 按主键分段计数，让窗口在两段查询之间取消估算；每次查询最多检查一批图片。
export async function countOrganizeEstimate(signal?: AbortSignal): Promise<{ toLook: number; ratingLeft: number }> {
  const { db } = getDatabase()
  const batchSize = 256
  const look = lookCandidateWhere(new Date(0), true)
  let cursor = 0
  let toLook = 0
  let ratingLeft = 0
  for (;;) {
    signal?.throwIfAborted()
    const {
      rows: [row]
    } = await db.execute<{
      last_id: number
      size: number
      look: number
      rating: number
    }>(sql`select max(id) as last_id, count(*)::int as size,
        count(*) filter (where ${look})::int as look,
        count(*) filter (where ${ratingCandidate})::int as rating
      from (select * from ${image} where id > ${cursor} order by id limit ${batchSize}) as image`)
    toLook += row.look
    ratingLeft += row.rating
    if (row.size < batchSize) return { toLook, ratingLeft }
    cursor = Number(row.last_id)
    await yieldToIpc()
  }
}

// 整理状态、起始时间和看图任务同时落盘。退出后可以恢复同一轮整理。
export async function enqueueOrganizeLooks<T>(
  workflow: WorkflowNext<T>,
  expectedVersion?: number
): Promise<{ enqueued: number; version: number }> {
  const { db } = getDatabase()
  return db.transaction(async (tx) => {
    // 旧失败任务保留原完成时间，避免计入新一轮进度。
    await tx
      .update(aiJob)
      .set({ status: 'CANCELLED', remoteId: null })
      .where(and(eq(aiJob.kind, 'LOOK'), eq(aiJob.status, 'FAILED'), sql`${aiJob.error} IS DISTINCT FROM ${LOOK_CONTENT_REJECTED}`))
    const images = await tx.select({ id: image.id }).from(image).where(lookCandidateWhere(new Date(0), true)).orderBy(asc(image.id))
    await insertLookRows(
      tx,
      images.map(({ id }) => id),
      0
    )
    const saved = await upsertWorkflow('ORGANIZE', 'default', workflow, expectedVersion, tx)
    return { enqueued: images.length, version: saved.version }
  })
}

// 要整理的图：非 R-18、没删、还不在任何类目录里；默认排除已有待确认“放进类目录”建议的图（重算时可包含）
export async function findOrganizeTerms(includePending = false): Promise<OrganizeTerms[]> {
  const { pg } = getDatabase()
  const pendingFilter = includePending
    ? ''
    : `AND NOT EXISTS (SELECT 1 FROM image_ai_result a WHERE a.image_id = i.id AND a.delete_state = 0 AND a.kind = 'ORGANIZE'
                         AND a.field_status->>'dir' = 'PENDING')`
  const res = await pg.query<{ image_id: number; kind: string; name: string }>(
    `WITH todo AS (
       SELECT i.id FROM image i
       WHERE i.delete_state = 0 AND i.is_r18 = false
         AND (
           EXISTS (SELECT 1 FROM image_file f JOIN library_root r ON r.id = f.root_id
                   WHERE f.image_id = i.id AND f.delete_state = 0 AND f.status = 'NORMAL'
                     AND r.delete_state = 0 AND r.kind = 'SOURCE')
           OR EXISTS (SELECT 1 FROM image_ai_result a
                      WHERE a.image_id = i.id AND a.delete_state = 0 AND a.kind = 'IDENTIFY')
         )
         AND NOT EXISTS (SELECT 1 FROM image_file f JOIN library_root r ON r.id = f.root_id
                         WHERE f.image_id = i.id AND f.delete_state = 0 AND f.status = 'NORMAL' AND r.delete_state = 0 AND r.kind = 'CATEGORY')
         ${pendingFilter}
     )
     SELECT it.image_id, CASE c.name WHEN '角色' THEN 'who' WHEN '作品' THEN 'work' ELSE 'tag' END AS kind, t.name
       FROM image_tag it JOIN tag t ON t.id = it.tag_id AND t.delete_state = 0 JOIN tag_category c ON c.id = t.category_id
      WHERE it.image_id IN (SELECT id FROM todo) AND it.delete_state = 0 AND it.status = 'ACCEPTED'
     UNION ALL
     SELECT a.image_id, CASE WHEN f.key = 'who' THEN 'who' WHEN f.key = 'work' THEN 'work' ELSE 'tag' END,
            CASE WHEN f.key = 'who' THEN a.result->>'character' WHEN f.key = 'work' THEN a.result->>'work' ELSE substr(f.key, 5) END
       FROM image_ai_result a, jsonb_each_text(coalesce(a.field_status, '{}'::jsonb)) f
      WHERE a.image_id IN (SELECT id FROM todo) AND a.delete_state = 0 AND a.kind = 'IDENTIFY' AND f.value = 'PENDING'
        AND (f.key IN ('who', 'work') OR f.key LIKE 'tag:%')
     UNION ALL
     SELECT id, 'none', '' FROM todo
     ORDER BY 1`
  )
  const byImage = new Map<number, OrganizeTerms>()
  for (const r of res.rows) {
    const id = Number(r.image_id)
    const t = byImage.get(id) ?? { imageId: id, characters: [], works: [], tags: [] }
    byImage.set(id, t)
    const list = r.kind === 'who' ? t.characters : r.kind === 'work' ? t.works : r.kind === 'tag' ? t.tags : null
    if (list && r.name && !list.includes(r.name)) {
      list.push(r.name)
    }
  }
  return [...byImage.values()]
}

// 存一批“放进类目录”的建议；同一张图建议过同一个目录的不再重复建议；返回实际存了几条
export async function insertOrganizeResults(rows: Array<{ imageId: number; dir: string; existing?: boolean }>, model: string): Promise<number> {
  if (rows.length === 0) {
    return 0
  }
  const { db, pg } = getDatabase()
  const seen = await pg.query<{ image_id: number; dir: string }>(
    `SELECT image_id, lower(result->>'dir') AS dir FROM image_ai_result
      WHERE delete_state = 0 AND kind = 'ORGANIZE' AND image_id = ANY($1::bigint[])`,
    [[...new Set(rows.map((r) => r.imageId))]]
  )
  const done = new Set(seen.rows.map((r) => `${Number(r.image_id)}\n${r.dir}`))
  const fresh = rows.filter((r) => !done.has(`${r.imageId}\n${r.dir.toLowerCase()}`))
  for (let i = 0; i < fresh.length; i += 500) {
    await db.insert(imageAiResult).values(
      fresh.slice(i, i + 500).map((r) => ({
        imageId: r.imageId,
        kind: 'ORGANIZE' as const,
        origin: 'NONO' as const,
        model,
        result: { dir: r.dir, ...(r.existing ? { existing: true } : {}) },
        fieldStatus: { dir: 'PENDING' }
      }))
    )
  }
  return fresh.length
}

// 编码和批量打包期间用户仍可修改分级。发送前按当前分级核对整批内容。
export async function allowedLookImages(ids: number[]): Promise<Set<number>> {
  const { rows } = await getDatabase().pg.query<{ id: number }>(
    `SELECT i.id FROM image i WHERE i.id = ANY($1::bigint[]) AND i.delete_state = 0 AND ${CLOUD_ALLOWED_RAW_SQL}`,
    [ids]
  )
  return new Set(rows.map((row) => Number(row.id)))
}

export async function findLookInfo(imageId: number, categoryOnly = false): Promise<LookInfo | undefined> {
  const { pg } = getDatabase()
  const res = await pg.query<{
    id: number
    content_hash: string
    display_name: string | null
    exif: unknown
    visual_features: typeof image.$inferSelect.visualFeatures
    is_r18: boolean
    cloud_allowed: boolean
    rel_path: string | null
    root_path: string | null
    width: number | null
    height: number | null
    byte_size: number
  }>(
    `SELECT i.id, i.content_hash, i.display_name, i.exif, i.visual_features, i.is_r18, (${CLOUD_ALLOWED_RAW_SQL}) AS cloud_allowed, i.width, i.height, i.byte_size, f.rel_path, r.path AS root_path
     FROM image i
     LEFT JOIN LATERAL (SELECT p.rel_path, p.root_id FROM image_file p JOIN library_root loc ON loc.id = p.root_id
       WHERE p.image_id = i.id AND p.delete_state = 0 AND p.status = 'NORMAL' AND loc.delete_state = 0
       AND (NOT $2::boolean OR (loc.kind = 'CATEGORY' AND strpos(replace(p.rel_path, chr(92), '/'), '/') > 0))
       ORDER BY p.id LIMIT 1) f ON true
     LEFT JOIN library_root r ON r.id = f.root_id AND r.delete_state = 0
     WHERE i.id = $1 AND i.delete_state = 0`,
    [imageId, categoryOnly]
  )
  const r = res.rows[0]
  if (!r) {
    return undefined
  }
  return {
    id: Number(r.id),
    contentHash: r.content_hash,
    displayName: r.display_name,
    exif: r.exif,
    visualFeatures: r.visual_features ?? null,
    isR18: r.is_r18,
    cloudAllowed: r.cloud_allowed === true,
    relPath: r.rel_path,
    rootPath: r.root_path,
    width: r.width,
    height: r.height,
    byteSize: Number(r.byte_size)
  }
}

// 重新整理重看时读取已有整理信息（仅限未删除的非 R-18 图）
export async function findExistingLookContext(imageId: number): Promise<ExistingLookContext | null> {
  const { pg } = getDatabase()
  const imgRes = await pg.query<{ display_name: string | null; source: string | null; category_rel_path: string | null }>(
    `SELECT i.display_name, i.source, cf.rel_path AS category_rel_path
       FROM image i
       LEFT JOIN LATERAL (
         SELECT p.rel_path
           FROM image_file p
           JOIN library_root loc ON loc.id = p.root_id
          WHERE p.image_id = i.id AND p.delete_state = 0 AND p.status = 'NORMAL' AND loc.delete_state = 0 AND loc.kind = 'CATEGORY'
          ORDER BY p.id LIMIT 1
       ) cf ON true
      WHERE i.id = $1 AND i.delete_state = 0 AND i.is_r18 = false`,
    [imageId]
  )
  const row = imgRes.rows[0]
  if (!row) return null
  const tagRes = await pg.query<{ kind: string; name: string }>(
    `SELECT CASE c.name WHEN '角色' THEN 'who' WHEN '作品' THEN 'work' ELSE 'tag' END AS kind, t.name
       FROM image_tag it
       JOIN tag t ON t.id = it.tag_id AND t.delete_state = 0
       LEFT JOIN tag_category c ON c.id = t.category_id AND c.delete_state = 0
      WHERE it.image_id = $1 AND it.delete_state = 0 AND it.status = 'ACCEPTED'
      ORDER BY it.id`,
    [imageId]
  )
  const characters: string[] = []
  const works: string[] = []
  const tags: string[] = []
  for (const r of tagRes.rows) {
    const list = r.kind === 'who' ? characters : r.kind === 'work' ? works : tags
    if (r.name && !list.includes(r.name)) list.push(r.name)
  }
  return {
    displayName: row.display_name ?? null,
    source: row.source ?? null,
    characters,
    works,
    tags,
    categoryDir: parentDirOf(row.category_rel_path)
  }
}
