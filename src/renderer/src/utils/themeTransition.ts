export type ThemeTransitionKind = 'day-night' | 'canvas-sweep' | 'accent-ripple'

export interface ThemeTransitionSpec {
  kind: ThemeTransitionKind
  x?: number
  y?: number
  preloadUrl?: string | null
}

export interface RunThemeTransitionOptions extends ThemeTransitionSpec {
  update: () => void
  onAfter?: () => void
}

export interface ThemeTransitionAnimation {
  keyframes: [{ clipPath: string }, { clipPath: string }]
  duration: number
  easing: string
}

export interface ViewTransitionLike {
  ready: Promise<void>
  finished: Promise<void>
  skipTransition?: () => void
}

type DocumentWithVT = {
  documentElement?: {
    clientWidth?: number
    clientHeight?: number
    classList?: {
      add: (token: string) => void
      remove: (token: string) => void
    }
    animate?: (
      keyframes: Array<Record<string, string>>,
      options?: { duration: number; easing: string; fill?: string; pseudoElement?: string }
    ) => unknown
  }
  startViewTransition?: (updateCallback: () => void | Promise<void>) => ViewTransitionLike
}

type WindowLike = {
  innerWidth?: number
  innerHeight?: number
  matchMedia?: (query: string) => { matches: boolean }
}

type ImageCtor = new () => {
  src: string
  onload: (() => void) | null
  onerror: (() => void) | null
  decode?: () => Promise<void>
}

export const THEME_TRANSITION_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
const PRELOAD_TIMEOUT_MS = 150
const VT_ACTIVE_CLASS = 'nn-theme-vt'

let activeTransition: ViewTransitionLike | null = null
let queuedSpec: ThemeTransitionSpec | null = null
let transitionToken = 0

function getWin(): WindowLike | undefined {
  return (globalThis as { window?: WindowLike }).window
}

function getDoc(): DocumentWithVT | undefined {
  return (globalThis as { document?: DocumentWithVT }).document
}

/** 检测系统是否开启了“减少动态效果”。 */
export function prefersReducedMotion(): boolean {
  return Boolean(getWin()?.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}

/** 计算三种主题切换动画在 ::view-transition-new(root) 上的 clip-path 关键帧与缓动参数。 */
export function buildTransitionAnimation(
  spec: Pick<ThemeTransitionSpec, 'kind' | 'x' | 'y'>,
  width: number,
  height: number
): ThemeTransitionAnimation {
  const w = Math.max(1, Number.isFinite(width) && width > 0 ? width : 1280)
  const h = Math.max(1, Number.isFinite(height) && height > 0 ? height : 800)

  if (spec.kind === 'day-night') {
    const radius = Math.hypot(w, h)
    return {
      keyframes: [
        { clipPath: 'circle(0px at 0px 100%)' },
        { clipPath: `circle(${radius}px at 0px 100%)` }
      ],
      duration: 460,
      easing: THEME_TRANSITION_EASING
    }
  }

  if (spec.kind === 'canvas-sweep') {
    return {
      keyframes: [
        { clipPath: 'polygon(0% 100%, 0% 100%, 0% 100%)' },
        { clipPath: 'polygon(0% 100%, 205% 100%, 0% -105%)' }
      ],
      duration: 440,
      easing: THEME_TRANSITION_EASING
    }
  }

  const x = typeof spec.x === 'number' && Number.isFinite(spec.x) ? spec.x : w / 2
  const y = typeof spec.y === 'number' && Number.isFinite(spec.y) ? spec.y : h / 2
  const maxRadius = Math.hypot(Math.max(x, w - x), Math.max(y, h - y))
  return {
    keyframes: [
      { clipPath: `circle(0px at ${x}px ${y}px)` },
      { clipPath: `circle(${maxRadius}px at ${x}px ${y}px)` }
    ],
    duration: 380,
    easing: THEME_TRANSITION_EASING
  }
}

/** 暂存下一次结构性主题切换要播放的过渡动画规格。 */
export function queueNextThemeTransition(spec: ThemeTransitionSpec): void {
  queuedSpec = { ...spec }
}

/** 取出并清空最近一次排队的主题过渡规格。 */
export function consumeQueuedThemeTransition(): ThemeTransitionSpec | null {
  const next = queuedSpec
  queuedSpec = null
  return next
}

function skipActiveTransition(): void {
  if (!activeTransition) return
  const current = activeTransition
  activeTransition = null
  try {
    current.skipTransition?.()
  } catch {
    // 连续点击时 Chromium 可能因过渡态已失效抛 InvalidStateError
  }
}

function preloadImage(url: string, timeoutMs = PRELOAD_TIMEOUT_MS): Promise<void> {
  const Img = (globalThis as { Image?: ImageCtor }).Image
  if (typeof Img !== 'function' || !url) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    const img = new Img()
    img.onload = finish
    img.onerror = finish
    img.src = url
    if (typeof img.decode === 'function') {
      img.decode().then(finish, finish)
    }
  })
}

