import { basename, dirname, extname, join } from 'node:path'
import { and, asc, eq } from 'drizzle-orm'
import type { DuplicateFindOptionsDTO, DuplicateGroupVO, DuplicateItemVO, DuplicateScanVO, LocationRootKind, ThumbState } from '@shared/api'
import { pathKey } from '../common/pathUtil'
import { getLibraryVersion } from '../common/readCache'
import { EMBEDDING_CONFIG } from '../config/cloudConfig'
import { getDatabase } from '../db/client'
import { image, imageEmbedding, imageFile, libraryRoot } from '../db/schema'
import { THUMB_FAILED, THUMB_READY } from '../repositories/imageRepository'

const SIMILAR_COSINE_THRESHOLD = 0.94
const ASPECT_DIFF_MAX = 0.15
const LOSSLESS_FORMATS = new Set(['PNG', 'BMP', 'RAW', 'TIFF'])
export const UNIT_VECTOR_CACHE_MAX_ENTRIES = 25_000

export interface DuplicateSourceRecord {
  imageId: number
  fileId: number
  rootId: number
  rootKind: LocationRootKind
  rootPath: string
  relPath: string
  status: 'NORMAL' | 'MISSING' | 'DELETED'
  displayName: string | null
  format: string
  width: number | null
  height: number | null
  byteSize: number
  contentHash: string
  thumbReady: number
  isR18: boolean
  createTime: Date
}

interface NormalizedCandidate {
  rep: DuplicateSourceRecord
  unitVector: Float32Array
  aspect: number
  locations: Array<{ dirKey: string; stemKey: string; format: string }>
}

function thumbOf(ready: number): ThumbState {
  return ready === THUMB_READY ? 'READY' : ready === THUMB_FAILED ? 'FAILED' : 'PENDING'
}

function toDuplicateItem(record: DuplicateSourceRecord, recommended: boolean): DuplicateItemVO {
  return {
    imageId: record.imageId,
    fileId: record.fileId,
    name: record.displayName ?? basename(record.relPath),
    path: join(record.rootPath, record.relPath),
    format: record.format,
    width: record.width,
    height: record.height,
    byteSize: record.byteSize,
    hash: record.contentHash,
    thumb: thumbOf(record.thumbReady),
    recommended
  }
}

function toUnitVector(values: readonly number[]): Float32Array | null {
  if (values.length === 0) return null
  let normSq = 0
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (!Number.isFinite(v)) return null
    normSq += v * v
  }
  if (normSq <= 0) return null
  const invNorm = 1 / Math.sqrt(normSq)
  const out = new Float32Array(values.length)
  for (let i = 0; i < values.length; i++) {
    out[i] = values[i] * invNorm
  }
  return out
}

function dotProduct(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0
  let sum = 0
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i]
  }
  return sum
}

function isRawJpgPair(a: NormalizedCandidate, b: NormalizedCandidate): boolean {
  for (const fa of a.locations) {
    for (const fb of b.locations) {
      if (fa.dirKey !== fb.dirKey || fa.stemKey !== fb.stemKey) continue
      if ((fa.format === 'RAW' && fb.format === 'JPG') || (fa.format === 'JPG' && fb.format === 'RAW')) {
        return true
      }
    }
  }
  return false
}

function compareExactKeep(a: DuplicateSourceRecord, b: DuplicateSourceRecord): number {
  return a.createTime.getTime() - b.createTime.getTime() || a.fileId - b.fileId
}

function compareSimilarKeep(a: DuplicateSourceRecord, b: DuplicateSourceRecord): number {
  const pixelsA = (a.width ?? 0) * (a.height ?? 0)
  const pixelsB = (b.width ?? 0) * (b.height ?? 0)
  if (pixelsB !== pixelsA) return pixelsB - pixelsA

  const losslessA = LOSSLESS_FORMATS.has(a.format.toUpperCase()) ? 1 : 0
  const losslessB = LOSSLESS_FORMATS.has(b.format.toUpperCase()) ? 1 : 0
  if (losslessB !== losslessA) return losslessB - losslessA

  if (b.byteSize !== a.byteSize) return b.byteSize - a.byteSize
  return a.imageId - b.imageId
}

