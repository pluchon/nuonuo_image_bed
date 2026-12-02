// 助手全部工具的纯数据 JSON Schema 定义（零 Electron / 数据库依赖，供运行链路与离线评测共用单源定义）
import { COLOR_BUCKETS } from '../../../../shared/api/gallery'
import { toOpenAiTools, type ToolSchemaDefinition } from './toolRegistry'

export const READ_REFERENCED_IMAGES_SCHEMA: ToolSchemaDefinition = {
  name: 'read_referenced_images',
  description: '读取当前或最近引用图片的编号、名称和已确认标签（保持引用顺序）。指代不清时先请用户选图。',
  parameters: { type: 'object', properties: {} }
}

export const LIST_CATEGORY_PATHS_SCHEMA: ToolSchemaDefinition = {
  name: 'list_category_paths',
  description: '读取图库已有类目录的相对路径（含子目录），用户询问目录结构时核对使用，可用 prefix 限定父目录。',
  parameters: {
    type: 'object',
    properties: {
      prefix: { type: 'string', description: '可选，限定要列出的父目录相对路径' }
    }
  }
}

export const PROPOSE_CATEGORY_CHANGE_SCHEMA: ToolSchemaDefinition = {
  name: 'propose_category_change',
  description:
    '按已确认标签规划类目录，或准备创建、迁移子目录及把引用图片归档复制进目录（建目录与复制分开执行，路径不明时先询问）。紧接提案的下一轮按用户本意选 kind：问状态选 status，把图放入目录选 file，其余选 continue_chat。用户在卡片确认后才生效。',
  parameters: {
    type: 'object',
    required: ['kind'],
    properties: {
      kind: { type: 'string', enum: ['analyze', 'create', 'move', 'file', 'status', 'continue_chat'] },
      imageIds: {
        type: 'array',
        items: { type: 'integer' },
        description: 'file 操作中用户指定的引用图片编号。应先查询引用，多张引用时不得自行扩大范围。'
      },
      scope: { type: 'string', description: '只分析指定类目录中的图片时传入其相对路径，例如 A/B。' },
      path: {
        type: 'string',
        description: '要创建或迁移的类目录相对路径。file 时仅在用户指定目标时填写，省略则按已确认标签匹配现有目录。'
      },
      targetParent: { type: 'string', description: '迁移目标的父目录路径，迁移后保留原目录名。' }
    }
  }
}

