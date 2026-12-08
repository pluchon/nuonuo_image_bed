import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm'
import type { ArchivedCleanupScopeDTO } from '@shared/api'
import { getDatabase } from '../db/client'
import { image, imageFile, libraryRoot } from '../db/schema'
import { col, likeEscape } from '../db/sqlUtil'

// 同一张图在类目录中的一个有效副本位置
export interface CategoryPeerRef {
  fileId: number
  rootId: number
  rootPath: string
  relPath: string
}

// 待校验或清理的已归档源图位置及其类目录副本
export interface ArchivedSourceCandidate {
  fileId: number
  imageId: number
  rootId: number
  rootPath: string
  relPath: string
  contentHash: string
  byteSize: number
  categoryCopies: CategoryPeerRef[]
}

// 查询满足 scope、且已在类目录存在有效副本的源图文件行
export async function findArchivedSourceCandidates(scope: ArchivedCleanupScopeDTO): Promise<ArchivedSourceCandidate[]> {
  if (scope.kind === 'images' && scope.imageIds.length === 0) {
    return []
  }
  if (scope.kind === 'files' && scope.fileIds.length === 0) {
    return []
  }

  const { db } = getDatabase()
  const rootKindCond =
    scope.kind === 'files'
      ? inArray(libraryRoot.kind, ['SOURCE', 'INBOX'])
      : eq(libraryRoot.kind, 'SOURCE')
  const conds: SQL[] = [
    eq(imageFile.deleteState, 0),
    eq(imageFile.status, 'NORMAL'),
    eq(image.deleteState, 0),
    eq(libraryRoot.deleteState, 0),
    rootKindCond,
    sql`exists (
      select 1
      from image_file cf
      inner join library_root cr on cr.id = cf.root_id
      where cf.image_id = ${col(image.id)}
        and cf.delete_state = 0
        and cf.status = 'NORMAL'
        and cr.delete_state = 0
        and cr.kind = 'CATEGORY'
    )`
  ]

  if (scope.kind === 'source') {
    conds.push(eq(imageFile.rootId, scope.rootId))
    if (scope.sub) {
      conds.push(sql`lower(${imageFile.relPath}) like ${likeEscape(scope.sub.toLowerCase()) + '\\\\%'}`)
    }
  } else if (scope.kind === 'images') {
    conds.push(sql`${image.id} = any(${sql.param(scope.imageIds)}::bigint[])`)
  } else if (scope.kind === 'files') {
    conds.push(sql`${imageFile.id} = any(${sql.param(scope.fileIds)}::bigint[])`)
  }

  const rows = await db
    .select({
      fileId: imageFile.id,
      imageId: image.id,
      rootId: imageFile.rootId,
      rootPath: libraryRoot.path,
      relPath: imageFile.relPath,
      contentHash: image.contentHash,
      byteSize: image.byteSize
    })
    .from(imageFile)
    .innerJoin(image, eq(image.id, imageFile.imageId))
    .innerJoin(libraryRoot, eq(libraryRoot.id, imageFile.rootId))
    .where(and(...conds))
    .orderBy(asc(imageFile.id))

  if (rows.length === 0) {
    return []
  }

  const imageIds = [...new Set(rows.map((r) => r.imageId))]
  const peerRows = await db
    .select({
      imageId: imageFile.imageId,
      fileId: imageFile.id,
      rootId: imageFile.rootId,
      rootPath: libraryRoot.path,
      relPath: imageFile.relPath
    })
    .from(imageFile)
    .innerJoin(libraryRoot, eq(libraryRoot.id, imageFile.rootId))
    .where(
      and(
        sql`${imageFile.imageId} = any(${sql.param(imageIds)}::bigint[])`,
        eq(imageFile.deleteState, 0),
        eq(imageFile.status, 'NORMAL'),
        eq(libraryRoot.deleteState, 0),
        eq(libraryRoot.kind, 'CATEGORY')
      )
    )
    .orderBy(asc(imageFile.id))

  const byImage = new Map<number, CategoryPeerRef[]>()
  for (const p of peerRows) {
    const list = byImage.get(p.imageId)
    const ref: CategoryPeerRef = {
      fileId: p.fileId,
      rootId: p.rootId,
      rootPath: p.rootPath,
      relPath: p.relPath
    }
    if (list) {
      list.push(ref)
    } else {
      byImage.set(p.imageId, [ref])
    }
  }

  return rows.map((r) => ({
    ...r,
    categoryCopies: byImage.get(r.imageId) ?? []
  }))
}
