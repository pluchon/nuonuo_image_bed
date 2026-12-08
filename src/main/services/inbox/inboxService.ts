import { randomUUID } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { copyFile, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { clipboard, nativeImage, shell } from 'electron'
import type { InboxIngestItemVO, InboxIngestResultVO, InboxIngestStateVO } from '@shared/api'
import type { ScanFormat } from '@shared/settings'
import { BizError } from '../../common/bizError'
import { getLogger } from '../../common/logger'
import { bumpLibraryVersion } from '../../common/readCache'
import { retryOnWinBusy } from '../../common/winFs'
import { INBOX_POLICY } from '../../config/runtimePolicy'
import {
  findImageByHash,
  insertImageOrGet,
  THUMB_FAILED,
  THUMB_READY,
  updateImageAnalysis,
  type ImageEntity
} from '../../repositories/imageRepository'
import type { LibraryRootEntity } from '../../repositories/libraryRootRepository'
import { ensureInboxRoot, fillImageSourceIfEmpty, hasNormalInRoot, upsertInboxFileRow, writeAtomicWithSuffix, writeBufferToTmp } from '../inboxHome'
import { formatOfFile } from '../scan/formats'
import { hashBuffer, READ_ONCE_LIMIT } from '../scan/imageProbe'
import { hashFileInPool, probeAndAnalyzeInPool } from '../scan/mediaWorkerPool'
import { muteWhile } from '../scan/watchService'
import { getSettings } from '../settingsService'
import { fetchWebImage, type WebFetchFn } from './inboxWebIngest'

const log = getLogger('inbox')

export interface InboxConfig {
  thumbsDir: string
  inboxHomeOverride: string | null
  onState: (state: InboxIngestStateVO) => void
  prioritizeRating: (imageId: number) => Promise<void>
  readClipboardPng: () => Promise<Buffer | null> | Buffer | null
  openPath: (dir: string) => Promise<string>
  fetchWeb?: WebFetchFn
}

interface PendingIngestJob {
  item: InboxIngestItemVO
  fileName: string
  format: ScanFormat
  sourcePath?: string
  buffer?: Buffer
  sourceUrl?: string | null
}

async function readClipboardPngDefault(): Promise<Buffer | null> {
  const items = await clipboard.read()
  for (const item of items) {
    const mime = item.types.find((t) => t === 'image/png') ?? item.types.find((t) => t.startsWith('image/'))
    if (!mime) continue
    const blob = await item.getType(mime)
    if (!(blob instanceof Blob)) continue
    const buf = Buffer.from(await blob.arrayBuffer())
    if (mime === 'image/png') return buf
    const img = nativeImage.createFromBuffer(buf)
    if (!img.isEmpty()) return img.toPNG()
  }
  return null
}

const DEFAULT_CONFIG: InboxConfig = {
  thumbsDir: '',
  inboxHomeOverride: null,
  onState: () => undefined,
  prioritizeRating: async () => undefined,
  readClipboardPng: readClipboardPngDefault,
  openPath: (dir) => shell.openPath(dir)
}

let config: InboxConfig = { ...DEFAULT_CONFIG }
let queue: Promise<unknown> = Promise.resolve()
let pendingCount = 0
let state: InboxIngestStateVO = { active: false, total: 0, done: 0, skipped: 0, recent: [] }

export function configureInbox(next: Partial<InboxConfig>): void {
  config = { ...config, ...next }
}

export function resetInboxForTest(): void {
  config = { ...DEFAULT_CONFIG }
  queue = Promise.resolve()
  pendingCount = 0
  state = { active: false, total: 0, done: 0, skipped: 0, recent: [] }
}

export function getInboxState(): InboxIngestStateVO {
  return { ...state, recent: state.recent.map((item) => ({ ...item })) }
}

export async function whenInboxIdle(): Promise<void> {
  await queue
}

function emitState(): void {
  config.onState(getInboxState())
}

function upsertRecent(item: InboxIngestItemVO): void {
  const rest = state.recent.filter((r) => r.id !== item.id)
  state.recent = [{ ...item }, ...rest].slice(0, INBOX_POLICY.recentMax)
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

export function formatClipboardFilename(now = new Date()): string {
  const date = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`
  const time = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
  return `inbox_${date}_${time}.png`
}

function makeItem(fileName: string, format: ScanFormat): InboxIngestItemVO {
  const ext = extname(fileName)
  return {
    id: randomUUID(),
    nameNoExt: ext ? basename(fileName, ext) : fileName,
    format,
    hash: null,
    thumbReady: false,
    status: 'queued'
  }
}

function enqueueSerial<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task)
  queue = run.catch(() => undefined)
  return run
}

async function ensureAnalyzedImage(
  hash: string,
  destPath: string,
  format: ScanFormat,
  byteSize: number,
  existing: ImageEntity | undefined
): Promise<ImageEntity> {
  const thumbPath = config.thumbsDir ? join(config.thumbsDir, `${hash}.webp`) : ''
  const thumbExists = Boolean(thumbPath && existsSync(thumbPath))
  if (existing && existing.thumbReady === THUMB_READY && thumbExists) {
    if (existing.deleteState !== 0) {
      await updateImageAnalysis(existing.id, {
        width: existing.width,
        height: existing.height,
        exif: existing.exif,
        takenAt: existing.takenAt,
        thumbReady: THUMB_READY,
        dominantColors: existing.dominantColors
      })
      return { ...existing, deleteState: 0 }
    }
    return existing
  }
  const needThumb = thumbPath && !thumbExists ? thumbPath : null
  const { analysis } = await probeAndAnalyzeInPool(destPath, format, needThumb, READ_ONCE_LIMIT)
  const thumbReady = !needThumb || analysis.thumbnail ? THUMB_READY : THUMB_FAILED
  const dominantColors = analysis.dominantColors.length > 0 ? analysis.dominantColors : null
  const patch = {
    width: analysis.width,
    height: analysis.height,
    exif: analysis.exif,
    takenAt: analysis.takenAt,
    thumbReady,
    dominantColors
  }
  if (existing) {
    await updateImageAnalysis(existing.id, patch)
    return { ...existing, ...patch, deleteState: 0 }
  }
  return insertImageOrGet({ contentHash: hash, format, byteSize, ...patch })
}

async function processOneJob(
  job: PendingIngestJob,
  root: LibraryRootEntity
): Promise<{ outcome: 'added' | 'duplicate'; imageId: number }> {
  const hash = job.buffer
    ? hashBuffer(job.buffer)
    : await hashFileInPool(job.sourcePath!, READ_ONCE_LIMIT)
  job.item.hash = hash

  const existing = await findImageByHash(hash)
  if (existing && (await hasNormalInRoot(existing.id, root.id))) {
    if (job.sourceUrl) await fillImageSourceIfEmpty(existing.id, job.sourceUrl)
    job.item.thumbReady = existing.thumbReady === THUMB_READY
    job.item.status = 'duplicate'
    return { outcome: 'duplicate', imageId: existing.id }
  }

  const destPath = await muteWhile(() =>
    writeAtomicWithSuffix(root.path, job.fileName, (tmpPath) =>
      job.buffer
        ? writeBufferToTmp(tmpPath, job.buffer)
        : retryOnWinBusy(() => copyFile(job.sourcePath!, tmpPath, constants.COPYFILE_EXCL))
    )
  )
  const st = await stat(destPath)
  const img = await ensureAnalyzedImage(hash, destPath, job.format, st.size, existing)
  if (job.sourceUrl) await fillImageSourceIfEmpty(img.id, job.sourceUrl)
  await upsertInboxFileRow(img.id, root.id, basename(destPath), st.mtime)
  await config.prioritizeRating(img.id).catch(() => undefined)
  bumpLibraryVersion()

  job.item.thumbReady = img.thumbReady === THUMB_READY
  job.item.status = 'done'
  return { outcome: 'added', imageId: img.id }
}

async function runBatch(jobs: PendingIngestJob[], preSkipped: number): Promise<InboxIngestResultVO> {
  if (jobs.length === 0) {
    return { added: 0, duplicates: 0, skipped: preSkipped, failed: 0, imageIds: [] }
  }
  if (pendingCount === 0) {
    state = { active: true, total: 0, done: 0, skipped: 0, recent: state.recent }
  }
  pendingCount += jobs.length
  state.active = true
  state.total += jobs.length
  state.skipped += preSkipped
  for (const job of jobs.slice(-INBOX_POLICY.recentMax)) {
    upsertRecent(job.item)
  }
  emitState()

  return enqueueSerial(async () => {
    const result: InboxIngestResultVO = { added: 0, duplicates: 0, skipped: preSkipped, failed: 0, imageIds: [] }
    let root: LibraryRootEntity | null = null
    let rootError: string | undefined
    try {
      root = await ensureInboxRoot(config.inboxHomeOverride, true)
    } catch (err) {
      rootError = err instanceof Error ? err.message : String(err)
      log.warn('准备随手存目录失败', err)
    }

    for (const job of jobs) {
      job.item.status = 'processing'
      upsertRecent(job.item)
      emitState()
      try {
        if (!root) throw new Error(rootError || '随手存目录不可用')
        const res = await processOneJob(job, root)
        if (res.outcome === 'duplicate') {
          result.duplicates += 1
        } else {
          result.added += 1
          result.imageIds.push(res.imageId)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log.warn(`随手存摄入失败：${job.fileName}`, err)
        job.item.status = 'error'
        job.item.error = msg
        result.failed += 1
        result.error ??= msg
      } finally {
        state.done += 1
        pendingCount = Math.max(0, pendingCount - 1)
        if (pendingCount === 0) state.active = false
        upsertRecent(job.item)
        emitState()
      }
    }
    return result
  })
}

// 拖入或传入文件路径列表摄入随手存（仅按格式过滤，绕过 skipSmall 小图阈值）
export async function ingestFiles(rawPaths: unknown): Promise<InboxIngestResultVO> {
  if (!Array.isArray(rawPaths) || rawPaths.some((p) => typeof p !== 'string')) {
    throw new BizError('BAD_REQUEST', '文件路径列表不对')
  }
  const { scanFormats } = await getSettings()
  const jobs: PendingIngestJob[] = []
  let skipped = 0

  for (const raw of rawPaths) {
    const filePath = raw.trim()
    const format = filePath ? formatOfFile(filePath) : null
    if (!format || !scanFormats.includes(format)) {
      skipped += 1
      continue
    }
    const st = await stat(filePath).catch(() => null)
    if (!st || !st.isFile()) {
      skipped += 1
      continue
    }
    const fileName = basename(filePath)
    jobs.push({ fileName, format, sourcePath: filePath, item: makeItem(fileName, format) })
  }

  return runBatch(jobs, skipped)
}

// 从系统剪贴板读取图片摄入随手存
export async function ingestClipboard(): Promise<InboxIngestResultVO> {
  const buffer = await config.readClipboardPng()
  if (!buffer || buffer.length === 0) {
    return { added: 0, duplicates: 0, skipped: 0, failed: 0, imageIds: [], error: '剪贴板里没有图片' }
  }
  const fileName = formatClipboardFilename()
  return runBatch([{ fileName, format: 'PNG', buffer, item: makeItem(fileName, 'PNG') }], 0)
}

// 从网页图片 URL 或 data:image/... 落盘摄入随手存，并补写出处
export async function ingestUrl(rawUrl: unknown): Promise<InboxIngestResultVO> {
  try {
    const payload = await fetchWebImage(rawUrl, config.fetchWeb)
    const { scanFormats } = await getSettings()
    if (!scanFormats.includes(payload.format)) {
      return { added: 0, duplicates: 0, skipped: 1, failed: 0, imageIds: [] }
    }
    return runBatch(
      [
        {
          fileName: payload.fileName,
          format: payload.format,
          buffer: payload.buffer,
          sourceUrl: payload.sourceUrl,
          item: makeItem(payload.fileName, payload.format)
        }
      ],
      0
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { added: 0, duplicates: 0, skipped: 0, failed: 1, imageIds: [], error: msg }
  }
}

// 在系统文件管理器里打开随手存目录（不存在时先建好）
export async function openInboxFolder(): Promise<void> {
  const root = await ensureInboxRoot(config.inboxHomeOverride, true)
  if (!root) {
    throw new BizError('NOT_FOUND', '随手存目录暂时不可用')
  }
  const err = await config.openPath(root.path)
  if (err) {
    throw new BizError('DEPENDENCY_FAILED', `打不开文件夹：${err}`)
  }
}
