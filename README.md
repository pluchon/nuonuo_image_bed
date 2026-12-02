<p align="center">
  <img src="https://zlhimage.oss-cn-guangzhou.aliyuncs.com/item_picture/nuonuo_tool_center/readme/readme-hero.jpg?v=37e2c79ade2d" alt="诺诺的图床" width="100%" />
</p>

***

<h1 align="center">诺诺的图床</h1>

<p align="center">Windows 本地图床与看图整理工具，带着「诺诺」一起收图、打标签和找图。</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D4?style=for-the-badge&logo=windows&logoColor=white" alt="Windows 10 / 11" />
  <img src="https://img.shields.io/badge/version-v0.1.0-7C6BC4?style=for-the-badge" alt="v0.1.0" />
  <img src="https://img.shields.io/badge/license-MIT-2EA44F?style=for-the-badge" alt="MIT" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white" alt="Electron 45" />
  <img src="https://img.shields.io/badge/Vue-3.5-4FC08D?logo=vuedotjs&logoColor=white" alt="Vue 3.5" />
  <img src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white" alt="TypeScript 6" />
  <img src="https://img.shields.io/badge/PGlite-%2B%20pgvector-336791?logo=postgresql&logoColor=white" alt="PGlite + pgvector" />
  <img src="https://img.shields.io/badge/onnxruntime-CPU%20%C2%B7%20int8-555555?logo=onnx&logoColor=white" alt="onnxruntime CPU int8" />
  <img src="https://img.shields.io/badge/%E9%98%BF%E9%87%8C%E4%BA%91%E7%99%BE%E7%82%BC-DeepSeek%20%2B%20Qwen-FF6A00?logo=alibabacloud&logoColor=white" alt="阿里云百炼 · DeepSeek + Qwen" />
</p>

<p align="center">
  <a href="#功能">功能</a> ·
  <a href="#截图">截图</a> ·
  <a href="#系统架构与工作原理">系统架构与工作原理</a> ·
  <a href="#隐私和数据">隐私和数据</a> ·
  <a href="#开发">开发</a>
</p>

---

图存多了以后，壁纸、截图、插画和照片很容易散在各个盘的文件夹里，想用时怎么翻都找不到。把这些文件夹添进「源目录」，就能在一个界面里按时间、标签和尺寸统一看图，原图照样留在原来的位置。

- **数据留在本地**：图库索引、缩略图和设置都存放在自己电脑上，不用注册账号；R-18 只在本地跑模型判断，不发往云端。
- **AI 按需启用**：填了阿里云百炼 API Key 才会用到诺诺看图和对话，没配置时照样是一套完整的本地图库。
- **改动由你决定**：起名、打标签、建类目录或者挪动文件，AI 只负责给出建议和方案，确认了才会落库或写盘。

## 功能

| 功能 | 说明 |
| --- | --- |
| **收图与监听** | 添加任意本地文件夹即可导入，原图不动；独立 `mediaWorker` 线程池并行探测与出缩略图，实时同步外部新增、删除和改名，同内容自动去重。支持 JPG、PNG、GIF、WEBP、BMP、AVIF、HEIC 及常见 RAW。 |
| **分类与整理** | 自定义图片名称、分类标签及别名，并用「类目录」按主题归档；复制、移动和删除均支持撤销，删除走系统回收站；已归档图片支持单图/批量「回归源目录」或让「诺诺重新看」；底栏提供独立「找重复图片」入口（增量向量缓存 + 宽高比早退剪枝，支持组级/单图勾选、微标签卡片、透明遮罩对勾、装饰性滚动条与「清理选中的 / 清理全部」双色清理，均走回收站并支持撤销）。 |
| **万图极速浏览与检索** | 按月分段 `O(1)` 虚拟网格搭配万图 `O(1)` 多选与零重排优化，接入主进程列表/详情/标签/目录/统计多层版本化缓存、`ltm://` 缩略图与自定义背景缓存及渲染层详情 LRU；统一磨砂质感筛选浮层（内部芯片随主题色与透明度联动），支持按名字、标签、目录、主色调（10 种本地提取色点）、方向、尺寸和导入时间筛选，`Ctrl + K` 全局命令面板，大图支持运镜过渡、`Ctrl + C` / `Delete` / `R` 与双图同步对比。 |
| **本地 R-18 分级** | 导入后在独立 `ratingWorker` 子进程用 CPU（int8 模型）后台慢速判图，明显的自动标上 R-18 且绝不发往云端；你手动改过的分级结果永远优先。 |
| **诺诺助手（高人味 Harness）** | 由解绑去约束的高人味对话 Harness 驱动，通过 6 组高信号微信口语少样本条件化保持鲜活毒舌傲娇感、图文共用固定工具集、稳定无版本号前缀（实测百炼前缀缓存命中率 ≥93%），配合方向感玻璃质感用户消息气泡；支持联网检索、按图找相似、默认范围热感知、`/compact` 压缩与流式防泄露过滤。 |
| **统一「诺诺整理」双速流水线** | 底栏左下角统一「诺诺整理」胶囊收敛看图排队、批量整理与进度状态；新图与重看进入同一双速流水线——并发实时看图配合滚动微批窗口（云端最多 2 批在途），边看边触发 **Tier 1 本地零成本即时归类** 与 **Tier 2 渐进增量规划**；支持**一键硬取消**（实时 Abort + 清空队列 + 撤销在途云端 Batch 且不复活）。 |
| **熔断保护与用量统计** | 内置 `BudgetGuard` 429/5xx 指数退避熔断与批次防重复提交保护；「设置 → AI」可直接查看按自然年切换的年度热力图、7天/15天/30天/6个月/1年趋势柱图、五维效率雷达与费用估算。 |
| **外观定制** | 支持浅色、深色和跟随系统，多套主题色、四套主题背景（默认、Halftone、Plotter、Paper）及自定义壁纸；基于 View Transitions API 实现昼夜扩散、画布扫掠与主题色涟漪平滑过渡，透明度、磨砂与弹窗芯片层次实时联动并适配半屏窄窗。 |

