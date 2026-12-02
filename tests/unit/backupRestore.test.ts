import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BizError } from '../../src/main/common/bizError'
import { getDatabase } from '../../src/main/db/client'
import { reconcileRestoredFiles } from '../../src/main/services/backupArchive'
import { bootDatabase, getDbBootState, shutdownDatabase, type DatabaseLocation } from '../../src/main/services/databaseService'
import { addRoot } from '../../src/main/services/libraryService'
import { shutdownMediaWorkers } from '../../src/main/services/scan/mediaWorkerPool'
import { configureScan, startScan, whenScanIdle } from '../../src/main/services/scan/scanService'
import {
  exportBackup,
  isAutoSnapshotFileName,
  listAutoSnapshots,
  restoreBackupArchive,
  validateBackupArchive
} from '../../src/main/services/systemService'

function buildTarEntry(name: string, content: Buffer | string, typeChar: '0' | '5' = '0'): Buffer {
  const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  const size = typeChar === '0' ? data.length : 0
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write(typeChar, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += header[i]
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')

  if (typeChar !== '0' || data.length === 0) return header
  const padLen = Math.ceil(data.length / 512) * 512
  const payload = Buffer.alloc(padLen, 0)
  data.copy(payload)
  return Buffer.concat([header, payload])
}

function packTarGz(entries: Array<{ name: string; content: Buffer | string; type?: '0' | '5' }>): Buffer {
  const chunks = entries.map((e) => buildTarEntry(e.name, e.content, e.type ?? '0'))
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

let dir: string
let location: DatabaseLocation

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ltm-restore-'))
  location = {
    pgdata: join(dir, 'pgdata'),
    lockFile: join(dir, 'ltm.lock'),
    migrationsFolder: resolve('drizzle')
  }
})

afterEach(async () => {
  await whenScanIdle().catch(() => undefined)
  await shutdownMediaWorkers().catch(() => undefined)
  await shutdownDatabase(location.lockFile).catch(() => undefined)
  rmSync(dir, { recursive: true, force: true })
})

describe('listAutoSnapshots 自动快照列表', () => {
  it('目录不存在时返回空数组', async () => {
    expect(await listAutoSnapshots(join(dir, 'missing-snapshots'))).toEqual([])
  })

  it('过滤无效文件名、空文件、.tmp 与子目录，并按时间倒序排列', async () => {
    const snapshotsDir = join(dir, 'snapshots')
    mkdirSync(snapshotsDir, { recursive: true })
    writeFileSync(join(snapshotsDir, 'auto-20261120-080000.tar.gz'), 'older')
    writeFileSync(join(snapshotsDir, 'auto-20261122-193005.tar.gz'), 'newest-snap')
    writeFileSync(join(snapshotsDir, 'auto-20261121-120000.tar.gz'), 'middle')
    writeFileSync(join(snapshotsDir, 'auto-20261123-000000.tar.gz'), '')
    writeFileSync(join(snapshotsDir, 'auto-20261123-000001.tar.gz.tmp'), 'tmp')
    writeFileSync(join(snapshotsDir, 'manual-backup.tar.gz'), 'manual')
    mkdirSync(join(snapshotsDir, 'auto-20261124-000000.tar.gz'))

    const list = await listAutoSnapshots(snapshotsDir)
    expect(list.map((item) => item.name)).toEqual([
      'auto-20261122-193005.tar.gz',
      'auto-20261121-120000.tar.gz',
      'auto-20261120-080000.tar.gz'
    ])
    expect(list[0].byteSize).toBe(Buffer.byteLength('newest-snap'))
    expect(list[0].createdAt).toBe(new Date(2026, 10, 22, 19, 30, 5).toISOString())

    expect(isAutoSnapshotFileName('auto-20261122-193005.tar.gz')).toBe(true)
    expect(isAutoSnapshotFileName('../auto-20261122-193005.tar.gz')).toBe(false)
    expect(isAutoSnapshotFileName('evil.tar.gz')).toBe(false)
  })
})

