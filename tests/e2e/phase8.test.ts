import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import type { Page } from 'playwright'
import { afterEach, describe, expect, it } from 'vitest'
import { closeLeftoverApps, freshCase, launchApp, setAppearance, shot } from './support/app'
import { importFolder } from './support/picker'

afterEach(async () => {
  await closeLeftoverApps()
})

const COLORS = ['#F6CDD8', '#D8CCEF', '#BFE3D6', '#EED3B3', '#BBD5EE']

// 生成一张纯色测试图
async function makeImage(file: string, i: number): Promise<void> {
  await sharp({ create: { width: 600 + i * 40, height: 420, channels: 3, background: COLORS[i] } })
    .jpeg({ quality: 90 })
    .toFile(file)
}

// 对话框里的一行
function row(page: Page, label: string) {
  return page.locator('.transfer-dlg__row').filter({ has: page.locator(`.transfer-dlg__label:text-is("${label}")`) })
}

function nav(page: Page, label: string) {
  return page.locator(`.side-nav__label:text-is("${label}")`)
}

describe('第八阶段：快捷键复制剪切粘贴与归入类目录', () => {
  it('Ctrl+X/V 剪切移动并撤销、Ctrl+C/V 跨目录及同目录生成副本、归入与更换类目录', async () => {
    const dirs = freshCase('phase8-transfer')
    const source = join(dirs.root, 'pics')
    mkdirSync(join(source, 'sub'), { recursive: true })
    mkdirSync(join(dirs.library, '猫猫'), { recursive: true })
    mkdirSync(join(dirs.library, '狗狗'), { recursive: true })
    for (let i = 0; i < 4; i++) {
      await makeImage(join(source, `pic-${i}.jpg`), i)
    }

    const { app, page } = await launchApp(dirs)
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('file:copyImage')
      ipcMain.handle('file:copyImage', () => ({ ok: true, data: null }))
    })
    await importFolder(app, page, source)
    await page.waitForSelector('.app-toast:has-text("扫描完成")', { timeout: 90_000 })
    await page.waitForFunction(() => document.querySelectorAll('.tile').length === 4)

    // 详情面板底部只有「复制图片」与「归入类目录…」，没有「···」更多按钮
    await page.click('.tile:has-text("pic-0.jpg")')
    await expect(page.locator('.detail-panel__act').count()).resolves.toBe(2)
    await expect(page.locator('.detail-panel__more').count()).resolves.toBe(0)

    // Ctrl+X 剪切 → 卡片呈虚化态 → 切到子目录 sub 按 Ctrl+V 粘贴移动 → 撤销挪回
    await page.keyboard.press('Control+x')
    await page.waitForSelector('.app-toast:has-text("已剪切图片")')
    await page.waitForSelector('.tile--cut:has-text("pic-0.jpg")')
    await page.locator('.side-nav__row').filter({ has: nav(page, 'pics') }).locator('.side-nav__caret').click()
    await nav(page, 'sub').click()
    await page.waitForSelector('.gallery__empty')
    await page.keyboard.press('Control+v')
    await page.waitForSelector('.app-toast:has-text("已移动 1 张到「sub」")')
    expect(existsSync(join(source, 'sub', 'pic-0.jpg'))).toBe(true)
    expect(existsSync(join(source, 'pic-0.jpg'))).toBe(false)
    await page.click('.app-toast__btn--undo')
    await page.waitForFunction(() => !document.querySelector('.app-toast__btn--undo'))
    await expect.poll(() => existsSync(join(source, 'pic-0.jpg'))).toBe(true)
    expect(existsSync(join(source, 'sub', 'pic-0.jpg'))).toBe(false)

    // Ctrl+C 复制 → 切到类目录「猫猫」连续 Ctrl+V 粘贴 3 次，生成 pic-1.jpg / pic-1-副本.jpg / pic-1-副本2.jpg
    await nav(page, 'pics').click()
    await page.waitForFunction(() => document.querySelectorAll('.tile').length === 4)
    await page.click('.tile:has-text("pic-1.jpg")')
    await page.keyboard.press('Control+c')
    await page.waitForSelector('.app-toast:has-text("已复制图片")')
    await nav(page, '猫猫').click()
    await page.waitForSelector('.gallery__empty')
    await page.keyboard.press('Control+v')
    await page.waitForSelector('.app-toast:has-text("已复制 1 张到「猫猫」")')
    await page.keyboard.press('Control+v')
    await expect.poll(() => existsSync(join(dirs.library, '猫猫', 'pic-1-副本.jpg'))).toBe(true)
    await page.keyboard.press('Control+v')
    await expect.poll(() => readdirSync(join(dirs.library, '猫猫')).sort()).toEqual([
      'pic-1-副本.jpg',
      'pic-1-副本2.jpg',
      'pic-1.jpg'
    ])
    // 撤销最后一次同目录副本粘贴
    await page.click('.app-toast__btn--undo')
    await expect.poll(() => readdirSync(join(dirs.library, '猫猫')).sort()).toEqual(['pic-1-副本.jpg', 'pic-1.jpg'])
    // 侧栏类目录计数跟着变
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.side-nav__item')].some(
        (e) => e.querySelector('.side-nav__label')?.textContent === '猫猫' && e.querySelector('.side-nav__count')?.textContent === '1'
      )
    )

    // 多选两张从 BatchPanel 点击「归入类目录…」归档到“猫猫”（含跳过已有或新增）
    await nav(page, 'pics').click()
    await page.waitForFunction(() => document.querySelectorAll('.tile').length === 4)
    await page.click('.tile:has-text("pic-2.jpg")')
    await page.click('.tile:has-text("pic-3.jpg")', { modifiers: ['Control'] })
    await expect(page.locator('.batch-panel__act').count()).resolves.toBe(2)
    await expect(page.locator('.batch-panel__act').allTextContents()).resolves.toEqual(['并排对比', '归入类目录…'])
    await page.click('.batch-panel__act--main')
    await page.waitForSelector('.transfer-dlg')
    await expect(page.locator('.transfer-dlg__title').textContent()).resolves.toBe('归入类目录…')
    await expect(page.locator('.transfer-dlg__group').count()).resolves.toBe(1)
    await row(page, '猫猫').click()
    await shot(page, 'archive-dialog-light')
    await page.click('.transfer-dlg__confirm')
    await page.waitForSelector('.app-toast:has-text("已归档 2 张到「猫猫」")')
    expect(existsSync(join(dirs.library, '猫猫', 'pic-2.jpg'))).toBe(true)
    expect(existsSync(join(dirs.library, '猫猫', 'pic-3.jpg'))).toBe(true)

    // 深色下：归入类目录… 与 更换类目录…，以及书签态变化（未归档 → 已归档）
    await setAppearance(page, 'dark')
    await nav(page, 'pics').click()
    await page.click('.tile:has-text("pic-0.jpg")')
    await expect(page.locator('.detail-panel__bookmark').textContent()).resolves.toContain('未归档')
    await expect(page.locator('.detail-panel__bookmark--archived').count()).resolves.toBe(0)
    await expect(page.locator('.detail-panel__act--main').textContent()).resolves.toBe('归入类目录…')
    await page.click('.detail-panel__act--main')
    await page.waitForSelector('.transfer-dlg')
    await expect(page.locator('.transfer-dlg__title').textContent()).resolves.toBe('归入类目录…')
    await row(page, '猫猫').click()
    await expect(page.locator('.transfer-dlg__confirm').textContent()).resolves.toContain('归入「猫猫」')
    await shot(page, 'archive-dialog-dark')
    await page.click('.transfer-dlg__confirm')
    await page.waitForSelector('.app-toast:has-text("已归档 1 张到「猫猫」")')
    expect(existsSync(join(dirs.library, '猫猫', 'pic-0.jpg'))).toBe(true)
    expect(existsSync(join(source, 'pic-0.jpg'))).toBe(true)

    await page.waitForSelector('.detail-panel__bookmark--archived')
    await expect(page.locator('.detail-panel__bookmark').textContent()).resolves.toContain('已归档')
    await expect(page.locator('.detail-panel__act--main').textContent()).resolves.toBe('更换类目录…')
    await page.click('.detail-panel__act--main')
    await page.waitForSelector('.transfer-dlg')
    await expect(page.locator('.transfer-dlg__title').textContent()).resolves.toBe('更换类目录…')
    await expect(row(page, '猫猫').locator('.transfer-dlg__note').textContent()).resolves.toBe('当前位置')
    await row(page, '狗狗').click()
    await expect(page.locator('.transfer-dlg__confirm').textContent()).resolves.toContain('换到「狗狗」')
    await page.click('.transfer-dlg__confirm')
    await page.waitForSelector('.app-toast:has-text("已换到「狗狗」")')
    expect(existsSync(join(dirs.library, '狗狗', 'pic-0.jpg'))).toBe(true)
    expect(existsSync(join(dirs.library, '猫猫', 'pic-0.jpg'))).toBe(false)
    expect(existsSync(join(source, 'pic-0.jpg'))).toBe(true)

    await app.close()
  })
})
