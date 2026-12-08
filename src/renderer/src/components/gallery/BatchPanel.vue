<template>
  <div class="batch-panel nn-appear">
    <div class="batch-panel__head">
      <span class="batch-panel__title">已选 <span class="batch-panel__num">{{ gallery.selected.length }}</span> 张</span>
      <button
        class="batch-panel__bin"
        type="button"
        :aria-label="`删除选中的 ${gallery.selected.length} 张`"
        @click="gallery.askDelete()"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></svg>
      </button>
    </div>

    <div class="batch-panel__thumbs">
      <span v-for="t in thumbs" :key="t.imageId" class="batch-panel__thumb">
        <img v-if="t.thumb === 'READY'" :src="thumbUrl(t.hash)" :class="{ 'batch-panel__pic--masked': t.isR18 && blurR18 }" alt="" draggable="false" />
      </span>
      <span v-if="more > 0" class="batch-panel__thumb batch-panel__thumb--more">+{{ more }}</span>
    </div>

    <div class="batch-panel__block">
      <div class="batch-panel__row-head">
        <span class="batch-panel__label">共同标签</span>
        <span class="batch-panel__label">{{ gallery.commonTags.length }} 个</span>
      </div>
      <div class="batch-panel__box">
        <div class="batch-panel__list">
          <span v-for="t in gallery.commonTags" :key="t.id" class="batch-panel__tag">
            <span class="batch-panel__dot" :style="{ background: colorOf(t.categoryId).dot }" aria-hidden="true" />{{ t.name }}
            <button class="batch-panel__x" type="button" aria-label="从这些图上移除" :disabled="busy" @click="onRemove(t.id)">✕</button>
          </span>
          <span v-if="gallery.commonTags.length === 0" class="batch-panel__none">没有共同标签</span>
        </div>
        <div ref="addRef" class="batch-panel__add">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
          <span class="batch-panel__kind-wrap">
            <button
              class="batch-panel__kind"
              :class="{ 'batch-panel__kind--locked': !!exact }"
              type="button"
              aria-haspopup="listbox"
              :aria-expanded="kindOpen"
              @click="toggleKind"
            >
              <span class="batch-panel__dot" :style="{ background: colorOf(shownCategoryId).dot }" aria-hidden="true" />{{ categoryName(shownCategoryId) }}<span v-if="!exact" class="batch-panel__caret">▾</span>
            </button>
            <Transition name="nn-pop">
              <div v-if="kindOpen" class="batch-panel__pop batch-panel__pop--kind" role="listbox" aria-label="新标签的分类">
                <span class="batch-panel__arrow" aria-hidden="true" />
                <button
                  v-for="c in tagsStore.categories"
                  :key="c.id"
                  class="batch-panel__opt"
                  :style="c.id === shownCategoryId ? { background: colorOf(c.id).bg, color: colorOf(c.id).ink } : undefined"
                  type="button"
                  role="option"
                  :aria-selected="c.id === shownCategoryId"
                  @click="pickKind(c.id)"
                >
                  <span class="batch-panel__dot" :style="{ background: colorOf(c.id).dot }" aria-hidden="true" />
                  <span class="batch-panel__opt-label">{{ c.name }}</span><span>{{ c.id === shownCategoryId ? '✓' : '' }}</span>
                </button>
              </div>
            </Transition>
          </span>
          <input
            class="batch-panel__input"
            aria-label="给这些图加标签"
            placeholder="给这些图加标签，回车"
            :value="draft"
            :readonly="busy"
            @input="onInput"
            @focus="onFocus"
            @keydown="onKeydown"
          />
          <Transition name="nn-pop">
            <div v-if="suggOpen" ref="suggListRef" class="batch-panel__pop batch-panel__pop--sugg nn-thin" role="listbox" aria-label="匹配的标签">
              <button
                v-for="(s, i) in suggestions"
                :key="s.tag.id"
                class="batch-panel__sugg"
                :class="{ 'batch-panel__sugg--active': i === activeIndex }"
                type="button"
                role="option"
                :aria-selected="i === activeIndex"
                :data-sugg-active="i === activeIndex ? 'true' : undefined"
                @mouseenter="setActiveIndex(i)"
                @click="pickSuggestion(s.tag.name)"
              >
                <span class="batch-panel__dot" :style="{ background: colorOf(s.tag.categoryId).dot }" aria-hidden="true" />
                <span class="batch-panel__sugg-name">{{ s.tag.name }}</span>
                <span class="batch-panel__sugg-alias">{{ s.alias ? `别名 ${s.alias}` : '' }}</span>
                <span class="batch-panel__sugg-count">{{ s.tag.count }} 张</span>
              </button>
            </div>
          </Transition>
        </div>
      </div>
    </div>

    <!-- “AI 建议”视图：选中的图的建议一起处理（键盘 A / X 也行） -->
    <div v-if="aiView" class="batch-panel__acts">
      <button class="batch-panel__act" type="button" :disabled="suggest.busy" @click="suggest.decide(gallery.selected, false)">建议全部不要</button>
      <button class="batch-panel__act batch-panel__act--main" type="button" :disabled="suggest.busy" @click="suggest.decide(gallery.selected, true)">建议全部采用</button>
    </div>

    <div class="batch-panel__r18">
      <button class="batch-panel__r18-btn batch-panel__r18-btn--on" type="button" :disabled="busy" @click="onR18(true)">全部标 R-18</button>
      <button class="batch-panel__r18-btn" type="button" :disabled="busy" @click="onR18(false)">全部取消 R-18</button>
    </div>

    <div class="batch-panel__row-head batch-panel__flat-row">
      <span class="batch-panel__label">诺诺AI</span>
      <div class="batch-panel__flat-acts">
        <button class="batch-panel__flat-btn batch-panel__flat-btn--main" type="button" @click="askNono">问一问</button>
      </div>
    </div>

    <div class="batch-panel__foot">
      <div class="batch-panel__row-head batch-panel__flat-row">
        <span class="batch-panel__label">文件操作</span>
        <div class="batch-panel__flat-acts">
          <button class="batch-panel__flat-btn" type="button" :disabled="busy" @click="onCleanupArchived">清理已归档源图</button>
        </div>
      </div>
      <div class="batch-panel__acts">
        <button v-if="canCompare" class="batch-panel__act" type="button" @click="compareSelected">{{ compareLabel }}</button>
        <button class="batch-panel__act batch-panel__act--main" type="button" @click="transfer.open('archive')">归入类目录…</button>
      </div>
    </div>
  </div>
</template>

<script lang="ts" src="./BatchPanel.ts"></script>
<style lang="scss" scoped src="./BatchPanel.scss"></style>
