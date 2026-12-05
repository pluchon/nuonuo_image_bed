import { stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import type { CopyImagesOptionsDTO, GalleryQueryDTO, MoveImagesOptionsDTO, TransferResultVO } from '@shared/api'
import { BizError } from '../../common/bizError'
import { getLogger } from '../../common/logger'
import { isWithin } from '../../common/pathUtil'
import { bumpLibraryVersion } from '../../common/readCache'
import { getDatabase } from '../../db/client'
import { acceptPendingOrganizeDir } from '../../repositories/aiResultRepository'
import {
  findBatch, findDoneOps, findImagesInDir, findPendingOps, insertBatch, recordCopiedFile,
  recordMovedFile, retireRowsAt, updateBatchStatus, updateOpStatus, type FileOpEntity, type PlannedOp
} from '../../repositories/fileOpRepository'
import { findActiveRoots, type LibraryRootEntity } from '../../repositories/libraryRootRepository'
import { recordEvents } from '../ai/eventService'
import { filesForAction } from '../galleryService'
import { getScanState } from '../scan/scanService'
import { verifyImageFile } from './fileOpRecovery'
import { enqueue, trashPath } from './fileOpsService'
import { cleanupArchivedSourcesInQueue } from './sourceCleanupService'
import { moveExclusive, pickSources, resolveTarget, transferInto, type Target } from './transferHelpers'

const log = getLogger('fileOps')

// 一次最多处理多少张（和多选上限一致）
const MAX_BATCH = 200
// 一次复制最多选几个目标目录
const MAX_TARGETS = 20
// 做完后多久内还能撤销（提示条 5 秒，留点余量）
const UNDO_WINDOW_MS = 60_000

// 类目录位置的环境变量覆盖（启动时注入）
let categoryHomeOverride: string | null = null
export function configureTransfer(override: string | null): void {
  categoryHomeOverride = override
}

// 还能撤销的批次和截止时间
const undoable = new Map<number, number>()

// 错误信息
function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// 公共校验：图片 id、扫描中不能动文件
function checkIds(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((v) => !Number.isInteger(v))) {
    throw new BizError('BAD_REQUEST', '没有选中图片')
  }
  const ids = [...new Set(raw as number[])]
  if (ids.length > MAX_BATCH) {
    throw new BizError('BAD_REQUEST', `一次最多处理 ${MAX_BATCH} 张`)
  }
  if (getScanState().progress) {
    throw new BizError('CONFLICT', '正在扫描，等扫完再移动或复制')
  }
  return ids
}

// 记一个批次的结果，做成过的才能撤销
async function finish(batchId: number, done: number, failed: number): Promise<void> {
  const { db } = getDatabase()
  await updateBatchStatus(db, batchId, done === 0 && failed > 0 ? 'FAILED' : 'APPLIED')
  if (done > 0) {
    undoable.set(batchId, Date.now() + UNDO_WINDOW_MS)
  }
}

async function withArchivedSourceCleanup(
  result: TransferResultVO,
  archivedImageIds: Set<number>,
  options?: CopyImagesOptionsDTO
): Promise<TransferResultVO> {
  if (options?.cleanupArchivedSource !== true || archivedImageIds.size === 0) {
    return result
  }
  const cleanup = await cleanupArchivedSourcesInQueue({ kind: 'images', imageIds: [...archivedImageIds] })
  return {
    ...result,
    cleanupBatchId: cleanup.batchId,
    cleanedSources: cleanup.files,
    protectedSources: cleanup.protectedUnverified
  }
}

