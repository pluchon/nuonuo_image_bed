import { computed, ref } from 'vue'
import type { AutoSnapshotVO, DataInfoVO, RestoreBackupDTO } from '@shared/api'
import { cleanCache, exportBackup, fetchDataInfo, listSnapshots, openDataDir, restoreBackup } from '@/api/system'
import type { useGalleryStore } from '@/stores/gallery'
import type { useLibraryStore } from '@/stores/library'
import type { useSettingsStore } from '@/stores/settings'
import type { useTagsStore } from '@/stores/tags'
import type { useToastStore } from '@/stores/toast'

// 字节数写成 KB / MB / GB
export function formatBytes(n: number): string {
  if (n < 1024 * 1024) {
    return `${Math.round(n / 1024)} KB`
  }
  if (n < 1024 * 1024 * 1024) {
    return `${(n / 1024 / 1024).toFixed(1)} MB`
  }
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
}

export interface UseSettingsBackupOptions {
  settings: ReturnType<typeof useSettingsStore>
  library: ReturnType<typeof useLibraryStore>
  tags: ReturnType<typeof useTagsStore>
  gallery: ReturnType<typeof useGalleryStore>
  toast: ReturnType<typeof useToastStore>
  fail: (err: unknown) => void
}

export function useSettingsBackup(opts: UseSettingsBackupOptions) {
  const { settings, library, tags, gallery, toast, fail } = opts

  const info = ref<DataInfoVO | null>(null)
  const snapshots = ref<AutoSnapshotVO[]>([])
  const busy = ref(false)
  const restoreAsk = ref<RestoreBackupDTO | null>(null)
  const restoreBusy = ref(false)

  const loadInfo = async (): Promise<void> => {
    try {
      info.value = await fetchDataInfo()
    } catch (err) {
      fail(err)
    }
  }

  const loadSnapshots = async (): Promise<void> => {
    try {
      snapshots.value = await listSnapshots()
    } catch {
      snapshots.value = []
    }
  }

  const latestSnapshot = computed(() => snapshots.value[0] ?? null)

  const onOpenData = (): void => {
    openDataDir().catch(fail)
  }

  const onClean = async (): Promise<void> => {
    if (busy.value || restoreBusy.value) return
    busy.value = true
    try {
      const res = await cleanCache()
      toast.show(res.removed > 0 ? `清理了 ${res.removed} 张用不到的缩略图，腾出 ${formatBytes(res.freedBytes)}` : '没有用不到的缩略图')
      await loadInfo()
    } catch (err) {
      fail(err)
    } finally {
      busy.value = false
    }
  }

  const onBackup = async (): Promise<void> => {
    if (busy.value || restoreBusy.value) return
    busy.value = true
    try {
      const where = await exportBackup()
      if (where) toast.show(`已导出备份到 ${where}`)
    } catch (err) {
      fail(err)
    } finally {
      busy.value = false
    }
  }

  const askRestore = (dto: RestoreBackupDTO): void => {
    if (busy.value || restoreBusy.value) return
    restoreAsk.value = dto
  }

  const cancelRestore = (): void => {
    if (restoreBusy.value) return
    restoreAsk.value = null
  }

  const confirmRestore = async (): Promise<void> => {
    const dto = restoreAsk.value
    if (!dto || restoreBusy.value) return
    restoreBusy.value = true
    try {
      const restored = await restoreBackup(dto)
      restoreAsk.value = null
      if (!restored) return
      await Promise.all([settings.load(), library.load(), tags.load(), gallery.load(), loadInfo(), loadSnapshots()])
      toast.show('已从备份恢复图库数据')
    } catch (err) {
      restoreAsk.value = null
      fail(err)
    } finally {
      restoreBusy.value = false
    }
  }

  return {
    info,
    snapshots,
    latestSnapshot,
    busy,
    restoreAsk,
    restoreBusy,
    loadInfo,
    loadSnapshots,
    onOpenData,
    onClean,
    onBackup,
    askRestore,
    cancelRestore,
    confirmRestore
  }
}
