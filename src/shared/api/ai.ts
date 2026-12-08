// 诺诺助手、AI 看图、建议、整理、重新整理与用量统计 IPC 契约
import type { DirKeyDTO, GalleryItemVO } from './gallery'

export const AI_IPC_CHANNELS = {
  aiStatus: 'ai:status',
  aiIdeas: 'ai:ideas',
  aiPredict: 'ai:predict',
  aiConversations: 'ai:conversations',
  aiMessages: 'ai:messages',
  aiAsk: 'ai:ask',
  aiAttachmentOriginal: 'ai:attachmentOriginal',
  aiEditMessage: 'ai:editMessage',
  aiRecallMessage: 'ai:recallMessage',
  aiRecalledDraft: 'ai:recalledDraft',
  aiAnswer: 'ai:answer',
  aiAbort: 'ai:abort',
  aiCompact: 'ai:compact',
  aiPolicy: 'ai:policy',
  aiUsageStats: 'ai:usageStats',
  aiReferencePreviews: 'ai:referencePreviews',
  aiEmbeddingLimit: 'ai:embeddingLimit',
  aiResetRules: 'ai:resetRules',
  aiPreference: 'ai:preference',
  categoryProposal: 'ai:categoryProposal',
  categoryProposalDecide: 'ai:categoryProposalDecide',
  aiRename: 'ai:rename',
  aiPin: 'ai:pin',
  aiDelete: 'ai:delete',
  aiUndoDelete: 'ai:undoDelete',
  aiVote: 'ai:vote',
  lookState: 'look:state',
  lookRetry: 'look:retry',
  lookNow: 'look:now',
  lookCancelAll: 'look:cancelAll',
  lookRefreshSuggestion: 'look:refreshSuggestion',
  lookRefreshStatus: 'look:refreshStatus',
  suggestionList: 'suggestion:list',
  suggestionDecide: 'suggestion:decide',
  suggestionAcceptAll: 'suggestion:acceptAll',
  assistPrompt: 'assist:prompt',
  assistImport: 'assist:import',
  suggestionDecideMany: 'suggestion:decideMany',
  suggestionRetargetDir: 'suggestion:retargetDir',
  suggestionRecomputeDirs: 'suggestion:recomputeDirs',
  ratingProgress: 'rating:progress',
  organizeState: 'organize:state',
  organizeEstimate: 'organize:estimate',
  organizeDismissEstimate: 'organize:dismissEstimate',
  organizeStart: 'organize:start',
  organizePlanNow: 'organize:planNow',
  organizeApprove: 'organize:approve',
  organizeCancel: 'organize:cancel',
  reorganizeEstimate: 'reorganize:estimate',
  reorganizeDismissEstimate: 'reorganize:dismissEstimate',
  reorganizeResetToSource: 'reorganize:resetToSource',
  reorganizeRelook: 'reorganize:relook',
  reorganizeResetOne: 'reorganize:resetOne',
  reorganizeRelookOne: 'reorganize:relookOne',
  reorganizeRelookMany: 'reorganize:relookMany'
} as const

// 诺诺助手：是否配置了百炼 API Key
export interface AiStatusVO {
  ready: boolean
}

// 对话记录里的一段对话
export interface AiConversationVO {
  id: number
  title: string
  pinned: boolean
  // 最后一次说话的时间（ISO）
  updatedAt: string
}

// 图片保留原文件类型，发送后的 dataUrl 为缩小的预览图。剪贴板图片可以没有文件名。
export type AiAttachment =
  | { kind: 'image'; name: string; mimeType: string; dataUrl: string }
  | { kind: 'markdown'; name: string; text: string }

export const AI_MARKDOWN_MAX_BYTES = 64 * 1024

export interface AiImageReference {
  imageId: number
  name: string
  groupId: string
  position: number
  sourceMessageId?: number
}

export interface AiReferencePreview {
  imageId: number
  hash: string
  isR18: boolean
}

export const AI_CONTEXT_WINDOW = 475_000

