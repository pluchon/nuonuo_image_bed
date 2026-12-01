import {
  AI_TEXT_MAX,
  AI_TITLE_MAX,
  type AiAskDTO,
  type AiAskResultVO,
  type AiCompactResult,
  type AiMessageVO,
  type AiReplyCacheUsage,
  type AiStatusVO,
  type AiStreamEvent
} from '@shared/api'
import { BAILIAN_CONFIG, readCloudCredentials } from '../../config/cloudConfig'
import { BizError } from '../../common/bizError'
import {
  findConversation,
  findMessages,
  findRecalledMessage,
  insertConversation,
  insertMessage,
  updateVote,
  type AiMessageEntity
} from '../../repositories/aiConversationRepository'
import { cachedSearchValue, searchCacheKey } from '../../repositories/aiSearchCacheRepository'
import { hasSearchableImage, visibleResultIds } from '../../repositories/aiSearchRepository'
import { findLookInfo } from '../../repositories/aiResultRepository'
import { itemsOfImages } from '../galleryService'
import { checkAttachments, type StoredAttachment } from './assistantAttachment'
import { cardCaption } from './assistantPrompt'
import {
  checkReferences,
  conversationFocus,
  ordinaryReferenceDetails,
  referencedHistory,
  scopeQuery,
  visibleReferenceResults
} from './assistantReferences'
import { chatCall } from './bailianClient'
import { classifyCloudError } from './cloudErrors'
import { workingHistory, type CompactionProgress } from './conversationCompaction'
import {
  changeConversation,
  checkId,
  checkScope,
  deleteActiveAnswer,
  deleteConversation,
  editMessage,
  getActiveAnswer,
  getRecalledDraft,
  hasActiveAnswers,
  isConversationBusy,
  listConversations,
  listMessages,
  pinConversation,
  recallMessage,
  renameConversation,
  setActiveAnswer,
  toConversationVO,
  toMessageVO,
  undoDeleteConversation
} from './conversationStore'
import { getEmbeddingThumbsDir, prepareRatedUpload } from './embeddingService'
import { recordEvent } from './eventService'
import { prepareImage } from './imagePrep'
import { estimateCompactedUsage, historyTurns } from './harness/context'
import { requestedSearch, tryFastPath } from './harness/fastPath'
import { isCloudReady, runAgentLoop } from './harness/harness'
import { dispatchTool } from './harness/toolRegistry'
import { ASSISTANT_TOOL_MAP } from './harness/tools'
import {
  attachmentsOf,
  createInitialHarnessState,
  localReplyText,
  reduceToolOutcome,
  replyText,
  type AssistantContent,
  type CurrentConversation,
  type ToolEnv,
  type UserContent
} from './harness/types'
import type { DictTag } from './localRouter'
import { relevantMemories } from './memoryRetrieval'
import { ensureProfile } from './profileService'
import { emptyScopeText, howText, loadDictionary, runSearch } from './search/hybridSearch'

export {
  changeConversation,
  deleteConversation,
  editMessage,
  getRecalledDraft,
  listConversations,
  listMessages,
  pinConversation,
  recallMessage,
  renameConversation,
  toConversationVO,
  toMessageVO,
  undoDeleteConversation
}

// 给模型看的结果最多几张
const BRIEF_MAX = 8

export function getAiStatus(): AiStatusVO {
  return { ready: !!readCloudCredentials().dashscopeApiKey }
}

export async function ask(dto: AiAskDTO): Promise<AiAskResultVO> {
  if (dto?.conversationId == null) return saveQuestion(dto)
  return changeConversation(dto.conversationId, (conversation) => saveQuestion(dto, conversation))
}

