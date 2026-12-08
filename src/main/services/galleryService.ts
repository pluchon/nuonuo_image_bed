import { readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { clipboard, ClipboardItem, nativeImage, shell } from 'electron'
import sharp from 'sharp'
import type {
  DirCountVO,
  GalleryItemVO,
  GalleryListVO,
  GalleryQueryDTO,
  ImageDetailVO,
  ThumbState
} from '@shared/api'
import type { ScanFormat } from '@shared/settings'
import { BizError } from '../common/bizError'
import {
  getCachedGallery,
  getCachedImageDetail,
  getCachedOriginalPath,
  getCachedUntaggedDirs,
  getLibraryVersion,
  setCachedGallery,
  setCachedImageDetail,
  setCachedOriginalPath,
  setCachedUntaggedDirs,
  stableQueryKey
} from '../common/readCache'
import type { AiSearchFilter } from '../repositories/aiSearchRepository'
import { findPendingSummary } from '../repositories/aiResultRepository'
import {
  countUntaggedByDir,
  findFileLocation,
  findGalleryRows,
  findImageExtras,
  findImageRows,
  findRowsOfImages,
  type GalleryRow
} from '../repositories/galleryRepository'
import { THUMB_FAILED, THUMB_READY } from '../repositories/imageRepository'
import { findActiveRoots } from '../repositories/libraryRootRepository'
import { findTagsOfImage } from '../repositories/tagRepository'
import { categoryPathIndex } from './fileOps/categoryPaths'
import { categoryPaths } from './fileOps/folderOpsService'
import { compareNames, matchMore, RECENT_DAYS, sortItems, toFilter } from './galleryFilter'
import { DEFAULT_ROOT_TTL_MS, invalidateRootOnlineCache, offlineRoots } from './rootHealthCache'
import type { ExifInfo } from './scan/exifInfo'
import { formatOfFile } from './scan/formats'

export { compareNames, matchMore, RECENT_DAYS, DEFAULT_ROOT_TTL_MS, invalidateRootOnlineCache, offlineRoots }

// 缩略图状态
function thumbOf(ready: number): ThumbState {
  return ready === THUMB_READY ? 'READY' : ready === THUMB_FAILED ? 'FAILED' : 'PENDING'
}

// 显示的名字：起过名就用名字，否则用文件名
function nameOf(row: GalleryRow): string {
  return row.displayName ?? basename(row.relPath)
}

// 同一张图的多个位置里挑一个代表：正常且目录在线的优先，其次正常的，最后随便一个（按位置先后）
function pickRepresentative(rows: GalleryRow[], offline: Set<number>): GalleryRow {
  return (
    rows.find((r) => r.fileStatus === 'NORMAL' && !offline.has(r.rootId)) ??
    rows.find((r) => r.fileStatus === 'NORMAL') ??
    rows[0]
  )
}

// 一行转成网格项
function toItem(row: GalleryRow, offline: Set<number>): GalleryItemVO {
  return {
    imageId: row.imageId,
    fileId: row.fileId,
    name: nameOf(row),
    format: row.format as ScanFormat,
    width: row.width,
    height: row.height,
    byteSize: row.byteSize,
    hash: row.contentHash,
    thumb: thumbOf(row.thumbReady),
    missing: row.fileStatus === 'MISSING',
    offline: offline.has(row.rootId),
    isR18: row.isR18,
    tagged: row.tagged,
    importedAt: row.createTime.toISOString(),
    takenAt: row.takenAt ? row.takenAt.toISOString() : null,
    ...(row.dominantColors && row.dominantColors.length > 0 ? { dominantColors: row.dominantColors } : {}),
    ...(row.archived ? { archived: true } : {}),
    ...(row.hasPendingAi ? { hasPendingAi: true } : {})
  }
}

// “AI 建议”视图：按建议生成的先后排（后来的接在最后），带上建议放进的类目录（目录还不存在的标成新建）
async function withAiOrder(items: GalleryItemVO[]): Promise<GalleryItemVO[]> {
  const summary = await findPendingSummary()
  const existing = [...summary.values()].some((entry) => entry.dir) ? categoryPathIndex(await categoryPaths()) : new Map<string, string>()
  for (const item of items) {
    const target = summary.get(item.imageId)
    const dir = target?.dir
    const known = dir ? existing.get(dir.replaceAll('/', '\\').toLowerCase()) : null
    const isNew = dir ? !target?.existing && !known && !/[\\/]/.test(dir) : false
    const missing = dir ? !known && !isNew : false
    item.aiDir = dir ? { name: known ?? dir, isNew, ...(missing ? { missing: true } : {}) } : null
  }
  const first = (id: number): number => summary.get(id)?.firstId ?? Number.MAX_SAFE_INTEGER
  // 同一个目标目录的排在一起（界面按目录分组），组按组里最早的建议排
  const groupOf = (i: GalleryItemVO): string => i.aiDir?.name.toLowerCase() ?? ''
  const groupFirst = new Map<string, number>()
  for (const i of items) {
    groupFirst.set(groupOf(i), Math.min(groupFirst.get(groupOf(i)) ?? Number.MAX_SAFE_INTEGER, first(i.imageId)))
  }
  const rank = (i: GalleryItemVO): number => groupFirst.get(groupOf(i)) ?? Number.MAX_SAFE_INTEGER
  return items.sort((a, b) => rank(a) - rank(b) || first(a.imageId) - first(b.imageId) || a.imageId - b.imageId)
}

// 网格数据：按视图和条件查出图片，同一内容只出一张，按排序排好
export async function listGallery(query: GalleryQueryDTO): Promise<GalleryListVO> {
  const cacheKey = stableQueryKey(query)
  const cached = getCachedGallery(cacheKey)
  if (cached) {
    return cached
  }
  const version = getLibraryVersion()
  const now = new Date()
  const filter = await toFilter(query, now)
  const roots = await findActiveRoots()
  const offline = await offlineRoots(roots.map((r) => ({ rootId: r.id, rootPath: r.path })))
  const rows = await findGalleryRows({ ...filter, distinctByImage: true, offlineRootIds: [...offline] })
  // 更多筛选只在全部图片、R-18 图、类目录里生效（PG 已下推，此处保留做兜底）
  const more = query.view === 'all' || query.view === 'r18' || query.view === 'category' ? query.more : undefined
  const mapped = rows.map((row) => toItem(row, offline))
  const items = more ? mapped.filter((item) => matchMore(item, more, now)) : mapped
  const result: GalleryListVO =
    query.view === 'ai'
      ? { items: await withAiOrder(items) }
      : { items: query.sort === 'name' ? sortItems(items, query.sort) : items }
  if (getLibraryVersion() === version) {
    setCachedGallery(cacheKey, result)
  }
  return result
}

// 按给定顺序把图片 id 换成网格项（诺诺回复里的结果图）；已经删掉、没有位置的图跳过
export async function itemsOfImages(
  imageIds: number[],
  includeR18 = false,
  dirs?: AiSearchFilter['dirs'],
  includeOrganized = false
): Promise<GalleryItemVO[]> {
  const rows = await findRowsOfImages(imageIds, { includeR18, dirs, includeOrganized })
  const offline = await offlineRoots(rows)
  const byImage = new Map<number, GalleryRow[]>()
  for (const row of rows) {
    const list = byImage.get(row.imageId)
    if (list) {
      list.push(row)
    } else {
      byImage.set(row.imageId, [row])
    }
  }
  const out: GalleryItemVO[] = []
  for (const id of imageIds) {
    const list = byImage.get(id)
    if (list) {
      out.push(toItem(pickRepresentative(list, offline), offline))
    }
  }
  return out
}

// 删除、移动、复制作用到哪些文件：在源目录、类目录里只动这个目录（按“仅当前目录”开关）里的位置，
// 其他视图动这张图的全部位置。返回的行里标好目录是否找不到
export async function filesForAction(query: GalleryQueryDTO, imageIds: number[]): Promise<Array<GalleryRow & { offline: boolean }>> {
  const wanted = new Set(imageIds)
  let rows: GalleryRow[]
  if (query?.view === 'source' || query?.view === 'category' || query?.view === 'inbox') {
    const scope = await toFilter({ view: query.view, sourceId: query.sourceId, sub: query.sub, category: query.category, onlyHere: query.onlyHere, sort: 'new' })
    rows = (await findGalleryRows(scope)).filter((r) => wanted.has(r.imageId))
  } else {
    rows = await findRowsOfImages(imageIds)
  }
  const offline = await offlineRoots(rows, { fresh: true })
  return rows.map((r) => ({ ...r, offline: offline.has(r.rootId) }))
}

// “还没打标签”的目录筛选项：含未打标签图的源目录和顶层类目录
export async function listUntaggedDirs(): Promise<DirCountVO[]> {
  const cached = getCachedUntaggedDirs()
  if (cached) {
    return cached
  }
  const version = getLibraryVersion()
  // 源目录在前、类目录在后（和侧栏顺序一致）
  const rows = (await countUntaggedByDir()).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'SOURCE' ? -1 : 1))
  const result: DirCountVO[] = rows.map((r) =>
    r.kind === 'SOURCE'
      ? { dir: { kind: 'source', id: r.rootId }, label: r.name, count: r.n }
      : { dir: { kind: 'category', name: r.top }, label: r.top, count: r.n }
  )
  if (getLibraryVersion() === version) {
    setCachedUntaggedDirs(result)
  }
  return result
}

