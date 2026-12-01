import type { StreamCallback } from './types'

const THINK_OPEN = '<think>'
const THINK_CLOSE = '</think>'

const LEAKED_THINKING_STARTERS = [
  '<think>',
  '用户说', '用户问', '用户想要', '用户希望', '用户要求', '用户刚才', '用户在', '用户让我', '用户想看', '用户提到', '用户发', '用户给',
  '让我分析', '让我先分析', '让我看看用户', '让我先看看用户', '让我检查', '让我先检查',
  '先分析', '思考：', '思考:', '内心', '【思考', '[思考',
  '好的，用户', '嗯，用户', '好，用户',
  '根据用户', '根据上轮', '根据上一轮', '根据前文', '根据会话状态',
  '承接上一轮', '本轮需要', '这里需要',
  '需要检索', '需要调用', '需要搜索', '需要先检索', '需要先调用', '需要先搜索',
  'let me', 'the user', 'thinking'
] as const

export function stripThinkTags(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/giu, '').replace(/<\/?think>/giu, '')
}

export function isPrematureSearchClaim(text: string): boolean {
  return /(?:找到啦|找到了|给你看看|这几张|都在这里|端上来)/u.test(text)
}

function couldBeLeakedThinkingPrefix(text: string): boolean {
  const trimmed = text.trimStart()
  if (!trimmed) return true
  const lower = trimmed.toLowerCase()
  return LEAKED_THINKING_STARTERS.some((starter) => starter.startsWith(lower))
}

export function isLeakedThinkingPrefix(text: string): boolean {
  return /^\s*(?:<think>|用户(?:说|问|想要|希望|要求|刚才|在|让我|想看|提到|发|给)|让我(?:先)?(?:分析|看看用户|检查)|先分析|思考[:：]|内心|【思考|\[思考|(?:好的|嗯|好)[，,]用户|根据(?:用户|上轮|上一轮|前文|会话状态)|承接上一轮|本轮需要|这里需要|需要(?:先)?(?:检索|调用|搜索)|let\s+me\b|the\s+user\b|thinking[:：\s])/iu.test(
    text
  )
}

export function isLeakedThinking(text: string): boolean {
  if (isLeakedThinkingPrefix(text)) return true
  return /(?:需要(?:先)?(?:检索|调用|搜索|排除|查看|核对|查询)|(?:调用|使用)\s*(?:search_images|search_similar_image|web_search|get_image|list_tags|remember|recall_memories|propose_category_change|read_referenced_images|explain_match|exclude_image)|并排除已展示过的|排除已展示过|excludeShown|keywordGroups|visualInclude|contrast\s*[:：])/u.test(
    text
  )
}

function trailingTagCarryLength(text: string, target: string): number {
  const lower = text.toLowerCase()
  const maxLen = Math.min(lower.length, target.length - 1)
  for (let len = maxLen; len > 0; len--) {
    if (lower.endsWith(target.slice(0, len))) return len
  }
  return 0
}

export interface ThinkingStreamFilter {
  onDelta(chunk: string): void
  flush(canEmit: boolean): void
  readonly raw: string
  readonly wasFlushed: boolean
}

/** 流式过滤 `<think>` 片段与工具规划思考泄露，避免推理原文在界面闪现 */
export function createThinkingStreamFilter(onStream?: StreamCallback): ThinkingStreamFilter {
  let rawAll = ''
  let cleanAll = ''
  let inThink = false
  let tagCarry = ''
  let stepBuf = ''
  let streamFlushed = false
  let suppressed = false

  const pushVisible = (visible: string): void => {
    if (!visible || suppressed) return
    cleanAll += visible
    if (!streamFlushed) {
      stepBuf += visible
      if (isLeakedThinkingPrefix(stepBuf) || isLeakedThinking(stepBuf)) {
        suppressed = true
        stepBuf = ''
        return
      }
      if (!couldBeLeakedThinkingPrefix(stepBuf)) {
        streamFlushed = true
        const ready = stepBuf
        stepBuf = ''
        onStream?.({ kind: 'delta', text: ready })
      }
      return
    }
    if (isLeakedThinking(cleanAll)) {
      suppressed = true
      onStream?.({ kind: 'clear_stream' })
      return
    }
    onStream?.({ kind: 'delta', text: visible })
  }

  return {
    onDelta(chunk: string): void {
      rawAll += chunk
      if (suppressed) return
      let work = tagCarry + chunk
      tagCarry = ''
      let visible = ''
      while (work.length > 0) {
        if (inThink) {
          const closeIdx = work.toLowerCase().indexOf(THINK_CLOSE)
          if (closeIdx >= 0) {
            inThink = false
            work = work.slice(closeIdx + THINK_CLOSE.length)
            continue
          }
          const keep = trailingTagCarryLength(work, THINK_CLOSE)
          if (keep > 0) tagCarry = work.slice(-keep)
          work = ''
          break
        }
        const openIdx = work.toLowerCase().indexOf(THINK_OPEN)
        if (openIdx >= 0) {
          visible += work.slice(0, openIdx)
          inThink = true
          work = work.slice(openIdx + THINK_OPEN.length)
          continue
        }
        const keep = trailingTagCarryLength(work, THINK_OPEN)
        if (keep > 0) {
          visible += work.slice(0, -keep)
          tagCarry = work.slice(-keep)
        } else {
          visible += work
        }
        work = ''
      }
      pushVisible(visible)
    },
    flush(canEmit: boolean): void {
      if (!suppressed && !inThink && tagCarry) {
        const leftover = tagCarry
        tagCarry = ''
        pushVisible(leftover)
      }
      if (canEmit && !suppressed && !streamFlushed && stepBuf) {
        streamFlushed = true
        const ready = stepBuf
        stepBuf = ''
        onStream?.({ kind: 'delta', text: ready })
      }
    },
    get raw(): string {
      return rawAll
    },
    get wasFlushed(): boolean {
      return streamFlushed
    }
  }
}
