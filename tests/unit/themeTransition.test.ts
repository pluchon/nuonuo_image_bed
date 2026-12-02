import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  THEME_TRANSITION_EASING,
  buildTransitionAnimation,
  consumeQueuedThemeTransition,
  prewarmThemeImage,
  queueNextThemeTransition,
  runThemeTransition,
  type ViewTransitionLike
} from '../../src/renderer/src/utils/themeTransition'

function createDeferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setupBrowserStub(opts?: {
  reducedMotion?: boolean
  innerWidth?: number
  innerHeight?: number
  withStartViewTransition?: boolean
  onOffsetHeight?: () => void
}) {
  const classes = new Set<string>()
  const animate = vi.fn()
  const transitions: Array<{
    vt: ViewTransitionLike
    ready: ReturnType<typeof createDeferred<void>>
    finished: ReturnType<typeof createDeferred<void>>
    skipTransition: ReturnType<typeof vi.fn>
  }> = []

  const startViewTransition =
    opts?.withStartViewTransition === false
      ? undefined
      : vi.fn((cb: () => void | Promise<void>) => {
          const ready = createDeferred<void>()
          const finished = createDeferred<void>()
          const skipTransition = vi.fn()
          void cb()
          const vt: ViewTransitionLike = {
            ready: ready.promise,
            finished: finished.promise,
            skipTransition
          }
          transitions.push({ vt, ready, finished, skipTransition })
          return vt
        })

  vi.stubGlobal('window', {
    innerWidth: opts?.innerWidth ?? 1000,
    innerHeight: opts?.innerHeight ?? 800,
    matchMedia: (query: string) => ({
      matches: Boolean(opts?.reducedMotion) && query === '(prefers-reduced-motion: reduce)'
    })
  })

  const documentElement = {
    clientWidth: opts?.innerWidth ?? 1000,
    clientHeight: opts?.innerHeight ?? 800,
    get offsetHeight(): number {
      opts?.onOffsetHeight?.()
      return opts?.innerHeight ?? 800
    },
    classList: {
      add: vi.fn((name: string) => {
        classes.add(name)
      }),
      remove: vi.fn((name: string) => {
        classes.delete(name)
      })
    },
    animate
  }

  vi.stubGlobal('document', {
    documentElement,
    ...(startViewTransition ? { startViewTransition } : {})
  })

  return { classes, animate, startViewTransition, transitions }
}