// 详情面板：一张图的信息和它在磁盘上的所有位置
export async function getImageDetail(imageId: number): Promise<ImageDetailVO> {
  if (!Number.isInteger(imageId)) {
    throw new BizError('BAD_REQUEST', '图片 id 不对')
  }
  const cached = getCachedImageDetail(imageId)
  if (cached) {
    return cached
  }
  const version = getLibraryVersion()
  const rows = await findImageRows(imageId)
  if (rows.length === 0) {
    throw new BizError('NOT_FOUND', '这张图已经不在图库里了')
  }
  const offline = await offlineRoots(rows)
  const rep = pickRepresentative(rows, offline)
  const [extras, tags] = await Promise.all([findImageExtras(imageId), findTagsOfImage(imageId)])
  const detail: ImageDetailVO = {
    ...toItem(rep, offline),
    r18ByModel: rep.isR18 && extras.ratingSource === 'MODEL' && !extras.r18Pending,
    exif: (extras.exif as ExifInfo | null) ?? null,
    displayName: rep.displayName,
    tags,
    hasLooked: extras.hasLooked || tags.length > 0,
    locations: rows.map((r) => ({
      fileId: r.fileId,
      rootKind: r.rootKind,
      rootName: r.rootName,
      relPath: r.relPath,
      path: join(r.rootPath, r.relPath),
      missing: r.fileStatus === 'MISSING',
      offline: offline.has(r.rootId)
    }))
  }
  if (getLibraryVersion() === version) {
    setCachedImageDetail(imageId, detail)
  }
  return detail
}