function rootKindRank(kind: LocationRootKind): number {
  switch (kind) {
    case 'SOURCE':
      return 0
    case 'INBOX':
      return 1
    case 'CATEGORY':
      return 2
  }
}

function pickRepresentative(records: DuplicateSourceRecord[]): DuplicateSourceRecord {
  return [...records].sort((a, b) => {
    const kindDiff = rootKindRank(a.rootKind) - rootKindRank(b.rootKind)
    return kindDiff || compareExactKeep(a, b)
  })[0]
}

function computeReclaimableBytes(groups: readonly DuplicateGroupVO[]): number {
  const seenCandidateFileIds = new Set<number>()
  let reclaimableBytes = 0
  for (const group of groups) {
    for (const item of group.items) {
      if (!item.recommended && !seenCandidateFileIds.has(item.fileId)) {
        seenCandidateFileIds.add(item.fileId)
        reclaimableBytes += item.byteSize
      }
    }
  }
  return reclaimableBytes
}

interface DuplicateCacheSignature {
  dbDir: string
  libVer: number
  embCount: number
  embMaxId: string
  model: string
}

let duplicateCache: { sig: DuplicateCacheSignature; result: DuplicateScanVO } | null = null
let unitVectorScope: { dbDir: string; model: string } | null = null
const unitVectorCache = new Map<number, { updatedAt: number; vec: Float32Array }>()

function syncUnitVectorScope(dbDir: string, model: string): void {
  if (!unitVectorScope || unitVectorScope.dbDir !== dbDir || unitVectorScope.model !== model) {
    unitVectorCache.clear()
    unitVectorScope = { dbDir, model }
  }
}

function getOrNormalizeUnitVector(imageId: number, updatedAt: number, raw: readonly number[]): Float32Array | null {
  const hit = unitVectorCache.get(imageId)
  if (hit && hit.updatedAt === updatedAt) {
    unitVectorCache.delete(imageId)
    unitVectorCache.set(imageId, hit)
    return hit.vec
  }
  const vec = toUnitVector(raw)
  if (!vec) return null
  if (hit) {
    unitVectorCache.delete(imageId)
  } else if (unitVectorCache.size >= UNIT_VECTOR_CACHE_MAX_ENTRIES) {
    const oldest = unitVectorCache.keys().next().value
    if (oldest !== undefined) {
      unitVectorCache.delete(oldest)
    }
  }
  unitVectorCache.set(imageId, { updatedAt, vec })
  return vec
}

/** 清空按 (dbDir, model) 作用域缓存的归一化向量。 */
export function clearUnitVectorCache(): void {
  unitVectorCache.clear()
  unitVectorScope = null
}

/** 读取归一化向量缓存当前作用域与条目数（供测试观测）。 */
export function getUnitVectorCacheStats(): { dbDir: string | null; model: string | null; size: number } {
  return {
    dbDir: unitVectorScope?.dbDir ?? null,
    model: unitVectorScope?.model ?? null,
    size: unitVectorCache.size
  }
}

function sameSignature(a: DuplicateCacheSignature, b: DuplicateCacheSignature): boolean {
  return (
    a.dbDir === b.dbDir &&
    a.libVer === b.libVer &&
    a.embCount === b.embCount &&
    a.embMaxId === b.embMaxId &&
    a.model === b.model
  )
}

function cloneDuplicateScan(vo: DuplicateScanVO): DuplicateScanVO {
  return {
    reclaimableBytes: vo.reclaimableBytes,
    groups: vo.groups.map((group) => ({
      id: group.id,
      kind: group.kind,
      items: group.items.map((item) => ({ ...item }))
    }))
  }
}

async function readDuplicateSignature(): Promise<DuplicateCacheSignature> {
  const { pg, directory } = getDatabase()
  const res = await pg.query<{ cnt: number; max_id: string | number }>(
    'SELECT count(*)::int AS cnt, coalesce(max(id), 0)::bigint AS max_id FROM image_embedding WHERE delete_state = 0 AND model = $1',
    [EMBEDDING_CONFIG.model]
  )
  const row = res.rows[0]
  return {
    dbDir: directory,
    libVer: getLibraryVersion(),
    embCount: Number(row?.cnt ?? 0),
    embMaxId: String(row?.max_id ?? '0'),
    model: EMBEDDING_CONFIG.model
  }
}

