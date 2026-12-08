import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockClipboardWrite } = vi.hoisted(() => ({
  mockClipboardWrite: vi.fn<(items: unknown[]) => Promise<void>>(async () => undefined)
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '0.0.0', getPath: () => tmpdir() },
  clipboard: { read: async () => [], write: mockClipboardWrite },
  ClipboardItem: class {
    constructor(public items: Record<string, Blob>) {}
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
    createFromBuffer: () => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) })
  },
  shell: { trashItem: vi.fn(), openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() },
  net: { fetch: vi.fn() },
  utilityProcess: { fork: vi.fn() }
}))

import type { InboxIngestStateVO } from '../../src/shared/api'
import { bumpLibraryVersion } from '../../src/main/common/readCache'
import { setSavedCloudCredentials } from '../../src/main/config/cloudConfig'
import { resolveInboxHomeOverride } from '../../src/main/config/paths'
import { closeDatabase, getDatabase, openDatabase } from '../../src/main/db/client'
import { enqueueNewLookJobs } from '../../src/main/repositories/lookJobRepository'
import { relookManyImages } from '../../src/main/services/ai/reorganizeService'
import { configureFileOps, flushPendingDeletes } from '../../src/main/services/fileOps/fileOpsService'
import { cleanupArchivedSources, summarizeArchivedSources } from '../../src/main/services/fileOps/sourceCleanupService'
import { configureTransfer, copyImages } from '../../src/main/services/fileOps/transferService'
import { lockOf } from '../../src/main/services/folderService'
import { copyImageToClipboard, filesForAction, getImageDetail, listGallery, listUntaggedDirs } from '../../src/main/services/galleryService'
import { addTag, renameImage } from '../../src/main/services/imageEditService'
import {
  configureInbox,
  formatClipboardFilename,
  getInboxState,
  ingestClipboard,
  ingestFiles,
  ingestUrl,
  resetInboxForTest,
  whenInboxIdle
} from '../../src/main/services/inbox/inboxService'
import { extractDroppedImageUrl } from '../../src/renderer/src/utils/webImageDrop'
import { ensureInboxRoot, defaultInboxHome, inboxHomeOf } from '../../src/main/services/inboxHome'
import { addRoot, getOverview } from '../../src/main/services/libraryService'
import { configureScan, startScan, whenScanIdle } from '../../src/main/services/scan/scanService'
import { getSettings, updateSettings } from '../../src/main/services/settingsService'

let dir: string
let thumbsDir: string
let categoryHome: string
let inboxHome: string
let sourceDir: string
let dropDir: string
let binDir: string

const stateEvents: InboxIngestStateVO[] = []
const prioritizedIds: number[] = []
let mockClipboardPng: Buffer | null = null

async function makePng(color: string, width = 16, height = 16): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer()
}

async function makeWebp(color: string): Promise<Buffer> {
  return sharp({ create: { width: 16, height: 16, channels: 3, background: color } }).webp().toBuffer()
}

async function fakeTrash(path: string): Promise<void> {
  renameSync(path, join(binDir, `${Date.now()}-${Math.random()}`))
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ltm-inbox-'))
  thumbsDir = join(dir, 'thumbs')
  categoryHome = join(dir, 'library')
  inboxHome = join(dir, 'custom-inbox')
  sourceDir = join(dir, 'source')
  dropDir = join(dir, 'drop')
  binDir = join(dir, 'bin')

  for (const d of [thumbsDir, join(categoryHome, '插画'), sourceDir, dropDir, binDir]) {
    mkdirSync(d, { recursive: true })
  }

  await openDatabase(join(dir, 'pgdata'), resolve('drizzle'))
  configureScan({ thumbsDir, categoryHomeOverride: categoryHome })
  configureTransfer(categoryHome)
  configureFileOps({ trash: fakeTrash, onDone: () => undefined })
})

