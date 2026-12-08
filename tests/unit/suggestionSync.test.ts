import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDatabase, getDatabase, openDatabase } from '../../src/main/db/client'
import { invalidateCategoryTree } from '../../src/main/services/fileOps/categoryPaths'
import { configureFileOps } from '../../src/main/services/fileOps/fileOpsService'
import { configureFolderOps, deleteCategoryFolder, renameCategoryFolder } from '../../src/main/services/fileOps/folderOpsService'
import { listGallery } from '../../src/main/services/galleryService'
import { hashFile } from '../../src/main/services/scan/imageProbe'

vi.mock('electron', () => ({
  clipboard: {},
  ClipboardItem: class {},
  nativeImage: {},
  shell: {},
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'test',
    encryptStringAsync: async () => Buffer.from('仅用于测试')
  }
}))

const sugg = await import('../../src/main/services/ai/suggestionService')
const organize = await import('../../src/main/services/ai/organizeService')

describe('AI 建议跟随类目录联动与本地重算', () => {
  let dir: string
  let sourceDir: string
  let categoryDir: string
  let binDir: string

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ltm-sugg-sync-'))
    sourceDir = join(dir, 'source')
    categoryDir = join(dir, 'category')
    binDir = join(dir, 'bin')
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(categoryDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    configureFolderOps(categoryDir)
    configureFileOps({ trash: async (p) => renameSync(p, join(binDir, `${Date.now()}-${Math.random()}`)), onDone: () => undefined })
    await openDatabase(join(dir, 'pgdata'), resolve('drizzle'))
    const { pg } = getDatabase()
    await pg.query(`INSERT INTO library_root (kind, name, path) VALUES ('SOURCE', 'src', $1)`, [sourceDir])
  })

  afterAll(async () => {
    configureFolderOps(null)
    invalidateCategoryTree()
    await closeDatabase()
    rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    const { pg } = getDatabase()
    invalidateCategoryTree()
    await pg.exec(`
      TRUNCATE ai_event, image_ai_result, image_tag, image_file, image RESTART IDENTITY CASCADE;
      DELETE FROM tag;
      DELETE FROM app_setting WHERE key = 'ai.organize.rules';
    `)
    for (const name of ['原神', '星穹铁道', '插画', '壁纸', '旧目录', '新目录']) {
      rmSync(join(categoryDir, name), { recursive: true, force: true })
    }
    const p1 = join(sourceDir, 'pic1.jpg')
    const p2 = join(sourceDir, 'pic2.jpg')
    writeFileSync(p1, 'fake-image-1')
    writeFileSync(p2, 'fake-image-2')
    const h1 = await hashFile(p1)
    const h2 = await hashFile(p2)
    await pg.query(
      `INSERT INTO image (content_hash, format, byte_size, width, height, thumb_ready, rating, rating_source, is_r18) VALUES
         ($1, 'JPG', 10, 800, 600, 1, 'GENERAL', 'MODEL', false),
         ($2, 'JPG', 10, 800, 600, 1, 'GENERAL', 'MODEL', false)`,
      [h1, h2]
    )
    await pg.exec(`
      INSERT INTO image_file (image_id, root_id, rel_path, mtime) VALUES
        (1, 1, 'pic1.jpg', now()),
        (2, 1, 'pic2.jpg', now());
    `)
  })

  it('类目录改名同步更新待确认 dir 建议前缀，删除后标为 missing', async () => {
    const { pg } = getDatabase()
    mkdirSync(join(categoryDir, '旧目录', '甘雨'), { recursive: true })
    await pg.exec(`
      INSERT INTO image_ai_result (image_id, kind, origin, model, result, field_status) VALUES
        (1, 'ORGANIZE', 'NONO', 'test', '{"dir":"旧目录\\\\甘雨","existing":true}', '{"dir":"PENDING"}');
    `)

    // 即使尚无 CATEGORY root 记录，改名也应同步迁移 PENDING dir 前缀
    const nextRel = await renameCategoryFolder({ kind: 'category', path: '旧目录' }, '新目录')
    expect(nextRel).toBe('新目录')

    const afterRename = await sugg.listSuggestions(1)
    expect(afterRename).toEqual([
      expect.objectContaining({ kind: 'dir', value: '新目录\\甘雨', isNew: false })
    ])
    expect(afterRename[0].missing).toBeUndefined()

    const listAfterRename = await listGallery({ view: 'ai', q: '', sort: 'new' })
    expect(listAfterRename.items[0].aiDir).toEqual({ name: '新目录\\甘雨', isNew: false })

    // 删除该子目录后，返回失效标记提示用户改目录
    await deleteCategoryFolder({ kind: 'category', path: '新目录\\甘雨' })
    const afterDelete = await sugg.listSuggestions(1)
    expect(afterDelete[0]).toMatchObject({ kind: 'dir', value: '新目录\\甘雨', isNew: false, missing: true })

    const listAfterDelete = await listGallery({ view: 'ai', q: '', sort: 'new' })
    expect(listAfterDelete.items[0].aiDir).toEqual({ name: '新目录\\甘雨', isNew: false, missing: true })
  })

  it('retargetSuggestionDir 批量改目标目录，并在目标多级目录不存在时拒绝', async () => {
    const { pg } = getDatabase()
    mkdirSync(join(categoryDir, '插画', '原神'), { recursive: true })
    await pg.exec(`
      INSERT INTO image_ai_result (image_id, kind, origin, model, result, field_status) VALUES
        (1, 'ORGANIZE', 'NONO', 'test', '{"dir":"旧目录","existing":false}', '{"dir":"PENDING"}'),
        (2, 'ORGANIZE', 'NONO', 'test', '{"dir":"旧目录","existing":false}', '{"dir":"PENDING"}');
    `)

    await expect(sugg.retargetSuggestionDir([1, 2], '不存在\\子目录')).rejects.toThrow('目标类目录不存在')

    const updated = await sugg.retargetSuggestionDir([1, 2], '插画/原神')
    expect(updated).toBe(2)

    const s1 = await sugg.listSuggestions(1)
    const s2 = await sugg.listSuggestions(2)
    expect(s1[0]).toMatchObject({ kind: 'dir', value: '插画\\原神', isNew: false })
    expect(s2[0]).toMatchObject({ kind: 'dir', value: '插画\\原神', isNew: false })
  })

  it('recomputePendingDirSuggestions 本地 0 token 对齐已有建议并补充新匹配', async () => {
    const { pg } = getDatabase()
    mkdirSync(join(categoryDir, '插画', '原神'), { recursive: true })
    mkdirSync(join(categoryDir, '壁纸'), { recursive: true })
    await pg.exec(`
      INSERT INTO tag (name, category_id) VALUES
        ('原神', (SELECT id FROM tag_category WHERE name = '作品' LIMIT 1)),
        ('壁纸', (SELECT id FROM tag_category WHERE name = '主题' LIMIT 1));
      INSERT INTO image_tag (image_id, tag_id, source, status) VALUES
        (1, (SELECT id FROM tag WHERE name = '原神'), 'MANUAL', 'ACCEPTED'),
        (2, (SELECT id FROM tag WHERE name = '壁纸'), 'MANUAL', 'ACCEPTED');
      INSERT INTO image_ai_result (image_id, kind, origin, model, result, field_status) VALUES
        (1, 'ORGANIZE', 'NONO', 'test', '{"dir":"旧目录","existing":false}', '{"dir":"PENDING"}');
    `)

    const res = await organize.recomputePendingDirSuggestions()
    expect(res).toEqual({ updated: 1, added: 1, unchanged: 0 })

    const s1 = await sugg.listSuggestions(1)
    const s2 = await sugg.listSuggestions(2)
    expect(s1[0]).toMatchObject({ kind: 'dir', value: '插画\\原神', isNew: false })
    expect(s2[0]).toMatchObject({ kind: 'dir', value: '壁纸', isNew: false })

    // 再次重算无变化时全部记为 unchanged
    const res2 = await organize.recomputePendingDirSuggestions()
    expect(res2).toEqual({ updated: 0, added: 0, unchanged: 2 })
  })
})
