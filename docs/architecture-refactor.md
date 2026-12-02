# 诺诺的图床 · 架构重构与稳定性总文档（v2.0）

## 一、核心原则（防技术债的 5 条硬护栏）

1. **去硬编码与集中策略配置**
   - **AI 侧**：彻底移除按特定词汇/句式写的中文正则、特征特判、“严禁/绝不”白熊效应禁令墙与机械审词导演注。
   - **配置收口**：所有模型名、并发度、微批窗口、超时、退避、缓存容量、预算阈值与采样预设集中收口在 `src/main/config/runtimePolicy.ts` 与 `src/main/config/cloudConfig.ts`；消除散落的魔法值与隐式字符串协议。
2. **分而治之与体量红线**
   - **单向分层与唯一装配根**：`Renderer (Views → Stores → src/api/*)` → `IPC (按领域拆分的薄路由)` → `Application Services (编排)` → `Engine Ports (纯 TS 端口)` → `Adapters / Repositories / Workers`；所有依赖由唯一装配根 `src/main/bootstrap/container.ts` 构造注入，**禁止新增模块级 `let` 可变单例和跨层循环依赖**。
   - **子域拆分与 ≤ 350 行红线**：核心业务服务与仓库按子域拆分，单文件目标 `≤ 350` 行；逻辑判断、Prompt 拼装、状态转移与校验写成无副作用纯函数，外层只保留薄 IO 胶水。
3. **Ports & Adapters 演进边界**
   - 面向媒体处理、存储、检索、文件操作、本地分级的五大 Engine Ports 严格传递纯 DTO / 原始类型 / `Uint8Array`，零 Drizzle / Sharp / PGlite / Electron 依赖，为未来平滑接入 Rust / NAPI-RS `.node` 原生模块保留清晰切口。
4. **PGlite 单一事实来源与确定性状态**
   - 长流程状态、断点、缓存、记忆由主进程 PGlite 事务 + `version` 乐观锁管理；用户主动取消走确定性硬取消，**绝不写 `resumeOnCancel` 标记**防止重启复活。
5. **单机极致简单与自然人味 Harness**
   - 零重型 Agent 框架，一个干净的 `while` 主循环 + 声明式 Tool Schema / Hooks 即可打穿需求；System Prompt 只定灵魂与核心底线（R-18、真实性），不把正常流式对话劫持进 JSON 工具参数。

---

## 二、Windows 稳定性与核显保护兜底设计

### 2.1 核显笔记本硬件约束与保护背景

- **核显保护红线**：开发与目标运行环境含核显轻薄本（曾发生高并发推理导致整机卡死）。因此本地 ONNX 分级严格限制在独立 `ratingWorker`（`utilityProcess`）中以 **CPU-only** 执行：用户活跃时限 3 线程、插电空闲时升至 4 线程（回到前台立即回落 3 线程），优先加载 `model.int8.onnx`；**严禁开启 DirectML、严禁并行多个推理进程、严禁批量多图推理**；终端测试与构建亦遵守串行单 worker 纪律（`--maxWorkers=1` / `--workers=1`）。

### 2.2 五大 Windows 极端场景兜底方案

项目已有良好基础（`ltm.lock` + `tasklist` 防 PID 复用、同盘硬链接 `publishExclusive`、Windows 保留名校验、WAL 删除日志），在此之上固化 5 类 Windows 典型极端场景的架构级兜底：

