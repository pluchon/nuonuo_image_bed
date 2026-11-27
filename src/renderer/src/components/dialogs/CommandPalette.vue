<template>
  <Transition name="nn-dlg">
    <div v-if="open" class="cmd-dlg" @mousedown="onMaskDown" @click="onMaskClick">
      <section class="cmd-dlg__panel nn-dlg-panel" role="dialog" aria-modal="true" aria-label="命令面板" @click.stop>
        <div class="cmd-dlg__search">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.35-4.35" />
          </svg>
          <input
            ref="inputRef"
            v-model="query"
            class="cmd-dlg__input"
            type="text"
            aria-label="搜索命令"
            placeholder="搜索视图、目录、标签、对话或操作…"
            autocomplete="off"
            spellcheck="false"
            @keydown="onInputKey"
          />
        </div>

        <div ref="listRef" class="cmd-dlg__list nn-thin" role="listbox" aria-label="命令列表">
          <div v-if="results.length === 0" class="cmd-dlg__empty">没有匹配的命令</div>
          <template v-for="(item, i) in results" :key="item.id">
            <div v-if="i === 0 || results[i - 1].group !== item.group" class="cmd-dlg__group">{{ item.group }}</div>
            <button
              class="cmd-dlg__item"
              :class="{ 'cmd-dlg__item--active': i === activeIndex }"
              type="button"
              role="option"
              :aria-selected="i === activeIndex"
              :data-cmd-active="i === activeIndex ? 'true' : undefined"
              @mouseenter="activeIndex = i"
              @click="execute(item)"
            >
              <svg v-if="item.icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path :d="item.icon" />
              </svg>
              <span class="cmd-dlg__label">{{ item.label }}</span>
            </button>
          </template>
        </div>
      </section>
    </div>
  </Transition>
</template>

<script lang="ts" src="./CommandPalette.ts"></script>
<style lang="scss" scoped src="./CommandPalette.scss"></style>