function resolveViewportSize(doc: DocumentWithVT): { width: number; height: number } {
  const win = getWin()
  const width =
    typeof win?.innerWidth === 'number' && win.innerWidth > 0
      ? win.innerWidth
      : (doc.documentElement?.clientWidth || 1280)
  const height =
    typeof win?.innerHeight === 'number' && win.innerHeight > 0
      ? win.innerHeight
      : (doc.documentElement?.clientHeight || 800)
  return { width, height }
}

/** 使用 View Transitions + WAAPI clip-path 执行 GPU 合成的主题切换过渡；不支持或开启减少动画时同步降级。 */
export async function runThemeTransition(options: RunThemeTransitionOptions): Promise<void> {
  const { update, onAfter, preloadUrl, ...spec } = options
  const doc = getDoc()
  const root = doc?.documentElement

  if (!doc || !root || typeof doc.startViewTransition !== 'function' || prefersReducedMotion()) {
    transitionToken += 1
    skipActiveTransition()
    root?.classList?.remove(VT_ACTIVE_CLASS)
    update()
    onAfter?.()
    return
  }

  const token = ++transitionToken
  skipActiveTransition()

  if (preloadUrl) {
    await preloadImage(preloadUrl, PRELOAD_TIMEOUT_MS)
    if (token !== transitionToken) {
      return
    }
    skipActiveTransition()
  }

  let updated = false
  const runUpdate = (): void => {
    if (updated) return
    updated = true
    update()
  }

  root.classList?.add(VT_ACTIVE_CLASS)

  let vt: ViewTransitionLike
  try {
    vt = doc.startViewTransition(runUpdate)
  } catch {
    if (token === transitionToken) {
      root.classList?.remove(VT_ACTIVE_CLASS)
    }
    runUpdate()
    onAfter?.()
    return
  }

  activeTransition = vt
  const { width, height } = resolveViewportSize(doc)
  const { keyframes, duration, easing } = buildTransitionAnimation(spec, width, height)

  const readyPromise = Promise.resolve(vt.ready).then(
    () => {
      if (activeTransition !== vt || token !== transitionToken) return
      try {
        root.animate?.(keyframes, {
          duration,
          easing,
          fill: 'both',
          pseudoElement: '::view-transition-new(root)'
        })
      } catch {
        // 伪元素动画不可用时静默回退
      }
    },
    () => undefined
  )

  const finishedPromise = Promise.resolve(vt.finished)
    .then(
      () => undefined,
      () => undefined
    )
    .finally(() => {
      if (activeTransition === vt) {
        activeTransition = null
      }
      if (token === transitionToken) {
        root.classList?.remove(VT_ACTIVE_CLASS)
      }
      onAfter?.()
    })

  await Promise.all([readyPromise, finishedPromise])
}