/** 清空重复图扫描缓存。 */
export function invalidateDuplicateCache(): void {
  duplicateCache = null
}

/** 增量从已缓存的重复图组中剔除已删除 fileId，重算推荐项与可释放空间并同步图库版本。 */
export function pruneDuplicateCache(deletedFileIds: readonly number[]): void {
  if (!duplicateCache || deletedFileIds.length === 0) return
  const deletedSet = new Set(deletedFileIds)
  const nextGroups: DuplicateGroupVO[] = []
  for (const group of duplicateCache.result.groups) {
    const remaining = group.items.filter((item) => !deletedSet.has(item.fileId)).map((item) => ({ ...item }))
    if (remaining.length < 2) continue
    if (!remaining.some((item) => item.recommended)) {
      remaining[0].recommended = true
    }
    nextGroups.push({
      id: group.id,
      kind: group.kind,
      items: remaining
    })
  }
  duplicateCache = {
    sig: {
      ...duplicateCache.sig,
      libVer: getLibraryVersion()
    },
    result: {
      groups: nextGroups,
      reclaimableBytes: computeReclaimableBytes(nextGroups)
    }
  }
}

/**
 * 纯函数聚簇重复与近似图：
 * - exact：同一 imageId 在 SOURCE 源目录下存在 ≥2 条 NORMAL 记录（排除 CATEGORY 类目录副本），保留最早导入/最小 fileId；
 * - similar：非 R-18 且有向量的图片，余弦相似度 ≥0.94 且宽高比相对差 ≤0.15（排除同目录同名 RAW+JPG），并查集聚簇后按像素总量 > 无损格式 > 体积 > imageId 最小推荐保留。
 */
export function clusterDuplicates(
  records: DuplicateSourceRecord[],
  embeddings: ReadonlyMap<number, readonly number[]>,
  preNormalized?: ReadonlyMap<number, Float32Array>
): DuplicateScanVO {
  const normalRecords = records.filter((r) => r.status === 'NORMAL')
  const groups: DuplicateGroupVO[] = []

  // 1. exact：同一 imageId 的多份 SOURCE 源目录记录
  const sourceByImage = new Map<number, DuplicateSourceRecord[]>()
  for (const r of normalRecords) {
    if (r.rootKind !== 'SOURCE') continue
    const list = sourceByImage.get(r.imageId)
    if (list) list.push(r)
    else sourceByImage.set(r.imageId, [r])
  }
  for (const [imageId, list] of [...sourceByImage.entries()].sort((a, b) => a[0] - b[0])) {
    if (list.length < 2) continue
    const sorted = [...list].sort(compareExactKeep)
    groups.push({
      id: `exact-${imageId}`,
      kind: 'exact',
      items: sorted.map((r, idx) => toDuplicateItem(r, idx === 0))
    })
  }

  // 2. similar：按 imageId 去重后的非 R-18 视觉近似聚类
  const allByImage = new Map<number, DuplicateSourceRecord[]>()
  for (const r of normalRecords) {
    const list = allByImage.get(r.imageId)
    if (list) list.push(r)
    else allByImage.set(r.imageId, [r])
  }

  const candidates: NormalizedCandidate[] = []
  for (const [imageId, list] of [...allByImage.entries()].sort((a, b) => a[0] - b[0])) {
    const rep = pickRepresentative(list)
    if (rep.isR18 || rep.width === null || rep.height === null || rep.width <= 0 || rep.height <= 0) {
      continue
    }
    const cachedUnit = preNormalized?.get(imageId)
    const rawVec = cachedUnit ? undefined : embeddings.get(imageId)
    const unitVector = cachedUnit ?? (rawVec ? toUnitVector(rawVec) : null)
    if (!unitVector) continue
    candidates.push({
      rep,
      unitVector,
      aspect: rep.width / rep.height,
      locations: list.map((item) => ({
        dirKey: pathKey(dirname(join(item.rootPath, item.relPath))),
        stemKey: basename(item.relPath, extname(item.relPath)).toLowerCase(),
        format: item.format.toUpperCase()
      }))
    })
  }

  // 按宽高比升序排列：内层 (cj.aspect - ci.aspect) / cj.aspect > ASPECT_DIFF_MAX 后可立即 break 剪枝
  candidates.sort((a, b) => a.aspect - b.aspect || a.rep.imageId - b.rep.imageId)

  const n = candidates.length
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]]
      x = parent[x]
    }
    return x
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }

  for (let i = 0; i < n; i++) {
    const ci = candidates[i]
    for (let j = i + 1; j < n; j++) {
      const cj = candidates[j]
      if ((cj.aspect - ci.aspect) / cj.aspect > ASPECT_DIFF_MAX) {
        break
      }
      if (find(i) === find(j)) continue
      if (isRawJpgPair(ci, cj)) continue
      if (dotProduct(ci.unitVector, cj.unitVector) >= SIMILAR_COSINE_THRESHOLD) {
        union(i, j)
      }
    }
  }

  const components = new Map<number, DuplicateSourceRecord[]>()
  for (let i = 0; i < n; i++) {
    const root = find(i)
    const list = components.get(root)
    if (list) list.push(candidates[i].rep)
    else components.set(root, [candidates[i].rep])
  }

  const similarGroups: DuplicateGroupVO[] = []
  for (const members of components.values()) {
    if (members.length < 2) continue
    const sorted = [...members].sort(compareSimilarKeep)
    const minImageId = Math.min(...sorted.map((m) => m.imageId))
    similarGroups.push({
      id: `similar-${minImageId}`,
      kind: 'similar',
      items: sorted.map((r, idx) => toDuplicateItem(r, idx === 0))
    })
  }
  similarGroups.sort((a, b) => a.id.localeCompare(b.id))
  groups.push(...similarGroups)

  return { groups, reclaimableBytes: computeReclaimableBytes(groups) }
}

