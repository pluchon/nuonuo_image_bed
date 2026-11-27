import {
  AI_TEXT_MAX,
  AI_TITLE_MAX,
  type AiAttachment,
  type AiConversationVO,
  type AiMessageVO,
  type AiRecalledDraft,
  type AiSearchScope,
  type DirKeyDTO,
  type GalleryItemVO
} from '@shared/api'
import { BizError } from '../../common/bizError'
import {
  findCompactionsByConversation,
  findConversation,
  findConversations,
  findMessages,
  findRecalledMessage,
  reviseLastUserMessage,
  updateConversation,
  type AiConversationEntity,
  type AiMessageEntity
} from '../../repositories/aiConversationRepository'
import { itemsOfImages } from '../galleryService'
import { scopeQuery } from './assistantReferences'
import { summaryMessages } from './conversationCompaction'
import { estimateCompactedUsage, historyTurns } from './harness/context'
import {
  attachmentsOf,
  replyText,
  type AssistantContent,
  type CurrentConversation,
  type UserContent
} from './harness/types'

export interface ActiveAnswerEntry {
  controller: AbortController
  done: Promise<void>
}

// 正在回答 / 正在修改的对话（同一段对话不并发处理）
const activeAnswers = new Map<number, ActiveAnswerEntry>()
const changingConversations = new Set<number>()

export function getActiveAnswer(id: number): ActiveAnswerEntry | undefined {
  return activeAnswers.get(id)
}

export function setActiveAnswer(id: number, entry: ActiveAnswerEntry): void {
  activeAnswers.set(id, entry)
}

export function deleteActiveAnswer(id: number): void {
  activeAnswers.delete(id)
}

export function hasActiveAnswers(): boolean {
  return activeAnswers.size > 0
}

export function isConversationBusy(id: number): boolean {
  return activeAnswers.has(id) || changingConversations.has(id)
}

export function checkId(id: unknown): asserts id is number {
  if (!Number.isInteger(id) || (id as number) <= 0) {
    throw new BizError('BAD_REQUEST', 'id 不对')
  }
}

