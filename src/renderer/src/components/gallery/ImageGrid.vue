<template>
  <div class="image-grid-wrap">
    <div ref="gridRef" class="image-grid nn-noscroll" :style="{ '--charge-ms': `${chargeDurationMs}ms` }" @wheel="onWheel" @mousemove.capture="onGridMove">
      <section
        v-for="(g, gi) in groups"
        :key="g.key"
        class="image-grid__group"
        :data-month="g.key"
      >
        <div v-if="g.timeline" class="image-grid__head">
          <span class="image-grid__bar" aria-hidden="true" />
          <button
            class="image-grid__fold-btn"
            type="button"
            :aria-expanded="!isVisuallyCollapsed(g)"
            :aria-label="isVisuallyCollapsed(g) ? `展开 ${g.label}` : `收起 ${g.label}`"
            @click="toggleCollapse(g)"
          >
            <span class="image-grid__fold" :class="{ 'image-grid__fold--open': !isVisuallyCollapsed(g) }" aria-hidden="true">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
            </span>
            <h3 class="image-grid__title">{{ g.label }}</h3>
          </button>
          <svg class="image-grid__star" width="10" height="10" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 1.5l2.3 8.2 8.2 2.3-8.2 2.3-2.3 8.2-2.3-8.2L1.5 12l8.2-2.3z" /></svg>
          <span class="image-grid__dash" aria-hidden="true" />
          <button
            class="image-grid__all"
            :class="{
              'image-grid__all--on': groupSelectionState(g) === 'all',
              'image-grid__all--partial': groupSelectionState(g) === 'partial'
            }"
            type="button"
            role="checkbox"
            :aria-checked="groupSelectionState(g) === 'all' ? 'true' : groupSelectionState(g) === 'partial' ? 'mixed' : 'false'"
            :aria-label="groupSelectionState(g) === 'all' ? '取消选择' : '选择本月'"
            @click="gallery.toggleGroup(g.ids)"
          >
            {{ groupSelectionState(g) === 'all' ? '✓' : groupSelectionState(g) === 'partial' ? '−' : '' }}
          </button>
          <span class="image-grid__count">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3" /><circle cx="9" cy="9" r="2" /><path d="M21 15l-5-5L5 21" /></svg>{{ g.ids.length }} 张
          </span>
        </div>
        <!-- “AI 建议”视图：按建议放进的类目录分组，组头可折叠、改目录与全部采用 -->
        <div v-else-if="g.aiDir" class="image-grid__head image-grid__head--dir">
          <span class="image-grid__bar" aria-hidden="true" />
          <button
            class="image-grid__fold-btn"
            type="button"
            :aria-expanded="!isVisuallyCollapsed(g)"
            :aria-label="isVisuallyCollapsed(g) ? `展开 ${g.label}` : `收起 ${g.label}`"
            @click="toggleCollapse(g)"
          >
            <span class="image-grid__fold" :class="{ 'image-grid__fold--open': !isVisuallyCollapsed(g) }" aria-hidden="true">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
            </span>
            <h3 class="image-grid__title">{{ g.label }}</h3>
          </button>
          <span v-if="g.aiDir.missing" class="image-grid__missing">目录已失效</span>
          <span v-else-if="g.aiDir.isNew" class="image-grid__new">新建</span>
          <span class="image-grid__dash" aria-hidden="true" />
          <div class="image-grid__dir-acts">
            <span class="image-grid__count image-grid__count--plain">{{ g.ids.length }} 张</span>
            <template v-if="g.aiDir.name">
              <span class="image-grid__sep" aria-hidden="true" />
              <button
                class="image-grid__retarget"
                type="button"
                data-dir-picker-trigger="true"
                :aria-expanded="retargetKey === g.key"
                :disabled="suggest.busy"
                @click="toggleRetarget(g, $event)"
              >
                改目录
              </button>
            </template>
            <span class="image-grid__sep" aria-hidden="true" />
            <button class="image-grid__accept" type="button" :disabled="suggest.busy" @click="suggest.decide(g.ids, true)">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>全部采用
            </button>
          </div>
        </div>

        <div
          v-if="!g.collapsed"
          class="image-grid__shutter"
          :class="{ 'image-grid__shutter--zero': isShutterZero(g.key) }"
        >
          <div
            class="image-grid__canvas"
            :style="{ position: 'relative', height: `${g.canvasHeightPx}px` }"
          >
          <GridRow
            v-for="(row, rowIdx) in visibleRowsByGroup[gi]"
            :key="row.rowIndex"
            :data-first-id="row.firstId"
            :style="{ '--image-height': row.imageHeight, transform: `translate3d(0, ${row.offsetInGroup}px, 0)` }"
          >
            <button
              v-for="t in row.tiles"
              :key="t.id"
              class="tile"
              :class="{
                'tile--on': gallery.isSelected(t.id),
                'tile--multi': gallery.multi,
                'tile--cut': transfer.cutSet.has(t.id),
                'tile--archived': gallery.isInbox && item(t.id).archived === true,
                'tile--charging': chargingIds.has(t.id),
                'tile--drag-ready': dragReadyIds.has(t.id)
              }"
              type="button"
              :data-id="t.id"
              :aria-label="item(t.id).name"
              :aria-pressed="gallery.isSelected(t.id)"
              :style="{ '--tile-ratio': t.ratio }"
              :draggable="!item(t.id).missing && !item(t.id).offline"
              @mousedown="onTileDown($event, t.id)"
              @mouseleave="onTileLeave(t.id)"
              @click="onTileClick($event, t.id)"
              @dblclick="onTileDblClick($event, t.id)"
              @dragstart="onDragStart($event, t.id)"
              @dragend="onDragEnd"
            >
              <span
                class="tile__chk"
                role="checkbox"
                :aria-checked="gallery.isSelected(t.id)"
                aria-label="选择这张图"
                @click.stop="gallery.toggle(t.id)"
              >{{ gallery.isSelected(t.id) ? '✓' : '' }}</span>
              <div class="tile__img">
                <img
                  v-if="item(t.id).thumb === 'READY'"
                  :key="item(t.id).hash"
                  class="tile__pic"
                  :class="{
                    'tile__pic--masked': masked(t.id),
                    'tile__pic--pending': !isThumbLoaded(item(t.id).hash)
                  }"
                  :src="thumbUrl(item(t.id).hash)"
                  :fetchpriority="rowIdx < 3 ? 'high' : 'low'"
                  alt=""
                  decoding="async"
                  draggable="false"
                  @load="onThumbLoad($event, item(t.id).hash, rowIdx)"
                  @error="onThumbError"
                />
                <span v-if="item(t.id).thumb === 'PENDING' && !item(t.id).missing && !item(t.id).offline" class="tile__shim" role="img" aria-label="缩略图生成中" />
                <span v-if="look.isActive(t.id)" class="tile__refreshing" role="status" aria-label="重新识别中">
                  <span class="tile__spinner" />
                </span>
                <span v-if="item(t.id).missing || item(t.id).offline" class="tile__missing">
                  <svg class="tile__missing-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 8v5M12 16.5h.01M10.3 3.9L2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /></svg>
                  <span class="tile__missing-text">源文件已丢失</span>
                </span>
                <span v-else-if="item(t.id).thumb === 'FAILED'" class="tile__bad">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5h18v14H3zM3 15l5-5 4 4M14 12l2-2 5 5M8 3l2 4M16 21l-2-4" /></svg>无法预览
                </span>
                <span v-if="masked(t.id)" class="tile__r18">
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg><span class="tile__r18-text">R-18</span>
                </span>
                <span class="tile__badge tile__badge--fmt">{{ item(t.id).format }}</span>
                <span v-if="t.crop" class="tile__badge tile__badge--crop">{{ t.crop }}</span>
              </div>
              <div class="tile__foot">
                <span class="tile__name">{{ item(t.id).name }}</span>
                <span v-if="!item(t.id).tagged" class="tile__dot" aria-label="还没打标签" />
              </div>
            </button>
          </GridRow>
          </div>
        </div>
      </section>
    </div>
    <GridScrollbar
      :target="gridRef"
      :timeline="groups[0]?.timeline ?? false"
      :decorated="true"
      :reset-key="gallery.queryKey"
      :revision="groups"
      :month-offsets="monthOffsets"
      :layout-height="totalLayoutHeight"
      :preview-scroll-height="scrollbarPreviewHeight"
    />
    <CategoryDirPicker
      :open="retargetGroup !== null"
      :anchor="retargetAnchor"
      :paths="categoryPaths"
      :current="retargetGroup?.aiDir?.name ?? null"
      @select="onSelectGroupDir"
      @close="closeRetarget"
    />
  </div>
</template>

<script lang="ts" src="./ImageGrid.ts"></script>
<style lang="scss" scoped src="./ImageGrid.scss"></style>
