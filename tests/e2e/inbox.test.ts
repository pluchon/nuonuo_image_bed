import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { closeLeftoverApps, freshCase, launchApp } from './support/app'

sharp.cache(false)

afterEach(async () => {
  await closeLeftoverApps()
})

async function makeImage(file: string, color: string): Promise<void> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="100%" height="100%" fill="${color}"/><circle cx="320" cy="240" r="96" fill="#FFFFFF" fill-opacity="0.65"/></svg>`
  await sharp(Buffer.from(svg)).png().toFile(file)
}

describe('随手存（暂存箱）', () => {
  it('展示随手存/暂存箱入口，摄入文件后渲染网格并在归入类目录后标为已归档与暂存箱副本', async () => {
    const dirs = freshCase('inbox-flow')
    const dropDir = join(dirs.root, 'drop')
    mkdirSync(dropDir, { recursive: true })
    mkdirSync(join(dirs.library, '插画'), { recursive: true })

    const file1 = join(dropDir, 'sketch-01.png')
    const file2 = join(dropDir, 'sketch-02.png')
    await makeImage(file1, '#B8DFD2')
    await makeImage(file2, '#CFE3F5')

    const { app, page } = await launchApp(dirs, { LTM_E2E_HIDDEN: '1' })
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))

    // 1. 侧栏「随手存 / 暂存箱」入口
    const inboxSection = page.locator('.side-nav__card[aria-label="随手存"]')
    await inboxSection.waitFor()
    const inboxRow = inboxSection.locator('.side-nav__item', { hasText: '暂存箱' })
    await inboxRow.waitFor()
    expect(await inboxRow.locator('.side-nav__count').innerText()).toBe('0')

    // 2. 通过 window.api.inbox.ingestFiles 摄入两张图
    const ingestRes = await page.evaluate((paths) => window.api.inbox.ingestFiles(paths), [file1, file2])
    expect(ingestRes).toMatchObject({ ok: true, data: { added: 2, duplicates: 0, failed: 0 } })

    await expect.poll(() => inboxRow.locator('.side-nav__count').innerText(), { timeout: 15_000 }).toBe('2')

    // 3. 切到暂存箱视图，确认网格渲染 2 张卡片且此时均未归档
    await inboxRow.click()
    await expect.poll(() => page.locator('.image-grid .tile').count(), { timeout: 15_000 }).toBe(2)
    expect(await page.locator('.image-grid .tile--archived').count()).toBe(0)

    // 4. 选中第一张图，核对未归档时的 DetailPanel 位置与「诺诺AI」看一看文案
    await page.locator('.image-grid .tile').first().click()
    await page.locator('.detail-panel__bookmark').filter({ hasText: '未归档' }).waitFor()
    await page.locator('.detail-panel__loc-kind').filter({ hasText: '暂存箱' }).waitFor()
    await page.locator('.detail-panel__ai-btn', { hasText: '看一看' }).waitFor()

    // 5. 归入类目录「插画」，验证列表卡片出现 .tile--archived，DetailPanel 展示「暂存箱副本」与「看一看」
    await page.getByRole('button', { name: '归入类目录…' }).click()
    const transferDlg = page.getByRole('dialog', { name: '归入类目录…' })
    await transferDlg.waitFor()
    await transferDlg.locator('.transfer-dlg__row', { hasText: '插画' }).click()
    await transferDlg.locator('.transfer-dlg__confirm').click()
    await transferDlg.waitFor({ state: 'detached' })

    await expect.poll(() => page.locator('.image-grid .tile--archived').count(), { timeout: 15_000 }).toBe(1)
    await page.locator('.detail-panel__bookmark--archived').filter({ hasText: '已归档' }).waitFor()
    await page.locator('.detail-panel__loc-kind--cat').filter({ hasText: '类目录' }).waitFor()
    await page.locator('.detail-panel__path--copy .detail-panel__loc-kind').filter({ hasText: '暂存箱副本' }).waitFor()
    await page.locator('.detail-panel__ai-btn', { hasText: '看一看' }).waitFor()

    // 6. 验证设置弹窗「常规」中有 showDropDock 开关
    await page.locator('button[aria-label="设置"]').click()
    const setDlg = page.getByRole('dialog', { name: '设置' })
    await setDlg.waitFor()
    await setDlg.getByRole('tab', { name: '常规' }).click()
    const dockSwitch = setDlg.getByRole('switch', { name: '在屏幕右下角常驻显示「随手存」悬浮入口' })
    await dockSwitch.waitFor()
    expect(await dockSwitch.getAttribute('aria-checked')).toBe('true')
    await setDlg.getByRole('button', { name: '关闭' }).click()
    await setDlg.waitFor({ state: 'detached' })

    expect(errors).toEqual([])
    await app.close()
  }, 90_000)
})