| 极端场景 | Windows 常见触发原因 | 架构级兜底方案 |
|---|---|---|
| **1. 文件句柄瞬时占用** | Defender / 杀毒扫描、资源管理器缩略图预览器锁住刚写入的文件，导致 `rename / unlink / trashItem` 抛 `EBUSY / EPERM` | 抽一个 20 行的 `retryOnWinBusy`（仅对 `EBUSY / EPERM / EACCES` 做 3 次短退避重试 60/180/400ms），统一包在文件操作与缩略图落盘外层；所有本地状态文件（如 `window-state.json`、缩略图）一律 **写 `.tmp` → 原子 `rename`**，杜绝断电损坏 |
| **2. 休眠 / 合盖唤醒 / 关机** | 笔记本合盖休眠后唤醒，长连接、批量轮询、移动硬盘句柄假死；关机时未及时落盘 | 主进程接入 Electron `powerMonitor`：`suspend` 时主动暂停云端轮询与后台任务（不误标失败）；`resume` 时重检根目录在线状态、重建 `fs.watch` 并恢复队列；`shutdown` 走带总超时保护的优雅退出，确保 PGlite 落盘释放锁 |
| **3. 盘符漂移 / 离线盘 / 长路径** | 移动硬盘拔出重插、深层路径、Windows 路径大小写混用 | 路径操作 100% 收口到 `src/main/common/pathUtil.ts`（消除各处散落 `split('\\')`）；任何磁盘写/删遇到 `ENOENT` 前必核验根目录在线，**绝不把离线盘图片误判为删除** |
| **4. 进程异常与坏图隔离** | 渲染进程崩溃白屏、`ratingWorker` (ONNX) 异常退出、单张损坏图片卡死队列 | `render-process-gone` 提供安全重载恢复而非静默白屏；`utilityProcess` 异常退出按指数退避重启（上限 3 次后降级提示，不死循环吃满 CPU）；批处理任务统一走 `AbortSignal` + 单项错误隔离（单张坏图只标自身失败，不阻断队列） |
| **5. 极端断电防库损** | 强断电或强制杀进程导致嵌入式 PGlite 异常 | 严格保证 `will-quit` 顺序落盘；在数据目录保留轻量**定期元数据自动快照轮转**（如保留最近 3 份，按需一键恢复），保护用户长期积累的标签与记忆 |

---

## 三、全局目标架构图与关键切口

### 3.1 全局目标架构图

```mermaid
flowchart TB
    subgraph UI["渲染进程 (Vue 3 + Pinia)"]
        V["Views + Pinia Stores\nshallowRef + 虚拟滚动 · 高频增量 patch · 流式消费\nselected 与 O(N) 布局 computed 严格隔离"]
        A["src/api/* (唯一 IPC 入口)"]
        V --> A
    end

    IPC["IPC 网关 (按领域拆分的薄路由: gallery / ai / system)\nInvoke + ai:stream 流式推送"]
    Proto["ltm:// 协议\n缩略图 immutable 强缓存 + 原图直出"]

    A <--> IPC
    V -. "img 直连" .-> Proto

    subgraph Main["Electron 主进程 (唯一装配根 + 清晰分层边界)"]
        Boot["唯一装配根 container.ts\n集中配置: runtimePolicy.ts + cloudConfig.ts\n禁止模块级 let 单例与跨层循环依赖"]

        subgraph Ai["1. AI Harness (解绑与自然人味)"]
            Loop["单主循环 (while)\n四层固定前缀 (>=95% 命中) + Microcompaction + 流式直出"]
            Tools["ToolRegistry + Hooks\n细则下沉 Schema description · 词表渐进披露"]
            Llm["LlmClient 统一模型网关\n百炼 Chat / Vision / Embed · 预算与错误护栏"]
            Loop <--> Tools
            Loop --> Llm
        end

        subgraph Pipe["2. 统一看图/整理流水线 (方案 C)"]
            Unified["看图 / 整理 / 重整 统一流水线\n滚动微批窗口限流 · 一键硬取消 (无 resumeOnCancel)\nTier 1 本地零成本即时归类 -> 新题材增量规划"]
            Unified --> Llm
        end

        subgraph Ports["3. 五大纯 TS Engine Ports (零 Drizzle/Sharp/PGlite/Electron)"]
            P_Media["MediaEngine"]
            P_Store["StorageEngine"]
            P_Search["SearchIndex"]
            P_File["FileOpsEngine"]
            P_Rate["RatingEngine"]
        end

        subgraph Win["4. Windows 稳定性底座"]
            WinBase["retryOnWinBusy + 原子写 + pathUtil\npowerMonitor 休眠唤醒 + 进程异常自愈"]
        end

        Boot -. "构造并注入" .-> Ai
        Boot -. "构造并注入" .-> Pipe
        Boot -. "绑定实现" .-> Ports
        Tools --> P_Search
        Tools --> P_Store
        Unified --> P_Media
        Unified --> P_Store
        Unified --> P_File
        Unified --> P_Rate
    end

    subgraph Workers["独立工作进程 / 线程池 (算力卸载与核显隔离)"]
        MW["mediaWorker 线程池 (worker_threads)\n重 CPU 图片解码 / 哈希 / 缩略图 / 主色调"]
        RW["ratingWorker (utilityProcess)\nONNX CPU 限线程分级 (3~4 线程 · 护核显)"]
    end

    subgraph PG["PGlite + Drizzle ORM (主进程唯一事实来源)"]
        DB["强一致 ACID 事务 + version 乐观锁 + pgvector\nDISTINCT ON / 索引瘦身 · 快照轮转"]
    end

    Rust["未来 Rust / NAPI-RS (.node Adapter)\n零业务改动的原生高性能替换切口"]

    IPC <--> Ai
    IPC <--> Pipe
    IPC <--> Ports
    Proto --> P_File

    P_Media --> MW
    P_Rate --> RW
    P_File --> WinBase
    P_Store --> DB
    P_Search --> DB

    Rust -. "可插拔替换 TS Adapter" .-> P_Media
    Rust -. "可插拔替换 TS Adapter" .-> P_Search
    Rust -. "可插拔替换 TS Adapter" .-> P_File
```

