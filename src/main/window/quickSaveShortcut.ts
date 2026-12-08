import { globalShortcut } from 'electron'
import { isValidQuickSaveHotkey } from '@shared/settings'
import { getLogger } from '../common/logger'
import { ingestClipboard } from '../services/inbox/inboxService'

const log = getLogger('quick-save-hotkey')

let registeredAccelerator: string | null = null

export function unregisterQuickSaveShortcut(): void {
  if (!registeredAccelerator) {
    return
  }
  try {
    globalShortcut.unregister(registeredAccelerator)
  } catch (err) {
    log.warn('注销全局随手存快捷键失败', err)
  }
  registeredAccelerator = null
}

// 同步全局快捷键：开启时监听剪贴板一键入箱，关闭或变更热键时及时注销旧热键
export function syncQuickSaveShortcut(enabled: boolean, rawAccelerator: string, onSaved: () => void): void {
  if (process.env.LTM_E2E_HIDDEN === '1') {
    unregisterQuickSaveShortcut()
    return
  }
  const accelerator = rawAccelerator.trim()
  if (!enabled || !isValidQuickSaveHotkey(accelerator)) {
    unregisterQuickSaveShortcut()
    return
  }
  if (registeredAccelerator === accelerator) {
    return
  }
  unregisterQuickSaveShortcut()
  try {
    const ok = globalShortcut.register(accelerator, () => {
      void ingestClipboard()
        .then((res) => {
          if (res.added > 0) {
            onSaved()
          }
        })
        .catch((err: unknown) => {
          log.warn('全局快捷键收图失败', err)
        })
    })
    if (ok) {
      registeredAccelerator = accelerator
    } else {
      log.warn(`全局随手存快捷键注册失败（可能被其他程序占用）：${accelerator}`)
    }
  } catch (err) {
    log.warn(`全局随手存快捷键注册异常：${accelerator}`, err)
  }
}
