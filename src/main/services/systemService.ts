import { mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { CUSTOM_BACKGROUND_NAME, type AppSettings } from '@shared/settings'
import { BizError } from '../common/bizError'
import { getLogger } from '../common/logger'
import { clearThumbProtocolCache } from '../protocol/ltmProtocol'
import { findAllContentHashes } from '../repositories/imageRepository'
import { backupFileName, exportBackup, restoreBackupArchive, unlinkWithRetry, validateBackupArchive, writeAndClose } from './backupArchive'
import { openBmp } from './scan/bmpDecoder'
import { formatOfFile } from './scan/formats'
import { updateSettings } from './settingsService'
import { isAutoSnapshotFileName, listAutoSnapshots, rotateAutoSnapshot } from './snapshotService'

export {
  backupFileName,
  exportBackup,
  isAutoSnapshotFileName,
  listAutoSnapshots,
  restoreBackupArchive,
  rotateAutoSnapshot,
  validateBackupArchive
}

const log = getLogger('system')

// 缩略图文件名：内容哈希 + .webp
const THUMB_FILE = /^([0-9a-f]{64})\.webp$/
// 自定义背景图最长边（再大也看不出区别，只会占内存）
const BACKGROUND_MAX_EDGE = 2560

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