### 3.2 五大 Engine Ports 与 Rust/NAPI-RS 演进切口

为彻底解耦业务编排与底层基础设施，主进程在 `src/main/ports/` 定义五大纯 TypeScript 端口。**所有端口契约仅允许传递纯 DTO、原始类型与 `Uint8Array`，严禁泄漏 Drizzle Schema、Sharp 实例、PGlite 连接或 Electron 对象**，统一由唯一装配根 `src/main/bootstrap/container.ts` 完成组装注入：

| Engine Port | 核心职责 | 纯数据边界（输入 / 输出） | 默认 TS Adapter | 未来 Rust / NAPI-RS `.node` 演进方式 |
|---|---|---|---|---|
| **`MediaEngine`** | 图片解码、尺寸/格式探测、缩略图生成、感知哈希（pHash/dHash）、主色调提取 | 输入：`Uint8Array` 或安全路径字符串 + 尺寸/质量参数 DTO；输出：纯元信息 DTO + `Uint8Array` 像素/缩略图缓冲 | 基于 `mediaWorker`（`worker_threads` 池）封装的 Sharp / 原生编解码实现 | 使用 Rust `image` + `fast_image_resize` + SIMD 哈希编译为 `.node`，实现同一 `MediaEngine` 接口，在 `container.ts` 一键切换 |
| **`StorageEngine`** | 图库记录、标签、目录提案、AI 对话/记忆/任务状态的持久化与事务边界 | 输入：领域查询/写入 DTO 与事务回调 token；输出：纯只读领域 DTO / 影响计数 | 主进程 PGlite + Drizzle ORM 仓库实现（含 `version` 乐观锁） | 保持事务核心在主进程 PGlite，或按需对大批量只读快照/索引导出层提供原生加速 Adapter |
| **`SearchIndex`** | 复合条件筛选、视觉特征组合匹配、向量相似度召回与混合排序 | 输入：`SearchQueryDto`（关键词、标签、视觉特征、向量、分页游标）；输出：`SearchHitDto[]` 与统计计数 | PG `DISTINCT ON` + `jsonb` + `pgvector` 混合查询与 `imagePredicates` | 可将本地高频标签/颜色/局部向量召回替换为 Rust `tantivy` / `usearch` 内存索引 `.node` Adapter |
| **`FileOpsEngine`** | 目录扫描、`fs.watch` 监听、同盘硬链接发布、安全移动/重命名/回收站删除、原子落盘 | 输入：标准化路径与文件操作指令 DTO；输出：文件指纹 DTO / 操作结果与 WAL 状态 | Node `fs/promises` + `pathUtil.ts` + `retryOnWinBusy` + 原子 `.tmp -> rename` | 可将万图目录全量遍历、增量对比与并发校验替换为 Rust `walkdir` / `ignore` + `blake3` `.node` Adapter |
| **`RatingEngine`** | 本地安全分级（R-18 闸门）与通用视觉标签（Danbooru 特征）推理 | 输入：待推理图片路径或预处理后的 `Uint8Array` + 线程策略 DTO；输出：`RatingResultDto`（分级得分 + 标签置信度数组） | `ratingWorker`（Electron `utilityProcess` + `onnxruntime-node` CPU 限线程） | 可直接对接 Rust `ort`（ONNX Runtime）或定制轻量化推理 `.node`，仍保留进程/线程算力限流策略 |

