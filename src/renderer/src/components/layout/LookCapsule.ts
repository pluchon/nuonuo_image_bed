import { computed, defineComponent, onBeforeUnmount, onMounted, ref } from 'vue'
import { thumbUrl } from '@/api/gallery'
import OrganizeDialog from '@/components/dialogs/OrganizeDialog.vue'
import ReorganizeDialog from '@/components/dialogs/ReorganizeDialog.vue'
import NonoArt from '@/components/nono/NonoArt.vue'
import { useLookStore } from '@/stores/look'
import { useOrganizeStore } from '@/stores/organize'
import { useScanStore } from '@/stores/scan'
import { ICON } from '@/theme/icons'

// 底栏左侧 3 合 1“诺诺整理”统一胶囊与队列/操作浮层卡片
export default defineComponent({
  name: 'LookCapsule',
  components: { NonoArt, OrganizeDialog, ReorganizeDialog },
  setup() {
    const look = useLookStore()
    const org = useOrganizeStore()
    const scan = useScanStore()
    const pillRef = ref<HTMLButtonElement | null>(null)

    const isOrganizing = computed(
      () => org.phase === 'LOOKING' || org.phase === 'PLANNING' || org.phase === 'ASSIGNING' || org.phase === 'FOLLOWING'
    )
    const isReorganizing = computed(() => org.reorganizeBusy || look.reorganizing)
    const isIdle = computed(() => org.phase === 'IDLE' && !isReorganizing.value)
    const isWorking = computed(() => isOrganizing.value || isReorganizing.value || look.busy)
    const pillReady = computed(() => org.phase === 'PLAN_READY')
    const pillWaiting = computed(() => look.waitingForKey || (isIdle.value && org.rating.running))
    const organizeWaiting = computed(() => org.rating.running || look.needsApiKey)
    const reorganizeWaiting = computed(() => org.rating.running || scan.running)

    const pillLabel = computed(() => {
      if (org.phase === 'PLAN_READY') return '方案待确认'
      if (org.phase === 'LOOKING') return '诺诺整理'
      if (org.phase === 'PLANNING') return '整理·出方案'
      if (org.phase === 'ASSIGNING') return '整理·分图'
      if (org.phase === 'FOLLOWING') return '整理·补图'
      if (isReorganizing.value) return '重新整理中'
      if (look.waitingForKey) return '看图待配置'
      if (look.busy) return '诺诺在看图'
      return '诺诺整理'
    })

    const pillBadge = computed<string | null>(() => {
      if (org.phase === 'PLAN_READY') return null
      if (org.phase === 'LOOKING' && org.looked) {
        return `${org.looked.done.toLocaleString('zh-CN')}/${org.looked.total.toLocaleString('zh-CN')}`
      }
      return String(look.count)
    })

    const restCount = computed(() => Math.max(0, look.count - look.rows.length))

    const onPillClick = (): void => {
      if (org.phase === 'PLAN_READY') {
        look.close()
        org.openPlan()
        return
      }
      look.toggle()
    }

    const onClickOrganize = (): void => {
      look.close()
      void org.click()
    }

    const onClickReorganize = (): void => {
      look.close()
      void org.openReorganize()
    }

    const onPlanNow = (): void => {
      look.close()
      void org.planNow()
    }

    const onCancelAll = (): void => {
      void look.cancelAll()
    }

    // 点在卡片和胶囊以外的地方、按 Esc 就收起
    const onDocDown = (e: MouseEvent): void => {
      if (look.open && !(e.target as HTMLElement).closest('[data-look-pop]')) {
        look.close()
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (look.open && e.key === 'Escape') {
        look.close()
      }
    }
    onMounted(() => {
      document.addEventListener('mousedown', onDocDown)
      window.addEventListener('keydown', onKey)
      void look.init()
      void org.init()
    })
    onBeforeUnmount(() => {
      document.removeEventListener('mousedown', onDocDown)
      window.removeEventListener('keydown', onKey)
    })

    return {
      look,
      org,
      pillRef,
      thumbUrl,
      starPath: ICON.spark,
      isIdle,
      isWorking,
      pillReady,
      pillWaiting,
      organizeWaiting,
      reorganizeWaiting,
      pillLabel,
      pillBadge,
      restCount,
      onPillClick,
      onClickOrganize,
      onClickReorganize,
      onPlanNow,
      onCancelAll
    }
  }
})