## 截图

<p align="center">
  <img src="docs/screenshots/screenshot-light.webp" alt="图库（浅色）" width="49%" />
  <img src="docs/screenshots/screenshot-dark.webp" alt="图库（深色）" width="49%" />
</p>
<p align="center">
  <img src="docs/screenshots/assistant-light.webp" alt="诺诺助手：一句话找图" width="49%" />
  <img src="docs/screenshots/suggest-dark.webp" alt="AI 建议：逐条采用" width="49%" />
</p>

## 系统架构与工作原理

### 系统全景架构图

```mermaid
flowchart TB
    Renderer["Renderer (Vue 3.5 + Pinia O(1) 虚拟网格)"]
    IPC["Preload & Typed IPC + ltm:// 协议 (48MiB LRU 并发去重)"]
    Main["Main Process (唯一装配根 container.ts / TypedEventBus / TaskCoordinator / 统一看图整理流水线 / 解绑自由化 AI Harness + BudgetGuard 熔断)"]
    Ports["五大纯 TS Engine Ports (MediaEngine / StorageEngine / SearchIndex / FileOpsEngine / RatingEngine · 未来 Rust NAPI-RS .node 热插拔切口)"]
    Workers["Workers (mediaWorker 线程池 + ratingWorker utilityProcess)"]
    DB["PGlite + pgvector"]

    Renderer <--> IPC
    IPC <--> Main
    Main <--> Ports
    Ports <--> Workers
    Ports <--> DB
```

### 统一看图整理双速流水线图

```mermaid
flowchart LR
    Entry["导入 / 整理 / 重看"]
    Queue["本地待看队列"]
    Dual["并发实时看图 + 滚动微批窗口 (云端最多 2 批在途)"]
    Tier1["Tier 1 本地零成本即时归类"]
    Tier2["Tier 2 渐进增量规划"]
    Cancel["一键硬取消 (实时 Abort + 队列清空 + 撤销在途云端 Batch，不复活)"]

    Entry --> Queue
    Queue --> Dual
    Dual --> Tier1
    Tier1 --> Tier2
    Dual -. "取消整理" .-> Cancel
    Queue -. "清空待看" .-> Cancel
```

- **唯一装配根与强类型协调**：主进程以 `container.ts` 作为唯一装配根，通过 `TypedEventBus` 与 `TaskCoordinator` 集中管理扫描、分级、看图、对话与整理之间的让路/互斥优先级，替代分散闭包状态。
- **Engine Ports 与异构工作池**：所有底层能力抽象为五大纯 TS `EnginePorts`（`MediaEngine` / `StorageEngine` / `SearchIndex` / `FileOpsEngine` / `RatingEngine`），预留未来 Rust NAPI-RS `.node` 原生模块热插拔切口；图片解码交由 `mediaWorker` 线程池，R-18 判图运行在独立的 `ratingWorker` utilityProcess，保证主线程与界面丝滑响应。
- **双速流水线与硬取消闭环**：底栏「诺诺整理」胶囊将看图与整理合流为单一队列与滚动微批窗口（云端最多 2 批在途），在看图过程中先完成 Tier 1 本地零成本即时归类，再渐进生成 Tier 2 类目录规划；触发一键硬取消时通过取消代次 + `AbortController` 立即中止实时请求、清空待看队列并撤销在途云端 Batch，确保任务绝不复活。
- **嵌入式 Postgres + 写前日志**：内置 `PGlite + pgvector` 实现单机向量检索，无需外部数据库服务；删除与挪动文件前先记录操作日志，支持即时撤销与异常重启恢复，复制/移动默认不覆盖已有文件。

## 隐私和数据

| 内容 | 位置 |
| --- | --- |
| 图库数据库、缩略图、日志、对话记录与凭证 | `%APPDATA%\LocalToolManage` |
| 本地分级模型（首次启用时下载） | `%APPDATA%\LocalToolManage\models` |
| 类目录 | 新图库默认位于应用数据目录下的「类目录」，可在设置里查看路径 |
| 原图 | 导入后留在原本的源目录文件夹中 |

