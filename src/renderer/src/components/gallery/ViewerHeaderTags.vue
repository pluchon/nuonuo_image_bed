<template>
  <div v-if="tags.length > 0" class="viewer-header-tags">
    <span
      v-for="tag in visibleTags"
      :key="tag.key"
      class="viewer-header-tags__tag"
      :style="{ '--shape-bg': tag.bg, color: tag.ink }"
    >
      <span v-if="tag.dot" class="viewer-header-tags__dot" :style="{ background: tag.dot }" aria-hidden="true" />
      <span class="viewer-header-tags__label">{{ tag.label }}</span>
    </span>

    <button
      v-if="overflowTags.length > 0"
      ref="triggerRef"
      class="viewer-header-tags__more"
      :class="{ 'viewer-header-tags__more--open': open }"
      type="button"
      aria-haspopup="true"
      :aria-expanded="open"
      :aria-label="`展开其余 ${overflowTags.length} 个标签`"
      @mouseenter="onTriggerEnter"
      @mouseleave="onTriggerLeave"
      @focus="onTriggerFocus"
      @blur="onTriggerBlur"
      @click.stop="onTriggerClick"
      @keydown.esc.stop.prevent="closeNow"
    >
      +{{ overflowTags.length }}
    </button>

    <Teleport to="body">
      <Transition name="nn-pop">
        <div
          v-if="open && overflowTags.length > 0"
          ref="popRef"
          class="viewer-header-tags__pop"
          :style="popStyle"
          role="region"
          aria-label="其余标签"
          @mouseenter="onPopEnter"
          @mouseleave="onPopLeave"
          @mousedown.stop
        >
          <span class="viewer-header-tags__caret" :style="{ left: `${caretLeft}px` }" aria-hidden="true" />
          <div class="viewer-header-tags__pop-list">
            <span
              v-for="tag in overflowTags"
              :key="tag.key"
              class="viewer-header-tags__tag viewer-header-tags__tag--pop"
              :style="{ '--shape-bg': tag.bg, color: tag.ink }"
            >
              <span v-if="tag.dot" class="viewer-header-tags__dot" :style="{ background: tag.dot }" aria-hidden="true" />
              <span class="viewer-header-tags__label">{{ tag.label }}</span>
            </span>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

const CLOSE_DELAY_MS = 120
const VIEW_MARGIN = 10
const ANCHOR_GAP = 8
const FALLBACK_POP_WIDTH = 240

const props = withDefaults(
  defineProps<{
    tags: ReadonlyArray<{ key: string; label: string; bg: string; ink: string; dot?: string }>
    maxVisible?: number
  }>(),
  {
    maxVisible: 4
  }
)

const limit = computed(() => (Number.isFinite(props.maxVisible) ? Math.max(0, Math.floor(props.maxVisible)) : 4))
const visibleTags = computed(() => props.tags.slice(0, limit.value))
const overflowTags = computed(() => props.tags.slice(limit.value))

const triggerRef = ref<HTMLButtonElement | null>(null)
const popRef = ref<HTMLElement | null>(null)
const open = ref(false)
const popLeft = ref(0)
const popTop = ref(0)
const caretLeft = ref(16)

const popStyle = computed(() => ({
  left: `${popLeft.value}px`,
  top: `${popTop.value}px`
}))

let closeTimer: ReturnType<typeof setTimeout> | null = null
let pointerInTrigger = false
let pointerInPop = false

const cancelClose = (): void => {
  if (closeTimer !== null) {
    clearTimeout(closeTimer)
    closeTimer = null
  }
}

const updatePosition = (): void => {
  const trigger = triggerRef.value
  if (!trigger) return
  const rect = trigger.getBoundingClientRect()
  const popW = popRef.value?.offsetWidth || FALLBACK_POP_WIDTH
  const centerX = rect.left + rect.width / 2
  const maxLeft = Math.max(VIEW_MARGIN, window.innerWidth - VIEW_MARGIN - popW)
  const left = Math.max(VIEW_MARGIN, Math.min(maxLeft, centerX - popW / 2))

  popLeft.value = left
  popTop.value = rect.bottom + ANCHOR_GAP
  caretLeft.value = Math.max(12, Math.min(popW - 22, centerX - left - 5))
}