// 单次对话请求占用的上下文，含输入、生成内容和已命中的缓存前缀。
export interface AiContextUsage {
  usedTokens: number
  estimated: boolean
  compacted?: boolean
}

export interface AiCompactResult {
  changed: boolean
  checkpoint: { messageId: number; usage: AiContextUsage } | null
}

export type AiTimelineBlock =
  | { type: 'action'; id: string; tool: string; summary: string; status: 'running' | 'done' | 'failed' | 'aborted' }
  | { type: 'narration'; text: string }

export interface AiStreamEvent {
  conversationId: number
  kind:
    | 'status'
    | 'delta'
    | 'narration_commit'
    | 'action_start'
    | 'action_end'
    | 'memory_notice'
    | 'clear_stream'
    | 'compacted'
    | 'reset'
    | 'done'
    | 'error'
    | 'aborted'
  text?: string
  tool?: string
  actionId?: string
  summary?: string
  status?: 'running' | 'done' | 'failed' | 'aborted'
  block?: AiTimelineBlock
  memoryNotice?: AiMemoryNotice
  messageId?: number
}

export interface AiPolicyVO {
  pendingImages: number
  confirmedFolders: number
  dailyLimit: number
  dailyUsed: number
  localHits: number
  cloudCachedTokens: number
  preferences: Array<{ id: number; content: string; explicit: boolean }>
}

// 百炼为本条回复的各次对话请求实际报告的输入量与缓存命中量。
export interface AiReplyCacheUsage {
  inputTokens: number
  cachedTokens: number
}

// 本轮记住/更新/遗忘偏好时，附带给用户看的轻量提示。
export interface AiMemoryNotice {
  action?: 'save' | 'update' | 'forget'
  notices: string[]
}

// 对话里的一条消息：你说的话，或诺诺的回复
export interface AiMessageVO {
  scope?: AiSearchScope | DirKeyDTO | null
  includeR18?: boolean
  canPredict?: boolean
  references?: AiImageReference[]
  categoryProposalId?: number
  proposalNote?: true
  memoryNotice?: AiMemoryNotice
  blocks?: AiTimelineBlock[]
  interrupted?: boolean
  compactedAfter?: boolean
  id: number
  role: 'user' | 'assistant'
  text: string
  contextUsage?: AiContextUsage
  cacheUsage?: AiReplyCacheUsage
  // 回复上方的一行灰字：这次怎么找的（如“搜索了图库：标签「猫」，找到 3 张”）；没有检索时为空
  how: string | null
  // 结果图（按回复时的顺序；已经删掉的图不再出现）
  images: GalleryItemVO[]
  // 原回复是否保存过结果，用于复核或分级变化后重新读取可显示的卡片。
  hasStoredResults?: boolean
  vote: 'UP' | 'DOWN' | null
  createdAt: string
  // 你发的图（按图找相似时，长边 512 的 data URL）；没有为空
  image: string | null
  attachments?: AiAttachment[]
  attachment?: AiAttachment | null
}

export interface CategoryProposalVO {
  filingPreview?: { hashes: Array<string | null>; total: number }
  id: number
  status: 'pending' | 'applied' | 'cancelled'
  started: boolean
  analysisCount: number
  scope: string | null
  entries: Array<{
    kind: 'create' | 'existing' | 'move' | 'copy'
    path: string
    from?: string
    count?: number
    tag?: string
  }>
}

export type AiSearchScope = { kind: 'organized' } | Extract<DirKeyDTO, { kind: 'category' }>

export interface AiPredictionDTO {
  selectionCount?: number
  references?: AiImageReference[]
  conversationId: number
  replyId: number
  scope: AiSearchScope | null
  includeR18: boolean
}

export interface AiRecalledDraft {
  references?: AiImageReference[]
  messageId: number
  text: string
  scope: AiSearchScope | null
  includeR18: boolean
  attachments: AiAttachment[]
}