describe('validateBackupArchive 备份包校验', () => {
  it('拒绝非 gzip、损坏 gzip、非 tar、缺 PG_VERSION、路径穿越与校验和错误的文件', async () => {
    const plain = join(dir, 'plain.tar.gz')
    writeFileSync(plain, 'not a gzip')
    await expect(validateBackupArchive(plain)).rejects.toMatchObject({ code: 'BAD_REQUEST' } satisfies Partial<BizError>)

    const nonTarGz = join(dir, 'text.tar.gz')
    writeFileSync(nonTarGz, gzipSync(Buffer.from('hello world')))
    await expect(validateBackupArchive(nonTarGz)).rejects.toThrow('备份文件无效或已损坏')

    const missingPgVersion = join(dir, 'no-pg-version.tar.gz')
    writeFileSync(
      missingPgVersion,
      packTarGz([
        { name: 'global/pg_control', content: 'x' },
        { name: 'base/1/1259', content: 'y' }
      ])
    )
    await expect(validateBackupArchive(missingPgVersion)).rejects.toThrow('备份文件无效或已损坏')

    const traversal = join(dir, 'traversal.tar.gz')
    writeFileSync(
      traversal,
      packTarGz([
        { name: '../PG_VERSION', content: '17' },
        { name: 'global/pg_control', content: 'x' },
        { name: 'base/1/1259', content: 'y' }
      ])
    )
    await expect(validateBackupArchive(traversal)).rejects.toThrow('备份文件无效或已损坏')

    const missingFile = join(dir, 'missing.tar.gz')
    await expect(validateBackupArchive(missingFile)).rejects.toMatchObject({ code: 'NOT_FOUND' } satisfies Partial<BizError>)
  })

  it('真实导出备份可以通过校验，且假 PGDATA tar.gz 在加载阶段被拒绝而不影响现有库', async () => {
    expect(await bootDatabase(location)).toBe('READY')
    const { pg } = getDatabase()
    await pg.query(`INSERT INTO library_root (kind, name, path) VALUES ('SOURCE', 'pics', $1)`, [join(dir, 'pics')])
    await pg.exec(`INSERT INTO image (content_hash, format, byte_size) VALUES ('${'1'.repeat(64)}', 'JPG', 100)`)

    const validBackup = join(dir, 'valid.tar.gz')
    await exportBackup(validBackup)
    await expect(validateBackupArchive(validBackup)).resolves.toBeUndefined()

    const fakePgTarGz = join(dir, 'fake-pg.tar.gz')
    writeFileSync(
      fakePgTarGz,
      packTarGz([
        { name: '/PG_VERSION', content: '17\n' },
        { name: '/global/pg_control', content: 'corrupted' },
        { name: '/base/1/1259', content: 'corrupted' }
      ])
    )
    await expect(validateBackupArchive(fakePgTarGz)).resolves.toBeUndefined()

    const stopServices = vi.fn(async () => undefined)
    const startServices = vi.fn(async () => undefined)
    await expect(restoreBackupArchive(fakePgTarGz, location, { stopServices, startServices })).rejects.toThrow('备份文件无效或已损坏')
    expect(stopServices).not.toHaveBeenCalled()
    expect(startServices).not.toHaveBeenCalled()

    // 现有数据库完好无损
    expect(getDbBootState()).toBe('READY')
    expect((await getDatabase().pg.query<{ c: number }>('SELECT count(*)::int AS c FROM image')).rows[0].c).toBe(1)
  })
})