// 移动到一个目录：每张图挑一个位置挪过去（已经在那里的跳过），重名自动加编号，记录跟着改
export async function moveImages(
  query: GalleryQueryDTO,
  rawIds: unknown,
  rawTarget: unknown,
  options?: MoveImagesOptionsDTO
): Promise<TransferResultVO> {
  return enqueue(async () => {
    const ids = checkIds(rawIds)
    const target = await resolveTarget(rawTarget, categoryHomeOverride)
    const preferCategory = options?.preferCategorySource === true
    const actionQuery: GalleryQueryDTO =
      preferCategory && query?.view !== 'category' ? { view: 'all', sort: 'new' } : query
    const sources = pickSources(await filesForAction(actionQuery, ids), preferCategory)
    if (sources.length === 0) {
      throw new BizError('DEPENDENCY_FAILED', '原图暂时打不开，没法移动')
    }
    const todo = sources.filter((r) => resolve(dirname(join(r.rootPath, r.relPath))).toLowerCase() !== target.abs.toLowerCase())
    const skipped = sources.length - todo.length
    if (todo.length === 0) {
      return { batchId: null, done: 0, skipped, failed: 0, error: null }
    }
    const { db } = getDatabase()
    const ops: PlannedOp[] = todo.map((r) => ({
      opType: 'MOVE',
      imageFileId: r.fileId,
      fromPath: join(r.rootPath, r.relPath),
      // 先登记步骤，执行时记录实际候选路径
      toPath: null,
      contentHash: r.contentHash
    }))
    const batchId = await db.transaction(async (tx) => {
      const id = await insertBatch(tx, `移动 ${todo.length} 张到「${basename(target.abs)}」`, ops)
      await updateBatchStatus(tx, id, 'APPLYING')
      return id
    })
    const planned = await opsOf(batchId)
    let done = 0
    let failed = 0
    let error: string | null = null
    for (const [i, op] of planned.entries()) {
      const movedImageId = todo[i]?.imageId
      let to: string
      try {
        to = await transferInto(op, target.abs)
      } catch (err) {
        failed += 1
        error ??= reason(err)
        log.warn(`移动失败：${op.fromPath}`, err)
        await updateOpStatus(db, op.id, 'FAILED', reason(err))
        continue
      }
      // 磁盘已经更改。索引写入失败时保留待恢复日志。
      await db.transaction(async (tx) => {
        await recordMovedFile(tx, op.imageFileId!, target.root, to)
        if (target.root?.kind === 'CATEGORY' && movedImageId) {
          await acceptPendingOrganizeDir(tx, [movedImageId])
        }
        await updateOpStatus(tx, op.id, 'DONE')
      })
      bumpLibraryVersion()
      done += 1
    }
    await finish(batchId, done, failed)
    // 记进事件流：哪些图被移动到了哪个目录（做梦时整理成“什么图常放哪里”）
    if (done > 0) {
      await recordEvents('file.move', ids.slice(0, 50), { to: basename(target.abs) })
    }
    return { batchId: done > 0 ? batchId : null, done, skipped, failed, error }
  })
}

// 复制到一个或多个目录：每张图挑一个位置复制过去（那个目录里已有这张图的跳过），重名自动加编号，记录挂在同一张图上
export async function copyImages(
  query: GalleryQueryDTO,
  rawIds: unknown,
  rawTargets: unknown,
  options?: CopyImagesOptionsDTO
): Promise<TransferResultVO> {
  return enqueue(() => copyImagesInQueue(query, rawIds, rawTargets, options))
}

// 调用方已占用文件操作队列，目录核验、复制和索引写入须在同一任务内完成。
export async function copyImagesInQueue(
  query: GalleryQueryDTO,
  rawIds: unknown,
  rawTargets: unknown,
  options?: CopyImagesOptionsDTO
): Promise<TransferResultVO> {
  const ids = checkIds(rawIds)
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    throw new BizError('BAD_REQUEST', '先选要复制到的目录')
  }
  if (rawTargets.length > MAX_TARGETS) {
    throw new BizError('BAD_REQUEST', `一次最多复制到 ${MAX_TARGETS} 个目录`)
  }
  const targets: Target[] = []
  for (const raw of rawTargets) {
    const t = await resolveTarget(raw, categoryHomeOverride)
    if (!targets.some((x) => x.abs.toLowerCase() === t.abs.toLowerCase())) {
      targets.push(t)
    }
  }
  const sources = pickSources(await filesForAction(query, ids))
  if (sources.length === 0) {
    throw new BizError('DEPENDENCY_FAILED', '原图暂时打不开，没法复制')
  }
  const { db } = getDatabase()
  const pairs: Array<{ row: (typeof sources)[number]; target: Target }> = []
  const archivedImageIds = new Set<number>()
  let skipped = 0
  for (const target of targets) {
    // 图库外的目录不知道里面有什么，或显式允许同目录生成副本时，跳过同目录去重检查
    const has =
      target.root && options?.allowDuplicateInDir !== true
        ? await findImagesInDir(
            db,
            sources.map((s) => s.imageId),
            target.root.id,
            target.relDir
          )
        : new Set<number>()
    for (const row of sources) {
      if (has.has(row.imageId)) {
        skipped += 1
        if (target.root?.kind === 'CATEGORY') {
          archivedImageIds.add(row.imageId)
        }
      } else {
        pairs.push({ row, target })
      }
    }
  }
  if (pairs.length === 0) {
    return withArchivedSourceCleanup({ batchId: null, done: 0, skipped, failed: 0, error: null }, archivedImageIds, options)
  }
  const batchId = await db.transaction(async (tx) => {
    const id = await insertBatch(
      tx,
      `复制 ${sources.length} 张到 ${targets.length} 个目录`,
      pairs.map(({ row }) => ({
        opType: 'COPY' as const,
        imageFileId: row.fileId,
        fromPath: join(row.rootPath, row.relPath),
        // 执行时在复制前记录实际候选路径
        toPath: null,
        contentHash: row.contentHash
      }))
    )
    await updateBatchStatus(tx, id, 'APPLYING')
    return id
  })
  const planned = await opsOf(batchId)
  let done = 0
  let failed = 0
  let error: string | null = null
  for (const [i, op] of planned.entries()) {
    const { row, target } = pairs[i]
    let to: string
    try {
      to = await transferInto(op, target.abs)
    } catch (err) {
      failed += 1
      error ??= reason(err)
      log.warn(`复制失败：${op.fromPath} → ${target.abs}`, err)
      await updateOpStatus(db, op.id, 'FAILED', reason(err))
      continue
    }
    const { mtime } = await stat(to)
    await db.transaction(async (tx) => {
      await recordCopiedFile(tx, row.imageId, target.root, to, mtime)
      if (target.root?.kind === 'CATEGORY') {
        await acceptPendingOrganizeDir(tx, [row.imageId])
      }
      await updateOpStatus(tx, op.id, 'DONE')
    })
    bumpLibraryVersion()
    if (target.root?.kind === 'CATEGORY') {
      archivedImageIds.add(row.imageId)
    }
    done += 1
  }
  await finish(batchId, done, failed)
  if (done > 0) {
    for (const t of targets) {
      await recordEvents('file.copy', ids.slice(0, 50), { to: basename(t.abs) })
    }
  }
  return withArchivedSourceCleanup({ batchId: done > 0 ? batchId : null, done, skipped, failed, error }, archivedImageIds, options)
}

