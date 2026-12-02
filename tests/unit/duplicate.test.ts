import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EMBEDDING_CONFIG } from '../../src/main/config/cloudConfig'
import { closeDatabase, getDatabase, openDatabase } from '../../src/main/db/client'
import { saveEmbedding } from '../../src/main/repositories/aiSearchRepository'
import {
  UNIT_VECTOR_CACHE_MAX_ENTRIES,
  clearUnitVectorCache,
  clusterDuplicates,
  findDuplicates,
  getUnitVectorCacheStats,
  invalidateDuplicateCache,
  type DuplicateSourceRecord
} from '../../src/main/services/duplicateService'
import { configureFileOps, deleteImageFiles, flushPendingDeletes, undoDelete } from '../../src/main/services/fileOps/fileOpsService'
import { getImageDetail } from '../../src/main/services/galleryService'
import { hashBuffer } from '../../src/main/services/scan/imageProbe'

function unitVec(a: number, b: number, c = 0): number[] {
  const v = new Array<number>(1024).fill(0)
  v[0] = a
  v[1] = b
  v[2] = c
  return v
}

function makeRecord(over: Partial<DuplicateSourceRecord> & Pick<DuplicateSourceRecord, 'imageId' | 'fileId' | 'relPath'>): DuplicateSourceRecord {
  return {
    rootId: 1,
    rootKind: 'SOURCE',
    rootPath: 'D:\\pics',
    status: 'NORMAL',
    displayName: null,
    format: 'JPG',
    width: 1920,
    height: 1080,
    byteSize: 1000,
    contentHash: `hash-${over.imageId}`,
    thumbReady: 1,
    isR18: false,
    createTime: new Date('2026-11-01T00:00:00Z'),
    ...over
  }
}

