import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import sharp from 'sharp'
import type { AutoSnapshotVO } from '@shared/api'
import { CUSTOM_BACKGROUND_NAME, type AppSettings } from '@shared/settings'
import { BizError } from '../common/bizError'
import { getLogger } from '../common/logger'
import { publishExclusive } from '../common/publishFile'
import { atomicWriteFile, retryOnWinBusy } from '../common/winFs'
import { getDatabase } from '../db/client'
import * as schema from '../db/schema'
import { clearThumbProtocolCache } from '../protocol/ltmProtocol'
import { findAllContentHashes } from '../repositories/imageRepository'
import { runDatabaseRestore, type DatabaseLocation } from './databaseService'
import { updateSettings } from './settingsService'
import { openBmp } from './scan/bmpDecoder'
import { formatOfFile } from './scan/formats'

const gunzipAsync = promisify(gunzip)

const log = getLogger('system')

// 缩略图文件名：内容哈希 + .webp
const THUMB_FILE = /^([0-9a-f]{64})\.webp$/
// 自定义背景图最长边（再大也看不出区别，只会占内存）
const BACKGROUND_MAX_EDGE = 2560
// 文件被占用时重试几次、每次隔多久
const BUSY_RETRIES = 8
const BUSY_WAIT_MS = 250

// 一个文件夹里文件的总大小（只算第一层，缩略图是平铺的）
export async function folderBytes(dir: string): Promise<number> {
  const names = await readdir(dir).catch(() => [] as string[])
  let total = 0
  for (const name of names) {
    total += await stat(join(dir, name)).then(
      (s) => (s.isFile() ? s.size : 0),
      () => 0
    )
  }
  return total
}

// 清理缩略图缓存：删掉库里已经没有对应图片的缩略图（还在用的不动，免得网格变成占位要重新生成）
export async function cleanThumbCache(thumbsDir: string): Promise<{ removed: number; freedBytes: number }> {
  const keep = new Set(await findAllContentHashes())
  const names = await readdir(thumbsDir).catch(() => [] as string[])
  let removed = 0
  let freedBytes = 0
  for (const name of names) {
    const m = THUMB_FILE.exec(name)
    if (!m || keep.has(m[1])) {
      continue
    }
    const file = join(thumbsDir, name)
    try {
      const { size } = await stat(file)
      await unlink(file)
      removed++
      freedBytes += size
    } catch (err) {
      log.warn(`删除缩略图失败：${name}`, err)
    }
  }
  clearThumbProtocolCache()
  log.info(`清理缩略图缓存：删除 ${removed} 个，${freedBytes} 字节`)
  return { removed, freedBytes }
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

async function writeAndClose(file: FileHandle, bytes: Buffer): Promise<void> {
  try {
    await file.writeFile(bytes)
    await file.sync()
  } finally {
    await file.close()
  }
}

// 删一个文件；刚写好的文件可能正被杀毒软件扫描（EBUSY / EPERM / EACCES），隔一会儿再试几次
async function unlinkWithRetry(file: string, tries = BUSY_RETRIES): Promise<void> {
  const delays = Array.from({ length: Math.max(0, tries - 1) }, () => BUSY_WAIT_MS)
  try {
    await retryOnWinBusy(() => unlink(file), delays)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

const AUTO_SNAPSHOT_FILE = /^auto-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.tar\.gz$/
const AUTO_SNAPSHOT_GLOB = /^auto-.*\.tar\.gz$/
const DEFAULT_SNAPSHOT_KEEP = 3
const DEFAULT_SNAPSHOT_INTERVAL_MS = 24 * 3600 * 1000
const TAR_BLOCK_SIZE = 512
const TAR_CHECKSUM_OFFSET = 148
const TAR_CHECKSUM_LENGTH = 8
const INVALID_BACKUP_MESSAGE = '备份文件无效或已损坏'

export function isAutoSnapshotFileName(name: string): boolean {
  return AUTO_SNAPSHOT_FILE.test(name)
}

function autoSnapshotName(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `auto-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}.tar.gz`
}

function snapshotTimeMs(name: string, mtimeMs: number): number {
  const m = AUTO_SNAPSHOT_FILE.exec(name)
  if (!m) return mtimeMs
  const parsed = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime()
  return Number.isFinite(parsed) ? parsed : mtimeMs
}

interface SnapshotFileEntry {
  name: string
  timeMs: number
  byteSize: number
}

async function readAutoSnapshotEntries(snapshotsDir: string, strictPattern: boolean): Promise<SnapshotFileEntry[]> {
  const entries = await readdir(snapshotsDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [] as string[]
    throw err
  })
  const pattern = strictPattern ? AUTO_SNAPSHOT_FILE : AUTO_SNAPSHOT_GLOB
  const existing: SnapshotFileEntry[] = []
  for (const name of entries) {
    if (!pattern.test(name)) continue
    const info = await stat(join(snapshotsDir, name)).catch(() => null)
    if (!info || !info.isFile() || info.size <= 0) continue
    existing.push({ name, timeMs: snapshotTimeMs(name, info.mtimeMs), byteSize: info.size })
  }
  existing.sort((a, b) => b.timeMs - a.timeMs || b.name.localeCompare(a.name))
  return existing
}

// 列出有效自动快照，按时间倒序返回
export async function listAutoSnapshots(snapshotsDir: string): Promise<AutoSnapshotVO[]> {
  const entries = await readAutoSnapshotEntries(snapshotsDir, true)
  return entries.map((entry) => ({
    name: entry.name,
    createdAt: new Date(entry.timeMs).toISOString(),
    byteSize: entry.byteSize
  }))
}

// 定期自动快照轮转：清理残留 .tmp，间隔不足 minIntervalMs 时跳过，超出 keep 份时按时间清理最旧快照
export async function rotateAutoSnapshot(
  snapshotsDir: string,
  options?: { keep?: number; minIntervalMs?: number; now?: Date }
): Promise<string | null> {
  const keep = options?.keep ?? DEFAULT_SNAPSHOT_KEEP
  const minIntervalMs = options?.minIntervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS
  const now = options?.now ?? new Date()
  await mkdir(snapshotsDir, { recursive: true })
  const entries = await readdir(snapshotsDir)
  for (const name of entries) {
    if (name.endsWith('.tmp')) {
      await retryOnWinBusy(() => unlink(join(snapshotsDir, name))).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          log.warn(`清理临时快照失败：${name}`, err)
        }
      })
    }
  }
  const existing = await readAutoSnapshotEntries(snapshotsDir, false)
  const newest = existing[0]
  if (newest && now.getTime() - newest.timeMs < minIntervalMs) {
    return null
  }
  const { pg } = getDatabase()
  const dump = await pg.dumpDataDir('gzip')
  const bytes = Buffer.from(await dump.arrayBuffer())
  const filename = autoSnapshotName(now)
  const target = join(snapshotsDir, filename)
  await atomicWriteFile(target, bytes)
  const updated = [{ name: filename, timeMs: now.getTime(), byteSize: bytes.length }, ...existing.filter((item) => item.name !== filename)]
    .sort((a, b) => b.timeMs - a.timeMs || b.name.localeCompare(a.name))
  const stale = updated.slice(Math.max(0, keep))
  for (const item of stale) {
    await retryOnWinBusy(() => unlink(join(snapshotsDir, item.name))).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`清理旧快照失败：${item.name}`, err)
      }
    })
  }
  log.info(`已生成自动快照：${target}（保留 ${Math.min(updated.length, Math.max(0, keep))} 份）`)
  return target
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

