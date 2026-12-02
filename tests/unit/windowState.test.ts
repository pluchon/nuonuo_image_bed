import { describe, expect, it } from 'vitest'
import {
  centeredBoundsInWorkArea,
  fitToScreens,
  parseWindowBoundsEnv,
  parseWindowState,
  pickSecondaryWorkArea
} from '../../src/main/window/windowState'

const MAIN = { x: 0, y: 0, width: 1920, height: 1040 }
const SIDE = { x: 1920, y: 0, width: 1920, height: 1040 }

describe('窗口位置记忆', () => {
  it('格式不对、缺宽高时当没有', () => {
    expect(parseWindowState('')).toBeNull()
    expect(parseWindowState('{坏了')).toBeNull()
    expect(parseWindowState('null')).toBeNull()
    expect(parseWindowState('{"width":"1280","height":800}')).toBeNull()
  })

  it('太小的宽高抬到最小尺寸，没有位置时只记大小', () => {
    expect(parseWindowState('{"width":300,"height":200,"maximized":true}')).toEqual({ x: null, y: null, width: 960, height: 600, maximized: true })
  })

  it('在屏幕里的位置原样保留', () => {
    const s = { x: 100, y: 80, width: 1280, height: 820, maximized: false }
    expect(fitToScreens(s, [MAIN])).toEqual(s)
  })

  it('副屏拔掉后去掉位置，居中打开', () => {
    const s = { x: 2200, y: 100, width: 1280, height: 820, maximized: false }
    expect(fitToScreens(s, [SIDE, MAIN])).toEqual(s)
    expect(fitToScreens(s, [MAIN])).toEqual({ ...s, x: null, y: null })
  })

  it('只露出一条边的不算看得见', () => {
    const s = { x: 1900, y: 100, width: 1280, height: 820, maximized: false }
    expect(fitToScreens(s, [MAIN]).x).toBeNull()
  })

  it('上方显示器断开后，将仍露出一部分的窗口标题栏移回工作区', () => {
    const saved = { x: 120, y: -600, width: 1280, height: 820, maximized: false }
    expect(fitToScreens(saved, [MAIN])).toEqual({ ...saved, y: 0 })
  })

  it('横跨两块屏幕时按重叠面积最大的工作区恢复尺寸', () => {
    const smaller = { ...MAIN, width: 1000 }
    const second = { ...SIDE, x: 1000 }
    const saved = { x: 800, y: 60, width: 1300, height: 800, maximized: false }
    expect(fitToScreens(saved, [smaller, second])).toEqual(saved)
  })

  it('比屏幕还大的窗口缩到工作区以内', () => {
    const s = { x: 0, y: 0, width: 3000, height: 2000, maximized: false }
    expect(fitToScreens(s, [MAIN])).toMatchObject({ width: 1920, height: 1040 })
  })

  it('parseWindowBoundsEnv 解析环境变量并校验格式与最小尺寸', () => {
    expect(parseWindowBoundsEnv(undefined)).toBeNull()
    expect(parseWindowBoundsEnv('')).toBeNull()
    expect(parseWindowBoundsEnv('100,200,1280')).toBeNull()
    expect(parseWindowBoundsEnv('100,,1280,820')).toBeNull()
    expect(parseWindowBoundsEnv('a,0,1280,820')).toBeNull()
    expect(parseWindowBoundsEnv('0,0,0,820')).toBeNull()
    expect(parseWindowBoundsEnv('0,0,1280,-100')).toBeNull()

    expect(parseWindowBoundsEnv(' 1920, -100, 1280.4, 820.6 ')).toEqual({
      x: 1920,
      y: -100,
      width: 1280,
      height: 821
    })
    expect(parseWindowBoundsEnv('10,20,300,200')).toEqual({
      x: 10,
      y: 20,
      width: 960,
      height: 600
    })
  })

  it('pickSecondaryWorkArea 返回首个非主屏工作区，无副屏返回 null', () => {
    expect(pickSecondaryWorkArea([{ id: 1, workArea: MAIN }], 1)).toBeNull()
    expect(
      pickSecondaryWorkArea(
        [
          { id: 1, workArea: MAIN },
          { id: 2, workArea: SIDE }
        ],
        1
      )
    ).toEqual(SIDE)
  })

  it('centeredBoundsInWorkArea 按目标尺寸及边距在工作区内居中计算边界', () => {
    expect(centeredBoundsInWorkArea(SIDE)).toEqual({
      x: 2240,
      y: 110,
      width: 1280,
      height: 820
    })
    expect(centeredBoundsInWorkArea({ x: 1920, y: 0, width: 1280, height: 760 })).toEqual({
      x: 1944,
      y: 24,
      width: 1232,
      height: 712
    })
    expect(centeredBoundsInWorkArea({ x: -1080, y: 0, width: 1080, height: 1920 })).toEqual({
      x: -1056,
      y: 550,
      width: 1032,
      height: 820
    })
  })
})
