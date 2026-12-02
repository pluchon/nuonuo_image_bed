import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import { and, eq, inArray, ne } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { BizError } from '../common/bizError'
import { getLogger } from '../common/logger'
import { publishExclusive } from '../common/publishFile'
import { bumpLibraryVersion } from '../common/readCache'
import { retryOnWinBusy } from '../common/winFs'
import { getDatabase } from '../db/client'
import * as schema from '../db/schema'
import { runDatabaseRestore, type DatabaseLocation } from './databaseService'

const gunzipAsync = promisify(gunzip)
const log = getLogger('system')

// 文件被占用时重试几次、每次隔多久
const BUSY_RETRIES = 8
const BUSY_WAIT_MS = 250
const TAR_BLOCK_SIZE = 512
const TAR_CHECKSUM_OFFSET = 148
const TAR_CHECKSUM_LENGTH = 8
const INVALID_BACKUP_MESSAGE = '备份文件无效或已损坏'
const RECONCILE_CHUNK = 500
const RECONCILE_STAT_CONCURRENCY = 32

async function isAccessibleDir(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory()
  } catch {
    return false
  }
}

async function isAccessibleFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile()
  } catch {
    return false
  }
}

async function updateStatusChunked(ids: number[], status: 'NORMAL' | 'MISSING'): Promise<void> {
  if (ids.length === 0) return
  const { db } = getDatabase()
  for (let i = 0; i < ids.length; i += RECONCILE_CHUNK) {
    await db.update(schema.imageFile).set({ status }).where(inArray(schema.imageFile.id, ids.slice(i, i + RECONCILE_CHUNK)))
  }
}

/**
 * 恢复备份后静默核对磁盘根目录与源文件：缺失标记为 MISSING，已恢复存在则恢复为 NORMAL；
 * 绝不软删除任何 image / image_file 记录，也不触碰缩略图文件。
 */
export async function reconcileRestoredFiles(): Promise<{ checked: number; missing: number }> {
  const { db } = getDatabase()
  const roots = await db
    .select({ id: schema.libraryRoot.id, path: schema.libraryRoot.path })
    .from(schema.libraryRoot)
    .where(eq(schema.libraryRoot.deleteState, 0))
  const files = await db
    .select({
      id: schema.imageFile.id,
      rootId: schema.imageFile.rootId,
      relPath: schema.imageFile.relPath,
      status: schema.imageFile.status
    })
    .from(schema.imageFile)
    .where(and(eq(schema.imageFile.deleteState, 0), ne(schema.imageFile.status, 'DELETED')))

  const rootPaths = new Map<number, string>()
  const rootOnline = new Map<number, boolean>()
  for (const root of roots) {
    rootPaths.set(root.id, root.path)
    rootOnline.set(root.id, await isAccessibleDir(root.path))
  }

  const toMarkMissing: number[] = []
  const toRestoreNormal: number[] = []
  const onlineFiles: typeof files = []
  let missingCount = 0

  for (const file of files) {
    if (!rootOnline.get(file.rootId)) {
      missingCount++
      if (file.status !== 'MISSING') {
        toMarkMissing.push(file.id)
      }
    } else {
      onlineFiles.push(file)
    }
  }

  let cursor = 0
  const workerCount = Math.min(RECONCILE_STAT_CONCURRENCY, onlineFiles.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < onlineFiles.length) {
        const file = onlineFiles[cursor++]
        const rootPath = rootPaths.get(file.rootId)
        const ok = rootPath ? await isAccessibleFile(join(rootPath, file.relPath)) : false
        if (!ok) {
          missingCount++
          if (file.status !== 'MISSING') {
            toMarkMissing.push(file.id)
          }
        } else if (file.status === 'MISSING') {
          toRestoreNormal.push(file.id)
        }
      }
    })
  )

  await updateStatusChunked(toMarkMissing, 'MISSING')
  await updateStatusChunked(toRestoreNormal, 'NORMAL')
  if (toMarkMissing.length > 0 || toRestoreNormal.length > 0) {
    bumpLibraryVersion()
  }
  if (files.length > 0) {
    log.info(`恢复后静默对账完成：核对 ${files.length} 个文件，${missingCount} 个源文件缺失`)
  }
  return { checked: files.length, missing: missingCount }
}

export async function writeAndClose(file: FileHandle, bytes: Buffer): Promise<void> {
  try {
    await file.writeFile(bytes)
    await file.sync()
  } finally {
    await file.close()
  }
}

