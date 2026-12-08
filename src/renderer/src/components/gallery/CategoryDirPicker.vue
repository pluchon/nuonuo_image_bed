<template>
  <Teleport to="body">
    <Transition name="nn-pop">
      <div
        v-if="open"
        ref="rootRef"
        class="dir-picker"
        :class="{ 'dir-picker--above': placement === 'above' }"
        :style="popStyle"
        role="dialog"
        aria-label="选择类目录"
        @mousedown.stop
        @keydown.esc.stop.prevent="$emit('close')"
      >
        <span class="dir-picker__arrow" :style="{ left: `${arrowLeft}px` }" aria-hidden="true" />
        <label class="dir-picker__search">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" />
          </svg>
          <span class="dir-picker__sr">搜索类目录</span>
          <input
            ref="inputRef"
            v-model="query"
            class="dir-picker__input"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :placeholder="placeholder"
            @keydown.down.prevent="move(1)"
            @keydown.up.prevent="move(-1)"
            @keydown.enter.prevent="onEnter"
          />
          <button v-if="query" class="dir-picker__clear" type="button" aria-label="清空目录搜索" @click="clearQuery">✕</button>
        </label>
        <div class="dir-picker__list nn-noscroll" role="listbox" aria-label="类目录列表">
          <button
            v-for="(path, idx) in filtered"
            :key="path"
            class="dir-picker__opt"
            :class="{
              'dir-picker__opt--cur': isCurrent(path),
              'dir-picker__opt--active': idx === activeIndex
            }"
            type="button"
            role="option"
            :aria-selected="isCurrent(path)"
            @mouseenter="activeIndex = idx"
            @click="pick(path)"
          >
            <svg class="dir-picker__icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--c-i-C25B85)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path :d="iconPath" />
            </svg>
            <span class="dir-picker__name">{{ path }}</span>
            <span v-if="isCurrent(path)" class="dir-picker__chk" aria-hidden="true">✓</span>
          </button>
          <span v-if="filtered.length === 0" class="dir-picker__empty">
            {{ paths.length === 0 ? '还没有类目录' : '没有匹配的类目录' }}
          </span>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { ICON } from '@/theme/icons'
import { filterTagsByQuery } from '@/utils/tagSearch'

const PICKER_WIDTH = 244
const VIEW_MARGIN = 10
const ANCHOR_GAP = 8
const EST_HEIGHT = 296

const props = withDefaults(
  defineProps<{
    open: boolean
    anchor: HTMLElement | null
    paths: readonly string[]
    current?: string | null
    placeholder?: string
  }>(),
  {
    current: null,
    placeholder: '搜索类目录'
  }
)

const emit = defineEmits<{
  (e: 'select', path: string): void
  (e: 'close'): void
}>()

const rootRef = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLInputElement | null>(null)
const query = ref('')
const activeIndex = ref(0)
const placement = ref<'below' | 'above'>('below')
const popLeft = ref(0)
const popTop = ref(0)
const popBottom = ref(0)
const arrowLeft = ref(PICKER_WIDTH - 28)
const iconPath = ICON.heartFolder

const popStyle = computed(() =>
  placement.value === 'above'
    ? { left: `${popLeft.value}px`, bottom: `${popBottom.value}px` }
    : { left: `${popLeft.value}px`, top: `${popTop.value}px` }
)

const filtered = computed(() =>
  filterTagsByQuery(
    props.paths.map((name) => ({ name })),
    query.value
  ).map((entry) => entry.name)
)

watch(filtered, (list) => {
  if (list.length === 0) {
    activeIndex.value = -1
  } else if (activeIndex.value < 0 || activeIndex.value >= list.length) {
    activeIndex.value = 0
  }
})

const updatePosition = (): void => {
  const anchor = props.anchor
  if (!anchor) return
  const rect = anchor.getBoundingClientRect()
  const maxLeft = Math.max(VIEW_MARGIN, window.innerWidth - VIEW_MARGIN - PICKER_WIDTH)
  const left = Math.max(VIEW_MARGIN, Math.min(maxLeft, rect.right - PICKER_WIDTH))
  popLeft.value = left
  arrowLeft.value = Math.max(14, Math.min(PICKER_WIDTH - 24, rect.left + rect.width / 2 - left - 5))

  const spaceBelow = window.innerHeight - rect.bottom - VIEW_MARGIN
  const spaceAbove = rect.top - VIEW_MARGIN
  const needed = rootRef.value?.offsetHeight || EST_HEIGHT
  if (spaceBelow < needed && spaceAbove > spaceBelow) {
    placement.value = 'above'
    popBottom.value = window.innerHeight - rect.top + ANCHOR_GAP
  } else {
    placement.value = 'below'
    popTop.value = rect.bottom + ANCHOR_GAP
  }
}

