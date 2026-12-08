import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { and, eq, sql } from 'drizzle-orm'
import { BizError } from '../common/bizError'
import { isWithin } from '../common/pathUtil'
import { bumpLibraryVersion } from '../common/readCache'
import { retryOnWinBusy } from '../common/winFs'
import { INBOX_POLICY } from '../config/runtimePolicy'
import { getDatabase } from '../db/client'
import { image, imageFile } from '../db/schema'
import { insertImageFile, updateImageFileContent } from '../repositories/imageFileRepository'
import { findActiveRoots, findActiveRootsByKind, registerInboxRoot, type LibraryRootEntity } from '../repositories/libraryRootRepository'

// 随手存（暂存箱）默认位于数据库目录同级的 inbox 英文目录
export function defaultInboxHome(): string {
  return join(dirname(getDatabase().directory), 'inbox')
}

// 纯英文 ASCII 重名后缀：a.png、a-copy.png、a-copy2.png……
export function inboxCandidate(dir: string, name: string, n: number): string {
  if (n === 1) {
    return join(dir, name)
  }
  const ext = extname(name)
  const suffix = n === 2 ? '-copy' : `-copy${n - 1}`
  return join(dir, `${basename(name, ext)}${suffix}${ext}`)
}

export async function inboxHomeOf(override: string | null): Promise<string> {
  const [root] = await findActiveRootsByKind('INBOX')
  return root?.path ?? override ?? defaultInboxHome()
}

// 仅在首次写入随手存或主动打开目录时创建并登记唯一的 INBOX 根目录；离线时保留记录不重建
export async function ensureInboxRoot(override: string | null, create = false): Promise<LibraryRootEntity | null> {
  const [root] = await findActiveRootsByKind('INBOX')
  if (root && !create) return root
  const home = root?.path ?? override ?? defaultInboxHome()
  if (!root) {
    const others = (await findActiveRoots()).filter((r) => r.kind !== 'INBOX')
    if (others.some((r) => isWithin(r.path, home) || isWithin(home, r.path))) {
      throw new BizError('CONFLICT', `随手存位置与已有图库目录重叠：${home}`)
    }
    if (create) await mkdir(home, { recursive: true })
  }
  const online = await stat(home).then(
    (s) => s.isDirectory(),
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false
      throw err
    }
  )
  if (!online) {
    if (create) throw new BizError('NOT_FOUND', `随手存目录暂时不可用：${home}`)
    return null
  }
  if (root) return root
  const created = await registerInboxRoot(home)
  bumpLibraryVersion()
  return created
}

async function pathExists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    (err: NodeJS.ErrnoException) => err.code !== 'ENOENT'
  )
}

// 先写入同目录 .tmp 文件，再按 `-副本` 规则避让重名并原子 rename 落盘
export async function writeAtomicWithSuffix(
  dir: string,
  fileName: string,
  writeTmp: (tmpPath: string) => Promise<void>
): Promise<string> {
  const tmpPath = join(dir, `.inbox-${randomUUID()}.tmp`)
  try {
    await writeTmp(tmpPath)
    for (let n = 1; n <= INBOX_POLICY.maxSuffix; n++) {
      const dest = inboxCandidate(dir, fileName, n)
      if (await pathExists(dest)) continue
      await retryOnWinBusy(() => rename(tmpPath, dest))
      return dest
    }
    throw new Error('随手存同名文件太多了')
  } catch (err) {
    await retryOnWinBusy(() => rm(tmpPath, { force: true })).catch(() => undefined)
    throw err
  }
}

export async function writeBufferToTmp(tmpPath: string, data: Buffer): Promise<void> {
  const handle = await open(tmpPath, 'wx')
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function hasNormalInRoot(imageId: number, rootId: number): Promise<boolean> {
  const { db } = getDatabase()
  const [row] = await db
    .select({ id: imageFile.id })
    .from(imageFile)
    .where(and(eq(imageFile.imageId, imageId), eq(imageFile.rootId, rootId), eq(imageFile.deleteState, 0), eq(imageFile.status, 'NORMAL')))
    .limit(1)
  return row !== undefined
}

export async function upsertInboxFileRow(imageId: number, rootId: number, relPath: string, mtime: Date): Promise<void> {
  const { db } = getDatabase()
  const [existingLoc] = await db
    .select({ id: imageFile.id })
    .from(imageFile)
    .where(and(eq(imageFile.rootId, rootId), eq(imageFile.deleteState, 0), sql`lower(${imageFile.relPath}) = lower(${relPath})`))
    .limit(1)
  if (existingLoc) {
    await updateImageFileContent(existingLoc.id, { imageId, relPath, mtime })
  } else {
    await insertImageFile({ imageId, rootId, relPath, mtime })
  }
}

// 网页拖图成功时仅补写空出处，不覆盖已有出处
export async function fillImageSourceIfEmpty(imageId: number, sourceUrl: string): Promise<void> {
  if (!sourceUrl) return
  const { db } = getDatabase()
  await db
    .update(image)
    .set({ source: sourceUrl })
    .where(and(eq(image.id, imageId), sql`(${image.source} is null or ${image.source} = '')`))
}