// 删掉 backgrounds 里除了 keep 以外的旧背景图；还被占用的留到下次（换图或启动时）再删
export async function pruneBackgrounds(bgDir: string, keep: string | null): Promise<void> {
  const names = await readdir(bgDir).catch(() => [] as string[])
  await Promise.all(
    names
      .filter((name) => name !== keep && CUSTOM_BACKGROUND_NAME.test(name))
      .map((name) => unlinkWithRetry(join(bgDir, name)).catch((err: unknown) => log.warn(`旧背景图删不掉，下次再删：${name}`, err)))
  )
}

let backgroundSave: Promise<void> = Promise.resolve()

// 按选图顺序提交。数据库确认新文件后，才能清理仍在使用的旧背景。
export function importCustomBackground(source: string, bgDir: string, now = Date.now()): Promise<AppSettings> {
  const save = backgroundSave.then(() => saveBackground(source, bgDir, now))
  backgroundSave = save.then(() => undefined, () => undefined)
  return save
}

async function saveBackground(source: string, bgDir: string, now: number): Promise<AppSettings> {
  await mkdir(bgDir, { recursive: true })
  let bytes: Buffer
  try {
    const input = formatOfFile(source) === 'BMP' ? openBmp(await readFile(source)) : sharp(source, { limitInputPixels: 400_000_000 })
    if (!input) throw new Error('不支持或已损坏的 BMP')
    bytes = await input
      .rotate()
      .resize({ width: BACKGROUND_MAX_EDGE, height: BACKGROUND_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 86 })
      .toBuffer()
  } catch (err) {
    log.warn(`背景图读不了：${source}`, err)
    throw new BizError('BAD_REQUEST', '这张图读不了，换一张试试')
  }
  for (let stamp = now; ; stamp++) {
    const name = `custom-${stamp}.webp`
    const file = await open(join(bgDir, name), 'wx').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'EEXIST') return null
      throw err
    })
    if (!file) continue
    await writeAndClose(file, bytes)
    const settings = await updateSettings({ background: 'custom', customBackground: name })
    await pruneBackgrounds(bgDir, name)
    return settings
  }
}

// 开机自动启动只在正式使用（没设 LTM_DATA_DIR）时改系统登记，开发和测试不碰
export function canTouchLoginItem(env: NodeJS.ProcessEnv): boolean {
  return !env.LTM_DATA_DIR
}