async function saveQuestion(dto: AiAskDTO, current?: CurrentConversation): Promise<AiAskResultVO> {
  const text = typeof dto?.text === 'string' ? dto.text.trim() : ''
  if (Array.from(text).length > AI_TEXT_MAX) {
    throw new BizError('BAD_REQUEST', `一次最多 ${AI_TEXT_MAX} 个字`)
  }
  let recalled: StoredAttachment[] = []
  if (dto?.recalledMessageId !== undefined) {
    checkId(dto.recalledMessageId)
    checkId(dto.conversationId)
    const row = await findRecalledMessage(dto.conversationId)
    if (row?.id !== dto.recalledMessageId) throw new BizError('CONFLICT', '这条草稿已经变更，请重新打开对话')
    recalled = attachmentsOf(row.content as UserContent)
  }
  const { attachments, original } = await checkAttachments(dto?.attachments, dto?.attachment, dto?.image, recalled)
  const references = await checkReferences(dto?.references, dto?.conversationId, (ids, origin) => visibleReferenceResults(ids, origin, dto))
  if (!text && !attachments.length && !references.length) throw new BizError('BAD_REQUEST', '说点什么吧')
  const content: UserContent = {
    text,
    scope: checkScope(dto.scope),
    includeR18: dto.includeR18 === true,
    ...(attachments.length ? { attachments } : {}),
    ...(references.length ? { references } : {})
  }
  let conversation = current
  if (!conversation) {
    // 新对话锁定当前的核心档案版本，这段对话里前缀不变
    const profile = await ensureProfile()
    const referenceTitle = references.length === 1 ? references[0].name : references.length ? references.length + ' 张图库图片' : ''
    const title = text
      ? Array.from(text).slice(0, 14).join('')
      : attachments.find((a) => a.kind === 'markdown')?.name || attachments[0]?.name || referenceTitle || '按图找相似'
    const chars = Array.from(title)
    const created = await insertConversation(chars.length <= AI_TITLE_MAX ? title : chars.slice(0, AI_TITLE_MAX - 1).join('') + '…', profile.version)
    conversation = { ...created, lastAt: created.createTime }
  }
  const message = await insertMessage(conversation.id, 'USER', content, original)
  return { conversation: { ...toConversationVO(conversation), updatedAt: message.createTime.toISOString() }, message: toMessageVO(message) }
}

// 只有脱离历史也有明确含义的找图请求可以复用计划；记忆、词表、模型或范围变化时重新规划。
async function standalonePlanKey(
  query: string,
  u: UserContent,
  history: AiMessageEntity[],
  tags: Array<DictTag & { general: boolean }>,
  version: number | null
) {
  const hasShownInHistory = history.some(
    (m) => m.role === 'ASSISTANT' && ((m.content as AssistantContent).imageIds?.length ?? 0) > 0
  )
  const followUpOrConversational =
    /[这那它她他]|上次|刚才|前面|继续|再来|其中|剩下|其他|另外|一样|相似|要求|记住|偏好|喜欢|推荐|解释|比较|第.{0,4}张|按.*(?:筛选|描述)|还有|换|别|看过|爱了|好看|可爱|漂亮|不错|萌|绝了|太棒|诺诺/u
  if (
    attachmentsOf(u).length ||
    query.length > 120 ||
    followUpOrConversational.test(query) ||
    followUpOrConversational.test(u.text) ||
    (hasShownInHistory && /(?:还有|换|别|再|更多|没看够|类似|差不多的|[？?吗呢]$)/u.test(u.text.trim()))
  ) {
    return
  }
  const context: string[] = []
  for (const message of history) {
    if (message.role === 'USER') {
      const previous = message.content as UserContent
      if (attachmentsOf(previous).length) return
      if (previous.text !== u.text) context.push(previous.text)
    } else {
      const reply = message.content as AssistantContent
      if (!reply.how || (!reply.cardCaption && reply.text && reply.text !== localReplyText(0))) return
    }
  }
  const memories = await relevantMemories(u.text)
  return searchCacheKey('search-plan-v2', [
    BAILIAN_CONFIG.assistantChatModel,
    u.text.trim(),
    context,
    u.scope,
    u.includeR18,
    version,
    tags.map((t) => [t.name, t.aliases, t.category, t.general]),
    memories.map((m) => [m.id, m.content])
  ])
}

export async function compactConversation(id: number): Promise<AiCompactResult> {
  return changeConversation(id, async (conversation) => {
    const { turns } = await historyTurns(await findMessages(id))
    const { changed, messages } = await workingHistory(turns, 0, true)
    const lastCompacted = turns.findLast((t) => Boolean(t.summary))
    const checkpoint = lastCompacted ? { messageId: lastCompacted.id, usage: await estimateCompactedUsage(conversation, messages) } : null
    return { changed, checkpoint }
  })
}

export async function abortAnswer(conversationId: number): Promise<boolean> {
  checkId(conversationId)
  const entry = getActiveAnswer(conversationId)
  if (!entry) return false
  entry.controller.abort()
  try {
    await entry.done
  } catch {
    // 等待部分回复落盘和锁释放即可
  }
  return true
}