// 问诺诺：conversationId 为空时新开一段对话；scope 为 { kind: 'organized' } 时搜索全部类目录与已整理图片，为 null 时搜索全部类目录，为 { kind: 'category', name } 时搜索指定类目录。
export interface AiAskDTO {
  references?: AiImageReference[]
  conversationId: number | null
  recalledMessageId?: number
  text: string
  scope: AiSearchScope | null
  includeR18: boolean
  // 同一条消息可以同时携带一张图片和一份 Markdown。
  attachments?: AiAttachment[]
  attachment?: AiAttachment
  // 兼容原先直接传入图片 data URL 的调用。
  image?: string
}

// 上传的图最大多少（base64 字符数，约 20 MB 的图）
export const AI_IMAGE_MAX_BASE64 = 28_000_000

// 问完先返回：对话（新开的也有 id 了）和刚存下的这句话，回复另外取
export interface AiAskResultVO {
  conversation: AiConversationVO
  message: AiMessageVO
}

// 看图队列里的一张：实时看图、批量处理、等待中或出错
export interface LookRowVO {
  jobId: number
  imageId: number
  name: string
  hash: string
  state: 'RUNNING' | 'BATCH' | 'QUEUED' | 'FAILED'
  error: string | null
}

// 看图队列：总数（含出错的）、分状态计数和前面若干行
export interface LookStateVO {
  count: number
  activity: 'idle' | 'queued' | 'working'
  rows: LookRowVO[]
  canCancel: boolean
  needsApiKey: boolean
  reorganizing: boolean
  activeImageIds: number[]
  queuedCount: number
  runningCount: number
  batchCount: number
  failedCount: number
}

export const SUGGESTION_REFRESH_DEEP_AT = 3
export const SUGGESTION_REFRESH_MAX = 5

export interface SuggestionRefreshStatusVO {
  refreshCount: number
  maxRefreshes: number
  active: boolean
}

export const LOOK_KEY_HINT = '请在「设置 → AI」中配置百炼 API Key'

// 一项待确认的 AI 建议
export interface AiSuggestionVO {
  // 名字、角色、作品、出处、标签、放进类目录和 R-18 分级复核
  key: string
  kind: 'name' | 'tag' | 'who' | 'work' | 'src' | 'dir' | 'r18Review'
  value: string
  // 诺诺看图给的，还是外部 AI 贴回来的
  origin: 'NONO' | 'EXTERNAL'
  // 放进类目录时：目录现在还不存在，采用时新建
  isNew?: boolean
  // 原目标多级目录或既定目录已不存在，需要用户重新选目录
  missing?: boolean
}

export interface RecomputeDirsResultVO {
  updated: number
  added: number
  unchanged: number
}

// 多张图的建议一起采用或不要的结果
export interface SuggestionBatchVO {
  // 处理完的图片数、有没处理成的图片数和第一个原因
  done: number
  failed: number
  error: string | null
}

// 本地分级的进度：这一轮已判多少、一共要判多少
export interface RatingProgressVO {
  running: boolean
  done: number
  total: number
}

// 一键整理方案里的一个类目录：收哪些角色、作品、标签
export interface OrganizeFolderVO {
  name: string
  isNew: boolean
  characters: string[]
  works: string[]
  tags: string[]
}

// 一键整理的阶段：空闲、看图中、出方案中、方案待确认、分图中、方案已批后陆续补图（本地分级后判完的老图按半价看完再按方案分）
export type OrganizePhase = 'IDLE' | 'LOOKING' | 'PLANNING' | 'PLAN_READY' | 'ASSIGNING' | 'FOLLOWING'

// 整理正在使用看图队列时，避免从队列弹窗取消整理需要的图片。
export function organizeUsesLookQueue(phase: OrganizePhase): boolean {
  return phase === 'LOOKING' || phase === 'FOLLOWING'
}

// 一键整理的状态
export interface OrganizeStateVO {
  phase: OrganizePhase
  plan: OrganizeFolderVO[] | null
  // 出方案失败的原因（可以重试）
  error: string | null
  // 看图阶段的进度（只在看图中有）
  looked?: OrganizeLookedVO | null
  earlyPlanReady?: boolean
}

