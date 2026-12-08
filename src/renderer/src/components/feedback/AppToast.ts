import { computed, defineComponent } from 'vue'
import { useToastStore } from '@/stores/toast'

// 顶部提示条：从窗口顶部弹入；可撤销的操作带“撤销”，失败时红色图标 + “知道了”，耗时操作显示转圈加载图标
export default defineComponent({
  name: 'AppToast',
  setup() {
    const toast = useToastStore()
    const isError = computed(() => toast.kind === 'error')
    const isLoading = computed(() => toast.kind === 'loading')
    return { toast, isError, isLoading }
  }
})