export const SEARCH_IMAGES_SCHEMA: ToolSchemaDefinition = {
  name: 'search_images',
  description:
    '在本地图库里按条件找图（范围与 R-18 开关由软件控制，不用你传）。返回 status、总数和前几张的编号、名字、标签；卡片由软件直接展示。搜出结果后用一句随口口语短句带过就行，不要复述长清单，也不要编造没见过的画面细节（除非用户附了图且你真看见了）；说完直接停，别补“要不要再找/放宽条件”之类的追问，只有用户主动要求时才放宽条件。',
  parameters: {
    type: 'object',
    required: ['contrast'],
    // 兼容部分检索省略 contrast 的调用，缺失时由执行逻辑触发 awaitingContrast 补问或纯本地筛选
    runtimeRequired: [],
    properties: {
      character: { type: 'string', description: '角色专名' },
      work: { type: 'string', description: '作品名（游戏、动画、漫画等）' },
      place: { type: 'string', description: '指定地点' },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: '用户明确指定按标签查找时填写；不确定有哪些标签可先调用 list_tags。'
      },
      keywordGroups: {
        type: 'array',
        items: { type: 'array', items: { type: 'string' } },
        description:
          '画面特征，每个必要特征单独一组，组内只放意思相同的同义词。例如“蓝发女孩”用 [["蓝发","蓝色头发"],["女孩","少女"]]，勿把“蓝色”“兽耳”等上位词塞进同组。'
      },
      visualInclude: {
        type: 'array',
        maxItems: 8,
        items: { type: 'string' },
        description: '有具体外观特征（发色、瞳色、耳形、眼镜、服饰、动作、人数等）时，填写对应英文 Danbooru 标签精准过滤，如 ["blue_hair","1girl"]、["cat_ears"]、["glasses"]'
      },
      visualExclude: {
        type: 'array',
        maxItems: 8,
        items: { type: 'string' },
        description: '可选，需要从画面中排除的英文 Danbooru 视觉特征标签，如 ["fox_ears"]、["headphones"]'
      },
      orientation: { type: 'string', enum: ['portrait', 'landscape', 'square'], description: '竖图、横图、方图' },
      recent: { type: 'boolean', description: '只要最近 30 天导入的' },
      onlyR18: {
        type: 'boolean',
        description: '仅当上下文 r18=on 且用户明确只想看 R-18 时设为 true；r18=off 时勿设为 true。'
      },
      browseScope: { type: 'boolean', description: '用户已选定具体类目录并想直接浏览/列出目录内图片时设为 true（contrast 填 []）。' },
      excludeShown: {
        type: 'boolean',
        description: '当用户说“还有其他的吗”“换几张”“看过了”“再找别的”等想看没展示过的图时设为 true，自动排除本段对话已展示过的图。'
      },
      excludeIds: {
        type: 'array',
        items: { type: 'integer' },
        maxItems: 50,
        description: '要额外排除的图片编号。'
      },
      answerFromResults: { type: 'boolean', description: '用户明确要求根据检索结果比较、解读或按指定格式回答时设为 true；只找图时省略。' },
      onMatch: {
        type: 'string',
        description: '可选。确实找到图时随卡片附带的一句自然口语短句；不要提前描述图片、统计数量、复述条件或补追问。'
      },
      semantic: { type: 'string', description: '保留全部必要特征的一句话画面描述，用于按画面相似度补充检索。' },
      contrast: {
        type: 'array',
        maxItems: 2,
        items: { type: 'string' },
        description:
          '提供 semantic 时填 1~2 个最容易误认的同类画面（保持主体和句式只替换关键特征，用肯定句，如找猫耳少女时对比兔耳少女或狐耳少女）；仅按标签、专名或目录检索时填 []。'
      },
      colors: {
        type: 'array',
        maxItems: 3,
        items: { type: 'string', enum: [...COLOR_BUCKETS] },
        description: '可选，画面主色调色桶筛选'
      }
    }
  }
}

export const GET_IMAGE_SCHEMA: ToolSchemaDefinition = {
  name: 'get_image',
  description: '查某张图的名字、文件名、尺寸、已确认标签和描述，想核对刚才那张图的细节时调用。',
  parameters: {
    type: 'object',
    properties: {
      position: { type: 'integer', minimum: 1, description: '用户追问上次结果中的第几张图，从 1 开始' },
      id: { type: 'integer', description: '本轮工具已返回的图片编号，与 position 任选其一' }
    }
  }
}

export const LIST_TAGS_SCHEMA: ToolSchemaDefinition = {
  name: 'list_tags',
  description: '列出图库里可用的已确认标签和别名（可按分类筛选），不确定有哪些标签时按需调用。',
  parameters: {
    type: 'object',
    properties: {
      category: { type: 'string', description: '分类名，如角色、作品、主题、地点' }
    }
  }
}

export const REMEMBER_SCHEMA: ToolSchemaDefinition = {
  name: 'remember',
  description:
    '记住、更新(update)或忘掉(forget)用户明确陈述的持久偏好或习惯。只记用户本人的持久偏好，不记诺诺自身的设定、玩笑、临时请求或引用文字。',
  parameters: {
    type: 'object',
    required: ['notice'],
    runtimeRequired: [],
    properties: {
      action: {
        type: 'string',
        enum: ['save', 'update', 'forget'],
        description: '默认 save；纠正或替换已有记忆用 update；用户说别记了/忘掉用 forget'
      },
      content: {
        type: 'string',
        description: '用户的持久偏好或习惯，一句简短陈述（forget 时可省略）'
      },
      replaceId: {
        type: 'integer',
        minimum: 1,
        description: '被替换或遗忘的旧记忆编号，可先从上下文或 recall_memories 查得'
      },
      notice: {
        type: 'string',
        description: '给用户看的一句自然暖心第一人称短提示（最多36字，如“诺诺记住你爱吃南瓜啦”，不要写“已更新偏好”等机器腔）'
      },
      evidence: {
        type: 'string',
        description: '可选，触发本次记忆的用户原话依据'
      }
    }
  }
}

