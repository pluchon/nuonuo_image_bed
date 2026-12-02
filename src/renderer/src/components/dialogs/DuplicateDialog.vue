<template>
  <Transition name="nn-dlg">
    <div v-if="open" class="dup-dlg" @mousedown="onMaskDown" @click="onMaskClick">
      <section class="dup-dlg__card nn-dlg-panel" role="dialog" aria-modal="true" aria-label="重复图片" @click.stop>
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
                  <button
                    v-for="item in g.items"
                    :key="item.fileId"
                    type="button"
                    class="dup-dlg__item"
                    :class="{ 'dup-dlg__item--del': isSelected(item.fileId) }"
                    :aria-pressed="isSelected(item.fileId)"
                    :aria-label="item.name"
                    :disabled="busy"
                    @click="toggleItem(g, item)"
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
                  </button>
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
