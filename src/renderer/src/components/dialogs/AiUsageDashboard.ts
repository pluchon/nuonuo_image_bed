import { computed, defineComponent, onMounted, ref } from 'vue'
import type {
  AiUsageKindRow,
  AiUsageRadarAxis,
  AiUsageSeriesPoint,
  AiUsageStatsVO
} from '@shared/api'
import { fetchAiUsageStats } from '@/api/ai'
import {
  BAR_LEFT,
  BAR_PLOT_H,
  BAR_RIGHT,
  BAR_TOP,
  BAR_VB_H,
  BAR_VB_W,
  HEAT_CELL,
  RADAR_CX,
  RADAR_CY,
  buildBarLayout,
  buildBarPopoverRows,
  buildHeatPopoverRows,
  buildHeatmapLayout,
  buildKindPopoverRows,
  buildRadarHintRows,
  buildRadarLayout,
  computePopoverState,
  formatTokens,
  formatYuan,
  heatClass,
  type HeatCell,
  type PopoverRow,
  type PopoverState,
  type StackedBarGeom,
  type TrendRange,
  type ViewMode
} from '@/utils/usageCharts'

const HEAT_LEVELS = [0, 1, 2, 3, 4] as const

const TREND_LEGEND = [
  { cls: 'ai-usage__swatch--cached', label: '缓存命中' },
  { cls: 'ai-usage__swatch--fresh', label: '新增输入' },
  { cls: 'ai-usage__swatch--out', label: '模型输出' }
] as const

const TREND_RANGES: ReadonlyArray<{ key: TrendRange; label: string }> = [
  { key: 'd7', label: '7天' },
  { key: 'd15', label: '15天' },
  { key: 'd30', label: '30天' },
  { key: 'm6', label: '6个月' },
  { key: 'm12', label: '1年' }
]

interface KpiCard {
  label: string
  value: string
  icon: string
  round: boolean
  circle?: boolean
}

