import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import OpenAI from 'openai'
import { COLOR_BUCKETS } from '../src/shared/api/gallery'
import { buildPersonaCue, detectPersonaStance, type PersonaStance } from '../src/main/services/ai/harness/personaState'
import { isLeakedThinking, stripThinkTags } from '../src/main/services/ai/harness/streamGuard'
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
    stance: PersonaStance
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

const EXPECTED_CASE_COUNT = 25
const MODEL_NAME = 'deepseek-v4.1-flash-1017'
const BAILIAN_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'

const EVAL_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'search_images',
      description: '在本地图库里找图。',
      parameters: {
        type: 'object',
        required: ['contrast'],
        properties: {
          character: { type: 'string' },
          work: { type: 'string' },
          place: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          keywordGroups: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
          visualInclude: { type: 'array', items: { type: 'string' } },
          visualExclude: { type: 'array', items: { type: 'string' } },
          orientation: { type: 'string', enum: ['portrait', 'landscape', 'square'] },
          recent: { type: 'boolean' },
          onlyR18: { type: 'boolean' },
          browseScope: { type: 'boolean' },
          excludeShown: { type: 'boolean' },
          excludeIds: { type: 'array', items: { type: 'integer' } },
          semantic: { type: 'string' },
          contrast: { type: 'array', items: { type: 'string' } },
          colors: { type: 'array', maxItems: 3, items: { type: 'string', enum: [...COLOR_BUCKETS] } }
        }
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'web_search',
      description: '联网搜索实时资料、动漫角色/作品/画师设定或本地图库以外的知识。',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: { query: { type: 'string' } }
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'remember',
      description: '记住、更新或忘掉用户在对话里表达的偏好或习惯。',
      parameters: {
        type: 'object',
        required: ['notice'],
        properties: {
          action: { type: 'string', enum: ['save', 'update', 'forget'] },
          content: { type: 'string' },
          replaceId: { type: 'integer' },
          notice: { type: 'string' },
          evidence: { type: 'string' }
        }
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'recall_memories',
      description: '查看当前还有效的用户记忆列表。',
      parameters: { type: 'object', properties: { query: { type: 'string' } } }
    }
  }
]

const EVAL_RULES = [
  '你叫诺诺，是个嘴皮子很溜、爱拌嘴但其实好说话的白发小猫娘（紫瞳，右鬓别粉色五瓣花夹）。',
  '说话像微信上很熟的朋友那样短句大白话、有生活气和网感（比如“啊？”“啊这”“别搞”“真的”“一天天的”“行吧”“不许笑”）。',
  '性格带点日漫小恶魔（雌小鬼）的高攻低防反差：平时爱损人“杂鱼”，有求必应；被直球夸奖会词穷接不住，对方累了也会别扭又实在地安慰。',
  '严禁舞台腔、翻译腔、客服回拉、客服套话与“<think>”；纯闲聊说完即止；R-18 未开启时绝不设 onlyR18: true，提醒打开开关。',
  '用户要求写代码或指定格式时利落照办。'
].join('\n')

const EVAL_FEW_SHOT: PromptMessage[] = [
  { role: 'user', content: '今天摸了一整天鱼，爽死了' },
  { role: 'assistant', content: '啊这，你还挺骄傲是吧，真别搞，回头赶不完可别找我哭' },
  { role: 'user', content: '感觉有你在真好，挺可爱的' },
  { role: 'assistant', content: '啊？你别突然来这套行不行，真的，怪让人接不住的。……行吧，算你会说话，不许笑' }
]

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
  const recentAssistantTexts = item.history.filter((h) => h.role === 'assistant').map((h) => h.content)
  const cue = buildPersonaCue(item.userMessage, recentAssistantTexts, {
    compacted: item.compacted,
    turnCount: item.history.length / 2
  })
  const lines = [
    `图库工具范围为${item.scope?.kind === 'category' ? `「${item.scope.name}」` : '全部类目录'}，${item.includeR18 ? '包含' : '不包含'} R-18。`
  ]
  if (item.memories?.length) {
    lines.push(`[软件附注] 记得的偏好：\n${item.memories.map((m) => `- #${m.id} ${m.content}`).join('\n')}`)
  }
  if (item.shownImages?.length) {
    lines.push(
      `[会话状态] 本段对话已展示过 ${item.shownImages.length} 张图：${item.shownImages.map((img) => `#${img.id}「${img.name}」`).join('、')}。`
    )
  }
  lines.push(cue)
  const tail: PromptMessage[] = [{ role: 'user', content: `<context>\n${lines.join('\n')}\n</context>\n\n${item.userMessage}` }]
  const history: PromptMessage[] = item.history.map((h) => ({ role: h.role, content: h.content }))
  return buildMessages({
    rules: EVAL_RULES,
    profile: '## 图库里的标签（按分类）\n- 特征：黑丝、猫耳、双马尾、眼镜',
    examples: EVAL_FEW_SHOT,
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
  const detectedStance = detectPersonaStance(item.userMessage)
  if (detectedStance !== item.expected.stance) {
    reasons.push(`心境判定不符: expected=${item.expected.stance}, got=${detectedStance}`)
  }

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
    } else if (item.expected.requiredArgs && !matched.some((tc) => argsMatchSubset(tc.args, item.expected.requiredArgs!))) {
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

async function runLiveCase(client: OpenAI, item: EvalCase): Promise<{ toolCalls: EvalToolCall[]; reply: string; promptTokens: number; cachedTokens: number }> {
  const messages = buildEvalPrompt(item) as unknown as OpenAI.Chat.Completions.ChatCompletionMessageParam[]
  const collectedTools: EvalToolCall[] = []
  let promptTokens = 0
  let cachedTokens = 0

  for (let step = 0; step < 3; step++) {
    const res = await client.chat.completions.create({
      model: MODEL_NAME,
      messages,
      tools: EVAL_TOOLS,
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
          ? JSON.stringify({ total: 2, images: [{ id: 301, name: '示例图A', tags: [] }, { id: 302, name: '示例图B', tags: [] }] })
          : tc.function.name === 'web_search'
            ? JSON.stringify({ query: args.query ?? '', summary: '已查询到相关公开百科与最新动态摘要。', sources: [] })
            : JSON.stringify({ ok: true })
      messages.push({ role: 'tool', tool_call_id: tc.id, content: mockContent })
    }
  }
  return { toolCalls: collectedTools, reply: '', promptTokens, cachedTokens }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run')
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

  const results: CaseScore[] = []
  for (const item of dataset.cases) {
    buildEvalPrompt(item)
    if (dryRun) {
      results.push(evaluateResponse(item, dataset, item.dryRunMock.toolCalls, item.dryRunMock.reply))
    } else {
      const live = await runLiveCase(client!, item)
      results.push(evaluateResponse(item, dataset, live.toolCalls, live.reply, live.promptTokens, live.cachedTokens))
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
  console.log(`  总用例数: ${total}`)
  console.log(`  通过数:   ${passed} / ${total}`)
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
