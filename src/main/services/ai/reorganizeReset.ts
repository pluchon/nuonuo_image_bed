import { lstat, stat, unlink } from 'node:fs/promises'
import { basename, extname, join, relative } from 'node:path'
import { and, eq, inArray } from 'drizzle-orm'
import type { ReorganizeResetResultVO } from '@shared/api'
import { BizError } from '../../common/bizError'
import { getLogger } from '../../common/logger'
import { publishExclusive } from '../../common/publishFile'
import { bumpLibraryVersion } from '../../common/readCache'
import { retryOnWinBusy } from '../../common/winFs'
import { getDatabase } from '../../db/client'
import { aiJob, image, imageAiResult, imageFile, imageTag } from '../../db/schema'
import { relocateImageFile, retireRowsAt } from '../../repositories/fileOpRepository'
import { findActiveRootsByKind } from '../../repositories/libraryRootRepository'
import { verifyImageFile } from '../fileOps/fileOpRecovery'
import { enqueue, trashPath } from '../fileOps/fileOpsService'
import { pushLookState } from './lookService'
import {
  assertIdleBaseForReorganize,
  assertIdleForReorganize,
  DB_CHUNK,
  isReorganizeRelookBusy,
  runWithResetLock
} from './reorganizeShared'

const log = getLogger('reorganize')
const MAX_SUFFIX = 999

interface OrganizedFileRow {
  imageId: number
  contentHash: string
  fileId: number
  rootId: number
  rootKind: 'SOURCE' | 'CATEGORY'
  rootPath: string
  relPath: string
}

interface RawFileQueryRow {
  image_id: number
  content_hash: string
  file_id: number
  root_id: number
  root_kind: 'SOURCE' | 'CATEGORY'
  root_path: string
  rel_path: string
}

function candidate(dir: string, name: string, n: number): string {
  if (n === 1) return join(dir, name)
  const ext = extname(name)
  return join(dir, `${basename(name, ext)} (${n})${ext}`)
}

async function isDirOnline(dirPath: string): Promise<boolean> {
  return stat(dirPath).then((s) => s.isDirectory(), () => false)
}

async function isFilePresent(filePath: string): Promise<boolean> {
  return lstat(filePath).then((s) => s.isFile(), () => false)
}

async function isValidSourceFile(filePath: string, expectedHash: string): Promise<boolean> {
  try {
    await verifyImageFile(filePath, expectedHash)
    return true
  } catch {
    return false
  }
}

async function trashCategoryFile(catAbs: string, catRootPath: string): Promise<boolean> {
  try {
    await retryOnWinBusy(() => trashPath(catAbs))
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    if (!(await isDirOnline(catRootPath))) {
      throw new BizError('DEPENDENCY_FAILED', `类目录无法访问：${catRootPath}`)
    }
    return false
  }
}

function mapRawFileRows(rows: RawFileQueryRow[]): OrganizedFileRow[] {
  return rows.map((r) => ({
    imageId: Number(r.image_id),
    contentHash: r.content_hash,
    fileId: Number(r.file_id),
    rootId: Number(r.root_id),
    rootKind: r.root_kind,
    rootPath: r.root_path,
    relPath: r.rel_path
  }))
}