describe('restoreBackupArchive 一键恢复闭环', () => {
  it('真实 PGlite 导出 → 修改数据 → restoreBackupArchive 完整还原旧数据并清理临时目录', async () => {
    expect(await bootDatabase(location)).toBe('READY')
    const sourceDir = join(dir, 'pics')
    await getDatabase().pg.query(`INSERT INTO library_root (kind, name, path) VALUES ('SOURCE', 'pics', $1)`, [sourceDir])
    await getDatabase().pg.exec(`
      INSERT INTO image (content_hash, format, byte_size, display_name) VALUES ('${'a'.repeat(64)}', 'JPG', 100, '旧图');
      INSERT INTO tag (name, category_id) VALUES ('旧标签', 4);
    `)

    const backupPath = join(dir, 'snapshot.tar.gz')
    await exportBackup(backupPath)

    // 修改当前库：新增图片、删除旧标签
    await getDatabase().pg.exec(`
      INSERT INTO image (content_hash, format, byte_size, display_name) VALUES ('${'b'.repeat(64)}', 'PNG', 200, '新图');
      DELETE FROM tag WHERE name = '旧标签';
    `)
    expect((await getDatabase().pg.query<{ c: number }>('SELECT count(*)::int AS c FROM image')).rows[0].c).toBe(2)

    const order: string[] = []
    await restoreBackupArchive(backupPath, location, {
      stopServices: async () => {
        order.push('stop')
      },
      startServices: async () => {
        order.push('start')
      }
    })

    expect(order).toEqual(['stop', 'start'])
    expect(getDbBootState()).toBe('READY')
    const images = (await getDatabase().pg.query<{ display_name: string }>('SELECT display_name FROM image ORDER BY id')).rows
    expect(images).toEqual([{ display_name: '旧图' }])
    const tags = (await getDatabase().pg.query<{ name: string }>(`SELECT name FROM tag WHERE name = '旧标签'`)).rows
    expect(tags).toEqual([{ name: '旧标签' }])

    // 临时目录与 .bak.* 已清理
    const entries = readdirSync(dir)
    expect(entries.some((name) => name.startsWith('.pgdata-restore-'))).toBe(false)
    expect(entries.some((name) => name.startsWith('pgdata.bak.'))).toBe(false)
  })

  it('换库后启动服务失败时自动回滚到原数据库目录并恢复服务', async () => {
    expect(await bootDatabase(location)).toBe('READY')
    await getDatabase().pg.query(`INSERT INTO library_root (kind, name, path) VALUES ('SOURCE', 'pics', $1)`, [join(dir, 'pics')])
    await getDatabase().pg.exec(`INSERT INTO image (content_hash, format, byte_size, display_name) VALUES ('${'a'.repeat(64)}', 'JPG', 100, '备份图')`)

    const backupPath = join(dir, 'snap.tar.gz')
    await exportBackup(backupPath)

    await getDatabase().pg.exec(`INSERT INTO image (content_hash, format, byte_size, display_name) VALUES ('${'b'.repeat(64)}', 'JPG', 100, '当前图')`)

    let calls = 0
    await expect(
      restoreBackupArchive(backupPath, location, {
        stopServices: async () => undefined,
        startServices: async () => {
          calls++
          if (calls === 1) throw new Error('模拟恢复后服务拉起失败')
        }
      })
    ).rejects.toThrow('恢复备份失败')

    // 回滚后恢复了包含“当前图”的原库
    expect(calls).toBe(2)
    expect(getDbBootState()).toBe('READY')
    const images = (await getDatabase().pg.query<{ display_name: string }>('SELECT display_name FROM image ORDER BY id')).rows
    expect(images).toEqual([{ display_name: '备份图' }, { display_name: '当前图' }])
  })

  it('支持在数据库 BROKEN 状态下直接从备份恢复为 READY', async () => {
    expect(await bootDatabase(location)).toBe('READY')
    await getDatabase().pg.query(`INSERT INTO library_root (kind, name, path) VALUES ('SOURCE', 'pics', $1)`, [join(dir, 'pics')])
    await getDatabase().pg.exec(`INSERT INTO image (content_hash, format, byte_size, display_name) VALUES ('${'c'.repeat(64)}', 'JPG', 100, '救回的图')`)
    const backupPath = join(dir, 'rescue.tar.gz')
    await exportBackup(backupPath)
    await shutdownDatabase(location.lockFile)

    // 破坏当前 pgdata 使其进入 BROKEN 态
    rmSync(location.pgdata, { recursive: true, force: true })
    mkdirSync(location.pgdata, { recursive: true })
    writeFileSync(join(location.pgdata, 'PG_VERSION'), 'broken')
    expect(await bootDatabase(location)).toBe('BROKEN')
    expect(existsSync(location.lockFile)).toBe(false)

    const startServices = vi.fn(async () => undefined)
    await restoreBackupArchive(backupPath, location, {
      stopServices: async () => undefined,
      startServices
    })

    expect(getDbBootState()).toBe('READY')
    expect(startServices).toHaveBeenCalledTimes(1)
    const images = (await getDatabase().pg.query<{ display_name: string }>('SELECT display_name FROM image')).rows
    expect(images).toEqual([{ display_name: '救回的图' }])
  })

  it('恢复备份后对已删源图与已删源目录静默标为 MISSING，不删图库与缩略图且后续扫描不误删', async () => {
    expect(await bootDatabase(location)).toBe('READY')
    const sourceA = join(dir, 'sourceA')
    const sourceB = join(dir, 'sourceB')
    const thumbs = join(dir, 'thumbs')
    const home = join(dir, 'library')
    mkdirSync(sourceA, { recursive: true })
    mkdirSync(sourceB, { recursive: true })
    mkdirSync(thumbs, { recursive: true })
    mkdirSync(home, { recursive: true })

    await sharp({ create: { width: 16, height: 16, channels: 3, background: '#7A63C9' } }).png().toFile(join(sourceA, 'a1.png'))
    await sharp({ create: { width: 16, height: 16, channels: 3, background: '#C25B85' } }).png().toFile(join(sourceA, 'a2.png'))
    await sharp({ create: { width: 16, height: 16, channels: 3, background: '#3F8F7B' } }).png().toFile(join(sourceB, 'b1.png'))

    configureScan({ thumbsDir: thumbs, categoryHomeOverride: home })
    const rootA = await addRoot(sourceA, home)
    await addRoot(sourceB, home)
    await whenScanIdle()

    const backupPath = join(dir, 'two-roots.tar.gz')
    await exportBackup(backupPath)

    // 删掉 A 中 1 张图，删掉整个目录 B
    rmSync(join(sourceA, 'a2.png'))
    rmSync(sourceB, { recursive: true, force: true })

    const startServices = vi.fn(async () => undefined)
    await expect(
      restoreBackupArchive(backupPath, location, {
        stopServices: async () => undefined,
        startServices
      })
    ).resolves.toBeUndefined()

    expect(getDbBootState()).toBe('READY')
    expect(startServices).toHaveBeenCalledTimes(1)

    const queryFileStates = async () =>
      (
        await getDatabase().pg.query<{ rel_path: string; status: string; delete_state: number; root_path: string }>(
          `SELECT f.rel_path, f.status, f.delete_state, r.path AS root_path
           FROM image_file f
           JOIN library_root r ON r.id = f.root_id
           ORDER BY f.rel_path`
        )
      ).rows

    expect(await queryFileStates()).toEqual([
      { rel_path: 'a1.png', status: 'NORMAL', delete_state: 0, root_path: sourceA },
      { rel_path: 'a2.png', status: 'MISSING', delete_state: 0, root_path: sourceA },
      { rel_path: 'b1.png', status: 'MISSING', delete_state: 0, root_path: sourceB }
    ])

    const activeImages = (await getDatabase().pg.query<{ content_hash: string }>('SELECT content_hash FROM image WHERE delete_state = 0')).rows
    expect(activeImages).toHaveLength(3)
    for (const { content_hash } of activeImages) {
      expect(existsSync(join(thumbs, `${content_hash}.webp`))).toBe(true)
    }

    // 再次全库扫描：保留 NORMAL，且不会把已标 MISSING 的记录逻辑删除
    startScan(null)
    await whenScanIdle()
    expect(await queryFileStates()).toEqual([
      { rel_path: 'a1.png', status: 'NORMAL', delete_state: 0, root_path: sourceA },
      { rel_path: 'a2.png', status: 'MISSING', delete_state: 0, root_path: sourceA },
      { rel_path: 'b1.png', status: 'MISSING', delete_state: 0, root_path: sourceB }
    ])

    // 若把缺失原图放回原处，reconcileRestoredFiles 与扫描均能将其恢复为 NORMAL
    await sharp({ create: { width: 16, height: 16, channels: 3, background: '#C25B85' } }).png().toFile(join(sourceA, 'a2.png'))
    const reconciled = await reconcileRestoredFiles()
    expect(reconciled).toEqual({ checked: 3, missing: 1 })
    expect(await queryFileStates()).toEqual([
      { rel_path: 'a1.png', status: 'NORMAL', delete_state: 0, root_path: sourceA },
      { rel_path: 'a2.png', status: 'NORMAL', delete_state: 0, root_path: sourceA },
      { rel_path: 'b1.png', status: 'MISSING', delete_state: 0, root_path: sourceB }
    ])
    startScan(rootA.id)
    await whenScanIdle()
    expect(await queryFileStates()).toEqual([
      { rel_path: 'a1.png', status: 'NORMAL', delete_state: 0, root_path: sourceA },
      { rel_path: 'a2.png', status: 'NORMAL', delete_state: 0, root_path: sourceA },
      { rel_path: 'b1.png', status: 'MISSING', delete_state: 0, root_path: sourceB }
    ])
  })
})