export function checkScope(scope: unknown): AiSearchScope | null {
  if (scope === null || scope === undefined) return null
  const s = scope as AiSearchScope | DirKeyDTO
  if (s.kind === 'organized') return { kind: 'organized' }
  if (s.kind === 'source') throw new BizError('BAD_REQUEST', '诺诺助手只能检索类目录或已整理图片')
  if (s.kind === 'category' && typeof s.name === 'string') {
    const normalized = s.name.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const parts = normalized.split('/').filter(Boolean)
    if (
      normalized &&
      parts.length > 0 &&
      parts.every((p) => p !== '.' && p !== '..' && !/[:*?"<>|\u0000-\u001f]/.test(p))
    ) {
      return { kind: 'category', name: parts.join('/') }
    }
  }
  throw new BizError('BAD_REQUEST', '范围不对')
}

export async function changeConversation<T>(id: number, change: (conversation: CurrentConversation) => Promise<T>): Promise<T> {
  checkId(id)
  if (isConversationBusy(id)) throw new BizError('CONFLICT', '诺诺正在处理这段对话')
  changingConversations.add(id)
  try {
    const conversation = await findConversation(id)
    if (!conversation) throw new BizError('NOT_FOUND', '这段对话已经不在了')
    return await change(conversation)
  } finally {
    changingConversations.delete(id)
  }
}

export function toConversationVO(c: AiConversationEntity & { lastAt: Date }): AiConversationVO {
  return { id: c.id, title: c.title, pinned: c.pinned, updatedAt: c.lastAt.toISOString() }
}

export async function listConversations(): Promise<AiConversationVO[]> {
  return (await findConversations()).map(toConversationVO)
}

export function toMessageVO(m: AiMessageEntity, images: GalleryItemVO[] = []): AiMessageVO {
  const base = { id: m.id, vote: m.vote ?? null, createdAt: m.createTime.toISOString() }
  if (m.role === 'USER') {
    const c = m.content as UserContent
    const attachments = attachmentsOf(c).map((file): AiAttachment =>
      file.kind === 'image' ? { kind: file.kind, name: file.name, mimeType: file.mimeType, dataUrl: file.dataUrl } : file
    )
    return {
      ...base,
      role: 'user',
      text: c.text,
      scope: c.scope,
      includeR18: c.includeR18,
      how: null,
      images: [],
      attachments,
      ...(c.references?.length ? { references: c.references } : {}),
      image: attachments.find((a) => a.kind === 'image')?.dataUrl ?? null,
      attachment: attachments[0] ?? null
    }
  }
  const c = m.content as AssistantContent
  const hasStoredResults = Boolean(c.imageIds?.length)
  const allHidden = hasStoredResults && !images.length
  return {
    ...base,
    role: 'assistant',
    hasStoredResults,
    images,
    image: null,
    ...(c.categoryProposalId ? { categoryProposalId: c.categoryProposalId, proposalNote: c.proposalNote } : {}),
    ...(c.memoryNotice?.notices?.length ? { memoryNotice: c.memoryNotice } : {}),
    ...(c.blocks?.length ? { blocks: c.blocks } : {}),
    ...(c.interrupted ? { interrupted: true } : {}),
    ...(c.contextUsage ? { contextUsage: c.contextUsage } : {}),
    ...(c.nextPrediction ? { canPredict: true } : {}),
    ...(c.cacheUsage ? { cacheUsage: c.cacheUsage } : {}),
    text: allHidden ? '这些图片目前不在检索范围内。' : replyText(c),
    how: allHidden
      ? null
      : c.incomplete && c.how
        ? c.how.replace(/，找到 \d+ 张$/u, '') + `。目前显示 ${images.length} 张，${c.incomplete}。`
        : c.how?.replace(/(?:至少)?找到 \d+ 张$/u, `找到 ${images.length} 张`) ?? null
  }
}

export async function listMessages(conversationId: number): Promise<AiMessageVO[]> {
  checkId(conversationId)
  const conversation = await findConversation(conversationId)
  if (!conversation) throw new BizError('NOT_FOUND', '这段对话已经不在了')
  const rows = (await findMessages(conversationId)).filter((m) => m.role !== 'TOOL')
  // 同一目录的历史消息共用一次查询，每轮仍按当时的目录和 R-18 开关恢复卡片。
  const batches = new Map<string, { scope: AiSearchScope | DirKeyDTO | null; ids: Set<number>; includeR18: boolean; items: Map<number, GalleryItemVO> }>()
  let scope: AiSearchScope | DirKeyDTO | null = null
  let includeR18 = false
  const messages = rows.map((row) => {
    if (row.role === 'USER') {
      const user = row.content as UserContent
      scope = user.scope ?? null
      includeR18 = user.includeR18 === true
      return { row, includeR18 }
    }
    const ids = (row.content as AssistantContent).imageIds ?? []
    const key = JSON.stringify(scope)
    const batch = batches.get(key) ?? { scope, ids: new Set<number>(), includeR18: false, items: new Map<number, GalleryItemVO>() }
    for (const id of ids) batch.ids.add(id)
    batch.includeR18 ||= includeR18
    batches.set(key, batch)
    return { row, ids, batch, includeR18 }
  })
  for (const batch of batches.values()) {
    if (!batch.ids.size || batch.scope?.kind === 'source') continue
    const { dirs, includeOrganized } = await scopeQuery(batch.scope)
    const items = await itemsOfImages([...batch.ids], batch.includeR18, dirs, includeOrganized)
    for (const item of items) batch.items.set(item.imageId, item)
  }
  const result = messages.map(({ row, ids, batch, includeR18: rowIncludeR18 }) => {
    const images: GalleryItemVO[] = []
    for (const id of ids ?? []) {
      const item = batch?.items.get(id)
      if (item && (rowIncludeR18 || !item.isR18)) images.push(item)
    }
    return toMessageVO(row, images)
  })
  const compactions = new Map((await findCompactionsByConversation(conversationId)).map((c) => [c.upToMessageId, c.summary]))
  for (const vo of result) {
    if (vo.role === 'assistant' && compactions.has(vo.id)) {
      vo.compactedAfter = true
    }
  }
  const latest = rows.findLastIndex(
    (row) => row.role === 'ASSISTANT' && Boolean(compactions.get(row.id) || (row.content as AssistantContent).compactSummary)
  )
  const summary = latest >= 0 ? compactions.get(rows[latest].id) ?? (rows[latest].content as AssistantContent).compactSummary : undefined
  if (summary) {
    const { turns: tail } = await historyTurns(rows.slice(latest + 1))
    const lastReply = result.findLast((m) => m.role === 'assistant')
    if (lastReply && (lastReply.id <= rows[latest].id || !lastReply.contextUsage)) {
      lastReply.contextUsage = await estimateCompactedUsage(conversation, [
        ...summaryMessages(summary),
        ...tail.flatMap((t) => t.messages)
      ])
    }
  }
  return result
}

function recalledDraft(row: AiMessageEntity): AiRecalledDraft {
  const content = row.content as UserContent
  return {
    messageId: row.id,
    text: content.text,
    attachments: toMessageVO(row).attachments ?? [],
    references: content.references ?? [],
    scope: content.scope?.kind === 'category' || content.scope?.kind === 'organized' ? content.scope : null,
    includeR18: content.includeR18 === true
  }
}

export async function getRecalledDraft(conversationId: number): Promise<AiRecalledDraft | null> {
  checkId(conversationId)
  if (!(await findConversation(conversationId))) throw new BizError('NOT_FOUND', '这段对话已经不在了')
  const row = await findRecalledMessage(conversationId)
  return row ? recalledDraft(row) : null
}

export async function recallMessage(conversationId: number, messageId: number): Promise<AiRecalledDraft> {
  checkId(messageId)
  return changeConversation(conversationId, async () => recalledDraft(await reviseLastUserMessage(conversationId, messageId)))
}

export async function editMessage(conversationId: number, messageId: number, text: string): Promise<AiMessageVO> {
  checkId(messageId)
  if (typeof text !== 'string' || Array.from(text.trim()).length > AI_TEXT_MAX) {
    throw new BizError('BAD_REQUEST', `一次最多 ${AI_TEXT_MAX} 个字`)
  }
  return changeConversation(conversationId, async () =>
    toMessageVO(
      await reviseLastUserMessage(conversationId, messageId, (row) => {
        const content = row.content as UserContent
        if (!text.trim() && !attachmentsOf(content).length && !content.references?.length) throw new BizError('BAD_REQUEST', '说点什么吧')
        return { ...content, preparedProposalId: undefined, text: text.trim() }
      })
    )
  )
}

export async function renameConversation(id: number, title: string): Promise<AiConversationVO> {
  checkId(id)
  const name = typeof title === 'string' ? title.trim() : ''
  if (!name) throw new BizError('BAD_REQUEST', '名字不能是空的')
  if (Array.from(name).length > AI_TITLE_MAX) throw new BizError('BAD_REQUEST', `名字最多 ${AI_TITLE_MAX} 个字`)
  if ((await updateConversation(id, { title: name })) === 0) throw new BizError('NOT_FOUND', '这段对话已经不在了')
  return toConversationVO((await findConversation(id))!)
}

export async function pinConversation(id: number, pinned: boolean): Promise<void> {
  checkId(id)
  if ((await updateConversation(id, { pinned: pinned === true })) === 0) throw new BizError('NOT_FOUND', '这段对话已经不在了')
}

export async function deleteConversation(id: number): Promise<void> {
  checkId(id)
  if (!(await findConversation(id))) throw new BizError('NOT_FOUND', '这段对话已经不在了')
  await updateConversation(id, { deleteState: 1 })
}

export async function undoDeleteConversation(id: number): Promise<void> {
  checkId(id)
  if (!(await findConversation(id, true))) throw new BizError('NOT_FOUND', '这段对话已经不在了')
  await updateConversation(id, { deleteState: 0 })
}
