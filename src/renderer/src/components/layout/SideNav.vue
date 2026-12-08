<template>
  <nav class="side-nav nn-noscroll" aria-label="导航">
    <section v-for="sec in sections" :key="sec.title" class="side-nav__card" :aria-label="sec.title">
      <div class="side-nav__head">
        <span class="side-nav__dot" :style="{ background: sec.dot }" aria-hidden="true" />{{ sec.title }}
        <button
          v-if="sec.add"
          class="side-nav__add"
          type="button"
          :style="{ color: sec.dot }"
          :aria-label="sec.add.label"
          :disabled="sec.add.disabled"
          @click="sec.add.run"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
        </button>
      </div>
      <div class="side-nav__rows">
        <template v-for="row in sec.rows" :key="row.key">
          <div
            v-if="row.type === 'item'"
            class="side-nav__row"
            :class="{ 'side-nav__row--drop': gallery.dropKey === row.key }"
            @contextmenu="onContextMenu(row, $event)"
            @dragover="onDragOver(row, $event)"
            @dragleave="onDragLeave(row, $event)"
            @drop="onDrop(row, $event)"
          >
            <span
              v-for="(g, i) in row.guides"
              :key="i"
              class="side-nav__guide"
              :style="{ left: g.left, top: g.top, height: g.height, width: g.width, borderBottomStyle: g.bottom ? 'solid' : 'none', borderRadius: g.radius }"
              aria-hidden="true"
            />
            <button
              class="side-nav__item"
              :class="{ 'side-nav__item--on': isActiveRow(row), 'side-nav__item--tree': row.tree }"
              :style="itemStyle(row)"
              type="button"
              :disabled="row.disabled"
              :aria-current="isActiveRow(row) ? 'page' : undefined"
              :aria-expanded="row.tree && row.hasChildren ? row.expanded : undefined"
              @click="onRowClick(row)"
            >
              <span
                v-if="row.tree && (row.depth === 0 || row.hasChildren)"
                class="side-nav__caret"
                :class="{ 'side-nav__caret--open': row.expanded }"
                :style="{ visibility: row.hasChildren ? 'visible' : 'hidden' }"
                role="button"
                :aria-label="row.expanded ? '收起' : '展开'"
                :aria-expanded="row.expanded"
                @click="onToggle(row, $event)"
              >
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
              </span>
              <span class="side-nav__content">
                <span v-if="isActiveRow(row)" class="side-nav__corners" aria-hidden="true">
                  <i /><i /><i /><i />
                </span>
                <svg
                  class="side-nav__icon"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  :stroke="isActiveRow(row) ? 'var(--a-ink)' : row.ink"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path :d="row.icon" />
                </svg>
                <span class="side-nav__label" :style="row.labelInk ? { color: row.labelInk } : undefined">{{ row.label }}</span>
                <svg
                  v-if="row.viewTarget === 'inbox' && inbox.state.active"
                  class="side-nav__sync"
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.4"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                  <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                  <path d="M16 16h5v5" />
                </svg>
                <span class="side-nav__count" :style="row.countInk ? { color: row.countInk } : undefined">{{ row.count }}</span>
              </span>
            </button>
          </div>

          <div v-else class="side-nav__edit-wrap">
            <span
              v-for="(g, i) in row.guides"
              :key="i"
              class="side-nav__guide"
              :style="{ left: g.left, top: g.top, height: g.height, width: g.width, borderBottomStyle: g.bottom ? 'solid' : 'none', borderRadius: g.radius }"
              aria-hidden="true"
            />
            <label
              class="side-nav__edit"
              :style="{ marginLeft: row.depth ? `${row.depth * 16 + 6}px` : '0px', borderColor: folders.draftOver ? 'var(--c-b-A23D62)' : row.ink }"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" :stroke="row.ink" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="side-nav__icon">
                <path :d="row.icon" />
              </svg>
              <span class="side-nav__sr">目录名</span>
              <input
                class="side-nav__edit-input"
                :value="folders.draft"
                :placeholder="row.placeholder"
                :style="{ caretColor: row.ink }"
                @input="onDraft"
                @keydown="onDraftKey"
                @blur="onDraftBlur"
              />
              <span class="side-nav__edit-len" :class="{ 'side-nav__edit-len--over': folders.draftOver }">{{ draftLen }}/{{ maxName }}</span>
            </label>
            <span v-if="folders.draftOver" class="side-nav__edit-over" role="alert">最多 {{ maxName }} 个字</span>
          </div>
        </template>
        <span v-if="!sec.rows.length && sec.hint" class="side-nav__hint">{{ sec.hint }}</span>
      </div>
    </section>

    <Teleport to="body">
      <Transition name="nn-pop">
        <div v-if="inboxMenu" class="inbox-menu" @click="closeInboxMenu" @contextmenu.prevent="closeInboxMenu">
          <div
            class="inbox-menu__box"
            role="menu"
            :style="{ left: `${inboxMenu.x}px`, top: `${inboxMenu.y}px` }"
            @click.stop
            @contextmenu.prevent
          >
            <span class="inbox-menu__arrow" aria-hidden="true" />
            <button class="inbox-menu__item" role="menuitem" type="button" @click="openInboxDir">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="inbox-menu__icon" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>打开所在文件夹
            </button>
          </div>
        </div>
      </Transition>
    </Teleport>
  </nav>
</template>

<script lang="ts" src="./SideNav.ts"></script>
<style lang="scss" scoped src="./SideNav.scss"></style>
