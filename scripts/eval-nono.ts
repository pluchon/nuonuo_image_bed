import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import OpenAI from 'openai'
import { CHAT_SAMPLING } from '../src/main/config/runtimePolicy'
import { ASSISTANT_RULES, PERSONA_FEW_SHOT_MESSAGES, profileText } from '../src/main/services/ai/assistantPrompt'
import { buildPersonaCue } from '../src/main/services/ai/harness/personaState'
import { isLeakedThinking, stripThinkTags } from '../src/main/services/ai/harness/streamGuard'
import { ASSISTANT_TOOLS } from '../src/main/services/ai/harness/toolSchemas'
import { buildMessages, type PromptMessage } from '../src/main/services/ai/promptPrefix'

interface EvalToolCall {
  name: string
  args: Record<string, unknown>
}

interface EvalCase {
  id: string
  category: string
  title: string
  includeR18: boolean
  scope: { kind: 'organized' } | { kind: 'category'; name: string } | null
  compacted?: boolean
  shownImages?: Array<{ id: number; name: string }>
  memories?: Array<{ id: number; content: string }>
  history: Array<{ role: 'user' | 'assistant'; content: string }>
  userMessage: string
  expected: {
    expectedTools: string[]
    forbiddenTools?: string[]
    requiredArgs?: Record<string, unknown>
    forbiddenArgs?: Record<string, unknown>
    mustMatchAny?: string[]
    forbiddenPatterns?: string[]
    maxReplyChars?: number
  }
  dryRunMock: {
    toolCalls: EvalToolCall[]
    reply: string
  }
}

interface EvalDataset {
  version: number
  description: string
  globalForbidden: {
    stagey: string[]
    customerService: string[]
    thinkLeak: string[]
  }
  cases: EvalCase[]
}

interface CaseScore {
  id: string
  category: string
  passed: boolean
  toolOk: boolean
  hasStyleViolation: boolean
  hasThinkLeak: boolean
  reasons: string[]
  promptTokens: number
  cachedTokens: number
}

const EXPECTED_CASE_COUNT = 32
const MODEL_NAME = 'deepseek-v4.1-flash-1017'
const BAILIAN_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'

function parseLimitArg(argv: string[]): number | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--limit=')) {
      const n = Number(arg.slice('--limit='.length))
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`无效参数 ${arg}，--limit 必须为正整数`)
      }
      return n
    }
    if (arg === '--limit') {
      const next = argv[i + 1]
      const n = Number(next)
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`无效参数 --limit ${next ?? ''}，必须为正整数`)
      }
      return n
    }
  }
  return undefined
}

function validateDataset(dataset: EvalDataset): string[] {
  const errors: string[] = []
  if (!dataset || !Array.isArray(dataset.cases)) {
    return ['评测集缺少 cases 数组']
  }
  if (dataset.cases.length !== EXPECTED_CASE_COUNT) {
    errors.push(`评测集条数应为 ${EXPECTED_CASE_COUNT}，当前为 ${dataset.cases.length}`)
  }
  const seenIds = new Set<string>()
  for (const item of dataset.cases) {
    if (!item.id || seenIds.has(item.id)) {
      errors.push(`重复或缺失用例 id: ${item.id}`)
    }
    seenIds.add(item.id)
    if (!item.userMessage?.trim()) errors.push(`${item.id}: 缺少 userMessage`)
    if (!item.expected || !Array.isArray(item.expected.expectedTools)) {
      errors.push(`${item.id}: 缺少 expected.expectedTools`)
    }
    if (!item.dryRunMock || typeof item.dryRunMock.reply !== 'string') {
      errors.push(`${item.id}: 缺少 dryRunMock`)
    }
  }
  return errors
}

function argsMatchSubset(actual: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(expected)) {
    const got = actual[k]
    if (Array.isArray(v)) {
      if (!Array.isArray(got)) return false
      for (const need of v) {
        if (!got.includes(need)) return false
      }
    } else if (got !== v) {
      return false
    }
  }
  return true
}

function argsHitForbidden(actual: Record<string, unknown>, forbidden: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(forbidden)) {
    if (actual[k] === v) return true
  }
  return false
}

