import { randomUUID } from 'node:crypto'
import type { Rectangle } from 'electron'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { getLogger } from '../common/logger'
import { retryOnWinBusySync } from '../common/winFs'

const log = getLogger('drop-dock')

export const DOCK_WIDTH = 120
export const DOCK_HEIGHT = 90
export const DOCK_MARGIN = 16

export interface DockPoint {
  x: number
  y: number
}

// 计算目标工作区右下角的默认 120x90 几何边界
export function computeDefaultDockBounds(workArea: Rectangle): Rectangle {
  const anchorRight = workArea.x + workArea.width - DOCK_MARGIN
  const anchorBottom = workArea.y + workArea.height - DOCK_MARGIN
  return {
    x: Math.round(anchorRight - DOCK_WIDTH),
    y: Math.round(anchorBottom - DOCK_HEIGHT),
    width: DOCK_WIDTH,
    height: DOCK_HEIGHT
  }
}

// 挑选中心点所在或最近的显示器工作区，并把浮窗完整钳制在其边界内
export function clampDockPosition(pos: DockPoint, workAreas: Rectangle[]): Rectangle | null {
  if (workAreas.length === 0 || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) {
    return null
  }
  const cx = pos.x + DOCK_WIDTH / 2
  const cy = pos.y + DOCK_HEIGHT / 2
  let target = workAreas.find(
    (area) => cx >= area.x && cx < area.x + area.width && cy >= area.y && cy < area.y + area.height
  )
  if (!target) {
    let bestDist = Number.POSITIVE_INFINITY
    for (const area of workAreas) {
      const clampedX = Math.max(area.x, Math.min(cx, area.x + area.width))
      const clampedY = Math.max(area.y, Math.min(cy, area.y + area.height))
      const dist = (cx - clampedX) ** 2 + (cy - clampedY) ** 2
      if (dist < bestDist) {
        bestDist = dist
        target = area
      }
    }
  }
  const area = target ?? workAreas[0]
  const maxX = area.x + Math.max(0, area.width - DOCK_WIDTH)
  const maxY = area.y + Math.max(0, area.height - DOCK_HEIGHT)
  return {
    x: Math.round(Math.max(area.x, Math.min(pos.x, maxX))),
    y: Math.round(Math.max(area.y, Math.min(pos.y, maxY))),
    width: DOCK_WIDTH,
    height: DOCK_HEIGHT
  }
}

export function loadDockPosition(file: string): DockPoint | null {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null) return null
    const data = raw as Record<string, unknown>
    if (typeof data.x !== 'number' || typeof data.y !== 'number') return null
    if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return null
    return { x: Math.round(data.x), y: Math.round(data.y) }
  } catch {
    return null
  }
}

export function saveDockPosition(file: string, pos: DockPoint | null): void {
  if (!pos) {
    try {
      retryOnWinBusySync(() => rmSync(file, { force: true }))
    } catch (err) {
      log.warn('清理悬浮窗自定义坐标失败', err)
    }
    return
  }
  const tmpFile = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpFile, JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }))
    retryOnWinBusySync(() => renameSync(tmpFile, file))
  } catch (err) {
    log.warn('保存悬浮窗坐标失败', err)
    try {
      rmSync(tmpFile, { force: true })
    } catch {
      // 忽略临时文件清理失败
    }
  }
}
