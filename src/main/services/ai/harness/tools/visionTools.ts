import { EMBEDDING_CONFIG } from '../../../../config/cloudConfig'
import { missingSearchVector } from '../../../../repositories/aiSearchRepository'
import type { MatchEvidence } from '../../searchFeedback'
import { localReply, searchByImage } from '../../search/hybridSearch'
import { defineTool, isToolError, parseToolJson } from '../toolRegistry'

/** 按本轮上传的图片附件在本地图库检索画面相似的图片，与其余工具共用固定工具列表 */
export const searchSimilarImageTool = defineTool({
  name: 'search_similar_image',
  description: '按用户本轮上传的图片附件在本地图库中查找画面相似的图片。仅在用户要求按上传的图片找相似图时调用。',
  sideEffect: 'read',
  formatStart: () => '按图找相似',
  formatDone(_args, result) {
    const parsed = parseToolJson(result.content) as Record<string, unknown> | null
    if (isToolError(parsed)) return '按图找相似 · 未执行'
    if (typeof parsed?.total === 'number') return `按图找相似 · ${parsed.total} 张`
    return '按图找相似'
  },
  parameters: {
    type: 'object',
    properties: {}
  },
  terminatesTurn(outcome) {
    if (outcome?.type !== 'search') return null
    return { text: localReply(outcome.outcome.imageIds.length) }
  },
  async execute(_args, env) {
    if (!env.attachedImage) {
      return {
        content: JSON.stringify({ error: '本轮没有上传图片附件，按文字找图请调用 search_images' }),
        outcome: { type: 'none' }
      }
    }
    const imageIds = await searchByImage(env.attachedImage, env.dirs, env.includeOrganized)
    const evidence: MatchEvidence = { methods: Object.fromEntries(imageIds.map((id) => [id, 'vector'])) }
    const incomplete = (await missingSearchVector(EMBEDDING_CONFIG.model, {
      dirs: env.dirs,
      includeOrganized: env.includeOrganized,
      tagGroups: [],
      keywordGroups: []
    }))
      ? '部分图片尚无画面向量'
      : undefined
    return {
      content: JSON.stringify({ total: imageIds.length, imageIds }),
      outcome: {
        type: 'search',
        outcome: { imageIds, ordinaryIds: imageIds, evidence, incomplete },
        conds: [['画面', '与附件相似']],
        needsDetails: false
      }
    }
  }
})
