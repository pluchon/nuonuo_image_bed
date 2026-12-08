import { IpcChannel } from '@shared/api'
import { BizError } from '../common/bizError'
import {
  confirmDropDockReveal,
  endDropDockDrag,
  markDropDockReady,
  moveDropDockDrag,
  openMainInboxFromDock,
  startDropDockDrag
} from '../window/dropDockWindow'
import { handle } from './handle'

// 注册随手存桌面浮窗控制 IPC 处理器
export function registerDockIpc(): void {
  handle(IpcChannel.dockOpenInbox, async () => {
    openMainInboxFromDock()
  })
  handle(IpcChannel.dockDragStart, async () => {
    startDropDockDrag()
  })
  handle(IpcChannel.dockDragMove, async () => {
    moveDropDockDrag()
  })
  handle(IpcChannel.dockDragEnd, async () => {
    endDropDockDrag()
  })
  handle(IpcChannel.dockReady, async () => {
    markDropDockReady()
  })
  handle(IpcChannel.dockConfirmReveal, async (_event, seq: number) => {
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      throw new BizError('BAD_REQUEST', '无效的浮窗显示序号')
    }
    confirmDropDockReveal(seq)
  })
}
