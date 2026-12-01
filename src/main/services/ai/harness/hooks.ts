import { getLibraryVersion } from '../../../common/readCache'
import type { AiMessageEntity } from '../../../repositories/aiConversationRepository'
import { stableStringify, type PromptMessage } from '../promptPrefix'
import { loadDictionary } from '../search/hybridSearch'
import { dispatchTool, isToolError, type RegisteredTool, type ToolExecutionResult } from './toolRegistry'
import { ASSISTANT_TOOL_MAP } from './tools'
import { previousReceipt } from './tools/categoryTools'
import { reduceToolOutcome, type HarnessState, type StreamCallback, type ToolEnv } from './types'

export interface ToolCallBlockDecision {
  content: string
  status: 'done' | 'failed'
  summary: string
  isDuplicate?: boolean
}

export interface BeforeToolCallInfo {
  callsCount: number
  toolName: string | null
  tool: RegisteredTool | undefined
  rawArgs: string
  startSummary: string
}

export interface AfterToolCallInfo {
  toolName: string | null
  parsed: unknown
  isDuplicate: boolean
}

export interface ModelTextInfo {
  response: string
  calls: Array<{ type?: string; function?: { name?: string } }>
  streamed: boolean
  streamWasFlushed: boolean
}

export type ModelTextDecision = { action: 'continue' } | { action: 'return'; text: string }

export interface HarnessTurnContext {
  env: ToolEnv
  history: AiMessageEntity[]
  tail: PromptMessage[]
  stateRef: { current: HarnessState }
  includedTags: ReadonlySet<string>
  injectedTags: Set<string>
  libVersion: number
  shownIds: ReadonlySet<number>
  seenCallKeys: Set<string>
  repairedHallucination: boolean
  step: number
  maxSteps: number
  requiredTool?: string
  disableStream: boolean
  stepNeedsRepair: boolean
  onStream?: StreamCallback
  emitAction?: (
    actionId: string,
    toolName: string,
    startSummary: string,
    run: () => Promise<ToolExecutionResult>
  ) => Promise<ToolExecutionResult>
}

export interface HarnessHook {
  beforeStep?: (ctx: HarnessTurnContext) => Promise<void> | void
  beforeToolCall?: (ctx: HarnessTurnContext, call: BeforeToolCallInfo) => ToolCallBlockDecision | null | void
  afterToolCall?: (ctx: HarnessTurnContext, result: AfterToolCallInfo) => void
  onModelText?: (ctx: HarnessTurnContext, info: ModelTextInfo) => Promise<ModelTextDecision | void> | ModelTextDecision | void
}

function normalizeToolCallKey(name: string, rawArgs: string): string {
  try {
    const parsed = JSON.parse(rawArgs || '{}') as unknown
    return `${name}:${stableStringify(parsed)}`
  } catch {
    return `${name}:${rawArgs.trim()}`
  }
}

