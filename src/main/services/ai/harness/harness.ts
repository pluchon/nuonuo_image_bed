import type { AiTimelineBlock } from '@shared/api'
import { BAILIAN_CONFIG, CHAT_SAMPLING, readCloudCredentials } from '../../../config/cloudConfig'
import type { AiConversationEntity, AiMessageEntity } from '../../../repositories/aiConversationRepository'
import { ASSISTANT_RULES, PERSONA_FEW_SHOT_MESSAGES } from '../assistantPrompt'
import type { chatCall } from '../bailianClient'
import { contextUsage, fitContext } from '../contextWindow'
import { workingHistory, type HistoryTurn } from '../conversationCompaction'
import { relevantMemories } from '../memoryRetrieval'
import { profileSnapshotForConversation } from '../profileService'
import { buildMessages, markStepCache, type PromptMessage } from '../promptPrefix'
import { localReply } from '../search/hybridSearch'
import { buildTurnTail, microcompactTail, tailBytes } from './context'
import {
  BUILTIN_HARNESS_HOOKS,
  createHarnessContext,
  runAfterToolHooks,
  runBeforeStepHooks,
  runBeforeToolHooks,
  runOnModelTextHooks,
  type HarnessHook,
  type ToolCallBlockDecision
} from './hooks'
import { detectPersonaStance } from './personaState'
import { createThinkingStreamFilter, isLeakedThinking, isPrematureSearchClaim, stripThinkTags } from './streamGuard'
import { dispatchTool, isToolError, parseToolJson, type RegisteredTool, type ToolExecutionResult } from './toolRegistry'
import { ASSISTANT_TOOL_MAP, ASSISTANT_TOOLS } from './tools'
import {
  reduceToolOutcome,
  replyText,
  userText,
  type AssistantContent,
  type HarnessState,
  type StreamCallback,
  type ToolEnv,
  type UserContent
} from './types'

const MAX_STEPS = 7

export type { StreamCallback }

export function isCloudReady(): boolean {
  return !!readCloudCredentials().dashscopeApiKey
}

export function isConversationalSearch(text: string): boolean {
  return /喜欢|爱了|好看|可爱|漂亮|不错|萌|绝了|太棒|还有|换|别的|其他|看过|诺诺/u.test(text)
}

function parseArgsObject(rawArgs: string): Record<string, unknown> {
  const parsed = parseToolJson(rawArgs)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'APIUserAbortError')
}

function buildSessionState(shownImages: ToolEnv['shownImages']): string | undefined {
  if (!shownImages?.length) return undefined
  const recent = shownImages
    .filter((img): img is { id: number; name: string } => typeof img.name === 'string' && img.name.length > 0)
    .slice(0, 6)
  const sample = recent.length ? `；近期非 R-18 图片：${recent.map((img) => `#${img.id}「${img.name}」`).join('、')}` : ''
  return `[会话状态] 本段对话已展示过 ${shownImages.length} 张图${sample}。若用户说“还有其他的吗”“换几张”“看过了”“再找别的”等想看没展示过的图，调用 search_images 时请设 excludeShown: true。`
}

