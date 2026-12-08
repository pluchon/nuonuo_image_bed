import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch, type PropType } from 'vue'
import { findMonthAtOffset, monthLabel } from '@/utils/gridLayout'

// 滑块最短多高、轨道上下各留多少
const MIN_THUMB = 36
const INSET = 6
// 停止滚动后多久收起（滑块变回半透明、月份气泡消失）
const IDLE_MS = 900
// 滑块弹性伸缩弹簧参数（阻尼比约 0.834：滑轨般丝滑随动、极轻柔性收尾，约 360ms 稳停）
const SPRING_STIFFNESS = 190
const SPRING_DAMPING = 23
const MAX_SUBSTEP = 1 / 120

// 图片网格右侧的自绘滚动条：主题色渐变滑块，可拖、可点轨道跳转；按月分组时拖动或滚动会在旁边显示当前月份
export default defineComponent({
  name: 'GridScrollbar',
  props: {
    // 要控制的滚动容器
    target: { type: Object as PropType<HTMLElement | null>, default: null },
    // 是否按月分组（分组时才显示月份气泡）
    timeline: { type: Boolean, default: false },
    // 内容变了（换档、增删图）时由父组件改它，触发重新量尺寸
    revision: { type: null as unknown as PropType<unknown>, default: null },
    // 切换视图/目录时变化，变化当帧直接对齐目标态、跳过多余收起弹簧动画
    resetKey: { type: null as unknown as PropType<unknown>, default: undefined },
    // 预计算的月份分组纵坐标（提供后滚动时走 O(log G) 二分查找，不再遍历 DOM offsetTop）
    monthOffsets: { type: Array as PropType<Array<{ top: number; label: string }>>, default: undefined },
    // 预计算的总内容高度
    layoutHeight: { type: Number, default: undefined },
    // 折叠/展开过渡期间的目标总内容高度（由父组件在动画起点提前传入，触发滚动条即时弹性伸缩）
    previewScrollHeight: { type: Number as PropType<number | null>, default: null },
    // 是否显示装饰性发丝轨道并保持滑块微露（用于网格、弹窗等滚动区）
    decorated: { type: Boolean, default: false }
  },
  setup(props) {
    const trackH = ref(0)
    const thumbH = ref(MIN_THUMB)
    const thumbY = ref(0)
    const thumbRef = ref<HTMLElement | null>(null)
    const bubbleRef = ref<HTMLElement | null>(null)
    const visible = ref(false)
    const percent = ref(0)
    const label = ref('')
    const hover = ref(false)
    const dragging = ref(false)
    const scrolling = ref(false)

    // 缓存滚动容器的总高度与视口高度，只在 ResizeObserver / revision / layoutHeight 变化时刷新
    let cachedScrollHeight = 0
    let cachedClientHeight = 0

    // 滑块弹性伸缩状态（直接写 DOM style，零 Vue 重渲染开销；滚轮与拖拽 1:1 零延迟）
    let springRaf = 0
    let lastSpringAt = 0
    let curH = MIN_THUMB
    let velH = 0
    let targetH = MIN_THUMB
    let curY = INSET
    let velY = 0
    let targetY = INSET
    let hasMeasured = false
    let yLockedToScroll = false
    let hideOnSettle = false
    let userScrollUntil = 0

    const prefersReducedMotion = (): boolean =>
      typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)

    const applyThumbStyle = (h: number, y: number): void => {
      const rh = Math.round(h * 100) / 100
      const ry = Math.round(y * 100) / 100
      const thumbEl = thumbRef.value
      if (thumbEl) {
        thumbEl.style.height = `${rh}px`
        thumbEl.style.transform = `translate3d(0, ${ry}px, 0)`
      }
      const bubbleEl = bubbleRef.value
      if (bubbleEl) {
        const cy = Math.round((ry + rh / 2) * 100) / 100
        bubbleEl.style.transform = `translate3d(0, ${cy}px, 0)`
      }
    }

    const stopSpring = (): void => {
      if (springRaf) {
        cancelAnimationFrame(springRaf)
        springRaf = 0
      }
      velH = 0
      velY = 0
      yLockedToScroll = false
    }

    const snapThumb = (nextH: number, nextY: number): void => {
      const shouldHide = hideOnSettle
      hideOnSettle = false
      stopSpring()
      curH = nextH
      targetH = nextH
      curY = nextY
      targetY = nextY
      thumbH.value = nextH
      thumbY.value = nextY
      applyThumbStyle(nextH, nextY)
      if (shouldHide) {
        visible.value = false
      }
    }

    const runSpringStep = (now: number): void => {
      const totalDt = Math.min(0.05, Math.max(0.001, (now - lastSpringAt) / 1000))
      lastSpringAt = now
      const steps = Math.max(1, Math.ceil(totalDt / MAX_SUBSTEP))
      const dt = totalDt / steps
      for (let i = 0; i < steps; i++) {
        const accH = (targetH - curH) * SPRING_STIFFNESS - velH * SPRING_DAMPING
        velH += accH * dt
        curH += velH * dt
        if (!yLockedToScroll) {
          const accY = (targetY - curY) * SPRING_STIFFNESS - velY * SPRING_DAMPING
          velY += accY * dt
          curY += velY * dt
        }
      }
      if (yLockedToScroll) {
        curY = targetY
        velY = 0
      }

      const maxTrack = Math.max(MIN_THUMB, trackH.value)
      const minOvershoot = Math.min(MIN_THUMB * 0.78, targetH)
      const clampedH = Math.min(maxTrack, Math.max(minOvershoot, curH))
      const maxY = Math.max(INSET, INSET + trackH.value - clampedH)
      const clampedY = Math.min(maxY, Math.max(INSET, curY))

      const hSettled = Math.abs(targetH - curH) < 0.2 && Math.abs(velH) < 1
      const ySettled = yLockedToScroll || (Math.abs(targetY - curY) < 0.2 && Math.abs(velY) < 1)
      if (hSettled && ySettled) {
        snapThumb(targetH, targetY)
        return
      }

      applyThumbStyle(clampedH, clampedY)
      springRaf = requestAnimationFrame(runSpringStep)
    }

    const animateThumbTo = (nextH: number, nextY: number): void => {
      targetH = nextH
      targetY = nextY
      yLockedToScroll = false
      if (!hasMeasured || dragging.value || prefersReducedMotion() || (!springRaf && Math.abs(nextH - curH) < 0.5 && Math.abs(nextY - curY) < 0.5)) {
        snapThumb(nextH, nextY)
        return
      }
      if (!springRaf) {
        lastSpringAt = performance.now()
        springRaf = requestAnimationFrame(runSpringStep)
      }
    }

    // 悬停、拖动、刚滚动过时完全显出来
    const active = computed(() => hover.value || dragging.value || scrolling.value)
    const bubbleOn = computed(() => props.timeline && (dragging.value || scrolling.value))

    // 当前最上面那个月份（优先走 O(log G) 二分查找，未传 monthOffsets 时保留 DOM 回退）
    const currentMonth = (el: HTMLElement, curTop: number): string => {
      if (!props.timeline) {
        return ''
      }
      if (props.monthOffsets) {
        return findMonthAtOffset(props.monthOffsets, curTop)
      }
      let key = ''
      for (const child of el.children) {
        const section = child as HTMLElement
        if (section.offsetTop - 8 > curTop) {
          break
        }
        key = section.dataset.month ?? ''
      }
      return key ? monthLabel(key) : ''
    }

    const updateThumb = (el: HTMLElement, animate = false): void => {
      const effectiveScrollHeight = props.previewScrollHeight != null ? props.previewScrollHeight : cachedScrollHeight
      const max = effectiveScrollHeight - cachedClientHeight
      const nextTrackH = Math.max(0, cachedClientHeight - INSET * 2)
      const wasVisible = visible.value
      const curTop = Math.min(el.scrollTop, Math.max(0, max))
      const ratio = max > 0 ? Math.min(1, Math.max(0, curTop / max)) : 0
      percent.value = Math.round(ratio * 100)
      label.value = currentMonth(el, el.scrollTop)

      // 卷帘收起期间浏览器因 scrollTop 钳制触发的原生 scroll 不打断滑轨弹簧
      if (!animate && props.previewScrollHeight != null && !dragging.value && performance.now() > userScrollUntil) {
        hasMeasured = true
        return
      }

      const collapseToFit = wasVisible && max <= 1 && animate && !prefersReducedMotion()
      if (max > 1) {
        hideOnSettle = false
      } else if (collapseToFit) {
        hideOnSettle = true
      } else if (!hideOnSettle) {
        hideOnSettle = false
      }

      visible.value = hideOnSettle || collapseToFit || max > 1
      trackH.value = nextTrackH

      const fullH = Math.max(MIN_THUMB, nextTrackH)
      const nextThumbH =
        max <= 1
          ? fullH
          : effectiveScrollHeight > 0
            ? Math.min(fullH, Math.max(MIN_THUMB, Math.round((cachedClientHeight / effectiveScrollHeight) * nextTrackH)))
            : MIN_THUMB
      const nextThumbY = max <= 1 ? INSET : INSET + ratio * Math.max(0, nextTrackH - nextThumbH)

      if (animate) {
        if (hasMeasured && !wasVisible && visible.value && !prefersReducedMotion()) {
          curH = fullH
          curY = INSET
          velH = 0
          velY = 0
          applyThumbStyle(curH, curY)
        }
        animateThumbTo(nextThumbH, nextThumbY)
      } else {
        targetH = nextThumbH
        targetY = nextThumbY
        if (springRaf !== 0) {
          yLockedToScroll = true
          velY = 0
          curY = INSET + ratio * Math.max(0, nextTrackH - curH)
          thumbY.value = Math.round(curY * 100) / 100
          applyThumbStyle(curH, curY)
        } else {
          snapThumb(nextThumbH, nextThumbY)
        }
      }
      hasMeasured = true
    }

    // 仅在尺寸或内容修订时测量容器几何，滚动过程中只读 scrollTop
    const refreshMetrics = (animate = false): void => {
      const el = props.target
      if (!el) {
        stopSpring()
        hasMeasured = false
        cachedScrollHeight = 0
        cachedClientHeight = 0
        visible.value = false
        return
      }
      cachedClientHeight = el.clientHeight
      cachedScrollHeight = el.scrollHeight > 0 ? el.scrollHeight : (props.layoutHeight ?? 0)
      updateThumb(el, animate)
    }

    // 滚动时合并到下一帧再更新滑块，并在停下一会儿后收起
    let frame = 0
    let idle = 0
    const onScroll = (): void => {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0
          const el = props.target
          if (!el) return
          if (cachedClientHeight === 0 || cachedScrollHeight === 0) {
            refreshMetrics(false)
          } else {
            updateThumb(el, false)
          }
        })
      }
      if (!scrolling.value) {
        scrolling.value = true
      }
      clearTimeout(idle)
      idle = window.setTimeout(() => {
        scrolling.value = false
      }, IDLE_MS)
    }

    // 拖到或点到最底时记下来：到底后的一小段时间里内容变高就接着贴底，用户自己滚了就不管
    let stickEnd = false
    let stickUntil = 0
    let smoothBusy = false
    const STICK_MS = 1500
    const snapEnd = (): void => {
      const el = props.target
      if (!stickEnd || !el || dragging.value || smoothBusy) {
        return
      }
      if (performance.now() > stickUntil) {
        stickEnd = false
        return
      }
      if (cachedScrollHeight - cachedClientHeight - el.scrollTop > 1) {
        el.scrollTo({ top: cachedScrollHeight })
      }
    }
    const onScrollEnd = (): void => {
      if (smoothBusy) {
        smoothBusy = false
        stickUntil = performance.now() + STICK_MS
      }
      snapEnd()
    }
    const onUserScroll = (): void => {
      stickEnd = false
      userScrollUntil = performance.now() + 260
    }

    // 把滑块顶端放到轨道上的某个位置，换算成滚动距离
    const scrollToThumb = (y: number, smooth: boolean): void => {
      const el = props.target
      const room = trackH.value - thumbH.value
      if (!el || room <= 0) {
        return
      }
      const max = Math.max(0, cachedScrollHeight - cachedClientHeight)
      const ratio = Math.min(1, Math.max(0, (y - INSET) / room))
      stickEnd = ratio === 1
      stickUntil = performance.now() + STICK_MS
      smoothBusy = smooth && Math.abs(el.scrollTop - ratio * max) > 1
      el.scrollTo({ top: ratio * max, behavior: smooth ? 'smooth' : 'auto' })
    }

    // 拖滑块：记下按下时指针在滑块里的位置和轨道顶边，拖动中零重排
    let grab = 0
    let railTop = 0
    const onThumbDown = (e: PointerEvent): void => {
      if (e.button !== 0) {
        return
      }
      e.preventDefault()
      if (springRaf !== 0) {
        snapThumb(targetH, targetY)
      }
      const thumb = e.currentTarget as HTMLElement
      grab = e.clientY - thumb.getBoundingClientRect().top
      railTop = thumb.parentElement?.getBoundingClientRect().top ?? 0
      thumb.setPointerCapture(e.pointerId)
      dragging.value = true
    }
    const onThumbMove = (e: PointerEvent): void => {
      if (!dragging.value) {
        return
      }
      scrollToThumb(e.clientY - railTop - grab, false)
    }
    const onThumbUp = (e: PointerEvent): void => {
      if (!dragging.value) {
        return
      }
      ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
      dragging.value = false
      stickUntil = performance.now() + STICK_MS
      snapEnd()
    }

    // 点轨道空白处：滑块中心平滑滑到点的位置
    const onRailDown = (e: PointerEvent): void => {
      if (e.button !== 0) {
        return
      }
      e.preventDefault()
      const top = (e.currentTarget as HTMLElement).getBoundingClientRect().top
      scrollToThumb(e.clientY - top - thumbH.value / 2, true)
    }

    // 在滚动条上滚滚轮也照常滚网格
    const onWheel = (e: WheelEvent): void => {
      if (e.ctrlKey || !props.target) {
        return
      }
      e.preventDefault()
      stickEnd = false
      userScrollUntil = performance.now() + 260
      props.target.scrollBy({ top: e.deltaY })
    }

    let observer: ResizeObserver | null = null
    const bind = (el: HTMLElement | null, old?: HTMLElement | null): void => {
      old?.removeEventListener('scroll', onScroll)
      old?.removeEventListener('scrollend', onScrollEnd)
      old?.removeEventListener('wheel', onUserScroll)
      old?.removeEventListener('keydown', onUserScroll)
      clearTimeout(idle)
      hideOnSettle = false
      stopSpring()
      hasMeasured = false
      scrolling.value = false
      observer?.disconnect()
      if (!el) {
        cachedScrollHeight = 0
        cachedClientHeight = 0
        visible.value = false
        return
      }
      el.addEventListener('scroll', onScroll, { passive: true })
      el.addEventListener('scrollend', onScrollEnd)
      el.addEventListener('wheel', onUserScroll, { passive: true })
      el.addEventListener('keydown', onUserScroll)
      observer = new ResizeObserver(() => {
        refreshMetrics(false)
        snapEnd()
      })
      watchContent(false)
    }

    // 盯住滚动容器尺寸；仅在未传入预计算布局时才监听子分组节点
    const watchContent = (animate = false): void => {
      const el = props.target
      if (!el || !observer) {
        return
      }
      observer.disconnect()
      observer.observe(el)
      if (props.layoutHeight === undefined) {
        for (const child of el.children) {
          observer.observe(child)
        }
      }
      refreshMetrics(animate)
    }

    onMounted(() => {
      bind(props.target)
      applyThumbStyle(curH, curY)
    })
    watch(label, (val, old) => {
      if (val && !old) {
        void nextTick(() => applyThumbStyle(curH, curY))
      }
    })
    watch(
      () => props.target,
      (el, old) => bind(el, old)
    )
    // 折叠/展开在卷帘启动时即可通过 previewScrollHeight 立即触发弹簧形变
    watch(
      () => props.previewScrollHeight,
      () => {
        refreshMetrics(true)
      }
    )
    // 分组或总高度变了以后等 DOM 更新完再弹簧平滑过渡滑块尺寸；若为切换视图/目录（resetKey 变化）则直接到位不播收起过渡
    let lastResetKey = props.resetKey
    watch(
      [() => props.resetKey, () => props.revision, () => props.layoutHeight, () => props.monthOffsets],
      ([nextReset]) => {
        const switched = nextReset !== lastResetKey
        lastResetKey = nextReset
        if (switched) {
          hideOnSettle = false
          stopSpring()
        }
        void nextTick(() => watchContent(!switched))
      }
    )
    onBeforeUnmount(() => {
      props.target?.removeEventListener('scroll', onScroll)
      props.target?.removeEventListener('scrollend', onScrollEnd)
      props.target?.removeEventListener('wheel', onUserScroll)
      props.target?.removeEventListener('keydown', onUserScroll)
      observer?.disconnect()
      stopSpring()
      cancelAnimationFrame(frame)
      clearTimeout(idle)
    })

    return { thumbH, thumbY, thumbRef, bubbleRef, visible, percent, label, hover, dragging, active, bubbleOn, onThumbDown, onThumbMove, onThumbUp, onRailDown, onWheel }
  }
})