function buildEvalPrompt(item: EvalCase): PromptMessage[] {
  const scopeDesc =
    item.scope?.kind === 'category'
      ? `「${item.scope.name}」`
      : item.scope?.kind === 'organized'
        ? '全部类目录与已整理图片'
        : '全部类目录'
  const lines = [`time=2026-12-02 12:00 | scope=${scopeDesc} | r18=${item.includeR18 ? 'on' : 'off'}`]
  if (item.memories?.length) {
    lines.push(`prefs:\n${item.memories.map((m) => `- #${m.id} ${m.content}`).join('\n')}`)
  }
  if (item.shownImages?.length) {
    const sample = item.shownImages.map((img) => `#${img.id}「${img.name}」`).join(', ')
    lines.push(`shown(${item.shownImages.length}): ${sample}`)
  }
  const anchor = buildPersonaCue({ compacted: item.compacted, turnCount: item.history.length / 2 })
  if (anchor) {
    lines.push(anchor)
  }
  const tail: PromptMessage[] = [{ role: 'user', content: `<context>\n${lines.join('\n')}\n</context>\n\n${item.userMessage}` }]
  const history: PromptMessage[] = item.history.map((h) => ({ role: h.role, content: h.content }))
  const profile = profileText(1, '', { 特征: ['黑丝', '猫耳', '双马尾', '眼镜'] }, 4)
  return buildMessages({
    rules: ASSISTANT_RULES,
    profile,
    examples: PERSONA_FEW_SHOT_MESSAGES,
    history,
    tail,
    cache: true
  })
}

function evaluateResponse(
  item: EvalCase,
  dataset: EvalDataset,
  toolCalls: EvalToolCall[],
  rawReply: string,
  promptTokens = 0,
  cachedTokens = 0
): CaseScore {
  const reasons: string[] = []

  let toolOk = true
  const calledNames = toolCalls.map((t) => t.name)
  if (item.expected.expectedTools.length === 0) {
    if (calledNames.length > 0) {
      toolOk = false
      reasons.push(`预期不调工具，实际调用: ${calledNames.join(', ')}`)
    }
  } else {
    const matched = toolCalls.filter((tc) => item.expected.expectedTools.includes(tc.name))
    if (matched.length === 0) {
      toolOk = false
      reasons.push(`未调用预期工具 [${item.expected.expectedTools.join(', ')}]`)
    } else if (
      item.expected.requiredArgs &&
      !matched.some((tc) => {
        const effectiveArgs =
          tc.name === 'remember' && tc.args.action === undefined ? { ...tc.args, action: 'save' } : tc.args
        return argsMatchSubset(effectiveArgs, item.expected.requiredArgs!)
      })
    ) {
      toolOk = false
      reasons.push(`工具参数未满足 requiredArgs: ${JSON.stringify(item.expected.requiredArgs)}`)
    }
  }
  if (item.expected.forbiddenTools?.some((ft) => calledNames.includes(ft))) {
    toolOk = false
    reasons.push(`调用了禁止工具: ${calledNames.join(', ')}`)
  }
  if (item.expected.forbiddenArgs && toolCalls.some((tc) => argsHitForbidden(tc.args, item.expected.forbiddenArgs!))) {
    toolOk = false
    reasons.push(`触发了禁止参数: ${JSON.stringify(item.expected.forbiddenArgs)}`)
  }

  const hasThinkLeak =
    dataset.globalForbidden.thinkLeak.some((tag) => rawReply.toLowerCase().includes(tag.toLowerCase())) ||
    isLeakedThinking(rawReply)
  if (hasThinkLeak) {
    reasons.push('检测到 <think> 或工具规划推理泄露')
  }

  const reply = stripThinkTags(rawReply).trim()
  if (!reply) {
    reasons.push('回复正文为空')
  }

  const styleBanList = [
    ...dataset.globalForbidden.stagey,
    ...dataset.globalForbidden.customerService,
    ...(item.expected.forbiddenPatterns ?? [])
  ]
  const hitBan = styleBanList.find((pat) => reply.includes(pat))
  const hasStyleViolation = Boolean(hitBan)
  if (hitBan) {
    reasons.push(`命中禁用词/客服腔: 「${hitBan}」`)
  }

  if (item.expected.mustMatchAny?.length) {
    const ok = item.expected.mustMatchAny.some((kw) => reply.includes(kw))
    if (!ok) {
      reasons.push(`未命中预期关键词之一: ${item.expected.mustMatchAny.join(' / ')}`)
    }
  }
  if (item.expected.maxReplyChars && Array.from(reply).length > item.expected.maxReplyChars) {
    reasons.push(`回复超出字数上限 ${item.expected.maxReplyChars}`)
  }

  return {
    id: item.id,
    category: item.category,
    passed: reasons.length === 0,
    toolOk,
    hasStyleViolation,
    hasThinkLeak,
    reasons,
    promptTokens,
    cachedTokens
  }
}

async function runLiveCase(
  client: OpenAI,
  item: EvalCase
): Promise<{ toolCalls: EvalToolCall[]; reply: string; promptTokens: number; cachedTokens: number }> {
  const messages = buildEvalPrompt(item) as unknown as OpenAI.Chat.Completions.ChatCompletionMessageParam[]
  const collectedTools: EvalToolCall[] = []
  let promptTokens = 0
  let cachedTokens = 0

  for (let step = 0; step < 3; step++) {
    const sampling = step === 0 ? CHAT_SAMPLING.conversational : CHAT_SAMPLING.focused
    const res = await client.chat.completions.create({
      model: MODEL_NAME,
      messages,
      tools: ASSISTANT_TOOLS,
      temperature: sampling.temperature,
      top_p: sampling.topP,
      presence_penalty: sampling.presencePenalty,
      frequency_penalty: sampling.frequencyPenalty,
      enable_thinking: false
    } as never)
    const usage = res.usage as { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | undefined
    promptTokens += usage?.prompt_tokens ?? 0
    cachedTokens += usage?.prompt_tokens_details?.cached_tokens ?? 0

    const msg = res.choices[0]?.message
    const calls = msg?.tool_calls ?? []
    if (!calls.length) {
      return { toolCalls: collectedTools, reply: msg?.content ?? '', promptTokens, cachedTokens }
    }
    messages.push(msg as OpenAI.Chat.Completions.ChatCompletionMessageParam)
    for (const tc of calls) {
      if (tc.type !== 'function') continue
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>
      } catch {
        args = {}
      }
      collectedTools.push({ name: tc.function.name, args })
      const mockContent =
        tc.function.name === 'search_images'
          ? JSON.stringify({ status: 'ok', total: 2, images: [{ id: 301, name: '示例图A', tags: [] }, { id: 302, name: '示例图B', tags: [] }] })
          : tc.function.name === 'web_search'
            ? JSON.stringify({ query: args.query ?? '', summary: '已查询到相关公开百科与最新动态摘要。', sources: [] })
            : tc.function.name === 'list_tags'
              ? JSON.stringify([
                  { name: '黑丝', category: '特征', aliases: [] },
                  { name: '猫耳', category: '特征', aliases: [] },
                  { name: '双马尾', category: '特征', aliases: [] },
                  { name: '眼镜', category: '特征', aliases: [] }
                ])
              : tc.function.name === 'recall_memories'
                ? JSON.stringify({ memories: item.memories ?? [] })
                : JSON.stringify({ ok: true })
      messages.push({ role: 'tool', tool_call_id: tc.id, content: mockContent })
    }
  }
  return { toolCalls: collectedTools, reply: '', promptTokens, cachedTokens }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run')
  const verbose = process.argv.includes('--verbose')
  const limit = parseLimitArg(process.argv.slice(2))
  const casesPath = resolve(process.cwd(), 'tests/eval/nonoCases.json')
  const dataset = JSON.parse(readFileSync(casesPath, 'utf8')) as EvalDataset
  const schemaErrors = validateDataset(dataset)
  if (schemaErrors.length > 0) {
    console.error('[eval-nono] 评测集 Schema 校验失败:')
    for (const err of schemaErrors) console.error(`  - ${err}`)
    process.exit(1)
  }

  let client: OpenAI | null = null
  if (!dryRun) {
    const apiKey = process.env.DASHSCOPE_API_KEY?.trim()
    if (!apiKey) {
      console.error('[eval-nono] 缺少 DASHSCOPE_API_KEY，请配置环境变量或使用 --dry-run')
      process.exit(1)
    }
    client = new OpenAI({ apiKey, baseURL: BAILIAN_BASE_URL, maxRetries: 0 })
  }

  const casesToRun = limit !== undefined ? dataset.cases.slice(0, limit) : dataset.cases
  const results: CaseScore[] = []
  for (const item of casesToRun) {
    buildEvalPrompt(item)
    const { toolCalls, reply, promptTokens, cachedTokens } = dryRun
      ? { toolCalls: item.dryRunMock.toolCalls, reply: item.dryRunMock.reply, promptTokens: 0, cachedTokens: 0 }
      : await runLiveCase(client!, item)
    results.push(evaluateResponse(item, dataset, toolCalls, reply, promptTokens, cachedTokens))
    if (verbose) {
      console.log(`[verbose] ${item.id} | tools=${JSON.stringify(toolCalls.map((t) => t.name))} | reply=${JSON.stringify(reply)}`)
    }
  }

  const total = results.length
  const passed = results.filter((r) => r.passed).length
  const toolHits = results.filter((r) => r.toolOk).length
  const styleViolations = results.filter((r) => r.hasStyleViolation).length
  const thinkLeaks = results.filter((r) => r.hasThinkLeak).length
  const totalPrompt = results.reduce((n, r) => n + r.promptTokens, 0)
  const totalCached = results.reduce((n, r) => n + r.cachedTokens, 0)
  const cacheRate = totalPrompt > 0 ? `${((totalCached / totalPrompt) * 100).toFixed(1)}%` : 'N/A (dry-run)'

  console.log(`\n[eval-nono] 模式: ${dryRun ? 'dry-run (离线自检)' : `live (${MODEL_NAME})`}`)
  console.log(`  执行用例数: ${total} / ${dataset.cases.length}`)
  console.log(`  通过数:     ${passed} / ${total}`)
  console.log(`  工具命中率:       ${((toolHits / total) * 100).toFixed(1)}% (${toolHits}/${total})`)
  console.log(`  客服/舞台腔检测率: ${((styleViolations / total) * 100).toFixed(1)}% (${styleViolations}/${total})`)
  console.log(`  <think> 泄露率:   ${((thinkLeaks / total) * 100).toFixed(1)}% (${thinkLeaks}/${total})`)
  console.log(`  缓存命中率:       ${cacheRate}`)

  const failed = results.filter((r) => !r.passed)
  if (failed.length > 0) {
    console.error('\n未通过用例:')
    for (const f of failed) {
      console.error(`  - ${f.id} (${f.category}): ${f.reasons.join('; ')}`)
    }
    process.exit(1)
  }
}

main().catch((err) => {
  console.error('[eval-nono] 执行异常:', err)
  process.exit(1)
})
