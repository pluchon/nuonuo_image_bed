<template>
  <Transition name="viewer-dlg" @enter="onDialogEnter" @leave="onDialogLeave">
    <div
      v-if="viewer.open && (item || viewer.attachment || comparing)"
      class="viewer"
      :class="{ 'viewer--compare': comparing }"
      @mousedown="onMaskDown"
      @click="onMaskClick"
    >
      <div class="viewer__frame nn-dlg-panel" role="dialog" aria-modal="true" aria-label="查看大图">
        <div class="viewer__card">
          <div class="viewer__head">
            <span class="viewer__dot" aria-hidden="true"></span>
            <h2 class="viewer__title">{{ title }}</h2>
            <template v-if="position">
              <span class="viewer__head-sep" aria-hidden="true"></span>
              <span class="viewer__pos">{{ position }}</span>
            </template>
            <template v-if="headerTags.length > 0">
              <span class="viewer__head-sep" aria-hidden="true"></span>
              <ViewerHeaderTags :tags="headerTags" :max-visible="4" />
            </template>
            <span v-if="!comparing && item?.isR18" class="viewer__r18">R-18</span>
            <button ref="closeRef" class="viewer__close" type="button" aria-label="关闭" @click="viewer.close()">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M8.5 8.5l7 7M15.5 8.5l-7 7" /></svg>
            </button>
          </div>

          <div
            ref="stageRef"
            class="viewer__stage"
            :class="{ 'viewer__stage--compare': comparing }"
            :style="compareStageStyle"
          >
            <template v-if="comparing && comparePanes">
              <div
                v-for="(pane, idx) in comparePanes"
                :key="`${pane.item.imageId}:${pane.item.fileId}:${idx}`"
                class="viewer__pane"
              >
                <div
                  v-if="pane.source.kind !== 'none'"
                  class="viewer__pan"
                  :style="{ cursor: pane.cursor }"
                  @pointermove="onPaneMove(idx, $event)"
                  @pointerleave="onPaneLeave(idx)"
                  @mousedown="onPaneMouseDown(idx, $event)"
                  @dblclick="onPaneDblClick(idx, $event)"
                  @wheel="onPaneWheel(idx, $event)"
                >
                  <img v-if="pane.placeholder" class="viewer__ph" :src="pane.placeholder" :style="pane.picStyle" alt="" draggable="false" />
                  <img
                    :key="pane.source.src"
                    class="viewer__pic"
                    :class="{ 'viewer__pic--wait': !pane.picReady }"
                    :src="pane.source.src"
                    :style="pane.picStyle"
                    alt=""
                    draggable="false"
                    decoding="async"
                    @load="onCompareLoad(idx, $event)"
                    @error="onCompareError(idx)"
                  />
                </div>
                <div v-else class="viewer__empty">
                  <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3" /><circle cx="9" cy="9" r="2" /><path d="M21 15l-5-5L5 21" /></svg>
                  <span class="viewer__empty-text">无法预览</span>
                  <button class="viewer__empty-btn" type="button" @click="onOpenDefault(pane.item.fileId)">用默认程序打开</button>
                </div>

                <span v-if="pane.isBest" class="viewer__pane-best" aria-label="推荐保留">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M3.5 17.5h17l1.2-9.5-5.1 4L12 5.5 7.4 12l-5.1-4 1.2 9.5zM4 19.5h16v1.5H4v-1.5z" />
                  </svg>
                </span>

                <button
                  class="viewer__pane-del"
                  type="button"
                  aria-label="删除这张图"
                  :disabled="pane.item.offline || actionBusy"
                  @mousedown.stop
                  @dblclick.stop
                  @click.stop="deleteTarget(pane.item)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></svg>
                </button>

                <div class="viewer__meta">
                  <span class="viewer__meta-card viewer__meta-card--name" :class="{ 'viewer__meta-card--best': pane.isBest }">
                    <span class="viewer__meta-name">{{ pane.item.name }}</span>
                  </span>
                  <span v-if="pane.dims" class="viewer__meta-card" :class="{ 'viewer__meta-card--best': pane.isBest }">
                    <span class="viewer__meta-stat">{{ pane.dims }}</span>
                  </span>
                  <span class="viewer__meta-card" :class="{ 'viewer__meta-card--best': pane.isBest }">
                    <span class="viewer__meta-stat">{{ pane.size }}</span>
                  </span>
                  <span v-if="pane.item.isR18" class="viewer__meta-r18">R-18</span>
                </div>

                <span v-if="pane.note" class="viewer__note viewer__note--pane">{{ pane.note }}</span>
              </div>
            </template>

            <template v-else>
              <template v-if="multi">
                <button class="viewer__nav viewer__nav--prev" type="button" aria-label="上一张" @click="viewer.step(-1)">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
                </button>
                <button class="viewer__nav viewer__nav--next" type="button" aria-label="下一张" @click="viewer.step(1)">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
                </button>
              </template>

              <div
                v-if="source.kind !== 'none'"
                class="viewer__pan"
                :style="{ cursor }"
                @pointermove="onSingleMove"
                @pointerleave="onSingleLeave"
                @mousedown="onMouseDown"
                @dblclick="onDblClick"
                @wheel="onWheel"
              >
                <img v-if="placeholder" class="viewer__ph" :src="placeholder" :style="picStyle" alt="" draggable="false" />
                <img
                  :key="source.src"
                  class="viewer__pic"
                  :class="{ 'viewer__pic--wait': !picReady }"
                  :src="source.src"
                  :style="picStyle"
                  alt=""
                  draggable="false"
                  decoding="async"
                  @load="onLoad"
                  @error="onError"
                />
              </div>
              <div v-else class="viewer__empty">
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3" /><circle cx="9" cy="9" r="2" /><path d="M21 15l-5-5L5 21" /></svg>
                <span class="viewer__empty-text">无法预览</span>
                <button v-if="item" class="viewer__empty-btn" type="button" @click="onOpenDefault()">用默认程序打开</button>
              </div>

              <span v-if="note" class="viewer__note">{{ note }}</span>
            </template>
          </div>

          <div class="viewer__bar">
            <div v-if="leftActions.length > 0" class="viewer__acts" role="toolbar" aria-label="快捷操作">
              <template v-for="(act, idx) in leftActions" :key="act.id">
                <span v-if="idx > 0" class="viewer__act-sep" aria-hidden="true" />
                <button
                  v-if="act.id === 'r18' || act.id === 'unr18'"
                  class="viewer__act viewer__act--pink viewer__act--switch"
                  :class="{ 'viewer__act--on': act.active }"
                  type="button"
                  role="switch"
                  :aria-checked="Boolean(act.active)"
                  :disabled="actionBusy || act.disabled"
                  @click="runLeftAction(act.id)"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path :d="lockIcon" />
                  </svg>
                  <span>{{ act.label }}</span>
                  <span class="viewer__switch-track" aria-hidden="true">
                    <span class="viewer__switch-knob" />
                  </span>
                </button>
                <button
                  v-else-if="act.id === 'copy' || act.id === 'locate' || act.id === 'delete'"
                  class="viewer__act viewer__act--icon"
                  :class="{ 'viewer__act--danger': act.id === 'delete' }"
                  type="button"
                  :aria-label="act.label"
                  :disabled="actionBusy || act.disabled"
                  @click="runLeftAction(act.id)"
                >
                  <svg v-if="act.id === 'copy'" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="9" y="9" width="11" height="11" rx="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                  <svg v-else-if="act.id === 'locate'" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path :d="folderIcon" />
                  </svg>
                  <svg v-else width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
                  </svg>
                </button>
                <button
                  v-else
                  class="viewer__act"
                  :class="act.tone ? `viewer__act--${act.tone}` : ''"
                  type="button"
                  :disabled="actionBusy || act.disabled"
                  @click="runLeftAction(act.id)"
                >
                  <svg v-if="act.id === 'archive'" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path :d="heartFolderIcon" />
                  </svg>
                  <svg v-else-if="act.id === 'aiAcceptAll'" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M5 12.5l4.5 4.5L19 7.5" />
                  </svg>
                  <svg v-else-if="act.id === 'aiRejectAll'" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M7 7l10 10M17 7L7 17" />
                  </svg>
                  <span>{{ act.label }}</span>
                </button>
              </template>
            </div>
            <div
              v-else-if="comparing && viewer.externalCompareSource === 'duplicate' && viewer.duplicateGroupId !== null"
              class="viewer__acts"
              role="toolbar"
              aria-label="重复组切换"
            >
              <button
                class="viewer__act viewer__act--nav"
                type="button"
                :disabled="!viewer.canPrevGroup"
                @click="viewer.stepDuplicateGroup(-1)"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
                <span>上一组</span>
              </button>
              <span class="viewer__act-sep" aria-hidden="true" />
              <button
                class="viewer__act viewer__act--nav"
                type="button"
                :disabled="!viewer.canNextGroup"
                @click="viewer.stepDuplicateGroup(1)"
              >
                <span>下一组</span>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
              </button>
            </div>

            <div class="viewer__tools">
              <div v-if="comparing && comparePagination" class="viewer__group viewer__group--pager" role="toolbar" aria-label="对比分页">
                <button
                  class="viewer__round"
                  type="button"
                  aria-label="上一页"
                  :disabled="comparePagination.page <= 1"
                  @click="viewer.stepComparePage(-1)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>
                </button>
                <span class="viewer__page">{{ comparePagination.page }} / {{ comparePagination.totalPages }}</span>
                <button
                  class="viewer__round"
                  type="button"
                  aria-label="下一页"
                  :disabled="comparePagination.page >= comparePagination.totalPages"
                  @click="viewer.stepComparePage(1)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
                </button>
              </div>
              <div class="viewer__group" role="toolbar" aria-label="缩放">
                <button class="viewer__round" type="button" aria-label="缩小" @click="zoomOut">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5M8 11h6" /></svg>
                </button>
                <span class="viewer__zoom">{{ displayZoom }}%</span>
                <button class="viewer__round" type="button" aria-label="放大" @click="zoomIn">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5M8 11h6M11 8v6" /></svg>
                </button>
                <span class="viewer__sep" aria-hidden="true"></span>
                <button class="viewer__pill" type="button" @click="fitWindow">适应窗口</button>
                <button class="viewer__pill" type="button" @click="actual">原始大小</button>
              </div>
              <div class="viewer__group" role="toolbar" :aria-label="comparing ? '视图' : '旋转与翻转'">
                <template v-if="!comparing">
                  <button class="viewer__round viewer__round--mint" type="button" aria-label="向左旋转" @click="rotL">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4v6h6" /><path d="M4.5 10A8 8 0 1 1 6 16.5" /></svg>
                  </button>
                  <button class="viewer__round viewer__round--mint" type="button" aria-label="向右旋转" @click="rotR">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 4v6h-6" /><path d="M19.5 10A8 8 0 1 0 18 16.5" /></svg>
                  </button>
                  <button
                    class="viewer__round viewer__round--pink"
                    :class="{ 'viewer__round--on': flipped }"
                    type="button"
                    aria-label="水平翻转"
                    :aria-pressed="flipped"
                    @click="flip"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v18" /><path d="M8 7L3 12l5 5z" /><path d="M16 7l5 5-5 5z" /></svg>
                  </button>
                  <span class="viewer__sep" aria-hidden="true"></span>
                </template>
                <button class="viewer__pill" type="button" @click="resetView">还原</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Transition>

  <ConfirmDialog
    v-if="viewer.open || viewStore.page !== 'gallery'"
    :open="!!pendingDelete || (viewStore.page !== 'gallery' && !!gallery.deleteAsk)"
    :title="confirmDeleteTitle"
    :busy="deleteConfirmBusy"
    @ok="onConfirmDelete"
    @cancel="onCancelDelete"
  />
</template>

<script lang="ts" src="./ImageViewer.ts"></script>
<style lang="scss" scoped src="./ImageViewer.scss"></style>
