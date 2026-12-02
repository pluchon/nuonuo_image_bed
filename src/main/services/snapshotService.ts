import { mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { AutoSnapshotVO } from '@shared/api'
import { getLogger } from '../common/logger'
import { atomicWriteFile, retryOnWinBusy } from '../common/winFs'
import { getDatabase } from '../db/client'

const log = getLogger('system')

const AUTO_SNAPSHOT_FILE = /^auto-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.tar\.gz$/
const AUTO_SNAPSHOT_GLOB = /^auto-.*\.tar\.gz$/
const DEFAULT_SNAPSHOT_KEEP = 3
const DEFAULT_SNAPSHOT_INTERVAL_MS = 24 * 3600 * 1000

export function isAutoSnapshotFileName(name: string): boolean {
  return AUTO_SNAPSHOT_FILE.test(name)
}

function autoSnapshotName(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `auto-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}.tar.gz`
}

function snapshotTimeMs(name: string, mtimeMs: number): number {
  const m = AUTO_SNAPSHOT_FILE.exec(name)
  if (!m) return mtimeMs
  const parsed = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime()
  return Number.isFinite(parsed) ? parsed : mtimeMs
}

interface SnapshotFileEntry {
  name: string
  timeMs: number
  byteSize: number
}

async function readAutoSnapshotEntries(snapshotsDir: string, strictPattern: boolean): Promise<SnapshotFileEntry[]> {
  const entries = await readdir(snapshotsDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [] as string[]
    throw err
  })
  const pattern = strictPattern ? AUTO_SNAPSHOT_FILE : AUTO_SNAPSHOT_GLOB
  const existing: SnapshotFileEntry[] = []
  for (const name of entries) {
    if (!pattern.test(name)) continue
    const info = await stat(join(snapshotsDir, name)).catch(() => null)
    if (!info || !info.isFile() || info.size <= 0) continue
    existing.push({ name, timeMs: snapshotTimeMs(name, info.mtimeMs), byteSize: info.size })
  }
  existing.sort((a, b) => b.timeMs - a.timeMs || b.name.localeCompare(a.name))
  return existing
}

// 列出有效自动快照，按时间倒序返回
export async function listAutoSnapshots(snapshotsDir: string): Promise<AutoSnapshotVO[]> {
  const entries = await readAutoSnapshotEntries(snapshotsDir, true)
  return entries.map((entry) => ({
    name: entry.name,
    createdAt: new Date(entry.timeMs).toISOString(),
    byteSize: entry.byteSize
  }))
}

// 定期自动快照轮转：清理残留 .tmp，间隔不足 minIntervalMs 时跳过，超出 keep 份时按时间清理最旧快照
export async function rotateAutoSnapshot(
  snapshotsDir: string,
  options?: { keep?: number; minIntervalMs?: number; now?: Date }
): Promise<string | null> {
  const keep = options?.keep ?? DEFAULT_SNAPSHOT_KEEP
  const minIntervalMs = options?.minIntervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS
  const now = options?.now ?? new Date()
  await mkdir(snapshotsDir, { recursive: true })
  const entries = await readdir(snapshotsDir)
  for (const name of entries) {
    if (name.endsWith('.tmp')) {
      await retryOnWinBusy(() => unlink(join(snapshotsDir, name))).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          log.warn(`清理临时快照失败：${name}`, err)
        }
      })
    }
  }
  const existing = await readAutoSnapshotEntries(snapshotsDir, false)
  const newest = existing[0]
  if (newest && now.getTime() - newest.timeMs < minIntervalMs) {
    return null
  }
  const { pg } = getDatabase()
  const dump = await pg.dumpDataDir('gzip')
  const bytes = Buffer.from(await dump.arrayBuffer())
  const filename = autoSnapshotName(now)
  const target = join(snapshotsDir, filename)
  await atomicWriteFile(target, bytes)
  const updated = [{ name: filename, timeMs: now.getTime(), byteSize: bytes.length }, ...existing.filter((item) => item.name !== filename)]
    .sort((a, b) => b.timeMs - a.timeMs || b.name.localeCompare(a.name))
  const stale = updated.slice(Math.max(0, keep))
  for (const item of stale) {
    await retryOnWinBusy(() => unlink(join(snapshotsDir, item.name))).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`清理旧快照失败：${item.name}`, err)
      }
    })
  }
  log.info(`已生成自动快照：${target}（保留 ${Math.min(updated.length, Math.max(0, keep))} 份）`)
  return target
}
