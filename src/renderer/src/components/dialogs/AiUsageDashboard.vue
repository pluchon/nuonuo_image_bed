<template>
  <section class="set-dlg__group ai-usage" aria-label="用量统计">
    <div class="ai-usage__head">
      <h3 class="set-dlg__group-title ai-usage__title">用量统计</h3>

      <div class="ai-usage__tabs" role="tablist" aria-label="用量视图">
        <button type="button" role="tab" class="ai-usage__tab" :class="{ 'is-active': viewMode === 'heatmap' }" :aria-selected="viewMode === 'heatmap'" @click="switchView('heatmap')">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <rect x="4" y="4" width="6" height="6" rx="1.5" />
            <rect x="14" y="4" width="6" height="6" rx="1.5" />
            <rect x="4" y="14" width="6" height="6" rx="1.5" />
            <rect x="14" y="14" width="6" height="6" rx="1.5" fill="currentColor" fill-opacity="0.35" />
          </svg>
          <span>年度热力</span>
        </button>
        <button type="button" role="tab" class="ai-usage__tab" :class="{ 'is-active': viewMode === 'trend' }" :aria-selected="viewMode === 'trend'" @click="switchView('trend')">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
            <path d="M6 19v-7M12 19V5M18 19v-10" />
          </svg>
          <span>趋势柱图</span>
        </button>
        <button type="button" role="tab" class="ai-usage__tab" :class="{ 'is-active': viewMode === 'radar' }" :aria-selected="viewMode === 'radar'" @click="switchView('radar')">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
            <polygon points="12,3 20.5,9.2 17.3,19 6.7,19 3.5,9.2" />
            <circle cx="12" cy="12" r="2" fill="currentColor" />
          </svg>
          <span>效率雷达</span>
        </button>
      </div>
    </div>

    <p v-if="loadError" class="ai-usage__state">{{ loadError }}</p>
    <p v-else-if="loading && !stats" class="ai-usage__state">统计载入中...</p>

    <template v-else-if="stats">
      <div class="ai-usage__kpis">
        <div v-for="k in kpiCards" :key="k.label" class="ai-usage__kpi">
          <div class="ai-usage__kpi-top">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" :stroke-linejoin="k.round ? 'round' : undefined" aria-hidden="true">
              <circle v-if="k.circle" cx="12" cy="12" r="9" />
              <path :d="k.icon" />
            </svg>
            <span class="ai-usage__kpi-label">{{ k.label }}</span>
          </div>
          <strong class="ai-usage__kpi-val">{{ k.value }}</strong>
        </div>
      </div>

      <div ref="stageRef" class="ai-usage__stage" @mouseleave="clearHover">
        <!-- 1. 全年热力图 -->
        <div v-if="viewMode === 'heatmap'" :key="`heat-${selectedYear}-${animSeed}`" class="ai-usage__panel ai-usage__panel--heat">
          <div class="ai-usage__svg-wrap">
            <svg class="ai-usage__heat-svg" :viewBox="`0 0 ${heatmapLayout.width} ${heatmapLayout.height}`" role="img" :aria-label="`${selectedYear}年Token消耗热力图`">
              <text v-for="m in heatmapLayout.monthLabels" :key="m.x" :x="m.x" y="11" class="ai-usage__svg-axis">{{ m.label }}</text>
              <rect
                v-for="cell in heatmapLayout.cells"
                :key="cell.point.date"
                :x="cell.x"
                :y="cell.y"
                :width="HEAT_CELL"
                :height="HEAT_CELL"
                rx="1.8"
                class="ai-usage__heat-cell"
                :class="heatClass(cell.level)"
                :style="{ '--col-delay': `${Math.min(260, cell.col * 4)}ms` }"
                @mouseenter="onHeatHover($event, cell)"
              />
            </svg>
          </div>

          <div class="ai-usage__foot">
            <div class="ai-usage__year-switch" aria-label="年份切换">
              <button type="button" class="ai-usage__year-btn" :disabled="!canPrevYear" aria-label="上一年" @click="stepYear(-1)">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
              </button>
              <span class="ai-usage__year-label">{{ selectedYear }} 年</span>
              <button type="button" class="ai-usage__year-btn" :disabled="!canNextYear" aria-label="下一年" @click="stepYear(1)">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6" /></svg>
              </button>
            </div>

            <div class="ai-usage__legend">
              <span>少</span>
              <span v-for="lv in HEAT_LEVELS" :key="lv" class="ai-usage__legend-dot" :class="heatClass(lv)" />
              <span>多</span>
            </div>
          </div>
        </div>

        <!-- 2. 趋势堆叠柱图 -->
        <div v-else-if="viewMode === 'trend'" :key="`trend-${trendRange}-${animSeed}`" class="ai-usage__panel ai-usage__panel--trend">
          <svg class="ai-usage__bar-svg" :viewBox="`0 0 ${BAR_VB_W} ${BAR_VB_H}`" role="img" aria-label="Token消耗趋势堆叠柱状图">
            <g v-for="g in barLayout.gridLines" :key="g.y">
              <line :x1="BAR_LEFT" :x2="BAR_VB_W - BAR_RIGHT" :y1="g.y" :y2="g.y" class="ai-usage__grid-line" />
              <text :x="BAR_LEFT - 6" :y="g.y + 3.5" text-anchor="end" class="ai-usage__svg-axis">{{ g.label }}</text>
            </g>

            <g v-for="bar in barLayout.bars" :key="bar.point.key">
              <rect v-if="activeBarIndex === bar.index" :x="bar.slotX + 1" :y="BAR_TOP" :width="Math.max(2, bar.slotW - 2)" :height="BAR_PLOT_H" rx="3" class="ai-usage__bar-hoverbg" />
              <g class="ai-usage__bar-anim" :style="{ transformOrigin: `${bar.barX + bar.barW / 2}px ${BAR_TOP + BAR_PLOT_H}px`, '--bar-delay': `${Math.min(220, bar.index * 10)}ms` }">
                <rect v-if="bar.cachedH > 0" :x="bar.barX" :y="bar.cachedY" :width="bar.barW" :height="bar.cachedH" rx="1" class="ai-usage__seg-cached" />
                <rect v-if="bar.freshH > 0" :x="bar.barX" :y="bar.freshY" :width="bar.barW" :height="bar.freshH" rx="1" class="ai-usage__seg-fresh" />
                <rect v-if="bar.outH > 0" :x="bar.barX" :y="bar.outY" :width="bar.barW" :height="bar.outH" rx="1" class="ai-usage__seg-out" />
              </g>
              <text v-if="bar.showLabel" :x="bar.slotX + bar.slotW / 2" :y="BAR_VB_H - 5" text-anchor="middle" class="ai-usage__svg-axis">{{ bar.point.label }}</text>
              <rect :x="bar.slotX" :y="BAR_TOP" :width="bar.slotW" :height="BAR_PLOT_H" fill="transparent" class="ai-usage__hit-col" @mouseenter="onBarHover($event, bar)" />
            </g>
          </svg>

          <div class="ai-usage__foot">
            <div class="ai-usage__legend">
              <span v-for="item in TREND_LEGEND" :key="item.cls" class="ai-usage__legend-item">
                <i class="ai-usage__swatch" :class="item.cls" />{{ item.label }}
              </span>
            </div>

            <div class="ai-usage__range-links" role="tablist" aria-label="时间范围">
              <button
                v-for="opt in TREND_RANGES"
                :key="opt.key"
                type="button"
                role="tab"
                class="ai-usage__range-link"
                :class="{ 'is-active': trendRange === opt.key }"
                :aria-selected="trendRange === opt.key"
                @click="switchRange(opt.key)"
              >{{ opt.label }}</button>
            </div>
          </div>
        </div>

        <!-- 3. 5 轴效率雷达 + 3×2 场景分布 -->
        <div v-else :key="`radar-${animSeed}`" class="ai-usage__panel ai-usage__radar-grid">
          <div class="ai-usage__radar-wrap">
            <svg class="ai-usage__radar-svg" viewBox="0 0 228 200" role="img" aria-label="AI省流与效率五维雷达图">
              <polygon v-for="(pts, idx) in radarLayout.rings" :key="idx" :points="pts" class="ai-usage__radar-ring" />
              <line v-for="s in radarLayout.spokes" :key="s.axis.key" :x1="RADAR_CX" :y1="RADAR_CY" :x2="s.outer.x" :y2="s.outer.y" class="ai-usage__radar-spoke" />
              <circle :cx="RADAR_CX" :cy="RADAR_CY" r="2.2" class="ai-usage__radar-core" />
              <g class="ai-usage__radar-shape" :style="{ transformOrigin: `${RADAR_CX}px ${RADAR_CY}px` }">
                <polygon :points="radarLayout.polygonPoints" class="ai-usage__radar-area" />
                <circle v-for="s in radarLayout.spokes" :key="`dot-${s.axis.key}`" :cx="s.valPt.x" :cy="s.valPt.y" :r="activeRadarIndex === s.index ? 4.5 : 3.2" class="ai-usage__radar-dot" />
              </g>

              <g v-for="s in radarLayout.spokes" :key="`lbl-${s.axis.key}`">
                <text :x="s.labelPt.x" :y="s.labelPt.y + s.dy" :text-anchor="s.anchor" class="ai-usage__radar-lbl">{{ s.axis.label }}</text>
                <circle :cx="s.valPt.x" :cy="s.valPt.y" r="14" fill="transparent" class="ai-usage__hit-col" @mouseenter="onRadarHover($event, s.axis, s.index)" />
              </g>
            </svg>
          </div>

          <div class="ai-usage__kinds">
            <div v-if="kindGridRows.length === 0" class="ai-usage__kind-empty">暂无调用记录</div>
            <div v-for="(row, rIdx) in kindGridRows" :key="row.api" class="ai-usage__kind-row" @mouseenter="onKindHover($event, row)">
              <span class="ai-usage__kind-name">{{ row.label }}</span>
              <div class="ai-usage__kind-track">
                <div class="ai-usage__kind-fill" :style="{ width: `${Math.max(8, (row.totalTokens / maxKindTokens) * 100)}%`, '--row-delay': `${rIdx * 45}ms` }" />
              </div>
            </div>
          </div>
        </div>

        <!-- 统一毛玻璃 V 尖角浮层 -->
        <div v-if="popover" class="ai-usage__pop" :class="{ 'is-flipped': popover.flipped }" :style="{ left: `${popover.leftPx}px`, top: `${popover.topPx}px`, '--caret-offset': `${popover.caretOffsetPx}px` }">
          <div class="ai-usage__pop-title">
            <span>{{ popover.title }}</span>
            <strong v-if="popover.titleRight">{{ popover.titleRight }}</strong>
          </div>
          <div v-for="r in popover.rows" :key="r.label" class="ai-usage__pop-row">
            <span>{{ r.label }}</span>
            <strong>{{ r.value }}</strong>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>

<script lang="ts" src="./AiUsageDashboard.ts"></script>
<style lang="scss" scoped src="./AiUsageDashboard.scss"></style>