const openPopover = async (): Promise<void> => {
  cancelClose()
  if (overflowTags.value.length === 0) return
  open.value = true
  updatePosition()
  await nextTick()
  if (open.value) {
    updatePosition()
  }
}

const closeNow = (): void => {
  cancelClose()
  pointerInTrigger = false
  pointerInPop = false
  open.value = false
}

const scheduleClose = (): void => {
  cancelClose()
  closeTimer = setTimeout(() => {
    closeTimer = null
    if (!pointerInTrigger && !pointerInPop) {
      open.value = false
    }
  }, CLOSE_DELAY_MS)
}

const onTriggerEnter = (): void => {
  pointerInTrigger = true
  void openPopover()
}

const onTriggerLeave = (): void => {
  pointerInTrigger = false
  scheduleClose()
}

const onTriggerFocus = (): void => {
  void openPopover()
}

const onTriggerBlur = (event: FocusEvent): void => {
  const next = event.relatedTarget as Node | null
  if (next && popRef.value?.contains(next)) {
    return
  }
  if (!pointerInPop) {
    scheduleClose()
  }
}

const onTriggerClick = (): void => {
  if (open.value) {
    closeNow()
  } else {
    void openPopover()
  }
}

const onPopEnter = (): void => {
  pointerInPop = true
  cancelClose()
}

const onPopLeave = (): void => {
  pointerInPop = false
  scheduleClose()
}

const onGlobalScrollOrResize = (): void => {
  if (open.value) {
    closeNow()
  }
}

const onWindowKeyDown = (event: KeyboardEvent): void => {
  if (event.key === 'Escape' && open.value) {
    event.stopPropagation()
    event.preventDefault()
    closeNow()
  }
}

const bindGlobalListeners = (): void => {
  window.addEventListener('scroll', onGlobalScrollOrResize, true)
  window.addEventListener('resize', onGlobalScrollOrResize)
  window.addEventListener('keydown', onWindowKeyDown, true)
}

const unbindGlobalListeners = (): void => {
  window.removeEventListener('scroll', onGlobalScrollOrResize, true)
  window.removeEventListener('resize', onGlobalScrollOrResize)
  window.removeEventListener('keydown', onWindowKeyDown, true)
}

watch(open, (isOpen) => {
  if (isOpen) {
    bindGlobalListeners()
  } else {
    unbindGlobalListeners()
  }
})

watch(
  () => props.tags,
  () => {
    if (open.value) {
      closeNow()
    }
  }
)

watch(overflowTags, (list) => {
  if (list.length === 0 && open.value) {
    closeNow()
  }
})

onBeforeUnmount(() => {
  cancelClose()
  unbindGlobalListeners()
})
</script>

<style lang="scss" scoped>
@use '@/styles/tagShape' as *;

.viewer-header-tags {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 6px;
  min-width: 0;

  &__tag {
    @include tag-shape(22px, 8px, 5px);
    --shape-hole: var(--c-surface);
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: 0 1 auto;
    min-width: 0;
    max-width: 132px;
    padding: 0 8px 0 6px;
    font-size: 11px;
    font-weight: 700;
    line-height: 1;
    white-space: nowrap;

    &--pop {
      flex: none;
      max-width: 240px;
    }
  }

  &__dot {
    flex: none;
    width: 5px;
    height: 5px;
    border-radius: 50%;
  }

  &__label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &__more {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 22px;
    padding: 0 7px;
    border-radius: 999px;
    border: 1px solid var(--a-line2);
    background: var(--a-bg);
    color: var(--c-i-6E6280);
    font: inherit;
    font-size: 11px;
    font-weight: 700;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition:
      border-color 0.14s ease,
      background-color 0.14s ease,
      color 0.14s ease;

    &:hover,
    &:focus-visible,
    &--open {
      outline: none;
      border-color: var(--a-line);
      background: var(--a08);
      color: var(--a-ink);
    }
  }

  &__pop {
    position: fixed;
    z-index: 65;
    max-width: min(320px, calc(100vw - 20px));
    padding: 10px 12px;
    box-sizing: border-box;
    border-radius: 12px;
    background: var(--look-pop-bg);
    backdrop-filter: var(--look-pop-blur);
    -webkit-backdrop-filter: var(--look-pop-blur);
    border: 1px solid var(--look-edge);
    box-shadow: var(--look-pop-shadow);
  }

  &__caret {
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

  &__pop-list {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
}
</style>