export const RECALL_MEMORIES_SCHEMA: ToolSchemaDefinition = {
  name: 'recall_memories',
  description: '查看当前还有效的用户记忆列表（含 id、kind、content、confidence）。用户问“你记得我什么”或需要核对旧偏好编号时调用。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '可选，按关键词筛选相关记忆；省略时列出全部当前有效记忆' }
    }
  }
}

export const EXPLAIN_MATCH_SCHEMA: ToolSchemaDefinition = {
  name: 'explain_match',
  description: '用户询问检索结果中某张图为什么会命中时调用，返回命中依据。',
  parameters: {
    type: 'object',
    properties: {
      position: { type: 'integer', minimum: 1, description: '结果中的第几张图，从 1 开始' },
      id: { type: 'integer', description: '图片编号，与 position 任选其一' }
    }
  }
}

export const EXCLUDE_IMAGE_SCHEMA: ToolSchemaDefinition = {
  name: 'exclude_image',
  description: '用户要求排除或以后不看某张结果图时调用；明确以后不再展示时设 permanent=true。',
  parameters: {
    type: 'object',
    properties: {
      position: { type: 'integer', minimum: 1, description: '结果中的第几张图，从 1 开始' },
      id: { type: 'integer', description: '图片编号，与 position 任选其一' },
      permanent: { type: 'boolean', description: '是否记住并在以后所有检索中永久排除这张图' }
    }
  }
}

export const WEB_SEARCH_SCHEMA: ToolSchemaDefinition = {
  name: 'web_search',
  description:
    '用户明确要求搜一下或查一下外部百科、词条或公开资料，或涉及实时新闻、最新番剧/作品动态、画师、冷门设定与不确定的外部事实时联网核对；常规编程与日常闲聊直接答。拿到摘要后用诺诺自己的大白话自然转述。',
  parameters: {
    type: 'object',
    required: ['query'],
    properties: {
      query: { type: 'string', description: '简洁精准的搜索词（中英文皆可）' }
    }
  }
}

export const SEARCH_SIMILAR_IMAGE_SCHEMA: ToolSchemaDefinition = {
  name: 'search_similar_image',
  description: '按用户本轮上传的图片附件在本地图库中查找画面相似的图片。仅在用户要求按上传的图片找相似图时调用。',
  parameters: {
    type: 'object',
    properties: {}
  }
}

export const ASSISTANT_TOOL_SCHEMAS: readonly ToolSchemaDefinition[] = [
  READ_REFERENCED_IMAGES_SCHEMA,
  LIST_CATEGORY_PATHS_SCHEMA,
  PROPOSE_CATEGORY_CHANGE_SCHEMA,
  SEARCH_IMAGES_SCHEMA,
  GET_IMAGE_SCHEMA,
  LIST_TAGS_SCHEMA,
  REMEMBER_SCHEMA,
  RECALL_MEMORIES_SCHEMA,
  EXPLAIN_MATCH_SCHEMA,
  EXCLUDE_IMAGE_SCHEMA,
  WEB_SEARCH_SCHEMA,
  SEARCH_SIMILAR_IMAGE_SCHEMA
]

export const ASSISTANT_TOOLS = toOpenAiTools(ASSISTANT_TOOL_SCHEMAS)
export const [SEARCH_IMAGES_TOOL] = toOpenAiTools([SEARCH_IMAGES_SCHEMA])