// 删一个文件；刚写好的文件可能正被杀毒软件扫描（EBUSY / EPERM / EACCES），隔一会儿再试几次
export async function unlinkWithRetry(file: string, tries = BUSY_RETRIES): Promise<void> {
  const delays = Array.from({ length: Math.max(0, tries - 1) }, () => BUSY_WAIT_MS)
  try {
    await retryOnWinBusy(() => unlink(file), delays)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

// 备份文件的默认名：诺诺图床备份-年月日-时分.tar.gz
export function backupFileName(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `诺诺图床备份-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.tar.gz`
}

// 导出备份：把整个图库数据库（图片记录、标签、名字、设置）打包压缩写到 target；图片文件本身不在里面
export async function exportBackup(target: string): Promise<number> {
  const { pg } = getDatabase()
  const dump = await pg.dumpDataDir('gzip')
  const bytes = Buffer.from(await dump.arrayBuffer())
  const staging = join(dirname(target), `.ltm-backup-${randomUUID()}.tmp`)
  try {
    const file = await open(staging, 'wx')
    try {
      await writeAndClose(file, bytes)
      await publishExclusive(staging, target)
    } finally {
      await unlinkWithRetry(staging).catch((err: unknown) => log.warn('无法清理临时备份文件', err))
    }
  } catch (err) {
    const cause = err as NodeJS.ErrnoException
    throw new BizError('DEPENDENCY_FAILED', cause.code === 'EEXIST' ? '这个位置已经有同名文件了' : `备份写不进去：${cause.message}`)
  }
  log.info(`已导出备份：${target}（${bytes.length} 字节）`)
  return bytes.length
}

function readTarString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul >= 0 ? nul : len).toString('utf8')
}

function parseTarOctal(buf: Buffer, start: number, len: number): number | null {
  const raw = readTarString(buf, start, len).trim()
  if (!raw) return 0
  if (!/^[0-7]+$/.test(raw)) return null
  return parseInt(raw, 8)
}

function isZeroTarBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false
  }
  return true
}

function tarHeaderChecksum(header: Buffer): number {
  let sum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    sum += i >= TAR_CHECKSUM_OFFSET && i < TAR_CHECKSUM_OFFSET + TAR_CHECKSUM_LENGTH ? 0x20 : header[i]
  }
  return sum
}

function normalizeTarPath(raw: string): string | null {
  const cleaned = raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!cleaned) return null
  const segments = cleaned.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return null
  return cleaned
}

function validateTarBuffer(tar: Buffer): void {
  if (tar.length < TAR_BLOCK_SIZE || tar.length % TAR_BLOCK_SIZE !== 0) {
    throw new BizError('BAD_REQUEST', INVALID_BACKUP_MESSAGE)
  }
  const regularFiles = new Set<string>()
  const allEntries = new Set<string>()
  let offset = 0
  while (offset + TAR_BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE)
    if (isZeroTarBlock(header)) break
    const expectedChecksum = parseTarOctal(header, TAR_CHECKSUM_OFFSET, TAR_CHECKSUM_LENGTH)
    if (expectedChecksum === null || expectedChecksum !== tarHeaderChecksum(header)) {
      throw new BizError('BAD_REQUEST', INVALID_BACKUP_MESSAGE)
    }
    const namePart = readTarString(header, 0, 100)
    const ustarMagic = readTarString(header, 257, 6)
    const prefixPart = ustarMagic.startsWith('ustar') ? readTarString(header, 345, 131) : ''
    const fullName = prefixPart ? `${prefixPart}/${namePart}` : namePart
    const normalized = normalizeTarPath(fullName)
    if (!normalized) {
      throw new BizError('BAD_REQUEST', INVALID_BACKUP_MESSAGE)
    }
    const typeByte = header[156]
    const isRegular = typeByte === 0 || typeByte === 0x30
    const rawSize = parseTarOctal(header, 124, 12)
    if (rawSize === null || rawSize < 0) {
      throw new BizError('BAD_REQUEST', INVALID_BACKUP_MESSAGE)
    }
    const payloadSize = isRegular ? rawSize : 0
    offset += TAR_BLOCK_SIZE + Math.ceil(payloadSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE
    if (offset > tar.length) {
      throw new BizError('BAD_REQUEST', INVALID_BACKUP_MESSAGE)
    }
    allEntries.add(normalized)
    if (isRegular) {
      regularFiles.add(normalized)
    }
  }
  const hasPgVersion = regularFiles.has('PG_VERSION')
  const hasGlobal = [...allEntries].some((entry) => entry === 'global/pg_control' || entry.startsWith('global/'))
  const hasBase = [...allEntries].some((entry) => entry.startsWith('base/'))
  if (!hasPgVersion || !hasGlobal || !hasBase) {
    throw new BizError('BAD_REQUEST', INVALID_BACKUP_MESSAGE)
  }
}

async function readAndValidateBackupArchive(archivePath: string): Promise<Buffer> {
  let compressed: Buffer
  try {
    compressed = await retryOnWinBusy(() => readFile(archivePath))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') {
      throw new BizError('NOT_FOUND', '找不到这个备份文件')
    }
    throw new BizError('BAD_REQUEST', INVALID_BACKUP_MESSAGE)
  }
  if (compressed.length < 2 || compressed[0] !== 0x1f || compressed[1] !== 0x8b) {
    throw new BizError('BAD_REQUEST', INVALID_BACKUP_MESSAGE)
  }
  let tar: Buffer
  try {
    tar = await gunzipAsync(compressed)
  } catch {
    throw new BizError('BAD_REQUEST', INVALID_BACKUP_MESSAGE)
  }
  validateTarBuffer(tar)
  return compressed
}

