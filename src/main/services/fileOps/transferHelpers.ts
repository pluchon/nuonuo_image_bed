import { constants } from 'node:fs'
import { copyFile, stat, unlink } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'
import { BizError } from '../../common/bizError'
import { isWithin } from '../../common/pathUtil'
import { publishExclusive } from '../../common/publishFile'
import { retryOnWinBusy } from '../../common/winFs'
import { getDatabase } from '../../db/client'
import { updateOpToPath, type FileOpEntity } from '../../repositories/fileOpRepository'
import type { GalleryRow } from '../../repositories/galleryRepository'
import { findActiveRoots, type LibraryRootEntity } from '../../repositories/libraryRootRepository'
import { ensureCategoryRoot } from '../categoryHome'
import { verifyImageFile } from './fileOpRecovery'

// 重名时最多试到几号
const MAX_SUFFIX = 999

// 一个目标文件夹：它属于哪个图库目录、在里面的相对路径；不在图库里（“其他位置”）时 root 为空
export interface Target {
  abs: string
  root: LibraryRootEntity | null
  relDir: string
}

// 校验目标文件夹：必须现在存在。在某个源目录或类目录（或它们的子文件夹）里就是图库里的目标；
// 否则是“其他位置”：复制过去等于导出一份（图库不变），移动过去等于把这张图移出图库（名字和标签留着，撤销可挪回）
export async function resolveTarget(raw: unknown, categoryHomeOverride: string | null): Promise<Target> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new BizError('BAD_REQUEST', '目标目录不对')
  }
  const abs = resolve(raw)
  await ensureCategoryRoot(categoryHomeOverride)
  const roots = (await findActiveRoots()).filter((r) => isWithin(r.path, abs))
  // 嵌套时取最深的那个
  const root = roots.sort((a, b) => b.path.length - a.path.length)[0] ?? null
  const ok = await stat(abs)
    .then((s) => s.isDirectory())
    .catch(() => false)
  if (!ok) {
    throw new BizError('NOT_FOUND', `找不到目标目录：${abs}`)
  }
  return { abs, root, relDir: root ? relative(root.path, abs) : '' }
}

// 每张图挑一个来源位置：正常且目录在线的优先；指定优先类目录时先选类目录正常副本
export function pickSources(
  rows: Array<GalleryRow & { offline: boolean }>,
  preferCategorySource = false
): Array<GalleryRow & { offline: boolean }> {
  const byImage = new Map<number, Array<GalleryRow & { offline: boolean }>>()
  for (const r of rows.filter((x) => !x.offline)) {
    byImage.set(r.imageId, [...(byImage.get(r.imageId) ?? []), r])
  }
  return [...byImage.values()].map(
    (list) =>
      (preferCategorySource ? list.find((r) => r.rootKind === 'CATEGORY' && r.fileStatus === 'NORMAL') : undefined) ??
      list.find((r) => r.fileStatus === 'NORMAL') ??
      list[0]
  )
}

// 第 n 个候选文件名：a.jpg、a-副本.jpg、a-副本2.jpg、a-副本3.jpg……
export function candidate(dir: string, name: string, n: number): string {
  if (n === 1) {
    return join(dir, name)
  }
  const ext = extname(name)
  const suffix = n === 2 ? '-副本' : `-副本${n - 1}`
  return join(dir, `${basename(name, ext)}${suffix}${ext}`)
}

// 目标写入成功才移除源文件。
export async function moveExclusive(from: string, to: string): Promise<void> {
  await publishExclusive(from, to)
  await retryOnWinBusy(() => unlink(from))
}

// 在写入磁盘前记录候选路径。遇到同名文件时，先更新日志再尝试下一个名称。
export async function transferInto(op: FileOpEntity, dir: string): Promise<string> {
  await verifyImageFile(op.fromPath, op.contentHash)
  const name = basename(op.fromPath)
  const { db } = getDatabase()
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const to = candidate(dir, name, n)
    await updateOpToPath(db, op.id, to)
    try {
      if (op.opType === 'MOVE') await moveExclusive(op.fromPath, to)
      else await retryOnWinBusy(() => copyFile(op.fromPath, to, constants.COPYFILE_EXCL))
      return to
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
  }
  throw new Error('同名文件太多了')
}