// 回答这段对话里最后一句还没回复的话：确定性快路径直出，其余进入 Harness 单主循环
export async function answer(
  conversationId: number,
  compactionProgress?: CompactionProgress,
  onStream?: (ev: Omit<AiStreamEvent, 'conversationId'>) => void
): Promise<AiMessageVO> {
  checkId(conversationId)
  if (isConversationBusy(conversationId)) {
    throw new BizError('CONFLICT', '诺诺还在回上一句')
  }
  const controller = new AbortController()
  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  setActiveAnswer(conversationId, { controller, done })
  try {
    const conversation = await findConversation(conversationId)
    if (!conversation) {
      throw new BizError('NOT_FOUND', '这段对话已经不在了')
    }
    const rows = (await findMessages(conversationId)).filter((m) => m.role !== 'TOOL')
    const user = rows[rows.length - 1]
    if (!user || user.role !== 'USER') {
      throw new BizError('CONFLICT', '没有要回复的话')
    }
    const u = user.content as UserContent
    const attachments = attachmentsOf(u)
    const history = rows.slice(0, -1)
    const { dirs, includeOrganized } = await scopeQuery(u.scope)
    const scopeName = u.scope?.kind === 'category' ? u.scope.name : null
    const scopeConds: Array<[string, string]> = scopeName ? [['范围', scopeName]] : []

    const visibleForTurn = async (ids: number[], source?: number) => {
      if (source === undefined) return visibleResultIds(ids, u.includeR18, dirs, includeOrganized)
      const origin = rows.findLast((r) => r.id < source && r.role === 'USER')?.content as UserContent | undefined
      return visibleReferenceResults(ids, origin ?? {}, u)
    }

    const modelUsage: Array<AiReplyCacheUsage | undefined> = []
    const callModel: typeof chatCall = async (request) => {
      const result = await chatCall({ ...request, signal: request.signal ?? controller.signal })
      modelUsage.push(result.cacheUsage)
      return result
    }

    const dict = await loadDictionary(includeOrganized)
    const fast = await tryFastPath({
      user,
      history,
      attachments,
      dirs,
      includeOrganized,
      scopeName,
      scopeConds,
      dict,
      cloudReady: isCloudReady(),
      callModel,
      visibleForTurn
    })

    let content: AssistantContent
    let allAlreadyShown = false
    let interrupted = controller.signal.aborted
    if (fast.content) {
      content = interrupted ? { ...fast.content, interrupted: true } : fast.content
    } else if (interrupted) {
      content = { text: '', how: null, imageIds: [], interrupted: true }
    } else {
      const image = attachments.find((a) => a.kind === 'image')
      const { turns, previousResults } = await historyTurns(history, u.includeR18)
      const focus = !fast.hasInputContext && !fast.refinement ? conversationFocus(history.slice(-8)) : []
      const ordinaryFocus = await ordinaryReferenceDetails(focus.slice(0, BRIEF_MAX), visibleForTurn, !!u.scope, u.includeR18)
      const focusSignature = ordinaryFocus.length ? searchCacheKey('focus', ordinaryFocus) : undefined
      const recentRemarks = focusSignature
        ? history
            .slice(-6)
            .filter((m) => m.role === 'ASSISTANT' && (m.content as AssistantContent).focusSignature === focusSignature)
            .map((m) => replyText(m.content as AssistantContent).slice(0, 400))
        : []
      const focusNote = focusSignature
        ? '前文讨论的图库图片（当前元数据，仅在用户承接话题时参考）：' + JSON.stringify({ 图片: ordinaryFocus, 近期回应: recentRemarks })
        : undefined
      const latestPlan = history.findLast((m) => m.role === 'ASSISTANT' && (m.content as AssistantContent).categoryProposalId)
      const shownIdOrder: number[] = []
      const seenShownIds = new Set<number>()
      for (let i = history.length - 1; i >= 0 && shownIdOrder.length < 40; i--) {
        const row = history[i]
        if (row.role !== 'ASSISTANT') continue
        const ids = (row.content as AssistantContent).imageIds
        if (!Array.isArray(ids)) continue
        for (const id of ids) {
          if (Number.isInteger(id) && id > 0 && !seenShownIds.has(id)) {
            seenShownIds.add(id)
            shownIdOrder.push(id)
            if (shownIdOrder.length >= 40) break
          }
        }
      }
      let shownImages: Array<{ id: number; name: string | null }> | undefined
      if (shownIdOrder.length > 0) {
        const visibleIds = await visibleForTurn(shownIdOrder)
        const visibleOrdered = shownIdOrder.filter((id) => visibleIds.has(id))
        if (visibleOrdered.length > 0) {
          const ordinaryItems = await itemsOfImages(visibleOrdered, false, dirs, includeOrganized)
          const nameById = new Map(ordinaryItems.map((item) => [item.imageId, item.name]))
          shownImages = visibleOrdered.map((id) => ({ id, name: nameById.get(id) ?? null }))
        }
      }
      let referenceImageUrls: string[] | undefined
      if (u.references?.length && fast.reference?.modelReferences?.length) {
        const refImages = await Promise.all(
          fast.reference.modelReferences.slice(0, 4).map(async (ref) => {
            const info = await findLookInfo(ref.imageId).catch(() => undefined)
            // 严格遵守上云闸门：仅非 R-18 且已过分级放行的图片才能附带像素给云端
            if (!info || !info.cloudAllowed) return null
            return prepareImage(info, getEmbeddingThumbsDir(), 512).catch(() => null)
          })
        )
        const urls = refImages.filter((url): url is string => typeof url === 'string' && url.length > 0)
        if (urls.length > 0) referenceImageUrls = urls
      }
      const rawReferenceNote = fast.reference?.modelNote ?? focusNote
      const referenceNotes =
        referenceImageUrls?.length && rawReferenceNote?.startsWith('本轮图库引用的本地记录（仅元数据）：')
          ? rawReferenceNote.replace(
              '本轮图库引用的本地记录（仅元数据）：',
              '本轮用户随消息发来的图库图片（非 R-18 图片画面已直接附在本条消息中，可直接结合画面回答；R-18 仅含元数据）：'
            )
          : rawReferenceNote
      const env: ToolEnv = {
        userText: u.text,
        query: fast.query,
        hasInputContext: fast.hasInputContext,
        compactionProgress,
        tags: dict.tags,
        dirs,
        includeOrganized,
        selectedCategory: scopeName ?? undefined,
        includeR18: u.includeR18,
        userMessageId: user.id,
        candidateIds: fast.candidateIds,
        previousResults,
        shownImages,
        signal: controller.signal,
        previousProposal: latestPlan
          ? { id: (latestPlan.content as AssistantContent).categoryProposalId!, messageId: latestPlan.id }
          : undefined,
        readReferences: async () => {
          if (attachments.length && !u.references?.length) return []
          const refs = u.references?.length ? u.references : conversationFocus(history)
          const chosen = refs.length ? refs : referencedHistory(history)
          return ordinaryReferenceDetails(chosen, visibleForTurn, !u.references?.length && !!u.scope, u.includeR18)
        },
        referenceNotes,
        ...(referenceImageUrls ? { referenceImageUrls } : {}),
        modelReferences: fast.reference?.modelReferences
      }

      const stateRef = { current: createInitialHarnessState(fast.hasInputContext, !!fast.reference?.modelNote) }
      let text = ''
      let answered = false
      const cloudReady = isCloudReady()
      const key =
        !cloudReady &&
        !fast.refinement &&
        !fast.hasInputContext &&
        (await standalonePlanKey(fast.query, u, history, dict.tags, conversation.profileVersion))

      const generate = async () => {
        if (controller.signal.aborted) {
          interrupted = true
          answered = true
          return undefined
        }
        if (image) {
          // 上传图像在本地完成分级闸门校验后再检查云端密钥，并进入统一主循环以复用固定工具集前缀缓存。
          const uploadedUrl = await prepareRatedUpload(image.dataUrl, image.originalHash)
          if (!isCloudReady()) throw new BizError('DEPENDENCY_FAILED', '诺诺还没连上云端')
          const visionEnv: ToolEnv = {
            ...env,
            attachedImage: image,
            referenceImageUrls: [uploadedUrl, ...(env.referenceImageUrls ?? [])]
          }
          const loop = await runAgentLoop(conversation, turns, history, user, visionEnv, stateRef, scopeName, callModel, onStream)
          text = loop.text
          if (loop.interrupted) interrupted = true
          answered = true
          return undefined
        }
        if (!isCloudReady()) {
          if (!fast.hasInputContext && (fast.refinement || requestedSearch(u.text))) {
            const outcome = await runSearch(
              { tagGroups: [], keywordGroups: [[fast.query.toLowerCase()]] },
              dirs,
              u.includeR18,
              dict.tags,
              undefined,
              fast.candidateIds,
              includeOrganized
            )
            outcome.incomplete = '目前仅完成本地文字检索'
            stateRef.current = {
              ...stateRef.current,
              lastSearch: { outcome, conds: [['关键词', fast.query]] }
            }
            answered = true
            return undefined
          }
          throw new BizError('DEPENDENCY_FAILED', '诺诺还没连上云端')
        }
        const loop = await runAgentLoop(conversation, turns, history, user, env, stateRef, scopeName, callModel, onStream)
        text = loop.text
        if (loop.interrupted) interrupted = true
        answered = true
        return !loop.interrupted && !stateRef.current.needsDetails && !stateRef.current.otherToolUsed
          ? stateRef.current.cacheablePlan
          : undefined
      }

      try {
        if (!controller.signal.aborted) {
          const cached = key
            ? await cachedSearchValue(
                key,
                (value): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value),
                generate
              )
            : undefined
          if (cached && !answered) {
            const replayed = await dispatchTool(ASSISTANT_TOOL_MAP, 'search_images', JSON.stringify(cached), env, stateRef.current)
            stateRef.current = reduceToolOutcome(stateRef.current, 'search_images', replayed.outcome)
          }
          if (!answered && !stateRef.current.lastSearch) await generate()
        } else {
          interrupted = true
        }
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && (err.name === 'AbortError' || err.name === 'APIUserAbortError'))) {
          interrupted = true
        } else {
          if (!stateRef.current.lastSearch && stateRef.current.awaitingContrast) {
            const fallback = await dispatchTool(ASSISTANT_TOOL_MAP, 'search_images', '{}', env, stateRef.current)
            stateRef.current = reduceToolOutcome(stateRef.current, 'search_images', fallback.outcome)
          }
          if (!stateRef.current.lastSearch) throw classifyCloudError(err)
          stateRef.current.lastSearch.outcome.incomplete ??= '后续的云端核对暂未完成'
        }
      }

      const state = stateRef.current
      const blocks = state.blocks.length
        ? state.blocks.map((b) =>
            b.type === 'action' && b.status === 'running'
              ? { ...b, status: (interrupted ? 'aborted' : 'done') as 'aborted' | 'done' }
              : b
          )
        : undefined

      if (state.exclusionReply) {
        content = {
          text: state.exclusionReply.text,
          how: state.exclusionReply.how,
          imageIds: state.exclusionReply.imageIds,
          evidence: state.exclusionReply.evidence,
          incomplete: state.exclusionReply.incomplete,
          readLibraryMetadata: true,
          ...(blocks ? { blocks } : {}),
          ...(interrupted ? { interrupted: true } : {}),
          ...(state.contextUsage ? { contextUsage: state.contextUsage } : {}),
          memoryIds: state.memoryIds ?? []
        }
      } else {
        const outcome = state.lastSearch?.outcome
        const imageIds = outcome?.imageIds ?? []
        const found = imageIds.length
        allAlreadyShown = Boolean(outcome?.allAlreadyShown)
        content = {
          text:
            state.directoryProposal?.text ??
            (outcome
              ? text || state.lastSearch?.caption || (interrupted ? '' : localReplyText(found))
              : text || (interrupted ? '' : '诺诺没想好怎么回答，换个说法再问一次吧。')),
          ...(!text && state.lastSearch?.caption && !state.needsDetails ? { cardCaption: true } : {}),
          ...(state.directoryProposal?.categoryProposalId
            ? { categoryProposalId: state.directoryProposal.categoryProposalId, proposalNote: state.directoryProposal.proposalNote }
            : {}),
          how: state.lastSearch ? howText([...scopeConds, ...state.lastSearch.conds], found) : null,
          imageIds,
          evidence: outcome?.evidence,
          incomplete: outcome?.incomplete,
          ...(blocks ? { blocks } : {}),
          ...(interrupted ? { interrupted: true } : {}),
          ...(fast.reference?.focusReferences?.length ? { focusReferences: fast.reference.focusReferences } : {}),
          ...(state.readLibraryMetadata || focusSignature ? { readLibraryMetadata: true } : {}),
          ...(focusSignature && !state.readLibraryMetadata && !outcome && !state.directoryProposal ? { focusSignature } : {}),
          ...(state.contextUsage ? { contextUsage: state.contextUsage } : {}),
          ...(state.discussionReply?.suggestion && !state.readLibraryMetadata && !focusSignature && !fast.hasInputContext
            ? { nextPrediction: state.discussionReply.suggestion }
            : {}),
          memoryIds: state.memoryIds ?? []
        }
        if (outcome && !found && !allAlreadyShown && !(await hasSearchableImage(dirs, u.includeR18, includeOrganized))) {
          if (!content.text.trim() || content.text === localReplyText(0) || content.text === '诺诺没想好怎么回答，换个说法再问一次吧。') {
            content.text = await emptyScopeText(dirs, u.includeR18, includeOrganized)
          }
          content.how = null
          content.incomplete = undefined
        }
      }
      if (state.memoryNotices?.length) {
        content.memoryNotice = {
          notices: state.memoryNotices,
          ...(state.memoryNoticeAction ? { action: state.memoryNoticeAction } : {})
        }
      }
    }

    // 各请求按输入量加权。纯本地回复或任何一次缺少统计时，都没有完整的模型命中率。
    if (modelUsage.length && modelUsage.every((item) => item !== undefined)) {
      content.cacheUsage = modelUsage.reduce((a, b) => ({
        inputTokens: a.inputTokens + b.inputTokens,
        cachedTokens: a.cachedTokens + b.cachedTokens
      }))
    }
    if (!interrupted && content.incomplete && !content.imageIds.length && !allAlreadyShown && (!content.text || content.text === localReplyText(0))) {
      content.text = '目前只完成了部分检索。'
    }
    if (!interrupted && content.imageIds.length && !content.text) {
      const previous = history.findLast((row) => row.role === 'ASSISTANT')?.content as AssistantContent | undefined
      content.text = cardCaption(
        content.imageIds.length,
        previous?.text,
        attachments.some((a) => a.kind === 'image') ? 'similar' : fast.refinement ? 'refine' : 'search'
      )
      content.cardCaption = true
    }
    const saved = await insertMessage(conversationId, 'ASSISTANT', content)
    return toMessageVO(saved, await itemsOfImages(content.imageIds, u.includeR18, dirs, includeOrganized))
  } finally {
    deleteActiveAnswer(conversationId)
    resolveDone()
  }
}

