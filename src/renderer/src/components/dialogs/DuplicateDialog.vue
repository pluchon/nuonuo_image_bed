<template>
  <Transition name="nn-dlg">
    <div v-if="open" class="dup-dlg" @mousedown="onMaskDown" @click="onMaskClick">
      <section class="dup-dlg__card nn-dlg-panel" role="dialog" aria-modal="true" aria-label="重复图片" @click.stop>
        <div class="dup-dlg__head">
          <h2 class="dup-dlg__title">重复图片</h2>
          <span v-if="!loading && !error && groups.length > 0" class="dup-dlg__pill">
            可释放 {{ formatBytes(selectedBytes) }}
          </span>
          <button ref="closeRef" class="dup-dlg__close" type="button" aria-label="关闭" :disabled="busy" @click="close">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true">
              <path d="M8.5 8.5l7 7M15.5 8.5l-7 7" />
            </svg>
          </button>
        </div>

        <div class="dup-dlg__body nn-noscroll">
          <div v-if="loading" class="dup-dlg__state" role="status" aria-busy="true">
            <span class="dup-dlg__spinner" aria-hidden="true" />
          </div>

          <div v-else-if="error" class="dup-dlg__state">
            <p class="dup-dlg__empty">{{ error }}</p>
            <button class="dup-dlg__retry" type="button" @click="scan">重试</button>
          </div>

          <p v-else-if="groups.length === 0" class="dup-dlg__empty">没有发现重复图片</p>

          <div v-else class="dup-dlg__groups">
            <section v-for="g in groups" :key="g.id" class="dup-dlg__group">
              <div class="dup-dlg__group-head">
                <span class="dup-dlg__kind" :class="{ 'dup-dlg__kind--exact': g.kind === 'exact' }">
                  {{ g.kind === 'exact' ? '完全相同' : '画面相似' }}
                </span>
                <span class="dup-dlg__rule" aria-hidden="true" />
                <span class="dup-dlg__count">{{ g.items.length }} 份</span>
              </div>

              <div class="dup-dlg__grid">
                <button
                  v-for="item in g.items"
                  :key="item.fileId"
                  type="button"
                  class="dup-dlg__item"
                  :class="{ 'dup-dlg__item--del': isSelected(item.fileId), 'dup-dlg__item--keep': !isSelected(item.fileId) }"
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
                    <span
                      class="dup-dlg__badge"
                      :class="isSelected(item.fileId) ? 'dup-dlg__badge--del' : 'dup-dlg__badge--keep'"
                    >
                      {{ isSelected(item.fileId) ? '删除' : '保留' }}
                    </span>
                  </div>
                  <div class="dup-dlg__meta">
                    <span class="dup-dlg__name">{{ item.name }}</span>
                    <span class="dup-dlg__sub">{{ formatMeta(item) }}</span>
                  </div>
                </button>
              </div>
            </section>
          </div>
        </div>

        <div v-if="!loading && !error && groups.length > 0" class="dup-dlg__foot">
          <button
            class="dup-dlg__clean"
            type="button"
            :disabled="busy || selectedIds.length === 0"
            @click="cleanSelected"
          >
            {{ selectedIds.length > 0 ? `清理多余副本（${selectedIds.length} · ${formatBytes(selectedBytes)}）` : '清理多余副本' }}
          </button>
        </div>
      </section>
    </div>
  </Transition>
</template>

<script lang="ts" src="./DuplicateDialog.ts"></script>
<style lang="scss" scoped src="./DuplicateDialog.scss"></style>