const isCurrent = (path: string): boolean => Boolean(props.current && path.toLowerCase() === props.current.toLowerCase())

const pick = (path: string): void => {
  emit('select', path)
}

const clearQuery = (): void => {
  query.value = ''
  inputRef.value?.focus()
}

const move = (delta: -1 | 1): void => {
  const len = filtered.value.length
  if (len === 0) return
  activeIndex.value = (activeIndex.value + delta + len) % len
}

const onEnter = (event: KeyboardEvent): void => {
  if (event.isComposing) return
  const target = filtered.value[activeIndex.value] ?? filtered.value[0]
  if (target) {
    pick(target)
  }
}

const onDocDown = (event: MouseEvent): void => {
  const target = event.target as HTMLElement | null
  if (!target) return
  if (rootRef.value?.contains(target) || target.closest('[data-dir-picker-trigger="true"]')) {
    return
  }
  emit('close')
}

const onWindowResize = (): void => {
  if (props.open) {
    updatePosition()
  }
}

watch(
  () => [props.open, props.anchor] as const,
  async ([isOpen]) => {
    if (isOpen) {
      query.value = ''
      activeIndex.value = 0
      updatePosition()
      document.addEventListener('mousedown', onDocDown)
      window.addEventListener('resize', onWindowResize)
      await nextTick()
      if (props.open) {
        updatePosition()
        inputRef.value?.focus()
      }
    } else {
      document.removeEventListener('mousedown', onDocDown)
      window.removeEventListener('resize', onWindowResize)
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocDown)
  window.removeEventListener('resize', onWindowResize)
})
</script>

<style lang="scss" scoped>
.dir-picker {
  position: fixed;
  z-index: 80;
  width: 244px;
  padding: 6px;
  box-sizing: border-box;
  border-radius: 12px;
  background: var(--look-pop-bg);
  backdrop-filter: var(--look-pop-blur);
  -webkit-backdrop-filter: var(--look-pop-blur);
  border: 1px solid var(--look-edge);
  box-shadow: var(--look-pop-shadow);
  display: flex;
  flex-direction: column;
  gap: 6px;

  &__arrow {
    position: absolute;
    top: -5px;
    width: 10px;
    height: 10px;
    box-sizing: border-box;
    background: var(--look-pop-caret-bg);
    border-left: 1px solid var(--look-edge);
    border-top: 1px solid var(--look-edge);
    clip-path: polygon(0 0, 100% 0, 0 100%);
    transform: rotate(45deg);
    pointer-events: none;
  }

  &--above &__arrow {
    top: auto;
    bottom: -5px;
    border-left: none;
    border-top: none;
    border-right: 1px solid var(--look-edge);
    border-bottom: 1px solid var(--look-edge);
    clip-path: polygon(100% 0, 100% 100%, 0 100%);
  }

  &__search {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 6px;
    box-sizing: border-box;
    border-bottom: 1px solid var(--look-edge);
    color: var(--c-i-7F7494);

    svg {
      flex: none;
    }

    &:focus-within {
      color: var(--a);
    }
  }

  &__sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
  }

  &__input {
    flex: 1;
    min-width: 0;
    border: none;
    outline: none;
    background: transparent;
    font: inherit;
    font-size: 12px;
    color: var(--c-i-3B3047);

    &::placeholder {
      color: var(--c-i-9C90B3);
    }
  }

  &__clear {
    flex: none;
    width: 16px;
    height: 16px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--c-i-7F7494);
    font-size: 10px;
    line-height: 16px;
    cursor: pointer;

    &:hover {
      background: var(--a06);
      color: var(--c-i-3B3047);
    }
  }

  &__list {
    max-height: 240px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  &__opt {
    width: 100%;
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 30px;
    padding: 0 8px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--c-i-3B3047);
    font: inherit;
    font-size: 12px;
    text-align: left;
    cursor: pointer;

    &--active,
    &:hover {
      background: var(--a08);
    }

    &--cur {
      color: var(--a-ink);
      font-weight: 700;
    }
  }

  &__icon {
    flex: none;
  }

  &__name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &__chk {
    flex: none;
    color: var(--a-ink);
    font-size: 11px;
    font-weight: 700;
  }

  &__empty {
    padding: 14px 8px;
    font-size: 12px;
    color: var(--c-i-7F7494);
    text-align: center;
  }
}
</style>
