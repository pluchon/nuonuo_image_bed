import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileOpDoneVO } from '../../src/shared/api'
import { bumpLibraryVersion } from '../../src/main/common/readCache'
import { closeDatabase, getDatabase, openDatabase } from '../../src/main/db/client'
import { hideImageFiles, insertBatch, restoreImageFiles } from '../../src/main/repositories/fileOpRepository'
import { configureFileOps, flushPendingDeletes, undoDelete } from '../../src/main/services/fileOps/fileOpsService'
import {
  cleanupArchivedSources,
  summarizeArchivedSources,
  validateScope
} from '../../src/main/services/fileOps/sourceCleanupService'
import { configureTransfer, copyImages, undoTransfer } from '../../src/main/services/fileOps/transferService'
import { getImageDetail, listGallery } from '../../src/main/services/galleryService'
import { hashBuffer } from '../../src/main/services/scan/imageProbe'
import * as scanService from '../../src/main/services/scan/scanService'

const ALL_VIEW = { view: 'all', sort: 'new' } as const

let dir: string
let source1: string
let source2: string
let library: string
let outside: string
let bin: string
let root1Id: number
let root2Id: number
let catRootId: number
const doneEvents: FileOpDoneVO[] = []

async function fakeTrash(path: string): Promise<void> {
  if (path.includes('locked')) {
    throw new Error('文件被占用')
  }
  renameSync(path, join(bin, `${Date.now()}-${Math.random()}`))
}

async function addImage(content: string): Promise<{ imageId: number; hash: string; size: number }> {
  const { pg } = getDatabase()
  const hash = hashBuffer(Buffer.from(content))
  const size = Buffer.byteLength(content)
  const res = await pg.query<{ id: number }>(`INSERT INTO image (content_hash, format, byte_size) VALUES ($1, 'JPG', $2) RETURNING id`, [hash, size])
  return { imageId: res.rows[0].id, hash, size }
}

async function addDiskFile(imageId: number, rootId: number, rootDir: string, relPath: string, content: string): Promise<{ fileId: number; absPath: string }> {
  const absPath = join(rootDir, relPath)
  mkdirSync(dirname(absPath), { recursive: true })
  writeFileSync(absPath, content)
  const { pg } = getDatabase()
  const res = await pg.query<{ id: number }>(`INSERT INTO image_file (image_id, root_id, rel_path, mtime) VALUES ($1, $2, $3, now()) RETURNING id`, [imageId, rootId, relPath])
  return { fileId: res.rows[0].id, absPath }
}

