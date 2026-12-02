import { stat } from 'node:fs/promises'
import { bumpLibraryVersion, invalidateRootDependentCaches } from '../common/readCache'

export const DEFAULT_ROOT_TTL_MS = 2000

interface RootOnlineEntry {
  path: string
  online: boolean
  checkedAt: number
}

const rootOnlineCache = new Map<number, RootOnlineEntry>()

// 清空根目录在线状态缓存（恢复唤醒、扫描结束或主动刷新时调用）
export function invalidateRootOnlineCache(rootId?: number): void {
  if (rootId === undefined) {
    rootOnlineCache.clear()
  } else {
    rootOnlineCache.delete(rootId)
  }
  bumpLibraryVersion()
}

// 这些目录现在能不能访问（短 TTL 缓存仅用于只读视图；破坏性文件操作必须传 fresh: true 实查）
export async function offlineRoots(
  rows: Array<{ rootId: number; rootPath: string }>,
  options?: { fresh?: boolean; ttlMs?: number; now?: number }
): Promise<Set<number>> {
  const roots = new Map(rows.map((r) => [r.rootId, r.rootPath]))
  const off = new Set<number>()
  const fresh = options?.fresh === true
  const ttlMs = options?.ttlMs ?? (process.env.VITEST ? 0 : DEFAULT_ROOT_TTL_MS)
  const now = options?.now ?? Date.now()
  let statusChanged = false
  await Promise.all(
    [...roots].map(async ([id, path]) => {
      const cached = rootOnlineCache.get(id)
      const prevOnline = cached && cached.path === path ? cached.online : undefined
      if (!fresh && ttlMs > 0 && cached && cached.path === path && now - cached.checkedAt < ttlMs) {
        if (!cached.online) {
          off.add(id)
        }
        return
      }
      const ok = await stat(path)
        .then((s) => s.isDirectory())
        .catch(() => false)
      if (prevOnline !== undefined && prevOnline !== ok) {
        statusChanged = true
      }
      rootOnlineCache.set(id, { path, online: ok, checkedAt: now })
      if (!ok) {
        off.add(id)
      }
    })
  )
  if (statusChanged) {
    invalidateRootDependentCaches()
  }
  return off
}