beforeEach(async () => {
  const { pg } = getDatabase()
  await pg.exec(`
    DELETE FROM ai_event;
    DELETE FROM ai_job;
    DELETE FROM image_ai_result;
    DELETE FROM image_tag;
    DELETE FROM tag_alias;
    DELETE FROM tag;
    DELETE FROM file_op;
    DELETE FROM file_op_batch;
    DELETE FROM image_file;
    DELETE FROM image;
    DELETE FROM library_root;
    DELETE FROM app_setting;
  `)
  rmSync(inboxHome, { recursive: true, force: true })
  rmSync(sourceDir, { recursive: true, force: true })
  rmSync(dropDir, { recursive: true, force: true })
  rmSync(categoryHome, { recursive: true, force: true })
  mkdirSync(join(categoryHome, '插画'), { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(dropDir, { recursive: true })

  stateEvents.length = 0
  prioritizedIds.length = 0
  mockClipboardPng = null
  mockClipboardWrite.mockClear()
  resetInboxForTest()
  configureInbox({
    thumbsDir,
    inboxHomeOverride: inboxHome,
    onState: (s) => stateEvents.push(s),
    prioritizeRating: async (id) => {
      prioritizedIds.push(id)
    },
    readClipboardPng: () => mockClipboardPng
  })
  bumpLibraryVersion()
})

afterEach(async () => {
  await whenInboxIdle()
  await whenScanIdle()
  await flushPendingDeletes()
})

afterAll(async () => {
  await whenInboxIdle()
  await whenScanIdle()
  await flushPendingDeletes()
  await closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

describe('随手存（暂存箱）核心流程', () => {
  it('按格式过滤并绕过 skipSmall 小图阈值，推送进度并保持 recent 最多 3 条', async () => {
    await updateSettings({ scanFormats: ['PNG', 'JPG'], skipSmall: '50' })
    const smallPng = join(dropDir, 'tiny.png')
    const filteredWebp = join(dropDir, 'ignored.webp')
    const nonImage = join(dropDir, 'note.txt')
    writeFileSync(smallPng, await makePng('#7A63C9'))
    writeFileSync(filteredWebp, await makeWebp('#3F8F7B'))
    writeFileSync(nonImage, 'hello')

    // 小图不到 50 KB 仍应摄入，WEBP 不在 scanFormats 里且 txt 非图片应被跳过
    expect(Buffer.byteLength(await makePng('#7A63C9'))).toBeLessThan(50 * 1024)
    const res = await ingestFiles([smallPng, filteredWebp, nonImage])
    expect(res.added).toBe(1)
    expect(res.skipped).toBe(2)
    expect(res.duplicates).toBe(0)
    expect(res.failed).toBe(0)
    expect(res.imageIds).toHaveLength(1)

    const imageId = res.imageIds[0]
    expect(prioritizedIds).toEqual([imageId])
    expect(existsSync(join(inboxHome, 'tiny.png'))).toBe(true)

    const detail = await getImageDetail(imageId)
    expect(existsSync(join(thumbsDir, `${detail.hash}.webp`))).toBe(true)
    expect(detail.locations[0]?.rootKind).toBe('INBOX')

    const ov = await getOverview(categoryHome)
    expect(ov.counts.inbox).toBe(1)

    // 再连入 3 张不同图片，recent 始终最多保留 3 条
    const batch2: string[] = []
    for (const [idx, color] of ['#C25B85', '#4A86C2', '#B8732E'].entries()) {
      const p = join(dropDir, `extra-${idx}.png`)
      writeFileSync(p, await makePng(color, 18 + idx, 18))
      batch2.push(p)
    }
    await ingestFiles(batch2)
    const finalState = getInboxState()
    expect(finalState.active).toBe(false)
    expect(finalState.recent).toHaveLength(3)
    expect(stateEvents.some((s) => s.active)).toBe(true)
    expect(stateEvents.at(-1)?.active).toBe(false)
  })

  it('不同内容同名触发 -副本 递增后缀，相同内容在暂存箱内哈希去重', async () => {
    const f1 = join(dropDir, 'a', 'photo.png')
    const f2 = join(dropDir, 'b', 'photo.png')
    const f3 = join(dropDir, 'c', 'photo.png')
    const fDupRenamed = join(dropDir, 'd', 'another-name.png')
    for (const d of ['a', 'b', 'c', 'd']) mkdirSync(join(dropDir, d), { recursive: true })

    const buf1 = await makePng('#7A63C9', 20, 20)
    const buf2 = await makePng('#3F8F7B', 22, 20)
    const buf3 = await makePng('#C25B85', 24, 20)
    writeFileSync(f1, buf1)
    writeFileSync(f2, buf2)
    writeFileSync(f3, buf3)
    writeFileSync(fDupRenamed, buf1)

    const r1 = await ingestFiles([f1, f2, f3])
    expect(r1.added).toBe(3)
    expect(existsSync(join(inboxHome, 'photo.png'))).toBe(true)
    expect(existsSync(join(inboxHome, 'photo-copy.png'))).toBe(true)
    expect(existsSync(join(inboxHome, 'photo-copy2.png'))).toBe(true)

    const rDup = await ingestFiles([fDupRenamed])
    expect(rDup).toEqual({ added: 0, duplicates: 1, skipped: 0, failed: 0, imageIds: [] })
    expect(existsSync(join(inboxHome, 'another-name.png'))).toBe(false)
    expect(getInboxState().recent[0]?.status).toBe('duplicate')
  })

  it('跨根目录复用 image 记录并共享标签与名称；归档后标 archived 并仅操作 INBOX 副本', async () => {
    const sharedBuf = await makePng('#4A86C2', 32, 24)
    const srcFile = join(sourceDir, 'origin.png')
    writeFileSync(srcFile, sharedBuf)
    await addRoot(sourceDir, categoryHome, inboxHome)
    await whenScanIdle()

    const srcList = await listGallery({ view: 'untagged', sort: 'new' })
    expect(srcList.items).toHaveLength(1)
    const imageId = srcList.items[0].imageId

    await renameImage(imageId, '星野爱')
    await addTag({ imageIds: [imageId], name: '偶像' })

    const dropCopy = join(dropDir, 'copy.png')
    writeFileSync(dropCopy, sharedBuf)
    const ingestRes = await ingestFiles([dropCopy])
    expect(ingestRes.added).toBe(1)
    expect(ingestRes.imageIds).toEqual([imageId])

    const detailBeforeArchive = await getImageDetail(imageId)
    expect(detailBeforeArchive.displayName).toBe('星野爱')
    expect(detailBeforeArchive.tags.map((t) => t.name)).toEqual(['偶像'])
    expect(detailBeforeArchive.hasLooked).toBe(true)
    expect(detailBeforeArchive.locations.map((l) => l.rootKind).sort()).toEqual(['INBOX', 'SOURCE'])

    const inboxBefore = await listGallery({ view: 'inbox', sort: 'new' })
    expect(inboxBefore.items).toHaveLength(1)
    expect(inboxBefore.items[0].archived).toBeUndefined()

    // 仅针对 INBOX 视图的 filesForAction 只能命中 INBOX 副本
    const actionRows = await filesForAction({ view: 'inbox', sort: 'new' }, [imageId])
    expect(actionRows).toHaveLength(1)
    expect(actionRows[0].rootKind).toBe('INBOX')

    // 复制到类目录后，暂存箱网格项标记 archived=true
    await copyImages({ view: 'inbox', sort: 'new' }, [imageId], [join(categoryHome, '插画')])
    const inboxAfter = await listGallery({ view: 'inbox', sort: 'new' })
    expect(inboxAfter.items[0].archived).toBe(true)
  })

  it('LTM_INBOX_HOME 隔离、默认英文路径、防重叠与全量扫描同步', async () => {
    expect(resolveInboxHomeOverride({ LTM_INBOX_HOME: inboxHome })).toBe(inboxHome)
    expect(resolveInboxHomeOverride({ LTM_INBOX_HOME: '   ' })).toBeNull()
    expect(defaultInboxHome()).toMatch(/[\\/]inbox$/)

    await ensureInboxRoot(inboxHome, true)
    expect(await inboxHomeOf(null)).toBe(inboxHome)

    // 禁止把随手存目录（或其子目录）当作源目录导入
    await expect(addRoot(inboxHome, categoryHome, inboxHome)).rejects.toThrow('随手存')
    expect(lockOf(inboxHome, categoryHome, [], inboxHome)).toBe('LIBRARY')
    expect(lockOf(dir, categoryHome, [], inboxHome)).toBe('HOLDS')

    // 外部手动放入随手存目录的文件在全量扫描时同步入库
    writeFileSync(join(inboxHome, 'manual.png'), await makePng('#5E5270', 24, 24))
    startScan(null)
    await whenScanIdle()

    const inboxList = await listGallery({ view: 'inbox', sort: 'new' })
    expect(inboxList.items.map((i) => i.name)).toEqual(['manual.png'])
    // countUntaggedByDir 不应把 INBOX 当成未打标签筛选目录
    expect(await listUntaggedDirs()).toEqual([])
  })

  it('sourceCleanupRepository 保护：all/source/images 不误删 INBOX 副本，仅 files 精确清理 INBOX 副本', async () => {
    const buf = await makePng('#B8732E', 24, 24)
    const p = join(dropDir, 'protect.png')
    writeFileSync(p, buf)
    const ingestRes = await ingestFiles([p])
    const imageId = ingestRes.imageIds[0]

    await copyImages({ view: 'inbox', sort: 'new' }, [imageId], [join(categoryHome, '插画')], { cleanupArchivedSource: true })
    const detail = await getImageDetail(imageId)
    const inboxLoc = detail.locations.find((l) => l.rootKind === 'INBOX')
    expect(inboxLoc).toBeDefined()

    // all / images 均不得命中 INBOX 副本
    expect(await summarizeArchivedSources({ kind: 'all' })).toEqual({ files: 0, images: 0, reclaimableBytes: 0, skippedOffline: 0 })
    expect(await cleanupArchivedSources({ kind: 'images', imageIds: [imageId] })).toEqual({
      batchId: null,
      files: 0,
      images: 0,
      skipped: 0,
      protectedUnverified: 0
    })
    expect(existsSync(inboxLoc!.path)).toBe(true)

    // 仅 scope.kind === 'files' 允许清理 INBOX 副本
    const cleaned = await cleanupArchivedSources({ kind: 'files', fileIds: [inboxLoc!.fileId] })
    expect(cleaned.files).toBe(1)
    await flushPendingDeletes()
    expect(existsSync(inboxLoc!.path)).toBe(false)
    expect((await getImageDetail(imageId)).locations.map((l) => l.rootKind)).toEqual(['CATEGORY'])
  })

  it('hasLooked 判断（排除 ORGANIZE、计入非 ORGANIZE 或已打标签）、剪贴板摄入与 showDropDock 设置校验', async () => {
    const p = join(dropDir, 'look-check.png')
    writeFileSync(p, await makePng('#7A63C9', 28, 28))
    const { imageIds } = await ingestFiles([p])
    const imageId = imageIds[0]

    expect((await getImageDetail(imageId)).hasLooked).toBe(false)

    const { pg } = getDatabase()
    await pg.query(
      `INSERT INTO image_ai_result (image_id, kind, model, result) VALUES ($1, 'ORGANIZE', 'test', '{}'::jsonb)`,
      [imageId]
    )
    bumpLibraryVersion()
    expect((await getImageDetail(imageId)).hasLooked).toBe(false)

    await pg.query(
      `INSERT INTO image_ai_result (image_id, kind, model, result) VALUES ($1, 'IDENTIFY', 'test', '{}'::jsonb)`,
      [imageId]
    )
    bumpLibraryVersion()
    expect((await getImageDetail(imageId)).hasLooked).toBe(true)

    // 剪贴板为空 vs 有 PNG 图
    const emptyClip = await ingestClipboard()
    expect(emptyClip.added).toBe(0)
    expect(emptyClip.error).toBe('剪贴板里没有图片')

    mockClipboardPng = await makePng('#3F8F7B', 30, 30)
    const clipRes = await ingestClipboard()
    expect(clipRes.added).toBe(1)
    const clipDetail = await getImageDetail(clipRes.imageIds[0])
    expect(clipDetail.name).toMatch(/^inbox_\d{8}_\d{6}\.png$/)
    expect(formatClipboardFilename(new Date(2026, 11, 6, 9, 5, 3))).toBe('inbox_20261206_090503.png')

    // showDropDock 设置默认 true 与布尔校验
    expect((await getSettings()).showDropDock).toBe(true)
    expect((await updateSettings({ showDropDock: false })).showDropDock).toBe(false)
    await expect(updateSettings({ showDropDock: 'yes' })).rejects.toThrow('不合法')

    // 全局随手存快捷键设置校验
    expect((await getSettings()).quickSaveHotkeyEnabled).toBe(false)
    expect((await getSettings()).quickSaveHotkey).toBe('CommandOrControl+Alt+V')
    const updatedKey = await updateSettings({ quickSaveHotkeyEnabled: true, quickSaveHotkey: 'CommandOrControl+Shift+S' })
    expect(updatedKey.quickSaveHotkeyEnabled).toBe(true)
    expect(updatedKey.quickSaveHotkey).toBe('CommandOrControl+Shift+S')
    await expect(updateSettings({ quickSaveHotkey: 'V' })).rejects.toThrow('不合法')
    await expect(updateSettings({ quickSaveHotkey: 'Ctrl+Alt+Tab' })).rejects.toThrow('不合法')
  })

  it('仅在暂存箱的图片隔离于后台自动看图与 AI 建议视图，多选 relookManyImages 正确统计并原位标记 hasPendingAi', async () => {
    const fOk = join(dropDir, 'ok.png')
    const fR18 = join(dropDir, 'r18.png')
    const fUnrated = join(dropDir, 'unrated.png')
    const fSource = join(sourceDir, 'src-auto.png')

    writeFileSync(fOk, await makePng('#7A63C9', 20, 20))
    writeFileSync(fR18, await makePng('#C25B85', 22, 22))
    writeFileSync(fUnrated, await makePng('#4A86C2', 24, 24))
    writeFileSync(fSource, await makePng('#3F8F7B', 28, 28))

    await addRoot(sourceDir, categoryHome, inboxHome)
    await whenScanIdle()

    const { imageIds } = await ingestFiles([fOk, fR18, fUnrated])
    const [okId, r18Id, unratedId] = imageIds

    const { pg } = getDatabase()
    const srcImgId = (await listGallery({ view: 'source', sourceId: (await getOverview(categoryHome)).sources[0].id, sort: 'new' })).items[0].imageId
    await pg.query(`UPDATE image SET rating_source = 'MODEL', rating = 'GENERAL' WHERE id = ANY($1::bigint[])`, [[srcImgId, okId]])
    await pg.query(`UPDATE image SET is_r18 = true, rating_source = 'MANUAL', rating = 'EXPLICIT' WHERE id = $1`, [r18Id])

    // 后台自动看图只能排入源目录图片，不得把暂存箱新图自动送看
    const autoCount = await enqueueNewLookJobs(new Date(0), 100)
    expect(autoCount).toBe(1)
    const autoJobs = await pg.query<{ image_id: number }>(`SELECT image_id FROM ai_job WHERE kind = 'LOOK' AND delete_state = 0`)
    expect(autoJobs.rows.map((r) => Number(r.image_id))).toEqual([srcImgId])

    // 主动多选看一看：okId 入队，R-18 和未分级计数准确，重复调用则计为 skippedOpen
    setSavedCloudCredentials({ dashscopeApiKey: 'test-key' })
    try {
      const first = await relookManyImages([okId, r18Id, unratedId])
      expect(first).toEqual({ enqueued: 1, skippedR18: 1, skippedUnrated: 1, skippedOpen: 0 })

      const second = await relookManyImages([okId, r18Id, unratedId])
      expect(second).toEqual({ enqueued: 0, skippedR18: 1, skippedUnrated: 1, skippedOpen: 1 })
    } finally {
      setSavedCloudCredentials({})
    }

    // 仅在暂存箱的图片产生了待审建议：只标记暂存箱列表项 hasPendingAi，绝不混入 AI 建议列表或侧栏计数
    await pg.query(
      `INSERT INTO image_ai_result (image_id, kind, model, result, field_status)
       VALUES ($1, 'IDENTIFY', 'test', '{"name":"小诺"}'::jsonb, '{"name":"PENDING"}'::jsonb)`,
      [okId]
    )
    bumpLibraryVersion()

    const ov = await getOverview(categoryHome)
    expect(ov.counts.aiSuggest).toBe(0)
    expect((await listGallery({ view: 'ai', sort: 'new' })).items).toEqual([])

    const inboxList = await listGallery({ view: 'inbox', sort: 'new' })
    expect(inboxList.items.find((i) => i.imageId === okId)?.hasPendingAi).toBe(true)
    expect(inboxList.items.find((i) => i.imageId === unratedId)?.hasPendingAi).toBeUndefined()
  })

  it('copyImageToClipboard 对 PNG 原样透传、对 JPEG/WebP 异步经 sharp 转 PNG 写入剪贴板', async () => {
    const pngBuf = await makePng('#7A63C9', 24, 24)
    const jpgBuf = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#C25B85' } }).jpeg().toBuffer()
    const pngFile = join(dropDir, 'raw-pass.png')
    const jpgFile = join(dropDir, 'convert.jpg')
    writeFileSync(pngFile, pngBuf)
    writeFileSync(jpgFile, jpgBuf)

    const res = await ingestFiles([pngFile, jpgFile])
    expect(res.added).toBe(2)

    const [pngImgId, jpgImgId] = res.imageIds
    const pngDetail = await getImageDetail(pngImgId)
    const jpgDetail = await getImageDetail(jpgImgId)

    await copyImageToClipboard(pngDetail.fileId)
    expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
    const call1 = mockClipboardWrite.mock.calls[0]?.[0] as Array<{ items: Record<string, Blob> }> | undefined
    const written1 = Buffer.from(await call1![0].items['image/png'].arrayBuffer())
    expect(written1.equals(pngBuf)).toBe(true)

    await copyImageToClipboard(jpgDetail.fileId)
    expect(mockClipboardWrite).toHaveBeenCalledTimes(2)
    const call2 = mockClipboardWrite.mock.calls[1]?.[0] as Array<{ items: Record<string, Blob> }> | undefined
    const written2 = Buffer.from(await call2![0].items['image/png'].arrayBuffer())
    expect(written2.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true)
  })

  it('网页图片拖入支持 data URL 与直链补写空出处，防盗链站点返回温和提示', async () => {
    const pngBuf = await makePng('#7A63C9', 24, 24)
    const dataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`

    // 验证 html/uri-list 提取逻辑
    const fakeDt = {
      getData: (type: string) =>
        type === 'text/html' ? '<img src="https://example.com/art/illust.png?size=full&amp;v=1">' : ''
    }
    expect(extractDroppedImageUrl(fakeDt)).toBe('https://example.com/art/illust.png?size=full&v=1')

    const dataRes = await ingestUrl(dataUrl)
    expect(dataRes.added).toBe(1)
    expect((await getImageDetail(dataRes.imageIds[0])).locations[0]?.rootKind).toBe('INBOX')

    // 直链拉取并自动写出处（不覆盖已有出处）
    const webPng = await makePng('#3F8F7B', 32, 32)
    configureInbox({
      fetchWeb: async (url) => {
        if (url.includes('forbidden')) {
          return new Response('Forbidden', { status: 403 })
        }
        if (url.includes('html-page')) {
          return new Response('<html>not image</html>', { status: 200, headers: { 'content-type': 'text/html' } })
        }
        return new Response(new Uint8Array(webPng), { status: 200, headers: { 'content-type': 'image/png' } })
      }
    })

    const urlRes = await ingestUrl('https://cdn.example.org/pic/cute-nono.png')
    expect(urlRes.added).toBe(1)
    const { pg } = getDatabase()
    const row = await pg.query<{ source: string | null }>(`SELECT source FROM image WHERE id = $1`, [urlRes.imageIds[0]])
    expect(row.rows[0]?.source).toBe('https://cdn.example.org/pic/cute-nono.png')

    // 已有出处时同图再拖不覆盖原出处
    const dupRes = await ingestUrl('https://mirror.example.org/other.png')
    expect(dupRes.duplicates).toBe(1)
    const rowAfter = await pg.query<{ source: string | null }>(`SELECT source FROM image WHERE id = $1`, [urlRes.imageIds[0]])
    expect(rowAfter.rows[0]?.source).toBe('https://cdn.example.org/pic/cute-nono.png')

    // 防盗链 403 / 非图片 HTML 返回克制友好提示
    const blockedRes = await ingestUrl('https://example.org/forbidden.png')
    expect(blockedRes.failed).toBe(1)
    expect(blockedRes.error).toBe('受站点保护，右键复制图片粘贴即可')

    const htmlRes = await ingestUrl('https://example.org/html-page')
    expect(htmlRes.failed).toBe(1)
    expect(htmlRes.error).toBe('受站点保护，右键复制图片粘贴即可')
  })
})