// 校验备份压缩包：解压 gzip 并核对 tar 头部与 PostgreSQL 数据目录核心文件，不触碰当前数据库
export async function validateBackupArchive(archivePath: string): Promise<void> {
  await readAndValidateBackupArchive(archivePath)
}

async function prepareRestoreStaging(bytes: Buffer, location: DatabaseLocation): Promise<string> {
  const stagingDir = join(dirname(location.pgdata), `.pgdata-restore-${randomUUID()}`)
  await mkdir(stagingDir, { recursive: true })
  let pg: PGlite | null = null
  try {
    pg = await PGlite.create(stagingDir, {
      loadDataDir: new Blob([Uint8Array.from(bytes)], { type: 'application/gzip' }),
      extensions: { vector }
    })
    await pg.exec('CREATE EXTENSION IF NOT EXISTS vector;')
    const db = drizzle({ client: pg, schema })
    await migrate(db, { migrationsFolder: location.migrationsFolder })
    await pg.query('SELECT count(*)::int AS cnt FROM library_root')
    await pg.query('SELECT count(*)::int AS cnt FROM image')
    await pg.close()
    pg = null
    return stagingDir
  } catch (err) {
    if (pg) {
      await pg.close().catch(() => undefined)
    }
    await retryOnWinBusy(() => rm(stagingDir, { recursive: true, force: true })).catch(() => undefined)
    if (err instanceof BizError) throw err
    log.warn('临时目录加载或校验备份数据库失败', err)
    throw new BizError('BAD_REQUEST', INVALID_BACKUP_MESSAGE)
  }
}

async function cleanupOldDataBackups(pgdata: string): Promise<void> {
  const parent = dirname(pgdata)
  const prefix = `${basename(pgdata)}.bak.`
  const names = await readdir(parent).catch(() => [] as string[])
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    await retryOnWinBusy(() => rm(join(parent, name), { recursive: true, force: true })).catch((err: unknown) => {
      log.warn(`清理旧数据库备份目录失败：${name}`, err)
    })
  }
}

let restoreInFlight = false

// 校验、试跑迁移、停服换库并重启；换库或重启失败时自动回滚原数据库目录
export async function restoreBackupArchive(
  archivePath: string,
  location: DatabaseLocation,
  hooks: { stopServices: () => Promise<void>; startServices: () => Promise<void> }
): Promise<void> {
  if (restoreInFlight) {
    throw new BizError('CONFLICT', '正在恢复备份，请稍候')
  }
  restoreInFlight = true
  try {
    const bytes = await readAndValidateBackupArchive(archivePath)
    const stagingDir = await prepareRestoreStaging(bytes, location)
    await runDatabaseRestore(location, async ({ boot, shutdown }) => {
      try {
        await hooks.stopServices()
        await shutdown()
      } catch (err) {
        await retryOnWinBusy(() => rm(stagingDir, { recursive: true, force: true })).catch(() => undefined)
        const state = await boot().catch(() => 'BROKEN' as const)
        if (state === 'READY') {
          await hooks.startServices().catch((startErr: unknown) => log.warn('停止服务失败后重新拉起服务失败', startErr))
        }
        throw err
      }

      const hadOriginal = existsSync(location.pgdata)
      const bakDir = `${location.pgdata}.bak.${Date.now()}`
      let movedOriginal = false
      let movedStaging = false
      try {
        if (hadOriginal) {
          await retryOnWinBusy(() => rename(location.pgdata, bakDir))
          movedOriginal = true
        }
        await retryOnWinBusy(() => rename(stagingDir, location.pgdata))
        movedStaging = true
        const state = await boot()
        if (state !== 'READY') {
          throw new BizError('DEPENDENCY_FAILED', '恢复后的图库数据库无法打开')
        }
        await reconcileRestoredFiles()
        await hooks.startServices()
      } catch (err) {
        log.error('备份恢复切换或重启失败，开始回滚原数据库', err)
        await shutdown().catch(() => undefined)
        if (movedStaging || (!movedOriginal && existsSync(location.pgdata))) {
          await retryOnWinBusy(() => rm(location.pgdata, { recursive: true, force: true })).catch(() => undefined)
        }
        if (movedOriginal && existsSync(bakDir) && !existsSync(location.pgdata)) {
          await retryOnWinBusy(() => rename(bakDir, location.pgdata)).catch((rbErr: unknown) =>
            log.error('回滚原数据库目录失败', rbErr)
          )
        }
        await retryOnWinBusy(() => rm(stagingDir, { recursive: true, force: true })).catch(() => undefined)
        const rollbackState = await boot().catch(() => 'BROKEN' as const)
        if (rollbackState === 'READY') {
          await hooks.startServices().catch((startErr: unknown) => log.warn('回滚后恢复服务失败', startErr))
        }
        if (err instanceof BizError) throw err
        throw new BizError('DEPENDENCY_FAILED', '恢复备份失败，已尝试回滚原图库数据')
      }

      await cleanupOldDataBackups(location.pgdata)
      log.info(`已从备份恢复数据库：${archivePath}`)
    })
  } finally {
    restoreInFlight = false
  }
}
