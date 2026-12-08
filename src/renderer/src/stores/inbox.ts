import { defineStore } from 'pinia'
import type { InboxIngestResultVO, InboxIngestStateVO } from '@shared/api'
import { fetchInboxState, inboxIngestClipboard, inboxIngestFiles, inboxIngestUrl, onInboxState, openInboxFolder } from '@/api/inbox'
import { useGalleryStore } from './gallery'
import { useLibraryStore } from './library'
import { useToastStore } from './toast'
import { useViewStore } from './view'

const MAX_RECENT = 3

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function emptyInboxState(): InboxIngestStateVO {
  return { active: false, total: 0, done: 0, skipped: 0, recent: [] }
}

let unsubscribe: (() => void) | null = null
let activeIngestCalls = 0

// 随手存（暂存箱）状态：接收主进程推送的摄入进度、触发文件/剪贴板摄入并刷新图库
export const useInboxStore = defineStore('inbox', {
  state: () => ({
    state: emptyInboxState()
  }),
  actions: {
    async init(): Promise<void> {
      unsubscribe?.()
      unsubscribe = onInboxState((next) => this.applyState(next))
      try {
        this.applyState(await fetchInboxState())
      } catch {
        // 启动阶段获取失败时保留空态，后续由主进程推送补齐
      }
    },
    applyState(next: InboxIngestStateVO): void {
      const wasActive = this.state.active
      const prevDone = this.state.done
      this.state = {
        ...next,
        recent: (next.recent ?? []).slice(0, MAX_RECENT)
      }
      // 来自桌面悬浮窗或外部 API 触发的摄入完成时，同步刷新主窗口图库计数与网格
      const finished = (wasActive && !next.active) || (!next.active && next.done > prevDone)
      if (finished && activeIngestCalls === 0) {
        void this.refreshGallery()
      }
    },
    async refreshGallery(): Promise<void> {
      await Promise.all([useLibraryStore().load(), useGalleryStore().afterEdit()])
    },
    reportResult(res: InboxIngestResultVO, emptyClipboardHint = false): void {
      const toast = useToastStore()
      const viewStore = useViewStore()
      const inInbox = viewStore.page === 'gallery' && viewStore.view === 'inbox'
      const goInbox = inInbox ? undefined : () => viewStore.show('inbox')
      const actionLabel = inInbox ? undefined : '去看看'

      if (res.added > 0) {
        const extras: string[] = []
        if (res.duplicates > 0) extras.push(`${res.duplicates} 张已存在`)
        if (res.failed > 0) extras.push(`${res.failed} 张失败`)
        const suffix = extras.length > 0 ? `（${extras.join('，')}）` : ''
        toast.show(`已存入暂存箱 ${res.added} 张${suffix}`, 'ok', goInbox, actionLabel)
        return
      }
      if (res.duplicates > 0) {
        toast.show(`暂存箱已有这 ${res.duplicates} 张图片`, 'ok', goInbox, actionLabel)
        return
      }
      if (res.failed > 0 || res.error) {
        toast.show(res.error ?? `有 ${res.failed} 张没存进暂存箱`, 'error')
        return
      }
      if (res.skipped > 0 || emptyClipboardHint) {
        toast.show(emptyClipboardHint ? '剪贴板里没有图片' : '没有可存入暂存箱的图片')
      }
    },
    async ingestFiles(paths: string[]): Promise<InboxIngestResultVO | null> {
      if (paths.length === 0) {
        return null
      }
      activeIngestCalls += 1
      try {
        const res = await inboxIngestFiles([...paths])
        await this.refreshGallery()
        this.reportResult(res, false)
        return res
      } catch (err) {
        useToastStore().show(errText(err), 'error')
        return null
      } finally {
        activeIngestCalls -= 1
      }
    },
    async ingestClipboard(): Promise<InboxIngestResultVO | null> {
      activeIngestCalls += 1
      try {
        const res = await inboxIngestClipboard()
        await this.refreshGallery()
        this.reportResult(res, true)
        return res
      } catch (err) {
        useToastStore().show(errText(err), 'error')
        return null
      } finally {
        activeIngestCalls -= 1
      }
    },
    async ingestUrl(url: string): Promise<InboxIngestResultVO | null> {
      activeIngestCalls += 1
      try {
        const res = await inboxIngestUrl(url)
        await this.refreshGallery()
        this.reportResult(res, false)
        return res
      } catch (err) {
        useToastStore().show(errText(err), 'error')
        return null
      } finally {
        activeIngestCalls -= 1
      }
    },
    async openFolder(): Promise<void> {
      try {
        await openInboxFolder()
      } catch (err) {
        useToastStore().show(errText(err), 'error')
      }
    }
  }
})
