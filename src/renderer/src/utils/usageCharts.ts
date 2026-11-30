import type {
  AiUsageDailyPoint,
  AiUsageKindRow,
  AiUsageRadarAxis,
  AiUsageSeriesPoint,
  AiUsageSummary
} from '@shared/api'

export type ViewMode = 'heatmap' | 'trend' | 'radar'
export type TrendRange = 'd7' | 'd15' | 'd30' | 'm6' | 'm12'

export interface PopoverRow {
  label: string
  value: string
}

export interface PopoverState {
  leftPx: number
  topPx: number
  flipped: boolean
  caretOffsetPx: number
  title: string
  titleRight?: string
  rows: PopoverRow[]
}

export interface BoxRect {
  left: number
  top: number
  width: number
  height: number
}

export interface HeatCell {
  col: number
  row: number
  x: number
  y: number
  level: 0 | 1 | 2 | 3 | 4
  point: AiUsageDailyPoint
}

export interface HeatmapLayout {
  cells: HeatCell[]
  monthLabels: Array<{ x: number; label: string }>
  width: number
  height: number
}

export interface StackedBarGeom {
  index: number
  point: AiUsageSeriesPoint
  slotX: number
  slotW: number
  barX: number
  barW: number
  cachedY: number
  cachedH: number
  freshY: number
  freshH: number
  outY: number
  outH: number
  topY: number
  showLabel: boolean
}

export interface BarLayout {
  bars: StackedBarGeom[]
  gridLines: Array<{ y: number; label: string }>
  yMax: number
}

export interface RadarSpoke {
  axis: AiUsageRadarAxis
  outer: { x: number; y: number }
  labelPt: { x: number; y: number }
  valPt: { x: number; y: number }
  anchor: 'middle' | 'start' | 'end'
  dy: number
  index: number
}

export interface RadarLayout {
  rings: string[]
  spokes: RadarSpoke[]
  polygonPoints: string
}

export const HEAT_PAD_LEFT = 4
export const HEAT_PAD_TOP = 18
export const HEAT_CELL = 8.4
export const HEAT_GAP = 2.4
export const HEAT_STEP = HEAT_CELL + HEAT_GAP

export const BAR_VB_W = 580
export const BAR_VB_H = 152
export const BAR_LEFT = 42
export const BAR_RIGHT = 10
export const BAR_TOP = 10
export const BAR_BOTTOM = 22
export const BAR_PLOT_W = BAR_VB_W - BAR_LEFT - BAR_RIGHT
export const BAR_PLOT_H = BAR_VB_H - BAR_TOP - BAR_BOTTOM

export const RADAR_CX = 114
export const RADAR_CY = 102
export const RADAR_R = 60

export function formatTokens(n: number): string {
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)}亿`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)}万`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

export function formatYuan(n: number): string {
  if (n <= 0) return '0.00'
  if (n < 0.01) return n.toFixed(4)
  if (n < 10) return n.toFixed(3)
  return n.toFixed(2)
}