/**
 * 扫描图库中的完全重复副本与高相似图组（支持按图库版本、embedding 版本与归一化向量缓存复用）。
 */
export async function findDuplicates(options?: DuplicateFindOptionsDTO): Promise<DuplicateScanVO> {
  const sig = await readDuplicateSignature()
  if (!options?.force && duplicateCache && sameSignature(duplicateCache.sig, sig)) {
    return cloneDuplicateScan(duplicateCache.result)
  }

  const { db } = getDatabase()
  const [records, embRows] = await Promise.all([
    db
      .select({
        imageId: image.id,
        fileId: imageFile.id,
        rootId: imageFile.rootId,
        rootKind: libraryRoot.kind,
        rootPath: libraryRoot.path,
        relPath: imageFile.relPath,
        status: imageFile.status,
        displayName: image.displayName,
        format: image.format,
        width: image.width,
        height: image.height,
        byteSize: image.byteSize,
        contentHash: image.contentHash,
        thumbReady: image.thumbReady,
        isR18: image.isR18,
        createTime: imageFile.createTime
      })
      .from(imageFile)
      .innerJoin(image, eq(image.id, imageFile.imageId))
      .innerJoin(libraryRoot, eq(libraryRoot.id, imageFile.rootId))
      .where(and(eq(imageFile.deleteState, 0), eq(imageFile.status, 'NORMAL'), eq(image.deleteState, 0), eq(libraryRoot.deleteState, 0)))
      .orderBy(asc(imageFile.id)),
    db
      .select({ imageId: imageEmbedding.imageId, embedding: imageEmbedding.embedding, updateTime: imageEmbedding.updateTime })
      .from(imageEmbedding)
      .where(and(eq(imageEmbedding.deleteState, 0), eq(imageEmbedding.model, EMBEDDING_CONFIG.model)))
  ])

  syncUnitVectorScope(sig.dbDir, sig.model)
  const unitVectors = new Map<number, Float32Array>()
  for (const row of embRows) {
    if (!Array.isArray(row.embedding)) continue
    const updatedAt = row.updateTime instanceof Date ? row.updateTime.getTime() : new Date(row.updateTime).getTime()
    const vec = getOrNormalizeUnitVector(row.imageId, updatedAt, row.embedding)
    if (vec) {
      unitVectors.set(row.imageId, vec)
    }
  }

  const result = clusterDuplicates(records, new Map(), unitVectors)
  duplicateCache = { sig, result: cloneDuplicateScan(result) }
  return result
}