// 一键整理看图进度：这次要看的图看完了几张
export interface OrganizeLookedVO {
  done: number
  total: number
}

// 开始前的估算：要看多少张、大概多少 token 和钱（以账单为准）
export interface OrganizeEstimateVO {
  toLook: number
  tokens: number
  yuan: number
  // 本地分级还剩多少张没判；全部判完后才能开始整理。
  ratingLeft: number
}

// 重新整理：开始前的估算（已整理总数，以及若选择“重新 AI 整理”要重看多少张、大概多少 token 和钱）
export interface ReorganizeEstimateVO {
  organizedCount: number
  toLook: number
  tokens: number
  yuan: number
  ratingLeft: number
  pendingSuggestionCount?: number
  blockedByRatingCount?: number
  inQueueCount?: number
}

export type ApiKind = 'chat' | 'compact' | 'look' | 'dream' | 'translate' | 'identify' | 'embed' | 'organize' | 'predict'

export const API_KIND_META: Record<ApiKind, { label: string }> = {
  chat: { label: '助手对话' },
  look: { label: '诺诺看图' },
  organize: { label: '一键整理' },
  embed: { label: '画面向量' },
  compact: { label: '对话精简' },
  dream: { label: '空闲做梦' },
  translate: { label: '词表翻译' },
  identify: { label: '以图找图' },
  predict: { label: '指令联想' }
}

// 重新整理“归回源目录”的结果
export interface ReorganizeResetResultVO {
  resetImages: number
  removedCopies: number
  movedToSource: number
  skippedOnlyInCategory: number
}

// 重新整理“重新 AI 整理”的入队结果
export interface ReorganizeRelookResultVO {
  enqueued: number
}

// 批量主动“看一看”的入队与跳过统计
export interface ReorganizeRelookManyResultVO {
  enqueued: number
  skippedR18: number
  skippedUnrated: number
  skippedOpen: number
}

// 批好的方案最多几个目录、每个目录最多几个词
export const ORGANIZE_FOLDERS_MAX = 20
export const ORGANIZE_TERMS_MAX = 20

// 一句话最多几个字、对话名最多几个字
export const AI_TEXT_MAX = 500
export const AI_TITLE_MAX = 30

export interface AiUsageSummary {
  totalTokens: number
  inputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  outputTokens: number
  imageTokens: number
  totalCalls: number
  successCalls: number
  errorCalls: number
  batchCalls: number
  searchCalls: number
  estCostYuan: number
  savedCostYuan: number
  cloudHitRate: number
  localHits: number
}

export interface AiUsageDailyPoint {
  date: string
  totalTokens: number
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  calls: number
  estCostYuan: number
}

export interface AiUsageSeriesPoint {
  key: string
  label: string
  inputFreshTokens: number
  cachedTokens: number
  outputTokens: number
  totalTokens: number
  calls: number
  estCostYuan: number
}

export interface AiUsageKindRow {
  api: ApiKind
  label: string
  calls: number
  totalTokens: number
  estCostYuan: number
  avgLatencyMs: number
  errorCalls: number
}

export interface AiUsageRadarAxis {
  key: 'cacheHit' | 'localHit' | 'batchRatio' | 'successRate' | 'costSaved'
  label: string
  value: number
  display: string
}

export interface AiUsageStatsVO {
  summary: AiUsageSummary
  heatmap: AiUsageDailyPoint[]
  availableYears: number[]
  heatmapByYear: Record<number, AiUsageDailyPoint[]>
  series: {
    d7: AiUsageSeriesPoint[]
    d15: AiUsageSeriesPoint[]
    d30: AiUsageSeriesPoint[]
    m6: AiUsageSeriesPoint[]
    m12: AiUsageSeriesPoint[]
  }
  byKind: AiUsageKindRow[]
  radar: AiUsageRadarAxis[]
}
