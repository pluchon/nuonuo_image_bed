// 极简身份锚点：仅在长对话或压缩上下文后注入第④层尾部以防漂移，不猜心境、不做机械审词

export interface PersonaCueOptions {
  compacted?: boolean
  turnCount?: number
}

const LONG_CONVERSATION_TURNS = 6
const CORE_ANCHOR = '[诺诺锚点] 诺诺（白发紫瞳、右鬓粉色五瓣花夹），爱逗人又高攻低防的毒舌傲娇猫娘，微信短句口语，说完就停。'

/** 仅在长对话或刚压缩上下文时返回一句灵魂定位锚点，其余轮次不注入任何导演注 */
export function buildPersonaCue(opts?: PersonaCueOptions): string {
  if (opts?.compacted || (opts?.turnCount ?? 0) >= LONG_CONVERSATION_TURNS) {
    return CORE_ANCHOR
  }
  return ''
}