async function executeResetRows(
  rows: OrganizedFileRow[],
  fallbackResetImageIds: number[] = []
): Promise<ReorganizeResetResultVO> {
  const { db } = getDatabase()
  const byImage = new Map<number, { contentHash: string; files: OrganizedFileRow[] }>()
  for (const r of rows) {
    const entry = byImage.get(r.imageId) ?? { contentHash: r.contentHash, files: [] }
    entry.files.push(r)
    byImage.set(r.imageId, entry)
  }

  for (const imageId of fallbackResetImageIds) {
    if (!byImage.has(imageId)) {
      byImage.set(imageId, { contentHash: '', files: [] })
    }
  }

  if (byImage.size === 0) {
    return { resetImages: 0, removedCopies: 0, movedToSource: 0, skippedOnlyInCategory: 0 }
  }

  const sourceRoots = await findActiveRootsByKind('SOURCE')
  const onlineSourceRoots: typeof sourceRoots = []
  for (const sr of sourceRoots) {
    if (await isDirOnline(sr.path)) {
      onlineSourceRoots.push(sr)
    }
  }
  const onlineSourceIds = new Set(onlineSourceRoots.map((r) => r.id))

  const retiredFileIds: number[] = []
  const relocatedFiles: Array<{ fileId: number; rootId: number; relPath: string }> = []
  const resetImageIds: number[] = []
  let removedCopies = 0
  let movedToSource = 0
  let skippedOnlyInCategory = 0

  const commitDbChanges = async (): Promise<void> => {
    if (retiredFileIds.length === 0 && relocatedFiles.length === 0 && resetImageIds.length === 0) {
      return
    }
    await db.transaction(async (tx) => {
      for (let i = 0; i < retiredFileIds.length; i += DB_CHUNK) {
        const chunk = retiredFileIds.slice(i, i + DB_CHUNK)
        await tx.update(imageFile).set({ status: 'DELETED', deleteState: 1 }).where(inArray(imageFile.id, chunk))
      }
      for (const moved of relocatedFiles) {
        await retireRowsAt(tx, moved.rootId, moved.relPath)
        await relocateImageFile(tx, moved.fileId, moved.rootId, moved.relPath)
      }
      for (let i = 0; i < resetImageIds.length; i += DB_CHUNK) {
        const chunk = resetImageIds.slice(i, i + DB_CHUNK)
        await tx.update(image).set({ displayName: null, description: null, source: null }).where(inArray(image.id, chunk))
        await tx.update(imageTag).set({ deleteState: 1 }).where(and(inArray(imageTag.imageId, chunk), eq(imageTag.deleteState, 0)))
        await tx.update(imageAiResult).set({ deleteState: 1 }).where(and(inArray(imageAiResult.imageId, chunk), eq(imageAiResult.deleteState, 0)))
        await tx
          .update(aiJob)
          .set({ status: 'CANCELLED', finishedAt: new Date() })
          .where(and(eq(aiJob.kind, 'LOOK'), eq(aiJob.deleteState, 0), inArray(aiJob.imageId, chunk), inArray(aiJob.status, ['QUEUED', 'FAILED'])))
      }
    })
    bumpLibraryVersion()
  }

  try {
    for (const [imageId, entry] of byImage) {
      const catFiles = entry.files.filter((f) => f.rootKind === 'CATEGORY')
      const srcFiles = entry.files.filter((f) => f.rootKind === 'SOURCE')

      if (catFiles.length === 0) {
        resetImageIds.push(imageId)
        continue
      }

      let hasValidSource = false
      for (const sf of srcFiles) {
        if (!onlineSourceIds.has(sf.rootId)) continue
        if (await isValidSourceFile(join(sf.rootPath, sf.relPath), entry.contentHash)) {
          hasValidSource = true
          break
        }
      }

      if (hasValidSource) {
        for (const cf of catFiles) {
          const trashed = await trashCategoryFile(join(cf.rootPath, cf.relPath), cf.rootPath)
          retiredFileIds.push(cf.fileId)
          if (trashed) removedCopies += 1
        }
        resetImageIds.push(imageId)
        continue
      }

      if (onlineSourceRoots.length === 0) {
        skippedOnlyInCategory += 1
        continue
      }

      let primaryCat: OrganizedFileRow | null = null
      for (const cf of catFiles) {
        if (await isFilePresent(join(cf.rootPath, cf.relPath))) {
          primaryCat = cf
          break
        }
      }
      if (!primaryCat) {
        skippedOnlyInCategory += 1
        continue
      }

      const targetRoot = onlineSourceRoots[0]
      const catAbs = join(primaryCat.rootPath, primaryCat.relPath)
      const fileName = basename(primaryCat.relPath)
      let destPath: string | null = null
      for (let n = 1; n <= MAX_SUFFIX; n++) {
        const to = candidate(targetRoot.path, fileName, n)
        try {
          await publishExclusive(catAbs, to)
          await retryOnWinBusy(() => unlink(catAbs))
          destPath = to
          break
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        }
      }
      if (!destPath) {
        throw new BizError('CONFLICT', `源目录同名文件过多：${fileName}`)
      }

      relocatedFiles.push({
        fileId: primaryCat.fileId,
        rootId: targetRoot.id,
        relPath: relative(targetRoot.path, destPath)
      })
      movedToSource += 1

      for (const other of catFiles) {
        if (other.fileId === primaryCat.fileId) continue
        const trashed = await trashCategoryFile(join(other.rootPath, other.relPath), other.rootPath)
        retiredFileIds.push(other.fileId)
        if (trashed) removedCopies += 1
      }

      resetImageIds.push(imageId)
    }
  } finally {
    await commitDbChanges()
  }

  log.info(
    `归回源目录：重置 ${resetImageIds.length} 张，移回源目录 ${movedToSource} 张，清理副本 ${removedCopies} 份，跳过 ${skippedOnlyInCategory} 张`
  )
  return {
    resetImages: resetImageIds.length,
    removedCopies,
    movedToSource,
    skippedOnlyInCategory
  }
}