export async function voteMessage(messageId: number, vote: 'UP' | 'DOWN' | null): Promise<void> {
  checkId(messageId)
  if (vote !== 'UP' && vote !== 'DOWN' && vote !== null) throw new BizError('BAD_REQUEST', '反馈不对')
  const updated = await updateVote(messageId, vote)
  if (!updated) throw new BizError('NOT_FOUND', '这条回复已经不在了')
  // 赞和踩只当弱参考：记进事件流，做梦时调整这次用到的记忆的可信度
  if (vote) {
    await recordEvent('reply.vote', null, { vote, memoryIds: (updated.content as AssistantContent).memoryIds ?? [] })
  }
}

export function isAnswering(): boolean {
  return hasActiveAnswers()
}

export async function suggestIdeas(random: () => number = Math.random): Promise<string[]> {
  const dict = await loadDictionary(true)
  const pool = (category: string): string[] => dict.tags.filter((t) => t.category === category && t.general).map((t) => t.name)
  const character = pool('角色')
  const work = pool('作品')
  const theme = pool('主题')
  const place = pool('地点')
  const dirNames = dict.dirs.map((d) => d.name)
  const any = (a: string[]): string => a[Math.floor(random() * a.length)]
  const templates: Array<[string[][], () => string]> = [
    [[character], () => `找${any(character)}的图`],
    [[work, theme], () => `${any(work)}里的${any(theme)}`],
    [[place], () => `${any(place)}拍的${any(['风景', '夜景', '照片'])}`],
    [[dirNames, theme], () => `${any(dirNames)}里的${any(theme)}`],
    [[theme], () => `最近导入的${any(theme)}`],
    [[theme], () => `${any(theme)}的图，要竖的`],
    [[character, theme], () => `${any(character)}的${any(theme)}`],
    [[work], () => `${any(work)}的图`]
  ]
  const usable = templates.filter(([need]) => need.every((p) => p.length > 0))
  for (let k = usable.length - 1; k > 0; k--) {
    const j = Math.floor(random() * (k + 1))
    ;[usable[k], usable[j]] = [usable[j], usable[k]]
  }
  const ideas: string[] = ['陪我聊聊今天的事', '一起想个故事开头']
  for (const [, make] of usable) {
    const t = make()
    if (ideas.length < 4 && !ideas.includes(t)) {
      ideas.push(t)
    }
  }
  return ideas
}