function createTimeline(stateRef: { current: HarnessState }, onStream?: StreamCallback) {
  const append = (block: AiTimelineBlock) => {
    stateRef.current = { ...stateRef.current, blocks: [...stateRef.current.blocks, block] }
  }
  return {
    emitNarration(raw: string | null | undefined) {
      const text = (raw ?? '').trim()
      if (!text) return
      append({ type: 'narration', text })
      onStream?.({ kind: 'narration_commit', text })
    },
    dedupTrailingNarration(finalText: string) {
      const blocks = stateRef.current.blocks
      const last = blocks.at(-1)
      if (last?.type !== 'narration') return
      const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
      const a = norm(finalText)
      const b = norm(last.text)
      if (a && b && (b === a || a.includes(b))) {
        stateRef.current = { ...stateRef.current, blocks: blocks.slice(0, -1) }
      }
    },
    startAction(id: string, tool: string, summary: string) {
      const block: AiTimelineBlock = { type: 'action', id, tool, summary, status: 'running' }
      append(block)
      onStream?.({ kind: 'action_start', actionId: id, tool, summary, status: 'running', block })
    },
    finishAction(id: string, tool: string, summary: string, status: 'done' | 'failed' | 'aborted') {
      const block: AiTimelineBlock = { type: 'action', id, tool, summary, status }
      stateRef.current = {
        ...stateRef.current,
        blocks: stateRef.current.blocks.map((b) => (b.type === 'action' && b.id === id ? block : b))
      }
      onStream?.({ kind: 'action_end', actionId: id, tool, summary, status, block })
    },
    emitMemoryNotice(prevNotices: string[] | undefined) {
      const next = stateRef.current.memoryNotices
      if (!next?.length || prevNotices === next || prevNotices?.length === next.length) return
      onStream?.({
        kind: 'memory_notice',
        memoryNotice: { notices: next, ...(stateRef.current.memoryNoticeAction ? { action: stateRef.current.memoryNoticeAction } : {}) }
      })
    },
    markAborted() {
      const running = stateRef.current.blocks.filter(
        (b): b is Extract<AiTimelineBlock, { type: 'action' }> => b.type === 'action' && b.status === 'running'
      )
      if (!running.length) return
      stateRef.current = {
        ...stateRef.current,
        blocks: stateRef.current.blocks.map((b) => (b.type === 'action' && b.status === 'running' ? { ...b, status: 'aborted' as const } : b))
      }
      for (const b of running) {
        onStream?.({ kind: 'action_end', actionId: b.id, tool: b.tool, summary: b.summary, status: 'aborted', block: { ...b, status: 'aborted' } })
      }
    }
  }
}

interface PreparedToolCall {
  callId: string
  actionId: string
  toolName: string | null
  tool: RegisteredTool | undefined
  rawArgs: string
  argsObj: Record<string, unknown>
  startSummary: string
  blockedResult?: ToolCallBlockDecision
}

