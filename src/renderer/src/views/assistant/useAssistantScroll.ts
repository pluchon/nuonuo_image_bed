import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { useAssistantStore } from '@/stores/assistant'

const BOTTOM_THRESHOLD = 48

export function useAssistantScroll(store: ReturnType<typeof useAssistantStore>) {
  const scroller = ref<HTMLElement | null>(null)
  const stickToBottom = ref(true)
  let jumpingToBottom = false
  let jumpTimer: ReturnType<typeof setTimeout> | null = null
  let lastScrollTop = 0

  const isNearBottom = (el: HTMLElement): boolean =>
    el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD

  const clearJumpTimer = (): void => {
    if (jumpTimer) {
      clearTimeout(jumpTimer)
      jumpTimer = null
    }
  }

  const onThreadScroll = (): void => {
    const el = scroller.value
    if (!el) return
    const curTop = el.scrollTop
    if (jumpingToBottom) {
      if (isNearBottom(el)) {
        jumpingToBottom = false
        clearJumpTimer()
        stickToBottom.value = true
      } else if (curTop < lastScrollTop - 2) {
        jumpingToBottom = false
        clearJumpTimer()
        stickToBottom.value = false
      }
    } else {
      stickToBottom.value = isNearBottom(el)
    }
    lastScrollTop = curTop
  }

  const scrollToEnd = async (force = false): Promise<void> => {
    if (!force && !stickToBottom.value) return
    await nextTick()
    const el = scroller.value
    if (!el || (!force && !stickToBottom.value)) return
    el.scrollTop = el.scrollHeight
    lastScrollTop = el.scrollTop
  }

  const jumpToBottom = (): void => {
    const el = scroller.value
    stickToBottom.value = true
    if (!el) return
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduce) {
      jumpingToBottom = false
      el.scrollTop = el.scrollHeight
      lastScrollTop = el.scrollTop
      return
    }
    jumpingToBottom = true
    clearJumpTimer()
    jumpTimer = setTimeout(() => {
      jumpingToBottom = false
      jumpTimer = null
      if (scroller.value) {
        stickToBottom.value = isNearBottom(scroller.value)
      }
    }, 650)
    lastScrollTop = el.scrollTop
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }

  watch(
    () => store.currentId,
    () => {
      stickToBottom.value = true
      jumpingToBottom = false
      clearJumpTimer()
      void scrollToEnd(true)
    }
  )

  watch(
    () => store.loadingMessages,
    (loading) => {
      if (!loading && stickToBottom.value) {
        void scrollToEnd(true)
      }
    }
  )

  watch(
    () => store.messages.length,
    (len, prevLen) => {
      const last = len > (prevLen ?? 0) ? store.messages[len - 1] : undefined
      if (last?.role === 'user') {
        stickToBottom.value = true
        jumpingToBottom = false
        void scrollToEnd(true)
        return
      }
      if (stickToBottom.value) {
        void scrollToEnd(false)
      }
    }
  )

  watch(
    () => [store.waiting, store.failure, store.streamingText, store.streamingStatus, store.streamingBlocks.length],
    () => {
      if (stickToBottom.value) {
        void scrollToEnd(false)
      }
    }
  )

  onBeforeUnmount(() => {
    clearJumpTimer()
  })

  return {
    scroller,
    stickToBottom,
    onThreadScroll,
    scrollToEnd,
    jumpToBottom
  }
}