describe('themeTransition', () => {
  afterEach(() => {
    consumeQueuedThemeTransition()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('queueNextThemeTransition 与 consumeQueuedThemeTransition 遵循单次消费并覆盖排队语义', () => {
    expect(consumeQueuedThemeTransition()).toBeNull()

    queueNextThemeTransition({ kind: 'day-night' })
    queueNextThemeTransition({ kind: 'accent-ripple', x: 120, y: 240 })

    expect(consumeQueuedThemeTransition()).toEqual({ kind: 'accent-ripple', x: 120, y: 240 })
    expect(consumeQueuedThemeTransition()).toBeNull()
  })

  it('prefers-reduced-motion: reduce 时同步降级执行回调而不启动 View Transition', async () => {
    const { classes, animate, startViewTransition } = setupBrowserStub({ reducedMotion: true })
    const order: string[] = []

    await runThemeTransition({
      kind: 'day-night',
      preloadUrl: 'ltm://bg/custom-1.webp',
      update: () => order.push('update'),
      onAfter: () => order.push('after')
    })

    expect(startViewTransition).not.toHaveBeenCalled()
    expect(animate).not.toHaveBeenCalled()
    expect(classes.has('nn-theme-vt')).toBe(false)
    expect(order).toEqual(['update', 'after'])
  })

  it('不支持 document.startViewTransition 或无 document 时同步降级执行', async () => {
    const { animate } = setupBrowserStub({ withStartViewTransition: false })
    const order: string[] = []

    await runThemeTransition({
      kind: 'canvas-sweep',
      update: () => order.push('update-1'),
      onAfter: () => order.push('after-1')
    })

    expect(animate).not.toHaveBeenCalled()
    expect(order).toEqual(['update-1', 'after-1'])

    vi.unstubAllGlobals()
    await runThemeTransition({
      kind: 'accent-ripple',
      update: () => order.push('update-2'),
      onAfter: () => order.push('after-2')
    })
    expect(order).toEqual(['update-1', 'after-1', 'update-2', 'after-2'])
  })

  it('为三种动画生成精确的 clipPath 几何关键帧并在 ::view-transition-new(root) 上驱动 WAAPI', async () => {
    const order: string[] = []
    const { classes, animate, transitions } = setupBrowserStub({
      innerWidth: 1000,
      innerHeight: 800,
      onOffsetHeight: () => order.push('reflow')
    })

    // 1. day-night
    const p1 = runThemeTransition({
      kind: 'day-night',
      update: () => order.push('update'),
      onAfter: vi.fn()
    })
    expect(order).toEqual(['update', 'reflow'])
    expect(classes.has('nn-theme-vt')).toBe(true)
    transitions[0].ready.resolve()
    transitions[0].finished.resolve()
    await p1

    expect(animate).toHaveBeenNthCalledWith(
      1,
      [
        { clipPath: 'circle(0px at 0px 100%)' },
        { clipPath: `circle(${Math.hypot(1000, 800) * 1.02}px at 0px 100%)` }
      ],
      {
        duration: 480,
        easing: THEME_TRANSITION_EASING,
        fill: 'both',
        pseudoElement: '::view-transition-new(root)'
      }
    )
    expect(classes.has('nn-theme-vt')).toBe(false)

    // 2. canvas-sweep
    const p2 = runThemeTransition({
      kind: 'canvas-sweep',
      update: vi.fn()
    })
    transitions[1].ready.resolve()
    transitions[1].finished.resolve()
    await p2

    expect(animate).toHaveBeenNthCalledWith(
      2,
      [
        { clipPath: 'polygon(0% 100%, 0% 100%, 0% 100%)' },
        { clipPath: 'polygon(0% 100%, 205% 100%, 0% -105%)' }
      ],
      {
        duration: 460,
        easing: THEME_TRANSITION_EASING,
        fill: 'both',
        pseudoElement: '::view-transition-new(root)'
      }
    )

    // 3. accent-ripple（带点击坐标 + 无坐标回退窗口中心）
    const p3 = runThemeTransition({
      kind: 'accent-ripple',
      x: 120,
      y: 200,
      update: vi.fn()
    })
    transitions[2].ready.resolve()
    transitions[2].finished.resolve()
    await p3

    const expectedR = Math.hypot(Math.max(120, 880), Math.max(200, 600)) * 1.02
    expect(animate).toHaveBeenNthCalledWith(
      3,
      [
        { clipPath: 'circle(0px at 120px 200px)' },
        { clipPath: `circle(${expectedR}px at 120px 200px)` }
      ],
      {
        duration: 440,
        easing: THEME_TRANSITION_EASING,
        fill: 'both',
        pseudoElement: '::view-transition-new(root)'
      }
    )

    const fallback = buildTransitionAnimation({ kind: 'accent-ripple' }, 1000, 800)
    expect(fallback).toEqual({
      keyframes: [
        { clipPath: 'circle(0px at 500px 400px)' },
        { clipPath: `circle(${Math.hypot(500, 400) * 1.02}px at 500px 400px)` }
      ],
      duration: 440,
      easing: THEME_TRANSITION_EASING
    })
  })

  it('vt.finished 先结束时仍等待 WAAPI anim.finished，并在结束后清理 .nn-theme-vt 与调用 onAfter', async () => {
    const { classes, animate, transitions } = setupBrowserStub({ innerWidth: 1000, innerHeight: 800 })
    const animDeferred = createDeferred<void>()
    animate.mockReturnValueOnce({ finished: animDeferred.promise })
    const onAfter = vi.fn()

    const p = runThemeTransition({
      kind: 'day-night',
      update: vi.fn(),
      onAfter
    })

    transitions[0].ready.resolve()
    transitions[0].finished.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(classes.has('nn-theme-vt')).toBe(true)
    expect(onAfter).not.toHaveBeenCalled()

    animDeferred.resolve()
    await p

    expect(classes.has('nn-theme-vt')).toBe(false)
    expect(onAfter).toHaveBeenCalledTimes(1)
  })

  it('WAAPI anim.finished 抛 AbortError 时安全兜底清理 .nn-theme-vt 并调用 onAfter', async () => {
    const { classes, animate, transitions } = setupBrowserStub({ innerWidth: 1000, innerHeight: 800 })
    const animDeferred = createDeferred<void>()
    animate.mockReturnValueOnce({ finished: animDeferred.promise })
    const onAfter = vi.fn()

    const p = runThemeTransition({
      kind: 'accent-ripple',
      update: vi.fn(),
      onAfter
    })

    transitions[0].ready.resolve()
    transitions[0].finished.resolve()
    animDeferred.reject(new Error('AbortError'))
    await p

    expect(classes.has('nn-theme-vt')).toBe(false)
    expect(onAfter).toHaveBeenCalledTimes(1)
  })

  it('连续快速点击时安全调用 skipTransition 即使抛 InvalidStateError 也不中断后续过渡', async () => {
    const { classes, animate, transitions } = setupBrowserStub({ innerWidth: 1200, innerHeight: 900 })
    const onAfter1 = vi.fn()
    const onAfter2 = vi.fn()

    const p1 = runThemeTransition({
      kind: 'day-night',
      update: vi.fn(),
      onAfter: onAfter1
    })

    transitions[0].skipTransition.mockImplementation(() => {
      throw new Error('InvalidStateError: Transition was skipped')
    })

    const p2 = runThemeTransition({
      kind: 'accent-ripple',
      x: 600,
      y: 450,
      update: vi.fn(),
      onAfter: onAfter2
    })

    expect(transitions[0].skipTransition).toHaveBeenCalledTimes(1)

    // 先结束第 1 个被跳过的过渡，不能提前移除仍在运行中的第 2 个过渡的 .nn-theme-vt 类
    transitions[0].ready.reject(new Error('AbortError'))
    transitions[0].finished.resolve()
    await p1
    expect(classes.has('nn-theme-vt')).toBe(true)

    transitions[1].ready.resolve()
    transitions[1].finished.resolve()
    await p2

    expect(animate).toHaveBeenCalledTimes(1)
    expect(classes.has('nn-theme-vt')).toBe(false)
    expect(onAfter1).toHaveBeenCalledTimes(1)
    expect(onAfter2).toHaveBeenCalledTimes(1)
  })

  it('传入 preloadUrl 时等待 decode 或在 400ms 超时后兜底启动 View Transition', async () => {
    vi.useFakeTimers()
    const { startViewTransition, transitions } = setupBrowserStub()

    vi.stubGlobal(
      'Image',
      class FakeImage {
        src = ''
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        decode(): Promise<void> {
          return new Promise(() => undefined)
        }
      }
    )

    const p = runThemeTransition({
      kind: 'canvas-sweep',
      preloadUrl: 'ltm://bg/custom-1700000000000.webp',
      update: vi.fn()
    })

    expect(startViewTransition).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(399)
    expect(startViewTransition).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(startViewTransition).toHaveBeenCalledTimes(1)

    transitions[0].ready.resolve()
    transitions[0].finished.resolve()
    await p
  })

  it('prewarmThemeImage 预解码后命中 preloadedUrls 缓存，切换时不再重复加载', async () => {
    const { startViewTransition, transitions } = setupBrowserStub()
    const createdSrcs: string[] = []

    vi.stubGlobal(
      'Image',
      class FakeImage {
        private _src = ''
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        set src(value: string) {
          this._src = value
          createdSrcs.push(value)
        }
        get src(): string {
          return this._src
        }
        decode(): Promise<void> {
          return Promise.resolve()
        }
      }
    )

    prewarmThemeImage(null)
    prewarmThemeImage('')
    expect(createdSrcs).toEqual([])

    const url = 'ltm://bg/prewarm-dark.svg'
    prewarmThemeImage(url)
    await Promise.resolve()

    expect(createdSrcs).toEqual([url])

    const p = runThemeTransition({
      kind: 'day-night',
      preloadUrl: url,
      update: vi.fn()
    })

    expect(startViewTransition).toHaveBeenCalledTimes(1)
    expect(createdSrcs).toEqual([url])

    transitions[0].ready.resolve()
    transitions[0].finished.resolve()
    await p
  })
})