// 按文件 id 拼出绝对路径；路径由主进程按记录拼出，不接受界面传来的路径
async function filePathOf(fileId: number): Promise<string> {
  if (!Number.isInteger(fileId)) {
    throw new BizError('BAD_REQUEST', '文件 id 不对')
  }
  const loc = await findFileLocation(fileId)
  if (!loc) {
    throw new BizError('NOT_FOUND', '这个文件已经不在图库里了')
  }
  return join(loc.rootPath, loc.relPath)
}

// 大图用的原图路径：只给图库里正常的图片文件，其余返回 null（协议回 404）
export async function originalPathOf(fileId: number): Promise<string | null> {
  if (!Number.isSafeInteger(fileId)) {
    return null
  }
  const cached = getCachedOriginalPath(fileId)
  if (cached !== undefined) {
    return cached
  }
  const version = getLibraryVersion()
  const loc = await findFileLocation(fileId)
  const abs = loc ? join(loc.rootPath, loc.relPath) : null
  const result = abs && formatOfFile(abs) ? abs : null
  if (getLibraryVersion() === version) {
    setCachedOriginalPath(fileId, result)
  }
  return result
}

// 用系统默认程序打开文件（“无法预览”的图）
export async function openFileWithDefault(fileId: number): Promise<void> {
  const abs = await filePathOf(fileId)
  const err = await shell.openPath(abs)
  if (err) {
    throw new BizError('DEPENDENCY_FAILED', `打不开：${err}`)
  }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CLIPBOARD_WRITE_TIMEOUT_MS = 8_000
let clipboardWriteQueue: Promise<unknown> = Promise.resolve()

function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= PNG_MAGIC.length && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
}

async function encodeClipboardPng(abs: string): Promise<Buffer> {
  let raw: Buffer
  try {
    raw = await readFile(abs)
  } catch {
    throw new BizError('DEPENDENCY_FAILED', '原图读不到，没法复制')
  }
  if (isPngBuffer(raw)) {
    return raw
  }
  try {
    return await sharp(raw, { failOn: 'none' }).png({ compressionLevel: 1 }).toBuffer()
  } catch {
    const img = nativeImage.createFromBuffer(raw)
    if (img.isEmpty()) {
      throw new BizError('DEPENDENCY_FAILED', '这种格式没法复制成图片')
    }
    return img.toPNG()
  }
}

async function writeClipboardPng(png: Buffer): Promise<void> {
  const blob = new Blob([png as unknown as Uint8Array<ArrayBuffer>], { type: 'image/png' })
  const writePromise = clipboard.write([new ClipboardItem({ 'image/png': blob })])
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new BizError('DEPENDENCY_FAILED', '剪贴板正被其他程序占用，请稍后再试'))
    }, CLIPBOARD_WRITE_TIMEOUT_MS)
  })
  try {
    await Promise.race([writePromise, timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// 把一张图复制到剪贴板：PNG 直接透传，其余格式走 sharp 线程池异步转码，串行写入并防 Windows 剪贴板锁死
export async function copyImageToClipboard(fileId: number): Promise<void> {
  const abs = await filePathOf(fileId)
  const png = await encodeClipboardPng(abs)
  const run = clipboardWriteQueue.then(
    () => writeClipboardPng(png),
    () => writeClipboardPng(png)
  )
  clipboardWriteQueue = run.catch(() => undefined)
  await run
}

// 在资源管理器里打开文件所在的文件夹并选中它
export async function showFileInFolder(fileId: number): Promise<void> {
  const abs = await filePathOf(fileId)
  const exists = await stat(abs)
    .then(() => true)
    .catch(() => false)
  if (exists) {
    shell.showItemInFolder(abs)
    return
  }
  // 文件不见了就打开它原来所在的文件夹；文件夹也没有就报错
  const dir = join(abs, '..')
  const dirOk = await stat(dir)
    .then((s) => s.isDirectory())
    .catch(() => false)
  if (!dirOk) {
    throw new BizError('NOT_FOUND', `文件夹找不到：${dir}`)
  }
  const err = await shell.openPath(dir)
  if (err) {
    throw new BizError('DEPENDENCY_FAILED', `打不开文件夹：${err}`)
  }
}
