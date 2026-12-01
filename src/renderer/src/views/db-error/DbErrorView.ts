import { computed, defineComponent, ref, watch } from 'vue'
import type { AutoSnapshotVO, RestoreBackupDTO } from '@shared/api'
import { listSnapshots, restoreBackup } from '@/api/system'
import ConfirmDialog from '@/components/dialogs/ConfirmDialog.vue'
import AppToast from '@/components/feedback/AppToast.vue'
import NonoArt from '@/components/nono/NonoArt.vue'
import { useBootStore } from '@/stores/boot'
import { useToastStore } from '@/stores/toast'

// 图库数据打不开：诺诺占位、标题、“重试”按钮，数据损坏时提供快照或备份文件恢复
export default defineComponent({
  name: 'DbErrorView',
  components: { NonoArt, ConfirmDialog, AppToast },
  setup() {
    const boot = useBootStore()
    const toast = useToastStore()
    const snapshots = ref<AutoSnapshotVO[]>([])
    const snapshotsLoaded = ref(false)
    const restoreAsk = ref<RestoreBackupDTO | null>(null)
    const restoreBusy = ref(false)

    const isBroken = computed(() => boot.db === 'BROKEN')
    const latestSnapshot = computed(() => snapshots.value[0] ?? null)
    const busy = computed(() => boot.retrying || restoreBusy.value)
    const title = computed(() =>
      boot.db === 'LOCKED' ? '图库数据被占用，暂时打不开' : '图库数据损坏，暂时打不开'
    )

    watch(
      () => boot.db,
      async (db) => {
        if (db === 'BROKEN' && !snapshotsLoaded.value) {
          snapshotsLoaded.value = true
          try {
            snapshots.value = await listSnapshots()
          } catch {
            snapshots.value = []
          }
        }
      },
      { immediate: true }
    )

    const onRetry = (): void => {
      if (restoreBusy.value) {
        return
      }
      void boot.retry()
    }

    const askRestore = (dto: RestoreBackupDTO): void => {
      if (busy.value) {
        return
      }
      restoreAsk.value = dto
    }

    const cancelRestore = (): void => {
      if (restoreBusy.value) {
        return
      }
      restoreAsk.value = null
    }

    const confirmRestore = async (): Promise<void> => {
      const dto = restoreAsk.value
      if (!dto || restoreBusy.value) {
        return
      }
      restoreBusy.value = true
      try {
        const restored = await restoreBackup(dto)
        restoreAsk.value = null
        if (!restored) {
          return
        }
        await boot.retry()
        if (boot.ready) {
          toast.show('已从备份恢复图库数据')
        } else {
          toast.show('恢复后图库数据仍无法打开', 'error')
        }
      } catch (err) {
        restoreAsk.value = null
        toast.show(err instanceof Error ? err.message : String(err), 'error')
      } finally {
        restoreBusy.value = false
      }
    }

    return {
      boot,
      title,
      isBroken,
      latestSnapshot,
      busy,
      restoreAsk,
      restoreBusy,
      onRetry,
      askRestore,
      cancelRestore,
      confirmRestore
    }
  }
})