export default defineComponent({
  name: 'AiUsageDashboard',
  setup() {
    const stats = ref<AiUsageStatsVO | null>(null)
    const loading = ref(true)
    const loadError = ref('')
    const viewMode = ref<ViewMode>('heatmap')
    const trendRange = ref<TrendRange>('d7')
    const selectedYear = ref(new Date().getFullYear())
    const animSeed = ref(0)
    const stageRef = ref<HTMLElement | null>(null)
    const popover = ref<PopoverState | null>(null)
    const activeBarIndex = ref<number | null>(null)
    const activeRadarIndex = ref<number | null>(null)

    async function loadUsageStats(): Promise<void> {
      loading.value = true
      loadError.value = ''
      try {
        const data = await fetchAiUsageStats()
        stats.value = data
        if (data.availableYears.length && !data.availableYears.includes(selectedYear.value)) {
          selectedYear.value = data.availableYears[0]
        }
        animSeed.value += 1
      } catch (err) {
        loadError.value = err instanceof Error ? err.message : '用量读取失败'
      } finally {
        loading.value = false
      }
    }

    onMounted(() => {
      void loadUsageStats()
    })

    function switchView(next: ViewMode): void {
      viewMode.value = next
      popover.value = null
      activeBarIndex.value = null
      activeRadarIndex.value = null
      animSeed.value += 1
    }

    function switchRange(next: TrendRange): void {
      trendRange.value = next
      popover.value = null
      activeBarIndex.value = null
      animSeed.value += 1
    }

    function stepYear(delta: number): void {
      const years = stats.value?.availableYears ?? []
      const idx = years.indexOf(selectedYear.value)
      if (idx < 0) return
      const nextIdx = idx - delta
      if (nextIdx < 0 || nextIdx >= years.length) return
      selectedYear.value = years[nextIdx]
      popover.value = null
      animSeed.value += 1
    }

    const canPrevYear = computed(() => {
      const years = stats.value?.availableYears ?? []
      const idx = years.indexOf(selectedYear.value)
      return idx >= 0 && idx < years.length - 1
    })

    const canNextYear = computed(() => {
      const years = stats.value?.availableYears ?? []
      const idx = years.indexOf(selectedYear.value)
      return idx > 0
    })

    function clearHover(): void {
      popover.value = null
      activeBarIndex.value = null
      activeRadarIndex.value = null
    }

    const kpiCloudHit = computed(() => {
      const s = stats.value?.summary
      if (!s) return '0.0%'
      return `${(s.cloudHitRate * 100).toFixed(1)}%`
    })

    const kpiCards = computed<KpiCard[]>(() => {
      const s = stats.value?.summary
      if (!s) return []
      return [
        { label: '总 Tokens', value: formatTokens(s.totalTokens), icon: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z', round: false },
        { label: '估算费用', value: `¥${formatYuan(s.estCostYuan)}`, icon: 'M9.5 8.5L12 12l2.5-3.5M9 12.5h6M12 12v5', round: true, circle: true },
        { label: '云端缓存', value: kpiCloudHit.value, icon: 'M13 2L4 14h7l-1 8 9-12h-7l1-8z', round: true },
        { label: '调用次数', value: s.totalCalls.toLocaleString(), icon: 'M4 12h4l2.5-6 3 12L16 12h4', round: true }
      ]
    })

    const heatmapLayout = computed(() => {
      const points = stats.value?.heatmapByYear?.[selectedYear.value] ?? stats.value?.heatmap ?? []
      return buildHeatmapLayout(points)
    })

    const activeSeries = computed<AiUsageSeriesPoint[]>(() => {
      if (!stats.value) return []
      return stats.value.series[trendRange.value]
    })

    const barLayout = computed(() => buildBarLayout(activeSeries.value))
    const radarLayout = computed(() => buildRadarLayout(stats.value?.radar ?? []))
    const kindGridRows = computed(() => (stats.value?.byKind ?? []).slice(0, 6))
    const maxKindTokens = computed(() => Math.max(1, ...kindGridRows.value.map((r) => r.totalTokens)))

    function showPopoverAtClientPoint(
      anchorRect: { left: number; top: number; width: number; height: number },
      title: string,
      rows: PopoverRow[],
      flipThreshold = 68,
      titleRight?: string
    ): void {
      const stage = stageRef.value
      if (!stage) return
      popover.value = computePopoverState(stage.getBoundingClientRect(), anchorRect, title, rows, flipThreshold, titleRight)
    }

    function onHeatHover(event: MouseEvent, cell: HeatCell): void {
      const el = event.currentTarget as Element | null
      if (!el) return
      const pt = cell.point
      showPopoverAtClientPoint(el.getBoundingClientRect(), pt.date, buildHeatPopoverRows(pt), -56, formatTokens(pt.totalTokens))
    }

    function onBarHover(event: MouseEvent, bar: StackedBarGeom): void {
      activeBarIndex.value = bar.index
      const el = event.currentTarget as Element | null
      if (!el) return
      const pt = bar.point
      const rect = el.getBoundingClientRect()
      const topAnchorY = rect.top + (bar.topY / BAR_VB_H) * rect.height
      showPopoverAtClientPoint(
        { left: rect.left, top: topAnchorY, width: rect.width, height: 14 },
        pt.key,
        buildBarPopoverRows(pt),
        44,
        formatTokens(pt.totalTokens)
      )
    }

    function onRadarHover(event: MouseEvent, axis: AiUsageRadarAxis, index: number): void {
      activeRadarIndex.value = index
      const el = event.currentTarget as Element | null
      if (!el) return
      showPopoverAtClientPoint(el.getBoundingClientRect(), axis.label, buildRadarHintRows(axis, stats.value?.summary), 48)
    }

    function onKindHover(event: MouseEvent, row: AiUsageKindRow): void {
      const el = event.currentTarget as Element | null
      if (!el) return
      showPopoverAtClientPoint(el.getBoundingClientRect(), row.label, buildKindPopoverRows(row), 20)
    }

    return {
      BAR_LEFT,
      BAR_PLOT_H,
      BAR_RIGHT,
      BAR_TOP,
      BAR_VB_H,
      BAR_VB_W,
      HEAT_CELL,
      HEAT_LEVELS,
      RADAR_CX,
      RADAR_CY,
      TREND_LEGEND,
      TREND_RANGES,
      stats,
      loading,
      loadError,
      viewMode,
      trendRange,
      selectedYear,
      animSeed,
      stageRef,
      popover,
      activeBarIndex,
      activeRadarIndex,
      canPrevYear,
      canNextYear,
      kpiCards,
      heatmapLayout,
      barLayout,
      radarLayout,
      kindGridRows,
      maxKindTokens,
      heatClass,
      switchView,
      switchRange,
      stepYear,
      clearHover,
      onHeatHover,
      onBarHover,
      onRadarHover,
      onKindHover
    }
  }
})