- 在「设置 → AI」填写百炼 API Key（默认读取系统环境变量 `DASHSCOPE_API_KEY`）；手动填写的内容离开输入框后即加密保存在本地并优先使用。
- 只有通过本地分级的非 R-18 图片才会发给云端；上传前先做缩图并剥离 EXIF 元数据，直接通过 base64 发送给百炼接口，不再经过第三方对象存储中转。
- 也可以从图片详情页复制提示词，把图片交给其他常用的 AI 处理后再把结果贴回来导入。
- 设置的「数据与缓存」和数据库异常恢复页均支持整库导出备份，以及从本地备份文件一键校验并原子恢复（不包含原图文件本身）；若恢复后部分原图目录或源文件已移动/删除，应用会保留既有记录与缩略图并展示暗色磨砂警示遮罩，不中断整体导入。

## 开发

需要 Windows 与 Node.js 22.12 或更高版本。

```powershell
npm install
npm run dev          # 开发模式，数据隔离在 D:\ltm-dev，不碰真实图库
npm run typecheck
npm test             # 单元测试
npm run build        # 构建产物并刷新桌面快捷方式
npm run test:e2e     # 端到端测试（先 build），Playwright 驱动真实 Electron 窗口
```

- 通过环境变量隔离数据目录：`LTM_DATA_DIR`、`LTM_CATEGORY_HOME`、`LTM_MODEL_DIR`；预览调试可设 `LTM_DISPLAY=secondary` 与 `LTM_WINDOW_BOUNDS` 将窗口定位至副屏，且不覆写日常窗口位置记忆。
- 调整 `src/main/db/schema.ts` 后运行 `npm run db:generate`，迁移只增不删。
- 更换图标：替换 `resources/icon.png` 后运行 `node scripts/make-icon.mjs`。
- 诺诺评测集干跑校验：`npx tsx scripts/eval-nono.ts --dry-run`（34 条离线黄金用例校验，支持 `--limit=N` 截取前 N 条与 `--verbose` 输出逐条摘要；不加 `--dry-run` 时会真实调用百炼接口）。
- 重新生成 README 截图：`$env:LTM_SHOTS='1'; npx vitest run --maxWorkers=1 tests/e2e/readme-shots.test.ts`（使用合成风景图和本地模拟百炼接口，输出压缩至 `docs/screenshots/`）。
- 本地生成 int8 分级模型（需要 [uv](https://docs.astral.sh/uv/)）：

```powershell
uv run -p 3.11 --with onnxruntime==1.32.0 --with onnx==1.23.2 python scripts/quantize-model.py "$env:APPDATA\LocalToolManage\models\wd-swinv2-tagger-v3"
```

```
src/
  main/
    adapters/          五大引擎端口的纯 TS 默认实现（含 mediaWorker 池调度）
    bootstrap/         唯一装配根 container.ts 与事件/领域服务装配
    common/            强类型事件总线 TypedEventBus、读缓存与日志
    config/            runtimePolicy.ts 集中运行策略、模型计价与百炼配置
    db/                PGlite 实例、Drizzle Schema 与迁移执行
    ipc/               Typed IPC 通道注册
    ports/             五大纯 TS EnginePorts 契约（预留 Rust NAPI-RS 切口）
    protocol/          ltm:// 缩略图（48MiB LRU + 并发去重）与原图直出协议
    repositories/      SQL 谓词与数据访问
    services/ai/       解绑高人味诺诺 Harness、BudgetGuard 熔断、统一看图整理流水线与用量统计
    services/fileOps/  目录与文件安全复制、移动、删除及恢复
    services/rating/   本地 WD int8 R-18 分级调度
    services/scan/     图片探测、缩略图与目录增量监听
    workers/           mediaWorker.ts 媒体解码线程池与 ratingWorker.ts 分级子进程
  preload/             通过 contextBridge 暴露的 window.api
  renderer/            Vue 3.5 界面、Pinia 状态（万图 O(1) 多选）与主题变量联动
  shared/              主进程与渲染层共用的 IPC 协议、设置与常量
drizzle/               数据库 SQL 迁移脚本
scripts/               隔离开发启动、桌面快捷方式、图标、评测与量化脚本
tests/                 单元测试（tests/unit）、黄金评测集（tests/eval）与 Playwright 端到端测试（tests/e2e）
docs/                  设计文档、重构记录、原型稿与展示截图（docs/screenshots/）
```

完整设计见 [docs/design.md](docs/design.md)。

## 致谢与许可

- 主题背景 Halftone、Plotter、Paper 移植自 Claude Code 官方 theme-examples 插件，按 Apache-2.0 使用。
- 界面字体使用 Nunito 与 Noto Sans SC；本地分级模型来自 [SmilingWolf/wd-swinv2-tagger-v3](https://huggingface.co/SmilingWolf/wd-swinv2-tagger-v3)。
- 本项目以 MIT 许可证发布，见 [LICENSE](LICENSE)。
