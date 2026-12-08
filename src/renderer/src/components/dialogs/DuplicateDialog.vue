<template>
  <Transition name="nn-dlg">
    <div v-if="open" class="dup-dlg" :class="{ 'dup-dlg--under': viewerOpen }" @mousedown="onMaskDown" @click="onMaskClick">
      <section
        class="dup-dlg__card nn-dlg-panel"
        role="dialog"
        :aria-modal="viewerOpen ? undefined : 'true'"
        aria-label="重复图片"
        @click.stop
      >
        <div class="dup-dlg__head">
          <h2 class="dup-dlg__title">重复图片</h2>
          <button ref="closeRef" class="dup-dlg__close" type="button" aria-label="关闭" :disabled="busy" @click="close">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true">
              <path d="M8.5 8.5l7 7M15.5 8.5l-7 7" />
            </svg>
          </button>
        </div>

        <div class="dup-dlg__body-wrap">
          <div ref="bodyRef" class="dup-dlg__body nn-noscroll">
            <div v-if="loading" class="dup-dlg__state" role="status" aria-busy="true">
              <span class="dup-dlg__spinner" aria-hidden="true" />
            </div>

            <div v-else-if="error" class="dup-dlg__state">
              <p class="dup-dlg__empty">{{ error }}</p>
              <button class="dup-dlg__retry" type="button" @click="rescan">重试</button>
            </div>

            <div v-else-if="groups.length === 0" class="dup-dlg__state">
              <p class="dup-dlg__empty">没有发现重复图片</p>
              <button
                class="dup-dlg__rescan-icon"
                :class="{ 'dup-dlg__rescan-icon--spin': loading }"
                type="button"
                aria-label="重新检查"
                :disabled="loading || busy"
                @click="rescan"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                  <path d="M21 3v6h-6" />
                </svg>
              </button>
            </div>

            <div v-else class="dup-dlg__groups">
              <section v-for="g in groups" :key="g.id" class="dup-dlg__group">
                <div class="dup-dlg__group-head">
                  <span class="dup-dlg__kind" :class="{ 'dup-dlg__kind--exact': g.kind === 'exact' }">
                    {{ g.kind === 'exact' ? '完全相同' : '画面相似' }}
                  </span>
                  <span class="dup-dlg__rule" aria-hidden="true" />
                  <button
                    v-if="g.items.length >= 2"
                    class="dup-dlg__cmp-btn"
                    type="button"
                    :disabled="busy"
                    @click="compareGroup(g)"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <rect x="3" y="4" width="7.5" height="16" rx="1.5" />
                      <rect x="13.5" y="4" width="7.5" height="16" rx="1.5" />
                    </svg>
                    <span>{{ g.items.length > 2 ? '多图对比' : '并排对比' }}</span>
                  </button>
                  <span class="dup-dlg__count">{{ g.items.length }} 份</span>
                  <button
                    class="dup-dlg__group-chk"
                    :class="{ 'dup-dlg__group-chk--on': isGroupSelected(g) }"
                    type="button"
                    role="checkbox"
                    :aria-checked="isGroupSelected(g)"
                    aria-label="选择这一组"
                    :disabled="busy"
                    @click="toggleGroup(g)"
                  >
                    <svg v-if="isGroupSelected(g)" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M5 12.5l4.5 4.5L19 7.5" />
                    </svg>
                  </button>
                </div>

                <div class="dup-dlg__grid">
                  <div
                    v-for="item in g.items"
                    :key="item.fileId"
                    role="button"
                    :tabindex="busy ? -1 : 0"
                    class="dup-dlg__item"
                    :class="{ 'dup-dlg__item--del': isSelected(item.fileId), 'dup-dlg__item--busy': busy }"
                    :aria-pressed="isSelected(item.fileId)"
                    :aria-label="item.name"
                    :aria-disabled="busy ? 'true' : undefined"
                    @click="!busy && toggleItem(g, item)"
                    @dblclick.stop="!busy && zoomItem(g, item, $event)"
                    @keydown.enter.self="!busy && toggleItem(g, item)"
                    @keydown.space.self.prevent="!busy && toggleItem(g, item)"
                  >
                    <div class="dup-dlg__thumb">
                      <img
                        v-if="item.thumb === 'READY'"
                        class="dup-dlg__img"
                        :src="thumbUrl(item.hash)"
                        alt=""
                        loading="lazy"
                        decoding="async"
                        draggable="false"
                      />
                      <span v-else class="dup-dlg__ph" aria-hidden="true" />
                      <button
                        class="dup-dlg__zoom"
                        type="button"
                        aria-label="查看大图"
                        :disabled="busy"
                        @click.stop="zoomItem(g, item, $event)"
                        @dblclick.stop
                      >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <circle cx="11" cy="11" r="6.5" />
                          <path d="M20 20l-4-4M11 8v6M8 11h6" />
                        </svg>
                      </button>
                      <span v-if="isSelected(item.fileId)" class="dup-dlg__sel-mask" aria-hidden="true">
                        <span class="dup-dlg__sel-check">
                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M5 12.5l4.5 4.5L19 7.5" />
                          </svg>
                        </span>
                      </span>
                    </div>
                    <div class="dup-dlg__meta">
                      <span class="dup-dlg__name">{{ item.name }}</span>
                      <span class="dup-dlg__tags">
                        <span
                          v-for="tag in metaTags(item)"
                          :key="`${tag.kind}-${tag.text}`"
                          class="dup-dlg__tag"
                          :class="`dup-dlg__tag--${tag.kind}`"
                        >
                          {{ tag.text }}
                        </span>
                      </span>
                    </div>
                  </div>
                </div>
              </section>
            </div>
          </div>
          <GridScrollbar :target="bodyRef" :timeline="false" :decorated="true" :revision="scrollRevision" />
        </div>

        <div v-if="!loading && !error && groups.length > 0" class="dup-dlg__foot">
          <div class="dup-dlg__stats">
            <span class="dup-dlg__stat">可释放 {{ formatBytes(totalReclaimableBytes) }}</span>
            <span class="dup-dlg__stat-sep" aria-hidden="true" />
            <span class="dup-dlg__stat">已选中 {{ formatBytes(selectedBytes) }}</span>
          </div>
          <div class="dup-dlg__actions">
            <button
              class="dup-dlg__rescan-icon"
              :class="{ 'dup-dlg__rescan-icon--spin': loading }"
              type="button"
              aria-label="重新检查"
              :disabled="loading || busy"
              @click="rescan"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </button>
            <span class="dup-dlg__act-sep" aria-hidden="true" />
            <button
              class="dup-dlg__clean dup-dlg__clean--sel"
              type="button"
              :disabled="busy || selectedIds.length === 0"
              @click="cleanSelected"
            >
              清理选中的
            </button>
            <button
              class="dup-dlg__clean dup-dlg__clean--all"
              type="button"
              :disabled="busy || allReclaimableIds.length === 0"
              @click="cleanAll"
            >
              清理全部
            </button>
          </div>
        </div>
      </section>
    </div>
  </Transition>
</template>

<script lang="ts" src="./DuplicateDialog.ts"></script>
<style lang="scss" scoped src="./DuplicateDialog.scss"></style>
