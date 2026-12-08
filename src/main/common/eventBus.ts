import type { FileOpDoneVO, InboxIngestStateVO, LookStateVO, OrganizeStateVO, RatingProgressVO, ScanStateVO } from '@shared/api'

/**
 * 主进程跨服务强类型事件契约（解耦服务与窗口广播及下游任务触发）。
 */
export type MainAppEvents = {
  'scan:state': ScanStateVO
  'rating:r18': number
  'rating:progress': RatingProgressVO
  'look:state': LookStateVO
  'ai:suggested': null
  'organize:state': OrganizeStateVO
  'fileOp:done': FileOpDoneVO
  'inbox:state': InboxIngestStateVO
  'library:invalidated': undefined
  'system:suspended': boolean
}

export type EventHandler<T> = (payload: T) => void

/**
 * 强类型轻量事件总线，替代散落的服务回调耦合。
 */
export interface TypedEventBus<Events extends object> {
  on<K extends keyof Events>(event: K, handler: EventHandler<Events[K]>): () => void
  once<K extends keyof Events>(event: K, handler: EventHandler<Events[K]>): () => void
  emit<K extends keyof Events>(event: K, payload: Events[K]): void
  clear<K extends keyof Events>(event?: K): void
  listenerCount<K extends keyof Events>(event?: K): number
}

/**
 * 创建一个独立隔离的强类型事件总线实例。
 */
export function createEventBus<Events extends object>(): TypedEventBus<Events> {
  const listeners = new Map<keyof Events, Set<EventHandler<never>>>()

  function getOrCreateSet<K extends keyof Events>(event: K): Set<EventHandler<Events[K]>> {
    let set = listeners.get(event) as Set<EventHandler<Events[K]>> | undefined
    if (!set) {
      set = new Set()
      listeners.set(event, set as unknown as Set<EventHandler<never>>)
    }
    return set
  }

  function on<K extends keyof Events>(event: K, handler: EventHandler<Events[K]>): () => void {
    const set = getOrCreateSet(event)
    set.add(handler)
    return () => {
      set.delete(handler)
      if (set.size === 0) {
        listeners.delete(event)
      }
    }
  }

  function once<K extends keyof Events>(event: K, handler: EventHandler<Events[K]>): () => void {
    const off = on(event, (payload) => {
      off()
      handler(payload)
    })
    return off
  }

  function emit<K extends keyof Events>(event: K, payload: Events[K]): void {
    const set = listeners.get(event) as Set<EventHandler<Events[K]>> | undefined
    if (!set || set.size === 0) return
    for (const handler of [...set]) {
      handler(payload)
    }
  }

  function clear<K extends keyof Events>(event?: K): void {
    if (event === undefined) {
      listeners.clear()
      return
    }
    listeners.delete(event)
  }

  function listenerCount<K extends keyof Events>(event?: K): number {
    if (event !== undefined) {
      return listeners.get(event)?.size ?? 0
    }
    let total = 0
    for (const set of listeners.values()) {
      total += set.size
    }
    return total
  }

  return { on, once, emit, clear, listenerCount }
}