export function formatLatency(ms: number): string {
  if (ms <= 0) return '0ms'
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.round(ms)}ms`
}

export function heatClass(level: 0 | 1 | 2 | 3 | 4): string {
  return `ai-usage__heat--${level}`
}

/** 计算年度热力图单元格坐标、强度等级与月份刻度 */
export function buildHeatmapLayout(points: AiUsageDailyPoint[]): HeatmapLayout {
  if (points.length === 0) {
    return { cells: [], monthLabels: [], width: 582, height: 100 }
  }
  const firstParts = points[0].date.split('-').map(Number)
  const firstDate = new Date(firstParts[0], firstParts[1] - 1, firstParts[2])
  const startOffset = (firstDate.getDay() + 6) % 7 // 周一=0 .. 周日=6
  const positiveValues = points.map((p) => p.totalTokens).filter((v) => v > 0)
  const maxVal = positiveValues.length > 0 ? Math.max(...positiveValues) : 0

  const cells: HeatCell[] = []
  const monthLabels: Array<{ x: number; label: string }> = []
  let lastMonth = ''
  let lastLabelX = -100

  points.forEach((pt, idx) => {
    const slot = startOffset + idx
    const col = Math.floor(slot / 7)
    const row = slot % 7
    const x = HEAT_PAD_LEFT + col * HEAT_STEP
    const y = HEAT_PAD_TOP + row * HEAT_STEP

    let level: 0 | 1 | 2 | 3 | 4 = 0
    if (pt.totalTokens > 0 || pt.calls > 0) {
      if (maxVal <= 0) {
        level = 1
      } else {
        const ratio = pt.totalTokens / maxVal
        if (ratio > 0.75) level = 4
        else if (ratio > 0.5) level = 3
        else if (ratio > 0.25) level = 2
        else level = 1
      }
    }

    cells.push({ col, row, x, y, level, point: pt })

    const monthKey = pt.date.slice(0, 7)
    const dayNum = Number(pt.date.slice(8, 10))
    if (monthKey !== lastMonth && (dayNum <= 7 || idx === 0)) {
      lastMonth = monthKey
      if (x - lastLabelX >= 32) {
        monthLabels.push({ x, label: `${Number(pt.date.slice(5, 7))}月` })
        lastLabelX = x
      }
    }
  })

  const totalCols = Math.ceil((startOffset + points.length) / 7)
  const width = Math.max(578, HEAT_PAD_LEFT + totalCols * HEAT_STEP + 4)
  const height = HEAT_PAD_TOP + 7 * HEAT_STEP + 4
  return { cells, monthLabels, width, height }
}

/** 计算堆叠趋势柱图柱体几何与 Y 轴网格线 */
export function buildBarLayout(list: AiUsageSeriesPoint[]): BarLayout {
  const count = list.length || 1
  const rawMax = list.reduce((acc, p) => Math.max(acc, p.cachedTokens + p.inputFreshTokens + p.outputTokens), 0)
  const yMax = rawMax > 0 ? Math.ceil(rawMax * 1.12) : 1000
  const slotW = BAR_PLOT_W / count
  const barW = Math.min(24, Math.max(6, slotW * 0.56))

  const bars: StackedBarGeom[] = list.map((pt, index) => {
    const slotX = BAR_LEFT + index * slotW
    const barX = slotX + (slotW - barW) / 2
    const baseBottom = BAR_TOP + BAR_PLOT_H
    const toH = (val: number) => (val <= 0 ? 0 : Math.max(1.5, (val / yMax) * BAR_PLOT_H))

    const cachedH = toH(pt.cachedTokens)
    const freshH = toH(pt.inputFreshTokens)
    const outH = toH(pt.outputTokens)
    const cachedY = baseBottom - cachedH
    const freshY = cachedY - freshH
    const outY = freshY - outH
    const topY = Math.min(cachedY, freshY, outY, baseBottom)

    const showLabel =
      count <= 12 ||
      (count === 15 ? index === 0 || index === 14 || index % 3 === 0 : index === 0 || index === count - 1 || index % 5 === 0)

    return {
      index,
      point: pt,
      slotX,
      slotW,
      barX,
      barW,
      cachedY,
      cachedH,
      freshY,
      freshH,
      outY,
      outH,
      topY,
      showLabel
    }
  })

  const gridLines = [0, 0.5, 1].map((frac) => ({
    y: BAR_TOP + BAR_PLOT_H * (1 - frac),
    label: frac === 0 ? '0' : formatTokens(Math.round(yMax * frac))
  }))

  return { bars, gridLines, yMax }
}

export function polarPoint(index: number, total: number, radius: number): { x: number; y: number } {
  const angle = -Math.PI / 2 + (index * 2 * Math.PI) / total
  return {
    x: RADAR_CX + radius * Math.cos(angle),
    y: RADAR_CY + radius * Math.sin(angle)
  }
}

/** 计算五轴效率雷达图背景环、轴线与多边形顶点 */
export function buildRadarLayout(axes: AiUsageRadarAxis[]): RadarLayout {
  const n = axes.length || 5
  const rings = [0.25, 0.5, 0.75, 1].map((frac) =>
    Array.from({ length: n }, (_, i) => {
      const p = polarPoint(i, n, RADAR_R * frac)
      return `${p.x.toFixed(1)},${p.y.toFixed(1)}`
    }).join(' ')
  )

  const spokes: RadarSpoke[] = axes.map((axis, i) => {
    const outer = polarPoint(i, n, RADAR_R)
    const labelPt = polarPoint(i, n, RADAR_R + 18)
    const valPt = polarPoint(i, n, RADAR_R * (Math.max(6, axis.value) / 100))
    const anchor: 'middle' | 'start' | 'end' =
      Math.abs(outer.x - RADAR_CX) < 8 ? 'middle' : outer.x > RADAR_CX ? 'start' : 'end'
    const dy = outer.y < RADAR_CY - 20 ? -2 : outer.y > RADAR_CY + 20 ? 8 : 3
    return { axis, outer, labelPt, valPt, anchor, dy, index: i }
  })

  const polygonPoints = spokes.map((s) => `${s.valPt.x.toFixed(1)},${s.valPt.y.toFixed(1)}`).join(' ')
  return { rings, spokes, polygonPoints }
}

export function buildHeatPopoverRows(pt: AiUsageDailyPoint): PopoverRow[] {
  return [
    { label: '缓存命中', value: formatTokens(pt.cachedTokens) },
    { label: '调用次数', value: `${pt.calls} 次` },
    { label: '估算费用', value: `¥${formatYuan(pt.estCostYuan)}` }
  ]
}

export function buildBarPopoverRows(pt: AiUsageSeriesPoint): PopoverRow[] {
  return [
    { label: '缓存命中', value: formatTokens(pt.cachedTokens) },
    { label: '新增输入', value: formatTokens(pt.inputFreshTokens) },
    { label: '模型输出', value: formatTokens(pt.outputTokens) },
    { label: '调用次数', value: `${pt.calls} 次` },
    { label: '估算费用', value: `¥${formatYuan(pt.estCostYuan)}` }
  ]
}

export function buildRadarHintRows(axis: AiUsageRadarAxis, summary: AiUsageSummary | undefined): PopoverRow[] {
  if (!summary) return [{ label: axis.label, value: axis.display }]
  switch (axis.key) {
    case 'cacheHit':
      return [
        { label: '云端命中', value: `${formatTokens(summary.cachedTokens)} / ${formatTokens(summary.inputTokens)}` },
        { label: '命中率', value: axis.display }
      ]
    case 'localHit':
      return [
        { label: '本地复用', value: `${summary.localHits.toLocaleString()} 次` },
        { label: '云端调用', value: `${summary.totalCalls.toLocaleString()} 次` }
      ]
    case 'batchRatio':
      return [
        { label: '半价批量', value: `${summary.batchCalls.toLocaleString()} / ${summary.totalCalls.toLocaleString()} 次` },
        { label: '占比', value: axis.display }
      ]
    case 'successRate':
      return [
        { label: '成功 / 总计', value: `${summary.successCalls} / ${summary.totalCalls}` },
        { label: '失败次数', value: `${summary.errorCalls} 次` }
      ]
    case 'costSaved':
      return [
        { label: '节省金额', value: `¥${formatYuan(summary.savedCostYuan)}` },
        { label: '节省比例', value: axis.display }
      ]
  }
}

export function buildKindPopoverRows(row: AiUsageKindRow): PopoverRow[] {
  return [
    { label: '调用次数', value: `${row.calls.toLocaleString()} 次` },
    { label: '平均耗时', value: formatLatency(row.avgLatencyMs) },
    { label: '总 Tokens', value: formatTokens(row.totalTokens) },
    { label: '估算费用', value: `¥${formatYuan(row.estCostYuan)}` }
  ]
}

/** 计算舞台内毛玻璃浮层的水平夹紧位置与上下翻转状态 */
export function computePopoverState(
  stageRect: BoxRect,
  anchorRect: BoxRect,
  title: string,
  rows: PopoverRow[],
  flipThreshold = 68,
  titleRight?: string
): PopoverState {
  const rawX = anchorRect.left + anchorRect.width / 2 - stageRect.left
  const rawTopY = anchorRect.top - stageRect.top
  const rawBottomY = anchorRect.top + anchorRect.height - stageRect.top

  const halfPopW = 92
  const clampedX = Math.min(Math.max(halfPopW, rawX), Math.max(halfPopW, stageRect.width - halfPopW))
  const caretOffsetPx = Math.min(Math.max(-68, rawX - clampedX), 68)
  const flipped = rawTopY < flipThreshold

  return {
    leftPx: clampedX,
    topPx: flipped ? rawBottomY + 8 : rawTopY - 8,
    flipped,
    caretOffsetPx,
    title,
    titleRight,
    rows
  }
}