// Claude Code 范式单主循环：固定四层前缀 + 零成本微压缩 + Hooks 管线 + 声明式工具早停 + 交错叙事时间线
export async function runAgentLoop(
  conversation: AiConversationEntity,
  turns: HistoryTurn[],
  history: AiMessageEntity[],
  user: AiMessageEntity,
  env: ToolEnv,
  stateRef: { current: HarnessState },
  scopeName: string | null,
  callModel: typeof chatCall,
  onStream?: StreamCallback,
  hooks: readonly HarnessHook[] = BUILTIN_HARNESS_HOOKS
): Promise<{ text: string; state: HarnessState; interrupted?: boolean }> {
  const u = user.content as UserContent
  const question = [userText(u), env.referenceNotes].filter(Boolean).join('\n\n')
  const allowedTagSet = new Set(env.tags.filter((t) => t.general).map((t) => t.name))
  const { text: profile, includedTags } = await profileSnapshotForConversation(conversation.profileVersion, true, allowedTagSet)
  const addedTags = env.tags.filter((t) => t.general && !includedTags.has(t.name)).map((t) => t.name).slice(-40)
  const memories = await relevantMemories(u.text)
  const turnEnv: ToolEnv = { ...env, preferenceIds: memories.filter((m) => m.kind === 'preference').map((m) => m.id) }
  stateRef.current = { ...stateRef.current, memoryIds: memories.map((m) => m.id) }
  if (turnEnv.signal?.aborted) return { text: '', state: stateRef.current, interrupted: true }

  const assistantRows = history.filter((m) => m.role === 'ASSISTANT')
  const recentAssistantTexts = assistantRows.slice(-4).map((m) => replyText(m.content as AssistantContent))
  const previousInterrupted = (assistantRows.at(-1)?.content as AssistantContent | undefined)?.interrupted === true
  let compactedContext = turns.some((t) => Boolean(t.summary))
  const tail: PromptMessage[] = buildTurnTail(
    question,
    scopeName,
    u.includeR18,
    new Date(),
    memories.map((m) => `#${m.id} ${m.content}`),
    buildSessionState(turnEnv.shownImages),
    {
      recentAssistantTexts,
      previousInterrupted,
      addedTags,
      includeOrganized: turnEnv.includeOrganized,
      isFirstTurn: history.length === 0,
      compacted: compactedContext,
      turnCount: turns.length,
      imageUrls: turnEnv.referenceImageUrls
    }
  )
  const fixedBytes =
    Buffer.byteLength(ASSISTANT_RULES + profile + JSON.stringify(PERSONA_FEW_SHOT_MESSAGES) + JSON.stringify(ASSISTANT_TOOLS)) + 1024
  const stance = detectPersonaStance(u.text)
  const timeline = createTimeline(stateRef, onStream)
  const runTrackedAction = async (
    actionId: string,
    toolName: string,
    startSummary: string,
    run: () => Promise<ToolExecutionResult>
  ): Promise<ToolExecutionResult> => {
    timeline.startAction(actionId, toolName, startSummary)
    const res = await run()
    const doneSummary = ASSISTANT_TOOL_MAP.get(toolName)?.formatDone?.({}, res) ?? startSummary
    timeline.finishAction(actionId, toolName, doneSummary, isToolError(parseToolJson(res.content)) ? 'failed' : 'done')
    return res
  }
  const resolveAwaitingContrast = async (actionId: string) => {
    const startSummary = ASSISTANT_TOOL_MAP.get('search_images')?.formatStart?.({}) ?? '检索图库'
    const fallback = await runTrackedAction(actionId, 'search_images', startSummary, () =>
      dispatchTool(ASSISTANT_TOOL_MAP, 'search_images', '{}', turnEnv, stateRef.current)
    )
    stateRef.current = reduceToolOutcome(stateRef.current, 'search_images', fallback.outcome)
  }

  const hookCtx = createHarnessContext({
    env: turnEnv,
    history,
    tail,
    stateRef,
    includedTags,
    addedTags,
    maxSteps: MAX_STEPS,
    onStream,
    emitAction: runTrackedAction
  })
  let previousStepNeedsRepair = false

  for (let step = 0; step < MAX_STEPS; step++) {
    if (turnEnv.signal?.aborted) {
      timeline.markAborted()
      return { text: '', state: stateRef.current, interrupted: true }
    }
    hookCtx.step = step
    await runBeforeStepHooks(hooks, hookCtx)

    const compactTail = microcompactTail(tail)
    const streamed = Boolean(onStream && !hookCtx.disableStream)
    const streamFilter = createThinkingStreamFilter(streamed ? onStream : undefined)
    const enableThinking = step > 0 && previousStepNeedsRepair
    const useFocusedSampling = stance === 'focused' || Boolean(hookCtx.requiredTool) || enableThinking
    const sampling = useFocusedSampling ? CHAT_SAMPLING.focused : CHAT_SAMPLING.conversational

    let res: Awaited<ReturnType<typeof chatCall>>
    let fitted: ReturnType<typeof fitContext>
    try {
      const histRes = await workingHistory(turns, fixedBytes + tailBytes(compactTail), false, turnEnv.compactionProgress)
      if (histRes.compactedUpToMessageId) onStream?.({ kind: 'compacted', messageId: histRes.compactedUpToMessageId })
      if (histRes.changed && !compactedContext) {
        compactedContext = true
        tail.push({
          role: 'user',
          content:
            '<context>[诺诺核心锚点] 你是白发紫瞳、右鬓别粉色五瓣花夹的毒舌可爱猫娘诺诺；无论聊了多少轮或刚压缩过上下文，都保持微信熟人短句大白话与高攻低防反差，绝不退回客服腔或舞台腔。</context>'
        })
      }
      const built = buildMessages({
        rules: ASSISTANT_RULES,
        profile,
        examples: PERSONA_FEW_SHOT_MESSAGES,
        history: histRes.messages,
        tail: [],
        cache: true
      })
      const prefixLen = 1 + PERSONA_FEW_SHOT_MESSAGES.length
      fitted = fitContext(built.slice(0, prefixLen), built.slice(prefixLen), histRes.changed ? microcompactTail(tail) : compactTail, ASSISTANT_TOOLS)
      const requestMessages = step > 0 ? markStepCache(fitted.messages) : fitted.messages
      if (turnEnv.signal?.aborted) {
        timeline.markAborted()
        return { text: '', state: stateRef.current, interrupted: true }
      }
      res = await callModel({
        kind: 'chat',
        model: BAILIAN_CONFIG.assistantChatModel,
        messages: requestMessages,
        tools: ASSISTANT_TOOLS,
        ...sampling,
        ...(hookCtx.requiredTool ? { requiredTool: hookCtx.requiredTool } : {}),
        ...(enableThinking ? { enableThinking: true, thinkingBudget: 512 } : { enableThinking: false }),
        maxTokens: fitted.maxTokens,
        ...(turnEnv.signal ? { signal: turnEnv.signal } : {}),
        ...(streamed ? { onDelta: (text: string) => streamFilter.onDelta(text) } : {})
      })
    } catch (err) {
      if (isAbortError(err, turnEnv.signal)) {
        timeline.markAborted()
        return { text: stripThinkTags(streamFilter.raw).trim(), state: stateRef.current, interrupted: true }
      }
      throw err
    }

    stateRef.current = { ...stateRef.current, contextUsage: contextUsage(res.usage, fitted.inputBound, res.message) }
    const calls = res.message.tool_calls ?? []
    if (turnEnv.signal?.aborted) {
      const cleanedAbort = stripThinkTags(res.message.content ?? streamFilter.raw)
      if (calls.length > 0) {
        if (!isLeakedThinking(res.message.content ?? streamFilter.raw)) timeline.emitNarration(cleanedAbort)
        return { text: '', state: stateRef.current, interrupted: true }
      }
      return { text: cleanedAbort.trim(), state: stateRef.current, interrupted: true }
    }

    const response = stripThinkTags(res.message.content ?? '').trim()
    const textDecision = await runOnModelTextHooks(hooks, hookCtx, {
      response,
      calls: calls.map((c) => ({ type: c.type, ...(c.type === 'function' ? { function: { name: c.function.name } } : {}) })),
      streamed,
      streamWasFlushed: streamFilter.wasFlushed
    })
    if (textDecision?.action === 'return') return { text: textDecision.text, state: stateRef.current }
    if (textDecision?.action === 'continue') {
      previousStepNeedsRepair = hookCtx.stepNeedsRepair
      continue
    }

    if (calls.length === 0) {
      if (stateRef.current.awaitingContrast) {
        if (!isLeakedThinking(res.message.content ?? '')) timeline.emitNarration(response)
        await resolveAwaitingContrast(`s${step}-awaiting-contrast`)
        return { text: localReply(stateRef.current.lastSearch?.outcome.imageIds.length ?? 0), state: stateRef.current }
      }
      if (streamed && response) streamFilter.flush(true)
      timeline.dedupTrailingNarration(response)
      return { text: response, state: stateRef.current }
    }

    const prepared: PreparedToolCall[] = calls.map((call, idx) => {
      const fn = call.type === 'function' ? call.function : null
      const toolName = fn?.name ?? null
      const tool = toolName ? ASSISTANT_TOOL_MAP.get(toolName) : undefined
      const rawArgs = fn?.arguments ?? '{}'
      const argsObj = fn ? parseArgsObject(rawArgs) : {}
      const startSummary = tool?.formatStart?.(argsObj) ?? '执行操作'
      const actionId = `s${step}-${idx}-${call.id || 'call'}`
      const blockedResult = !fn
        ? { content: JSON.stringify({ error: '不支持的调用' }), status: 'failed' as const, summary: `${startSummary} · 不支持的调用` }
        : runBeforeToolHooks(hooks, hookCtx, { callsCount: calls.length, toolName, tool, rawArgs, startSummary })
      return { callId: call.id, actionId, toolName, tool, rawArgs, argsObj, startSummary, blockedResult }
    })

    const rawToolStepText = res.message.content ?? ''
    const cleanToolStepText = stripThinkTags(rawToolStepText).trim()
    const onlySilentTools = prepared.every((item) => item.tool?.silent)
    const callingSearchBeforeResult =
      !stateRef.current.lastSearch && prepared.some((item) => item.toolName === 'search_images' && !item.blockedResult)
    if (!onlySilentTools && !(callingSearchBeforeResult && isPrematureSearchClaim(cleanToolStepText)) && !isLeakedThinking(rawToolStepText)) {
      timeline.emitNarration(cleanToolStepText)
    }
    tail.push({
      role: 'assistant',
      content: rawToolStepText,
      ...(res.reasoningContent ? { reasoning_content: res.reasoningContent } : {}),
      tool_calls: calls
    })

    const finalizeItem = (item: PreparedToolCall, executed: ToolExecutionResult, mergeSearch = false) => {
      const parsed = parseToolJson(executed.content)
      const isErr = item.blockedResult ? item.blockedResult.status === 'failed' : !item.tool || isToolError(parsed)
      const summary = item.blockedResult ? item.blockedResult.summary : item.tool?.formatDone?.(item.argsObj, executed) ?? item.startSummary
      if (!item.tool?.silent) timeline.finishAction(item.actionId, item.toolName ?? 'unknown', summary, isErr ? 'failed' : 'done')
      if (item.toolName && !item.blockedResult) {
        const prevNotices = stateRef.current.memoryNotices
        stateRef.current = reduceToolOutcome(stateRef.current, item.toolName, executed.outcome, { mergeSearch })
        timeline.emitMemoryNotice(prevNotices)
      }
      runAfterToolHooks(hooks, hookCtx, { toolName: item.toolName, parsed, isDuplicate: Boolean(item.blockedResult?.isDuplicate) })
      tail.push({ role: 'tool', tool_call_id: item.callId, content: executed.content })
      const termination = !item.blockedResult ? item.tool?.terminatesTurn?.(executed.outcome) : null
      if (!termination) return null
      if (termination.dedupNarration) timeline.dedupTrailingNarration(termination.text)
      return { text: termination.text, state: stateRef.current }
    }

    const allReadOnly = prepared.length > 1 && prepared.every((item) => item.tool?.sideEffect === 'read')
    const runSingle = (item: PreparedToolCall, state: HarnessState) =>
      item.blockedResult
        ? Promise.resolve({ content: item.blockedResult.content })
        : dispatchTool(ASSISTANT_TOOL_MAP, item.toolName!, item.rawArgs, turnEnv, state)

    if (allReadOnly) {
      for (const item of prepared) {
        if (!item.tool?.silent) timeline.startAction(item.actionId, item.toolName ?? 'unknown', item.startSummary)
      }
      let results: ToolExecutionResult[]
      try {
        const snapshotState = stateRef.current
        results = await Promise.all(prepared.map((item) => runSingle(item, snapshotState)))
      } catch (err) {
        if (isAbortError(err, turnEnv.signal)) {
          timeline.markAborted()
          return { text: '', state: stateRef.current, interrupted: true }
        }
        throw err
      }
      let mergedSearch = false
      for (let i = 0; i < prepared.length; i++) {
        const isSearch = prepared[i].toolName === 'search_images' && !prepared[i].blockedResult
        const earlyReturn = finalizeItem(prepared[i], results[i], isSearch && mergedSearch)
        if (isSearch) mergedSearch = true
        if (earlyReturn) return turnEnv.signal?.aborted ? { ...earlyReturn, interrupted: true } : earlyReturn
      }
    } else {
      for (const item of prepared) {
        if (turnEnv.signal?.aborted) {
          timeline.markAborted()
          return { text: '', state: stateRef.current, interrupted: true }
        }
        if (!item.tool?.silent) timeline.startAction(item.actionId, item.toolName ?? 'unknown', item.startSummary)
        let executed: ToolExecutionResult
        try {
          executed = await runSingle(item, stateRef.current)
        } catch (err) {
          if (isAbortError(err, turnEnv.signal)) {
            timeline.markAborted()
            return { text: '', state: stateRef.current, interrupted: true }
          }
          throw err
        }
        const earlyReturn = finalizeItem(item, executed)
        if (earlyReturn) return turnEnv.signal?.aborted ? { ...earlyReturn, interrupted: true } : earlyReturn
      }
    }
    if (turnEnv.signal?.aborted) {
      timeline.markAborted()
      return { text: '', state: stateRef.current, interrupted: true }
    }
    previousStepNeedsRepair = hookCtx.stepNeedsRepair
  }

  if (stateRef.current.awaitingContrast && !turnEnv.signal?.aborted) {
    await resolveAwaitingContrast('final-awaiting-contrast')
  }
  return {
    text: stateRef.current.lastSearch ? localReply(stateRef.current.lastSearch.outcome.imageIds.length) : '这次查询还没有完成。',
    state: stateRef.current,
    ...(turnEnv.signal?.aborted ? { interrupted: true } : {})
  }
}
