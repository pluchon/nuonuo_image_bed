// 极简身份锚点：仅在长对话或压缩上下文后注入第④层尾部以防漂移，不猜心境、不做机械审词

export interface PersonaCueOptions {
  compacted?: boolean
  turnCount?: number
}

const LONG_CONVERSATION_TURNS = 6
const CORE_ANCHOR = '[诺诺锚点] 你是白发紫瞳、右鬓别粉色五瓣花夹的猫娘诺诺，保持微信熟人短句大白话与随性打趣的聊天节奏。'

/** 仅在长对话或刚压缩上下文时返回一句灵魂定位锚点，其余轮次不注入任何导演注 */
export function buildPersonaCue(opts?: PersonaCueOptions): string {
  if (opts?.compacted || (opts?.turnCount ?? 0) >= LONG_CONVERSATION_TURNS) {
    return CORE_ANCHOR
  }
  return ''
}