function hasHallucinatedUnsearchedImages(response: string, shownIds: ReadonlySet<number>): boolean {
  if (/(?:给用户看了\s*\d+\s*张|找到\s*\d+\s*张|(?:找到啦|找到了)[！!，,。\s]*(?:这几张|下面这|给你看看))/u.test(response)) {
    return true
  }
  for (const m of response.matchAll(/#(\d+)\b/gu)) {
    const id = Number(m[1])
    if (Number.isInteger(id) && id > 0 && !shownIds.has(id)) {
      return true
    }
  }
  return false
}

export const afterProposalGuardHook: HarnessHook = {
  beforeStep(ctx) {
    if (ctx.step === 0 && ctx.env.previousProposal !== undefined && ctx.history.at(-1)?.id === ctx.env.previousProposal.messageId) {
      ctx.requiredTool = 'propose_category_change'
      ctx.disableStream = true
    }
  },
  async onModelText(ctx, info) {
    if (
      ctx.requiredTool === 'propose_category_change' &&
      (info.calls.length !== 1 || info.calls[0].type !== 'function' || info.calls[0].function?.name !== 'propose_category_change')
    ) {
      return { action: 'return', text: await previousReceipt(ctx.env) }
    }
  }
}

export const midTurnVocabRefreshHook: HarnessHook = {
  async beforeStep(ctx) {
    if (ctx.step <= 0) return
    const currentLibVer = getLibraryVersion()
    if (currentLibVer === ctx.libVersion) return
    ctx.libVersion = currentLibVer
    const freshDict = await loadDictionary(ctx.env.includeOrganized)
    ctx.env.tags = freshDict.tags
    const midTurnNewTags = freshDict.tags
      .filter((t) => t.general && !ctx.includedTags.has(t.name) && !ctx.injectedTags.has(t.name))
      .map((t) => t.name)
      .slice(-40)
    if (midTurnNewTags.length) {
      for (const tagName of midTurnNewTags) ctx.injectedTags.add(tagName)
      ctx.tail.push({
        role: 'user',
        content: `<context>[图库实时新增] 回答过程中有新整理的已确认图片入库，新增可用标签：${midTurnNewTags.join('、')}。</context>`
      })
    }
  }
}

export const silentFollowupGuardHook: HarnessHook = {
  beforeToolCall(ctx, call) {
    if (
      call.toolName === 'reply_with_followup' &&
      (call.callsCount !== 1 || ctx.stateRef.current.lastSearch || ctx.stateRef.current.awaitingContrast)
    ) {
      return {
        content: '请先完成当前操作，再根据实际结果直接回答。',
        status: 'failed',
        summary: `${call.startSummary} · 需先完成前置操作`
      }
    }
    return null
  }
}

export const duplicateCallHook: HarnessHook = {
  beforeToolCall(ctx, call) {
    if (!call.toolName) return null
    const callKey = normalizeToolCallKey(call.toolName, call.rawArgs)
    if (ctx.seenCallKeys.has(callKey)) {
      return {
        content: JSON.stringify({
          warning: '本轮已经用完全相同的参数调用过该工具，请直接根据已有工具结果回复用户，或换用不同参数。'
        }),
        status: 'failed',
        summary: `${call.startSummary} · 重复跳过`,
        isDuplicate: true
      }
    }
    ctx.seenCallKeys.add(callKey)
    return null
  },
  afterToolCall(ctx, result) {
    if (result.isDuplicate) ctx.stepNeedsRepair = true
  }
}

export const hallucinationRepairHook: HarnessHook = {
  afterToolCall(ctx, result) {
    if (ctx.stateRef.current.awaitingContrast || isToolError(result.parsed)) {
      ctx.stepNeedsRepair = true
      return
    }
    if (result.toolName === 'search_images' && result.parsed && typeof result.parsed === 'object' && !Array.isArray(result.parsed)) {
      const obj = result.parsed as Record<string, unknown>
      if (obj.total === 0 && Array.isArray(obj.closestTags) && obj.closestTags.length > 0) {
        ctx.stepNeedsRepair = true
      }
    }
  },
  async onModelText(ctx, info) {
    if (info.calls.length > 0 || ctx.stateRef.current.awaitingContrast) return
    if (ctx.env.hasInputContext || ctx.stateRef.current.lastSearch) return
    if (!hasHallucinatedUnsearchedImages(info.response, ctx.shownIds)) return
    if (info.streamed && ctx.stateRef.current.blocks.length === 0 && info.streamWasFlushed) {
      ctx.onStream?.({ kind: 'reset' })
    }
    if (!ctx.repairedHallucination && ctx.step < ctx.maxSteps - 1) {
      ctx.repairedHallucination = true
      ctx.stepNeedsRepair = true
      ctx.tail.push(
        { role: 'assistant', content: info.response },
        {
          role: 'user',
          content:
            '<context>[系统纠偏] 你刚才没有调用 search_images 就声称找到了图片或列出了未检索的图片编号。请立即调用 search_images（看新图时设 excludeShown: true）按真实图库检索，拿到工具结果后再用诺诺口吻简洁回复，不要列 #编号。</context>'
        }
      )
      return { action: 'continue' }
    }
    const checkArgs = { semantic: ctx.env.query }
    const searchTool = ASSISTANT_TOOL_MAP.get('search_images')
    const startSummary = searchTool?.formatStart?.(checkArgs) ?? '检索图库'
    const actionId = `s${ctx.step}-hallucination-check`
    const runCheck = () => dispatchTool(ASSISTANT_TOOL_MAP, 'search_images', JSON.stringify(checkArgs), ctx.env, ctx.stateRef.current)
    const check = ctx.emitAction ? await ctx.emitAction(actionId, 'search_images', startSummary, runCheck) : await runCheck()
    ctx.stateRef.current = reduceToolOutcome(ctx.stateRef.current, 'search_images', check.outcome)
    if (ctx.stateRef.current.awaitingContrast) {
      ctx.stepNeedsRepair = true
      ctx.tail.push({ role: 'user', content: check.content })
      return { action: 'continue' }
    }
  }
}

export const BUILTIN_HARNESS_HOOKS: readonly HarnessHook[] = [
  afterProposalGuardHook,
  midTurnVocabRefreshHook,
  duplicateCallHook,
  silentFollowupGuardHook,
  hallucinationRepairHook
]

export function createHarnessContext(params: {
  env: ToolEnv
  history: AiMessageEntity[]
  tail: PromptMessage[]
  stateRef: { current: HarnessState }
  includedTags: ReadonlySet<string>
  addedTags: string[]
  maxSteps: number
  onStream?: StreamCallback
  emitAction?: HarnessTurnContext['emitAction']
}): HarnessTurnContext {
  return {
    env: params.env,
    history: params.history,
    tail: params.tail,
    stateRef: params.stateRef,
    includedTags: params.includedTags,
    injectedTags: new Set(params.addedTags),
    libVersion: getLibraryVersion(),
    shownIds: new Set((params.env.shownImages ?? []).map((img) => img.id)),
    seenCallKeys: new Set<string>(),
    repairedHallucination: false,
    step: 0,
    maxSteps: params.maxSteps,
    disableStream: false,
    stepNeedsRepair: false,
    onStream: params.onStream,
    emitAction: params.emitAction
  }
}

export async function runBeforeStepHooks(hooks: readonly HarnessHook[], ctx: HarnessTurnContext): Promise<void> {
  ctx.requiredTool = undefined
  ctx.disableStream = false
  ctx.stepNeedsRepair = false
  for (const hook of hooks) {
    await hook.beforeStep?.(ctx)
  }
}

export function runBeforeToolHooks(
  hooks: readonly HarnessHook[],
  ctx: HarnessTurnContext,
  call: BeforeToolCallInfo
): ToolCallBlockDecision | undefined {
  for (const hook of hooks) {
    const decision = hook.beforeToolCall?.(ctx, call)
    if (decision) return decision
  }
  return undefined
}

export function runAfterToolHooks(hooks: readonly HarnessHook[], ctx: HarnessTurnContext, result: AfterToolCallInfo): void {
  for (const hook of hooks) {
    hook.afterToolCall?.(ctx, result)
  }
}

export async function runOnModelTextHooks(
  hooks: readonly HarnessHook[],
  ctx: HarnessTurnContext,
  info: ModelTextInfo
): Promise<ModelTextDecision | undefined> {
  for (const hook of hooks) {
    const decision = await hook.onModelText?.(ctx, info)
    if (decision) return decision
  }
  return undefined
}