> **装配与依赖纪律**：所有 Service 与 IPC 路由只依赖 Port 接口，不直接 `import` 具体数据库表对象或第三方原生库；任何新功能严禁在模块顶层声明 `let instance` 可变状态，全部通过 `container.ts` 构造函数/工厂参数显式注入。

### 3.3 PGlite 事务权衡说明

在架构演进中，重 CPU 的图像处理被迁入 `worker_threads`，而 **PGlite + Drizzle ORM 事务故意保留在主进程同步边界内**，权衡依据如下：

1. **强一致 ACID 事务与乐观锁不可跨进程撕裂**：应用依赖单一 PGlite 实例维护图库元数据、文件硬链接发布状态、`ai_workflow` 状态机以及 `version` 乐观锁。若将数据库拆入独立 Worker，每次多表协同（如看图写入标签 + Tier 1 归类 + 扣减任务计数 + 更新记忆/工作流版本）都必须经过跨进程序列化，不仅破坏事务原子的自然边界，还极易引入跨进程竞态与死锁。
2. **主进程不卡顿的正确解法是“算力卸载 + 查询瘦身”**：
   - **重算力外移**：图片解码、缩放、哈希与主色调提取 100% 卸载至 `mediaWorker` 线程池，ONNX 分级隔离在 `ratingWorker` `utilityProcess`，主进程不再承担毫秒级以上的同步 CPU 密集计算。
   - **查询瘦身**：主进程 SQL 通过 `DISTINCT ON`、覆盖/复合索引与谓词下推（`imagePredicates`）消除 N+1 和全表加载，将单次 PG 查询控制在亚毫秒至数毫秒级，在保留强一致事务的同时实现万图场景的丝滑交互。

---

## 四、AI 子系统、统一流水线与万图性能设计

### 4.1 统一看图/整理流水线（方案 C）

- **统一入口与滚动微批限流**：日常看图、一键整理、目录重整复用同一条状态机流水线与滚动微批窗口限流器（窗口大小、并发度、重试退避均由 `runtimePolicy.ts` 统一控制），彻底消除多套并行队列导致的配额打架与状态漂移。
- **确定性一键硬取消**：用户主动点击取消时，立即触发 `AbortSignal` 中断所有在途实时 HTTP/SSE 请求、终止本地打包循环，并向云端撤销尚未落盘的批量作业；**系统绝不向数据库或本地配置写入 `resumeOnCancel` 恢复标记**，保证重启后不会“幽灵复活”继续扣费或改目录。
- **两级归类（Tier 1 优先）**：任意图片完成看图识别与标签抽取后，首先进入 **Tier 1 本地零成本即时归类**（基于已有目录规则与本地标签匹配直接落位）；仅当本地匹配不到合适归属、出现新题材或新角色聚类时，才触发增量规划请求，把大模型调用降到最低。

### 4.2 AI Harness 解绑与自然人味

- **System Prompt 去机械化**：System Prompt 只负责确立诺诺的人设灵魂与两条核心底线（R-18 合规边界、事实与出处真实性）。全面清理“严禁/绝不”白熊效应禁令墙、硬编码中文情绪正则以及人为塞入的机械审词导演注，避免模型在强约束反噬下产生“强装扮演”的生硬腔调。
- **工具细则下沉与渐进披露**：具体参数约束、报错恢复引导与边界条件全部下沉到声明式 Tool Schema `description`、执行期 Hooks 以及结构化工具返回值（`ToolOutcome`）；标签词表按上下文需要**渐进披露**，不再在每轮首部全量灌入冗余词典。
- **四层固定前缀与高缓存命中**：严格固定调用前缀结构——`① 固定规则与全部工具定义 → ② 核心档案与基础词表边界 → ③ 只追加的对话历史 → ④ 每次变化的尾层上下文（当前时间、动态检索记忆、本轮文本或图片）`，确保对话与队列前缀缓存命中率稳定在 `≥ 95%`。
- **流式对话不劫持**：正常自然语言回复直接走 SSE 流式输出到界面，**严禁将普通对话文本包装或劫持进 JSON 工具调用参数**；仅在确实需要检索、执行动作或确认变更时触发 Tool Call，并通过 `stream_options: { include_usage: true }` 精确记账 `api_usage`。

