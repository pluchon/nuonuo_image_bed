import { join } from 'node:path'
import type {
  ArchivedCleanupResultVO,
  ArchivedCleanupScopeDTO,
  ArchivedSourceSummaryVO
} from '@shared/api'
import { BizError } from '../../common/bizError'
import { getLogger } from '../../common/logger'
import { normalizeRelDir } from '../../common/pathUtil'
import {
  findArchivedSourceCandidates,
  type ArchivedSourceCandidate
} from '../../repositories/sourceCleanupRepository'
import { offlineRoots } from '../rootHealthCache'
import { getScanState } from '../scan/scanService'
import { verifyImageFile } from './fileOpRecovery'
import { enqueue, scheduleDeleteFileRows } from './fileOpsService'

const log = getLogger('sourceCleanup')

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function parsePositiveIdList(raw: unknown, label: string): number[] {
  if (!Array.isArray(raw) || raw.some((v) => !isPositiveInt(v))) {
    throw new BizError('BAD_REQUEST', `${label}参数不对`)
  }
  return [...new Set(raw)]
}

/** 校验并规范化已归档源图清理范围。 */
export function validateScope(raw: unknown): ArchivedCleanupScopeDTO {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new BizError('BAD_REQUEST', '清理范围参数不对')
  }
  const obj = raw as Record<string, unknown>
  if (obj.kind === 'all') {
    return { kind: 'all' }
  }
  if (obj.kind === 'source') {
    if (!isPositiveInt(obj.rootId)) {
      throw new BizError('BAD_REQUEST', '源目录 id 不对')
    }
    if (obj.sub !== undefined) {
      if (typeof obj.sub !== 'string') {
        throw new BizError('BAD_REQUEST', '子文件夹路径不对')
      }
      const sub = normalizeRelDir(obj.sub)
      if (sub === null) {
        throw new BizError('BAD_REQUEST', '子文件夹路径不对')
      }
      return sub ? { kind: 'source', rootId: obj.rootId, sub } : { kind: 'source', rootId: obj.rootId }
    }
    return { kind: 'source', rootId: obj.rootId }
  }
  if (obj.kind === 'images') {
    return { kind: 'images', imageIds: parsePositiveIdList(obj.imageIds, '图片 id ') }
  }
  if (obj.kind === 'files') {
    return { kind: 'files', fileIds: parsePositiveIdList(obj.fileIds, '文件 id ') }
  }
  throw new BizError('BAD_REQUEST', '清理范围参数不对')
}

async function collectOfflineRootIds(candidates: readonly ArchivedSourceCandidate[]): Promise<Set<number>> {
  const roots: Array<{ rootId: number; rootPath: string }> = []
  for (const c of candidates) {
    roots.push({ rootId: c.rootId, rootPath: c.rootPath })
    for (const cat of c.categoryCopies) {
      roots.push({ rootId: cat.rootId, rootPath: cat.rootPath })
    }
  }
  return roots.length === 0 ? new Set() : offlineRoots(roots, { fresh: true })
}

async function verifyAnyCategoryCopy(
  candidate: ArchivedSourceCandidate,
  offline: Set<number>,
  cache: Map<number, boolean>
): Promise<boolean> {
  const cached = cache.get(candidate.imageId)
  if (cached !== undefined) {
    return cached
  }
  const onlineCopies = candidate.categoryCopies.filter((cat) => !offline.has(cat.rootId))
  let lastError: unknown = null
  for (const cat of onlineCopies) {
    const catPath = join(cat.rootPath, cat.relPath)
    try {
      await verifyImageFile(catPath, candidate.contentHash)
      cache.set(candidate.imageId, true)
      return true
    } catch (err) {
      lastError = err
    }
  }
  log.warn(`类目录副本未通过磁盘校验，已保留源图：${join(candidate.rootPath, candidate.relPath)}`, lastError)
  cache.set(candidate.imageId, false)
  return false
}

/** 汇总指定范围内可清理的已归档源图数量与可释放空间。 */
export async function summarizeArchivedSources(rawScope: unknown): Promise<ArchivedSourceSummaryVO> {
  const scope = validateScope(rawScope)
  const candidates = await findArchivedSourceCandidates(scope)
  if (candidates.length === 0) {
    return { files: 0, images: 0, reclaimableBytes: 0, skippedOffline: 0 }
  }
  const offline = await collectOfflineRootIds(candidates)
  const imageIds = new Set<number>()
  let files = 0
  let reclaimableBytes = 0
  let skippedOffline = 0
  for (const c of candidates) {
    const sourceOnline = !offline.has(c.rootId)
    const hasOnlineCategory = c.categoryCopies.some((cat) => !offline.has(cat.rootId))
    if (sourceOnline && hasOnlineCategory) {
      files += 1
      imageIds.add(c.imageId)
      reclaimableBytes += c.byteSize
    } else {
      skippedOffline += 1
    }
  }
  return { files, images: imageIds.size, reclaimableBytes, skippedOffline }
}

/** 在已持有文件操作队列锁的上下文内清理已归档源图（先逐图做类目录磁盘哈希校验，再走延迟回收站删除）。 */
export async function cleanupArchivedSourcesInQueue(rawScope: unknown): Promise<ArchivedCleanupResultVO> {
  const scope = validateScope(rawScope)
  if (getScanState().progress) {
    throw new BizError('CONFLICT', '正在扫描，等扫完再清理源图')
  }
  const candidates = await findArchivedSourceCandidates(scope)
  if (candidates.length === 0) {
    return { batchId: null, files: 0, images: 0, skipped: 0, protectedUnverified: 0 }
  }
  const offline = await collectOfflineRootIds(candidates)
  const verifiedCache = new Map<number, boolean>()
  const verifiedRows: ArchivedSourceCandidate[] = []
  let skipped = 0
  let protectedUnverified = 0

  for (const c of candidates) {
    if (offline.has(c.rootId) || !c.categoryCopies.some((cat) => !offline.has(cat.rootId))) {
      skipped += 1
      continue
    }
    const ok = await verifyAnyCategoryCopy(c, offline, verifiedCache)
    if (!ok) {
      protectedUnverified += 1
      continue
    }
    verifiedRows.push(c)
  }

  if (verifiedRows.length === 0) {
    return { batchId: null, files: 0, images: 0, skipped, protectedUnverified }
  }
  const deleted = await scheduleDeleteFileRows(
    verifiedRows,
    `清理 ${verifiedRows.length} 份已归档源图`,
    skipped
  )
  return {
    batchId: deleted.batchId,
    files: verifiedRows.length,
    images: deleted.images,
    skipped: deleted.skipped,
    protectedUnverified
  }
}

/** 清理指定范围内已归档的源图文件（走文件操作串行队列）。 */
export async function cleanupArchivedSources(rawScope: unknown): Promise<ArchivedCleanupResultVO> {
  return enqueue(() => cleanupArchivedSourcesInQueue(rawScope))
}