describe('重复/近似图聚簇算法 clusterDuplicates', () => {
  it('exact 组：同哈希多源目录保留最早导入，排除 CATEGORY 类目录副本与非 NORMAL 记录', () => {
    const records: DuplicateSourceRecord[] = [
      makeRecord({ imageId: 10, fileId: 102, rootId: 2, rootPath: 'D:\\pics2', relPath: 'b.jpg', byteSize: 5000, createTime: new Date('2026-11-02T00:00:00Z') }),
      makeRecord({ imageId: 10, fileId: 101, rootId: 1, rootPath: 'D:\\pics1', relPath: 'a.jpg', byteSize: 5000, createTime: new Date('2026-11-01T00:00:00Z') }),
      makeRecord({ imageId: 10, fileId: 103, rootId: 3, rootKind: 'CATEGORY', rootPath: 'D:\\library', relPath: '猫猫\\a.jpg', byteSize: 5000, createTime: new Date('2026-10-01T00:00:00Z') }),
      makeRecord({ imageId: 11, fileId: 104, rootId: 1, relPath: 'single.jpg', byteSize: 4000 }),
      makeRecord({ imageId: 11, fileId: 105, rootId: 3, rootKind: 'CATEGORY', rootPath: 'D:\\library', relPath: '猫猫\\single.jpg', byteSize: 4000 }),
      makeRecord({ imageId: 12, fileId: 106, rootId: 1, relPath: 'miss1.jpg', status: 'NORMAL', byteSize: 3000 }),
      makeRecord({ imageId: 12, fileId: 107, rootId: 2, relPath: 'miss2.jpg', status: 'MISSING', byteSize: 3000 })
    ]

    const res = clusterDuplicates(records, new Map())
    expect(res.groups).toHaveLength(1)
    expect(res.groups[0]).toMatchObject({ id: 'exact-10', kind: 'exact' })
    expect(res.groups[0].items.map((i) => ({ fileId: i.fileId, recommended: i.recommended }))).toEqual([
      { fileId: 101, recommended: true },
      { fileId: 102, recommended: false }
    ])
    expect(res.reclaimableBytes).toBe(5000)
  })

  it('similar 组：按像素总量 > 无损格式 > 文件大小 > imageId 最小推荐保留，并排除 R-18、宽高比差异过大与同目录同名 RAW+JPG', () => {
    const records: DuplicateSourceRecord[] = [
      // 组 1：1(JPG 1920x1080 5MB) vs 2(PNG 1920x1080 2MB) vs 3(JPG 3840x2160 1MB) -> 3 像素最高获胜
      makeRecord({ imageId: 1, fileId: 1, relPath: 'a1.jpg', format: 'JPG', width: 1920, height: 1080, byteSize: 5_000_000 }),
      makeRecord({ imageId: 2, fileId: 2, relPath: 'a2.png', format: 'PNG', width: 1920, height: 1080, byteSize: 2_000_000 }),
      makeRecord({ imageId: 3, fileId: 3, relPath: 'a3.jpg', format: 'JPG', width: 3840, height: 2160, byteSize: 1_000_000 }),
      // 组 2：同像素时无损格式胜出（5 PNG vs 4 JPG）
      makeRecord({ imageId: 4, fileId: 4, relPath: 'b1.jpg', format: 'JPG', width: 1000, height: 1000, byteSize: 9_000_000 }),
      makeRecord({ imageId: 5, fileId: 5, relPath: 'b2.png', format: 'PNG', width: 1000, height: 1000, byteSize: 2_000_000 }),
      // 排除项：6 为 R-18（与组 1 同向量不应聚入）
      makeRecord({ imageId: 6, fileId: 6, relPath: 'r18.jpg', format: 'JPG', width: 1920, height: 1080, byteSize: 9_000_000, isR18: true }),
      // 排除项：7 宽高比差异过大（与组 1 同向量不应聚入）
      makeRecord({ imageId: 7, fileId: 7, relPath: 'tall.jpg', format: 'JPG', width: 1080, height: 1920, byteSize: 9_000_000 }),
      // 排除项：8 & 9 为同目录同名 RAW + JPG，即使向量极相似也不应聚簇
      makeRecord({ imageId: 8, fileId: 8, rootPath: 'D:\\pics', relPath: 'trip\\DSC001.ARW', format: 'RAW', width: 4000, height: 3000, byteSize: 20_000_000 }),
      makeRecord({ imageId: 9, fileId: 9, rootPath: 'D:\\pics', relPath: 'trip\\DSC001.JPG', format: 'JPG', width: 4000, height: 3000, byteSize: 4_000_000 })
    ]

    const embeddings = new Map<number, number[]>([
      [1, unitVec(1, 0, 0)],
      [2, unitVec(0.98, 0.19, 0)], // cos ≈ 0.981
      [3, unitVec(0.96, 0.28, 0)], // cos ≈ 0.960
      [4, unitVec(0, 1, 0)],
      [5, unitVec(0.1, 0.995, 0)], // cos ≈ 0.995
      [6, unitVec(1, 0, 0)],
      [7, unitVec(1, 0, 0)],
      [8, unitVec(0, 0, 1)],
      [9, unitVec(0.05, 0, 0.998)]
    ])

    const res = clusterDuplicates(records, embeddings)
    expect(res.groups).toHaveLength(2)

    const g1 = res.groups.find((g) => g.id === 'similar-1')!
    expect(g1).toBeDefined()
    expect(g1.items.map((i) => ({ imageId: i.imageId, recommended: i.recommended }))).toEqual([
      { imageId: 3, recommended: true },
      { imageId: 2, recommended: false },
      { imageId: 1, recommended: false }
    ])
    expect(g1.items.filter((i) => i.recommended)).toHaveLength(1)

    const g2 = res.groups.find((g) => g.id === 'similar-4')!
    expect(g2).toBeDefined()
    expect(g2.items.map((i) => ({ imageId: i.imageId, recommended: i.recommended }))).toEqual([
      { imageId: 5, recommended: true },
      { imageId: 4, recommended: false }
    ])

    expect(res.reclaimableBytes).toBe(2_000_000 + 5_000_000 + 9_000_000)
  })

  it('按宽高比升序剪枝与 Float32Array 归一化等价处理乱序宽高比候选集', () => {
    const records: DuplicateSourceRecord[] = [
      // 竖屏 1000x2000 (aspect 0.5) 与 1050x2000 (aspect 0.525, 相对差 ~4.8% <= 0.15)
      makeRecord({ imageId: 20, fileId: 20, relPath: 'v1.jpg', width: 1000, height: 2000, byteSize: 3000 }),
      // 横屏 2000x1000 (aspect 2.0) 与 2100x1000 (aspect 2.1, 相对差 ~4.8% <= 0.15)
      makeRecord({ imageId: 21, fileId: 21, relPath: 'h1.jpg', width: 2000, height: 1000, byteSize: 4000 }),
      // 孤立方图 1000x1000 (aspect 1.0，与上下都差 > 0.15，即使向量相同也不聚簇)
      makeRecord({ imageId: 22, fileId: 22, relPath: 'sq.jpg', width: 1000, height: 1000, byteSize: 5000 }),
      makeRecord({ imageId: 23, fileId: 23, relPath: 'h2.jpg', width: 2100, height: 1000, byteSize: 2000 }),
      makeRecord({ imageId: 24, fileId: 24, relPath: 'v2.jpg', width: 1050, height: 2000, byteSize: 1000 })
    ]
    const shared = unitVec(1, 0, 0)
    const embeddings = new Map<number, number[]>([
      [20, shared],
      [21, shared],
      [22, shared],
      [23, shared],
      [24, shared]
    ])

    const res = clusterDuplicates(records, embeddings)
    expect(res.groups.map((g) => ({ id: g.id, ids: g.items.map((i) => i.imageId) }))).toEqual([
      { id: 'similar-20', ids: [24, 20] },
      { id: 'similar-21', ids: [23, 21] }
    ])
  })
})

