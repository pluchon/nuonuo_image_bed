import { onBeforeUnmount, onMounted, ref } from 'vue'
import { AI_CREDENTIAL_KEYS, type AiCredentialKey, type AiCredentialPatch, type AiCredentialStatus } from '@shared/settings'
import { fetchAiCredentials, saveAiCredentials } from '@/api/settings'
import { useAssistantStore } from '@/stores/assistant'
import type { useSettingsStore } from '@/stores/settings'
import { useViewStore } from '@/stores/view'

export const CREDENTIAL_PLACEHOLDERS = { saved: '已保存', environment: '使用环境变量', missing: '未设置' } as const
const emptyCredentials = (): Record<AiCredentialKey, string> => ({ dashscopeApiKey: '' })

export function useSettingsAi(settings: ReturnType<typeof useSettingsStore>, fail: (err: unknown) => void) {
  const credentialStatus = ref<AiCredentialStatus | null>(null)
  const credentialDraft = ref(emptyCredentials())
  const queuedCredentials = new Map<AiCredentialKey, AiCredentialPatch>()

  const loadCredentials = async (): Promise<void> => {
    try {
      credentialStatus.value = await fetchAiCredentials()
    } catch (err) {
      fail(err)
    }
  }

  const persistCredentials = (resetKey?: AiCredentialKey): void => {
    if (!credentialStatus.value) return
    const patch: AiCredentialPatch = {}
    if (resetKey) {
      credentialDraft.value[resetKey] = ''
    }
    for (const key of resetKey ? [resetKey] : AI_CREDENTIAL_KEYS) {
      const value = key === resetKey ? null : credentialDraft.value[key].trim()
      if (value === '') {
        credentialDraft.value[key] = ''
      } else if (queuedCredentials.get(key)?.[key] !== value) {
        patch[key] = value
        queuedCredentials.set(key, patch)
      }
    }
    if (!Object.keys(patch).length) return
    void saveAiCredentials(patch)
      .then((next) => {
        const wasReady = credentialStatus.value?.dashscopeApiKey !== 'missing'
        credentialStatus.value = next
        for (const key of AI_CREDENTIAL_KEYS) {
          if (queuedCredentials.get(key) === patch && patch[key] === credentialDraft.value[key].trim()) {
            credentialDraft.value[key] = ''
          }
        }
        if (wasReady !== (next.dashscopeApiKey !== 'missing') && useViewStore().page === 'assistant') {
          void useAssistantStore().enter()
        }
      })
      .catch(fail)
      .finally(() => {
        for (const key of AI_CREDENTIAL_KEYS) {
          if (queuedCredentials.get(key) === patch) queuedCredentials.delete(key)
        }
      })
  }

  // 在密钥字段之间切换时合并提交，避免只保存一半 AccessKey。
  const onCredentialFocusOut = (event: FocusEvent): void => {
    if (settings.tab !== 'ai') return
    const next = event.relatedTarget
    if (!(next instanceof HTMLElement) || !next.closest('.set-dlg__credential, .set-dlg__credential-reset')) {
      persistCredentials()
    }
  }

  const flushCredentials = (): void => persistCredentials()

  onMounted(() => {
    window.addEventListener('beforeunload', flushCredentials)
  })
  onBeforeUnmount(() => {
    window.removeEventListener('beforeunload', flushCredentials)
    persistCredentials()
  })

  return {
    credentialStatus,
    credentialDraft,
    credentialPlaceholders: CREDENTIAL_PLACEHOLDERS,
    loadCredentials,
    persistCredentials,
    onCredentialFocusOut
  }
}