async function fileRowState(fileId: number): Promise<{ status: string; deleteState: number } | undefined> {
  const { pg } = getDatabase()
  const res = await pg.query<{ status: string; delete_state: number }>(`SELECT status, delete_state FROM image_file WHERE id = $1`, [fileId])
  const row = res.rows[0]
  return row ? { status: row.status, deleteState: row.delete_state } : undefined
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ltm-source-cleanup-'))
  source1 = join(dir, 'source1')
  source2 = join(dir, 'source2')
  library = join(dir, 'library')
  outside = join(dir, 'outside')
  bin = join(dir, 'bin')
  mkdirSync(join(library, '猫猫'), { recursive: true })
  mkdirSync(source1, { recursive: true })
  mkdirSync(source2, { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(bin, { recursive: true })

  await openDatabase(join(dir, 'pgdata'), resolve('drizzle'))
  const { pg } = getDatabase()
  const roots = await pg.query<{ id: number; kind: string }>(
    `INSERT INTO library_root (kind, name, path) VALUES
      ('SOURCE', 'source1', $1),
      ('SOURCE', 'source2', $2),
      ('CATEGORY', '类目录', $3)
     RETURNING id, kind`,
    [source1, source2, library]
  )
  root1Id = roots.rows[0].id
  root2Id = roots.rows[1].id
  catRootId = roots.rows[2].id
  configureTransfer(library)
  configureFileOps({ trash: fakeTrash, onDone: (r) => doneEvents.push(r) })
})

beforeEach(async () => {
  const { pg } = getDatabase()
  await pg.exec(`DELETE FROM ai_event; DELETE FROM ai_job; DELETE FROM image_ai_result; DELETE FROM image_tag; DELETE FROM file_op; DELETE FROM file_op_batch; DELETE FROM image_file; DELETE FROM image;`)
  for (const d of [source1, source2, outside]) {
    rmSync(d, { recursive: true, force: true })
    mkdirSync(d, { recursive: true })
  }
  rmSync(library, { recursive: true, force: true })
  mkdirSync(join(library, '猫猫'), { recursive: true })
  doneEvents.length = 0
  bumpLibraryVersion()
})

afterEach(async () => {
  await flushPendingDeletes()
})

afterAll(async () => {
  await flushPendingDeletes()
  await closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

describe('已归档源图清理与联动', () => {
  it('未归档源图不会被汇总或清理，传入未归档 fileId 也会被拦截', async () => {
    const img = await addImage('UNARCHIVED')
    const src = await addDiskFile(img.imageId, root1Id, source1, 'unarchived.jpg', 'UNARCHIVED')

    expect(await summarizeArchivedSources({ kind: 'all' })).toEqual({ files: 0, images: 0, reclaimableBytes: 0, skippedOffline: 0 })
    expect(await cleanupArchivedSources({ kind: 'files', fileIds: [src.fileId] })).toEqual({ batchId: null, files: 0, images: 0, skipped: 0, protectedUnverified: 0 })
    expect(existsSync(src.absPath)).toBe(true)
    expect(await fileRowState(src.fileId)).toEqual({ status: 'NORMAL', deleteState: 0 })
  })

  it('已归档源图可汇总、走 WAL 延迟删除、支持 6 秒撤销及落盘进回收站', async () => {
    const img = await addImage('ARCHIVED-CONTENT')
    const s1 = await addDiskFile(img.imageId, root1Id, source1, 'a.jpg', 'ARCHIVED-CONTENT')
    const s2 = await addDiskFile(img.imageId, root1Id, source1, 'sub\\a-copy.jpg', 'ARCHIVED-CONTENT')
    const cat = await addDiskFile(img.imageId, catRootId, library, '猫猫\\a.jpg', 'ARCHIVED-CONTENT')

    expect(await summarizeArchivedSources({ kind: 'all' })).toEqual({ files: 2, images: 1, reclaimableBytes: img.size * 2, skippedOffline: 0 })

    const first = await cleanupArchivedSources({ kind: 'all' })
    expect(first).toMatchObject({ files: 2, images: 1, skipped: 0, protectedUnverified: 0 })
    expect(first.batchId).not.toBeNull()
    expect((await listGallery({ view: 'source', sourceId: root1Id, sort: 'name' })).items).toEqual([])
    expect(existsSync(s1.absPath)).toBe(true)

    await undoDelete(first.batchId!)
    expect((await listGallery({ view: 'source', sourceId: root1Id, sort: 'name' })).items).toHaveLength(1)
    await flushPendingDeletes()
    expect(existsSync(s1.absPath)).toBe(true)
    expect(existsSync(s2.absPath)).toBe(true)

    const second = await cleanupArchivedSources({ kind: 'all' })
    expect(second.batchId).not.toBeNull()
    await flushPendingDeletes()
    expect(existsSync(s1.absPath)).toBe(false)
    expect(existsSync(s2.absPath)).toBe(false)
    expect(existsSync(cat.absPath)).toBe(true)
    expect((await getImageDetail(img.imageId)).locations.map((l) => l.fileId)).toEqual([cat.fileId])
  })

  it('类目录副本被删或篡改时触发零丢图保护，多副本时仅需任一副本校验通过', async () => {
    const imgMissing = await addImage('CAT-MISSING')
    const srcMissing = await addDiskFile(imgMissing.imageId, root1Id, source1, 'm.jpg', 'CAT-MISSING')
    const catMissing = await addDiskFile(imgMissing.imageId, catRootId, library, '猫猫\\m.jpg', 'CAT-MISSING')
    rmSync(catMissing.absPath)

    expect(await cleanupArchivedSources({ kind: 'images', imageIds: [imgMissing.imageId] })).toEqual({ batchId: null, files: 0, images: 0, skipped: 0, protectedUnverified: 1 })
    expect(existsSync(srcMissing.absPath)).toBe(true)

    const imgTampered = await addImage('CAT-TAMPERED')
    const srcTampered = await addDiskFile(imgTampered.imageId, root1Id, source1, 't.jpg', 'CAT-TAMPERED')
    const catTampered = await addDiskFile(imgTampered.imageId, catRootId, library, '猫猫\\t.jpg', 'CAT-TAMPERED')
    writeFileSync(catTampered.absPath, 'BAD-BYTES')

    expect(await cleanupArchivedSources({ kind: 'images', imageIds: [imgTampered.imageId] })).toEqual({ batchId: null, files: 0, images: 0, skipped: 0, protectedUnverified: 1 })
    expect(existsSync(srcTampered.absPath)).toBe(true)

    const imgBackup = await addImage('MULTI-CAT')
    const srcBackup = await addDiskFile(imgBackup.imageId, root1Id, source1, 'ok.jpg', 'MULTI-CAT')
    const catBad = await addDiskFile(imgBackup.imageId, catRootId, library, '猫猫\\bad.jpg', 'MULTI-CAT')
    await addDiskFile(imgBackup.imageId, catRootId, library, '猫猫\\good.jpg', 'MULTI-CAT')
    writeFileSync(catBad.absPath, 'CORRUPT')

    const res = await cleanupArchivedSources({ kind: 'images', imageIds: [imgBackup.imageId] })
    expect(res).toMatchObject({ files: 1, images: 1, skipped: 0, protectedUnverified: 0 })
    await flushPendingDeletes()
    expect(existsSync(srcBackup.absPath)).toBe(false)
  })

  it('源目录或类目录离线时跳过并保留索引与文件', async () => {
    const img = await addImage('OFFLINE-IMG')
    const src = await addDiskFile(img.imageId, root1Id, source1, 'off.jpg', 'OFFLINE-IMG')
    await addDiskFile(img.imageId, catRootId, library, '猫猫\\off.jpg', 'OFFLINE-IMG')

    const srcOff = join(dir, 'source1-off')
    renameSync(source1, srcOff)
    try {
      expect(await summarizeArchivedSources({ kind: 'all' })).toEqual({ files: 0, images: 0, reclaimableBytes: 0, skippedOffline: 1 })
      expect(await cleanupArchivedSources({ kind: 'all' })).toEqual({ batchId: null, files: 0, images: 0, skipped: 1, protectedUnverified: 0 })
    } finally {
      renameSync(srcOff, source1)
    }

    const libOff = join(dir, 'library-off')
    renameSync(library, libOff)
    try {
      expect(await summarizeArchivedSources({ kind: 'all' })).toEqual({ files: 0, images: 0, reclaimableBytes: 0, skippedOffline: 1 })
      expect(await cleanupArchivedSources({ kind: 'all' })).toEqual({ batchId: null, files: 0, images: 0, skipped: 1, protectedUnverified: 0 })
    } finally {
      renameSync(libOff, library)
    }

    expect(existsSync(src.absPath)).toBe(true)
    expect(await fileRowState(src.fileId)).toEqual({ status: 'NORMAL', deleteState: 0 })
  })

  it('Windows 文件被占用删不掉时自动恢复为 NORMAL', async () => {
    const img = await addImage('LOCKED-IMG')
    const src = await addDiskFile(img.imageId, root1Id, source1, 'locked.jpg', 'LOCKED-IMG')
    await addDiskFile(img.imageId, catRootId, library, '猫猫\\locked.jpg', 'LOCKED-IMG')

    const res = await cleanupArchivedSources({ kind: 'all' })
    expect(res.batchId).not.toBeNull()
    await flushPendingDeletes()

    expect(doneEvents.at(-1)).toMatchObject({ batchId: res.batchId, done: 0, failed: 1, error: '文件被占用' })
    expect(existsSync(src.absPath)).toBe(true)
    expect(await fileRowState(src.fileId)).toEqual({ status: 'NORMAL', deleteState: 0 })
  })

  it('精确按 scope（含 source sub 与 files）过滤，并校验非法范围参数', async () => {
    const img1 = await addImage('SCOPE-1')
    const fRoot = await addDiskFile(img1.imageId, root1Id, source1, 'root.jpg', 'SCOPE-1')
    const fSub = await addDiskFile(img1.imageId, root1Id, source1, 'sub\\in.jpg', 'SCOPE-1')
    const fCat = await addDiskFile(img1.imageId, catRootId, library, '猫猫\\s1.jpg', 'SCOPE-1')

    const img2 = await addImage('SCOPE-2')
    const fOtherRoot = await addDiskFile(img2.imageId, root2Id, source2, 's2.jpg', 'SCOPE-2')
    await addDiskFile(img2.imageId, catRootId, library, '猫猫\\s2.jpg', 'SCOPE-2')

    const imgUnarchived = await addImage('SCOPE-3')
    const fUnarchived = await addDiskFile(imgUnarchived.imageId, root1Id, source1, 'sub\\raw.jpg', 'SCOPE-3')

    const subSummary = await summarizeArchivedSources({ kind: 'source', rootId: root1Id, sub: 'sub' })
    expect(subSummary).toEqual({ files: 1, images: 1, reclaimableBytes: img1.size, skippedOffline: 0 })

    const subClean = await cleanupArchivedSources({ kind: 'source', rootId: root1Id, sub: 'sub' })
    expect(subClean.files).toBe(1)
    await flushPendingDeletes()
    expect(existsSync(fSub.absPath)).toBe(false)
    expect(existsSync(fRoot.absPath)).toBe(true)
    expect(existsSync(fOtherRoot.absPath)).toBe(true)
    expect(existsSync(fUnarchived.absPath)).toBe(true)

    const filesClean = await cleanupArchivedSources({ kind: 'files', fileIds: [fRoot.fileId, fUnarchived.fileId, fCat.fileId] })
    expect(filesClean.files).toBe(1)
    await flushPendingDeletes()
    expect(existsSync(fRoot.absPath)).toBe(false)
    expect(existsSync(fCat.absPath)).toBe(true)
    expect(existsSync(fUnarchived.absPath)).toBe(true)

    expect(() => validateScope(null)).toThrow('清理范围')
    expect(() => validateScope({ kind: 'source', rootId: 0 })).toThrow('源目录')
    expect(() => validateScope({ kind: 'source', rootId: root1Id, sub: '..\\bad' })).toThrow('子文件夹')
    expect(() => validateScope({ kind: 'images', imageIds: [-1] })).toThrow('图片 id')
    expect(() => validateScope({ kind: 'files', fileIds: [1.5] })).toThrow('文件 id')
  })

  it('copyImages 联动清理已归档源图：支持先 undoDelete 再 undoTransfer，非类目录不触发', async () => {
    const img = await addImage('COPY-LINK')
    const src = await addDiskFile(img.imageId, root1Id, source1, 'copy.jpg', 'COPY-LINK')
    const catDir = join(library, '猫猫')

    const copyOutside = await copyImages(ALL_VIEW, [img.imageId], [outside], { cleanupArchivedSource: true })
    expect(copyOutside.cleanupBatchId).toBeUndefined()
    expect(copyOutside.cleanedSources).toBeUndefined()
    expect(existsSync(src.absPath)).toBe(true)

    const copyToCat = await copyImages(ALL_VIEW, [img.imageId], [catDir], { cleanupArchivedSource: true })
    expect(copyToCat).toMatchObject({ done: 1, skipped: 0, failed: 0, cleanedSources: 1, protectedSources: 0 })
    expect(copyToCat.cleanupBatchId).not.toBeNull()
    expect(readFileSync(join(catDir, 'copy.jpg'), 'utf8')).toBe('COPY-LINK')
    expect(await fileRowState(src.fileId)).toEqual({ status: 'DELETED', deleteState: 0 })

    await undoDelete(copyToCat.cleanupBatchId!)
    expect(await fileRowState(src.fileId)).toEqual({ status: 'NORMAL', deleteState: 0 })

    // 目标类目录已有副本（done: 0, skipped: 1）时仍触发源图清理
    const copySkipped = await copyImages(ALL_VIEW, [img.imageId], [catDir], { cleanupArchivedSource: true })
    expect(copySkipped).toMatchObject({ done: 0, skipped: 1, cleanedSources: 1, protectedSources: 0 })
    expect(copySkipped.cleanupBatchId).not.toBeNull()
    await undoDelete(copySkipped.cleanupBatchId!)

    await undoTransfer(copyToCat.batchId!)
    expect(existsSync(join(catDir, 'copy.jpg'))).toBe(false)
    expect(existsSync(src.absPath)).toBe(true)
    expect((await getImageDetail(img.imageId)).locations.map((l) => l.fileId)).toEqual([src.fileId])
  })

  it('扫描进行中禁止清理并抛出 CONFLICT，且仓库层支持 >500 条分块操作', async () => {
    const scanSpy = vi.spyOn(scanService, 'getScanState').mockReturnValue({
      progress: { rootName: 'source1', rootIds: [root1Id], done: 0, total: 1, found: 0 },
      last: null
    })
    try {
      await expect(cleanupArchivedSources({ kind: 'all' })).rejects.toMatchObject({ code: 'CONFLICT' })
    } finally {
      scanSpy.mockRestore()
    }

    const img = await addImage('CHUNK-IMG')
    const { pg, db } = getDatabase()
    const values = Array.from({ length: 505 }, (_, i) => `(${img.imageId}, ${root1Id}, 'bulk\\f-${i}.jpg', now())`).join(', ')
    const inserted = await pg.query<{ id: number }>(
      `INSERT INTO image_file (image_id, root_id, rel_path, mtime) VALUES ${values} RETURNING id`
    )
    const ids = inserted.rows.map((r) => r.id)
    const batchId = await db.transaction(async (tx) => {
      const id = await insertBatch(
        tx,
        '批量分块测试',
        ids.map((fileId, i) => ({
          opType: 'DELETE' as const,
          imageFileId: fileId,
          fromPath: join(source1, 'bulk', `f-${i}.jpg`),
          toPath: null,
          contentHash: img.hash
        }))
      )
      await hideImageFiles(tx, ids)
      await restoreImageFiles(tx, ids, 'NORMAL')
      return id
    })
    expect(batchId).toBeGreaterThan(0)
    expect(await fileRowState(ids[504])).toEqual({ status: 'NORMAL', deleteState: 0 })
  })
})