// 批次里全部步骤（按顺序）
function opsOf(batchId: number): Promise<FileOpEntity[]> {
  return findPendingOps(batchId)
}

// 撤销移动或复制：移动的挪回原处（原处被占了就留在新位置），复制出来的放进回收站
export async function undoTransfer(rawId: unknown): Promise<TransferResultVO> {
  if (!Number.isInteger(rawId)) {
    throw new BizError('BAD_REQUEST', '操作 id 不对')
  }
  const batchId = rawId as number
  const deadline = undoable.get(batchId)
  if (!deadline || deadline < Date.now()) {
    throw new BizError('CONFLICT', '这一步已经不能撤销了')
  }
  return enqueue(async () => {
    const batch = await findBatch(batchId)
    if (!batch || batch.status !== 'APPLIED') {
      throw new BizError('CONFLICT', '这一步已经不能撤销了')
    }
    undoable.delete(batchId)
    const { db } = getDatabase()
    const roots = await findActiveRoots()
    const locate = (abs: string): { root: LibraryRootEntity; rel: string } | null => {
      const root = roots.filter((r) => isWithin(r.path, abs)).sort((a, b) => b.path.length - a.path.length)[0]
      return root ? { root, rel: relative(root.path, abs) } : null
    }
    let done = 0
    let failed = 0
    let error: string | null = null
    for (const op of await findDoneOps(batchId)) {
      try {
        if (!op.toPath) {
          continue
        }
        await verifyImageFile(op.toPath, op.contentHash)
        if (op.opType === 'MOVE') {
          const back = locate(op.fromPath)
          if (!back) {
            throw new Error('原来的目录已经不在图库里了')
          }
          await moveExclusive(op.toPath, op.fromPath)
          await db.transaction(async (tx) => {
            await recordMovedFile(tx, op.imageFileId!, back.root, op.fromPath)
            await updateOpStatus(tx, op.id, 'REVERTED')
          })
          bumpLibraryVersion()
        } else {
          const at = locate(op.toPath)
          await trashPath(op.toPath)
          await db.transaction(async (tx) => {
            if (at) {
              await retireRowsAt(tx, at.root.id, at.rel)
            }
            await updateOpStatus(tx, op.id, 'REVERTED')
          })
          bumpLibraryVersion()
        }
        done += 1
      } catch (err) {
        failed += 1
        error ??= (err as NodeJS.ErrnoException).code === 'EEXIST' ? '原来的位置已经有同名文件了' : reason(err)
        log.warn(`撤销失败：${op.fromPath}`, err)
      }
    }
    await updateBatchStatus(db, batchId, 'UNDONE')
    return { batchId, done, skipped: 0, failed, error }
  })
}