describe('findDuplicates 与 deleteImageFiles 精确副本清理', () => {
  let dir: string
  let sourceA: string
  let sourceB: string
  let categoryRoot: string
  let bin: string

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ltm-dup-'))
    sourceA = join(dir, 'sourceA')
    sourceB = join(dir, 'sourceB')
    categoryRoot = join(dir, 'library')
    bin = join(dir, 'bin')
    mkdirSync(sourceA, { recursive: true })
    mkdirSync(sourceB, { recursive: true })
    mkdirSync(join(categoryRoot, '精选'), { recursive: true })
    mkdirSync(bin, { recursive: true })

    writeFileSync(join(sourceA, 'dup.jpg'), 'exact-bytes')
    writeFileSync(join(sourceB, 'dup-copy.jpg'), 'exact-bytes')
    writeFileSync(join(categoryRoot, '精选', 'dup-cat.jpg'), 'exact-bytes')
    writeFileSync(join(sourceA, 'sim-hi.png'), 'sim-hi')
    writeFileSync(join(sourceB, 'sim-lo.jpg'), 'sim-lo')

    await openDatabase(join(dir, 'pgdata'), resolve('drizzle'))
    const { pg } = getDatabase()
    await pg.query(
      `INSERT INTO library_root (kind, name, path) VALUES ('SOURCE', 'sourceA', $1), ('SOURCE', 'sourceB', $2), ('CATEGORY', '类目录', $3)`,
      [sourceA, sourceB, categoryRoot]
    )
    await pg.query(
      `INSERT INTO image (content_hash, format, width, height, byte_size, thumb_ready) VALUES
        ($1, 'JPG', 1600, 1200, $2, 1),
        ($3, 'PNG', 2000, 1500, $4, 1),
        ($5, 'JPG', 1000, 750, $6, 1)`,
      [
        hashBuffer(Buffer.from('exact-bytes')),
        'exact-bytes'.length,
        hashBuffer(Buffer.from('sim-hi')),
        'sim-hi'.length,
        hashBuffer(Buffer.from('sim-lo')),
        'sim-lo'.length
      ]
    )
    await pg.exec(`
      INSERT INTO image_file (image_id, root_id, rel_path, mtime, create_time) VALUES
        (1, 1, 'dup.jpg', now(), '2026-11-01T00:00:00Z'),
        (1, 2, 'dup-copy.jpg', now(), '2026-11-02T00:00:00Z'),
        (1, 3, '精选\\dup-cat.jpg', now(), '2026-10-01T00:00:00Z'),
        (2, 1, 'sim-hi.png', now(), '2026-11-01T00:00:00Z'),
        (3, 2, 'sim-lo.jpg', now(), '2026-11-01T00:00:00Z');
    `)
    await saveEmbedding(2, EMBEDDING_CONFIG.model, unitVec(1, 0))
    await saveEmbedding(3, EMBEDDING_CONFIG.model, unitVec(0.98, 0.15))

    configureFileOps({
      trash: async (path: string) => {
        renameSync(path, join(bin, `${Date.now()}-${Math.random()}`))
      },
      onDone: () => undefined
    })
  })

  afterAll(async () => {
    await closeDatabase()
    rmSync(dir, { recursive: true, force: true })
  })

  it('findDuplicates 扫描库内重复/近似组，deleteImageFiles 只删指定 fileId 并支持 undoDelete', async () => {
    const scan = await findDuplicates()
    expect(scan.groups.map((g) => g.id)).toEqual(['exact-1', 'similar-2'])
    const exact = scan.groups.find((g) => g.id === 'exact-1')!
    expect(exact.items.map((i) => i.fileId)).toEqual([1, 2])
    expect(exact.items[0].recommended).toBe(true)
    expect(exact.items[1].recommended).toBe(false)

    // 先删除多余副本 fileId=2，然后立即撤销
    const undoable = await deleteImageFiles([2])
    expect(undoable.images).toBe(1)
    expect(existsSync(join(sourceB, 'dup-copy.jpg'))).toBe(true)
    expect((await getImageDetail(1)).locations.map((l) => l.fileId)).toEqual([1, 3])
    await undoDelete(undoable.batchId)
    expect((await getImageDetail(1)).locations.map((l) => l.fileId)).toEqual([1, 2, 3])

    // 真正清理 fileId=2 后，同 imageId=1 的 fileId=1 与类目录 fileId=3 必须完整保留
    await deleteImageFiles([2])
    await flushPendingDeletes()
    expect(existsSync(join(sourceB, 'dup-copy.jpg'))).toBe(false)
    expect(existsSync(join(sourceA, 'dup.jpg'))).toBe(true)
    expect(existsSync(join(categoryRoot, '精选', 'dup-cat.jpg'))).toBe(true)
    expect((await getImageDetail(1)).locations.map((l) => l.fileId)).toEqual([1, 3])
  })

  it('findDuplicates 按 (dbDir, model) 作用域缓存归一化向量，invalidateDuplicateCache 后仍复用', async () => {
    expect(UNIT_VECTOR_CACHE_MAX_ENTRIES).toBe(25_000)
    clearUnitVectorCache()
    expect(getUnitVectorCacheStats().size).toBe(0)

    const first = await findDuplicates()
    expect(first.groups.map((g) => g.id)).toEqual(['similar-2'])
    expect(getUnitVectorCacheStats()).toMatchObject({
      model: EMBEDDING_CONFIG.model,
      size: 2
    })

    invalidateDuplicateCache()
    const second = await findDuplicates({ force: true })
    expect(second.groups.map((g) => g.id)).toEqual(['similar-2'])
    expect(getUnitVectorCacheStats().size).toBe(2)

    clearUnitVectorCache()
    expect(getUnitVectorCacheStats()).toEqual({ dbDir: null, model: null, size: 0 })
  })
})