// 模式 1：归回源目录（不调用任何大模型，安全保留唯一原图副本）
export async function resetOrganizedToSource(): Promise<ReorganizeResetResultVO> {
  await assertIdleForReorganize()
  return runWithResetLock(async () => {
    const result = await enqueue(async () => {
      assertIdleBaseForReorganize()
      if (await isReorganizeRelookBusy()) {
        throw new BizError('CONFLICT', '正在重新整理，请先等待完成或停止当前队列')
      }
      const { pg } = getDatabase()
      const res = await pg.query<RawFileQueryRow>(
        `SELECT i.id AS image_id, i.content_hash, f.id AS file_id, f.root_id, r.kind AS root_kind, r.path AS root_path, f.rel_path
           FROM image i
           JOIN image_file f ON f.image_id = i.id AND f.delete_state = 0 AND f.status = 'NORMAL'
           JOIN library_root r ON r.id = f.root_id AND r.delete_state = 0
          WHERE i.delete_state = 0
            AND i.is_r18 = false
            AND NOT EXISTS (
              SELECT 1 FROM image_ai_result a
              WHERE a.image_id = i.id AND a.delete_state = 0
                AND EXISTS (
                  SELECT 1 FROM jsonb_each_text(coalesce(a.field_status, '{}'::jsonb)) AS fs
                  WHERE fs.value = 'PENDING' AND (NOT i.is_r18 OR fs.key <> 'dir')
                )
            )
            AND (
              EXISTS (
                SELECT 1 FROM image_tag it
                WHERE it.image_id = i.id AND it.delete_state = 0 AND it.status = 'ACCEPTED'
              )
              OR EXISTS (
                SELECT 1 FROM image_file fc
                JOIN library_root rc ON rc.id = fc.root_id
                WHERE fc.image_id = i.id AND fc.delete_state = 0 AND fc.status = 'NORMAL'
                  AND rc.delete_state = 0 AND rc.kind = 'CATEGORY'
              )
            )
          ORDER BY i.id, f.id`
      )
      return executeResetRows(mapRawFileRows(res.rows))
    })
    if (result.resetImages > 0) {
      await pushLookState()
    }
    return result
  })
}

// 单图：回归源目录（容错兜底：同时清除可能残留的陈旧 AI 建议与名称标签）
export async function resetSingleImageToSource(imageId: number): Promise<ReorganizeResetResultVO> {
  if (!Number.isInteger(imageId) || imageId <= 0) {
    throw new BizError('BAD_REQUEST', '图片编号不正确')
  }
  await assertIdleForReorganize()
  return runWithResetLock(async () => {
    const result = await enqueue(async () => {
      assertIdleBaseForReorganize()
      if (await isReorganizeRelookBusy()) {
        throw new BizError('CONFLICT', '正在重新整理，请先等待完成或停止当前队列')
      }
      const { pg } = getDatabase()
      const existsRes = await pg.query<{ id: number }>(
        `SELECT id FROM image WHERE id = $1 AND delete_state = 0`,
        [imageId]
      )
      if (existsRes.rows.length === 0) {
        throw new BizError('NOT_FOUND', '这张图已经不在图库里了')
      }
      const res = await pg.query<RawFileQueryRow>(
        `SELECT i.id AS image_id, i.content_hash, f.id AS file_id, f.root_id, r.kind AS root_kind, r.path AS root_path, f.rel_path
           FROM image i
           JOIN image_file f ON f.image_id = i.id AND f.delete_state = 0 AND f.status = 'NORMAL'
           JOIN library_root r ON r.id = f.root_id AND r.delete_state = 0
          WHERE i.id = $1 AND i.delete_state = 0
          ORDER BY f.id`,
        [imageId]
      )
      return executeResetRows(mapRawFileRows(res.rows), [imageId])
    })
    await pushLookState()
    return result
  })
}