### 4.3 万图性能工程

- **主进程与 Worker 协同**：图片解码、缩略图生成、感知哈希与主色调抽取全部交由 `mediaWorker`（`worker_threads` 池）异步并发执行；`ltm://thumb` 响应头固化 `Cache-Control: public, max-age=31536000, immutable`；列表查询使用 `DISTINCT ON` 与索引下推减少数据传输量。
- **渲染层防抖与隔离**：Pinia 大图列表统一使用 `shallowRef` 承载，配合虚拟滚动仅渲染可视窗口 DOM；**严禁将 `selected`、悬停态等高频交互状态混入 `O(N)` 布局 `computed`**（选中态变化不得触发全量网格重排）；单图打标、评级变更、局部移动等高频操作优先走**增量 patch 局部状态**，避免动辄全库 reload。

---

## 五、分阶段推进路线图与验收标准（P0 → P4）

| 阶段 | 核心目标 | 关键交付与改造内容 | 验收重点 |
|---|---|---|---|
| **P0：方案 C 统一流水线与硬取消** | 统一看图/整理/重整链路，杜绝取消复活与重复归类成本 | ① 看图/整理/重整收敛为统一流水线与滚动微批窗口限流；② 实现一键硬取消（中断实时请求与打包循环、撤销在途云端批次、**零 `resumeOnCancel` 标记**）；③ 落地 Tier 1 本地零成本即时归类 + 新题材增量规划 | `typecheck` + 流水线与取消单测全绿；取消后重启无残留复活；已知题材走本地 Tier 1 零云端规划开销 |
| **P1：万图性能工程** | 消除主进程阻塞与万图列表重排卡顿 | ① 重 CPU 解码/哈希/缩略图/主色调迁入 `mediaWorker` (`worker_threads` 池)；② PGlite 查询 `DISTINCT ON` 与索引瘦身；③ 渲染层大列表 `shallowRef` + 虚拟滚动，剥离 `selected` 出 `O(N)` 布局 `computed`；④ 高频单图操作改为增量 patch | `npm run build` 通过；`LTM_PERF=1` 万图/3000 图 E2E 与内存/帧率基线达标，选中/单图操作无全量重载抖动 |
| **P2：架构解耦、巨石拆分与 Ports** | 消灭巨石文件与隐式单例，建立 Rust 演进切口 | ① 定义 `MediaEngine` / `StorageEngine` / `SearchIndex` / `FileOpsEngine` / `RatingEngine` 五大纯 TS Port（纯 DTO / `Uint8Array`）；② 建立唯一装配根 `src/main/bootstrap/container.ts`，清除模块级 `let` 可变单例与跨层循环依赖；③ 核心服务与仓库按子域拆分至单文件 `≤ 350` 行；④ 策略参数全量收口至 `runtimePolicy.ts` 与 `cloudConfig.ts` | 依赖边界与体量检查达标；`typecheck`、`vitest`（`--maxWorkers=1`）及核心 E2E 全绿 |
| **P3：AI Harness 解绑与实测** | 恢复诺诺自然人味并保证 ≥ 95% 前缀缓存命中 | ① System Prompt 精简为灵魂与核心底线（R-18、真实性），删除禁令墙、情绪正则与机械审词导演注；② 细则下沉至 Tool Schema `description` / Hooks / 结构化返回；③ 标签词表渐进披露 + 四层固定前缀；④ 解除正常流式对话的 JSON 工具参数劫持并开展真实模型实测 | 缓存命中率实测 `≥ 95%`；流式对话、工具调用、中断/重试全链路 E2E 与真实小样本验证通过 |
| **P4：费用/异常护栏与 README/截图收官** | 生产级安全护栏与完整文档交付 | ① 完善云端预算阈值、异常熔断与降级提示护栏；② 验证极端场景与 Windows 稳定性兜底闭环；③ 更新 `README.md` 架构说明与最新 UI 实机截图收官 | 全量构建、`--maxWorkers=1` 单测与隐藏/可见 E2E 收官全绿；文档与截图同步最新状态 |
