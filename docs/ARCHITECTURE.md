# NovelWeaver V3 架构说明

## 一、核心设计原则

1. **三权分立的叙事认知模型**：**已写出的事实（Canon）**、**作者后续计划（Author Plan）** 与 **读者实际理解（Reader State）** 物理隔离，互不混淆。
2. **原文为证，候选先行**：原文（UTF-16 精确锚定）永不丢失；所有 AI 产出默认先入候选或待审区，正文修改自动通过触发器使旧派生记录标记 `stale`。
3. **双层调度 + 严格体裁契约**：Layer 1 低延迟总控负责并行取证与流式分发，Layer 2 专职 Worker 负责创作、规则校验与盲测模拟；影视剧本与游戏文案采用 **Zod 严格 JSON 约束 + 确定性渲染**，杜绝格式跑偏。
4. **本地优先与可复现评测**：零外部数据库依赖（单 SQLite WAL + 内存稀疏图），保留全量离线回归门与 2pp 指标防退化护栏。

---

## 二、后端核心模块（`server/`）

### 2.1 应用与路由层
- `server/index.ts`：Express 5 应用装配、全量路由挂载、中断任务恢复、备份/向量回填调度与生产静态资源托管。
- `server/routes/`：
  - `v2.ts`：V2/V3 统一路由——体裁切换、故事线节拍 CRUD、8 阶段伏笔台账、读者快照、HippoRAG PPR 检索、一键初始化/续拍（`one-click-*`）、按卷拆章（`split-chapters`）、专用剧情方向推演（`plot-directions`）、题材对齐校验（`genre-check`）、Super Agent 真流式场景生成（`scene-stream`）与事务原子提交（`commit`）。
  - `projects.ts` / `chapters.ts` / `world.ts` / `story.ts` / `ingest.ts` / `generate.ts` / `harness.ts` / `tasks.ts` / `stats.ts`：按域拆分的项目、章节历史、世界设定、大纲规划、多格式导入、生成、局部改稿与任务契约接口。

### 2.2 Super Agent、体裁渲染与守卫层
- `server/core/ai.ts`：OpenAI 兼容模型网关（默认 `deepseek-flash` 即 DeepSeek-V4.1-Flash 1214，强模型可选 `deepseek-v4-pro`），支持 `chatCompletionStream` 真流式 SSE、`fastJsonCompletion` 低延迟结构化推理、低思考档位回退及 `finish_reason=length` 截断自动扩容重试。
- `server/super-agent/writer-reader.ts`：双层并行取证 + Writer–Reader 闭环引擎：
  - Layer 1 使用 `Promise.all` 并行拉取粗到细记忆、PPR 多跳线索、当前 `story_tick` 有效事实、伏笔台账与上场读者快照；
  - 将上下文拆分为 `CAN_WRITE` / `SECRET_CONSTRAINTS` / `TARGET_READER_EFFECT`；
  - 执行 `Rule & Leak Guard` 硬检 → 物理隔离的 `Blind Reader`（函数签名仅接收已接受正文、上场读者快照与候选正文）→ 预期比对器（`match / clue_too_weak / spoiled / confused / goal_conflict`）→ 双级失败回路（Exit 1 局部重写 / Exit 2 回退故事线）→ `commitSceneResult` 事务提交 + `setImmediate` 后台异步整理。
- `server/formats/formats.ts`：三大长篇体裁注册表（`novel` / `screenplay` / `game_script`，并兼容历史值）。
- `server/formats/format-renderers.ts` & `server/formats/script-writer.ts`：影视剧本（`场X. 内/外 地点 时间`、`△` 首次出场、`O.S./V.O.`、动作/音效/转场/对白块）与 RPG/AVG 游戏文案（`# 场景ID`、`[演出：...]`、`[旁白]`、`角色（表情）：`、对话树分支选项与变量变动）的严格 Zod JSON Schema、容错归一化、确定性文本渲染与自动修复重试。
- `server/formats/genre-guard.ts`：基于体裁 + 题材标签 + 核心命题构建对齐契约，拦截题材跑偏与体裁串台。
- `server/core/prose.ts` 汇总章节节拍的保密约束并核对正文版本。`server/core/excerpt.ts` 按长度预算保留长文本首尾。`server/core/types.ts` 定义服务端数据类型。

### 2.3 百万字级四层记忆引擎
- `server/core/db.ts`：SQLite WAL 模式 + 外键级联 + 双 FTS5（`unicode61` + `trigram`）+ 版本触发器。为保持与旧版位置插入 100% 兼容，V2/V3 扩展元数据采用伴生表设计：
  - `fact_temporal` / `relation_temporal`：Zep/Graphiti 双时序字段（`valid_from_tick` / `valid_to_tick` / `superseded_by`）；
  - `foreshadowing_meta`：8 阶段伏笔台账、作者真相、读者显著度、误导计划与原文证据链；
  - `story_beats`：场景节拍、可写/保密边界、目标读者反应与绑定章节；
  - `reader_snapshots`：盲测读者认知快照（已知事实、怀疑、误解、线索、开放问题、4 维情绪）；
  - `memory_summaries`：H-MEM 分层摘要金字塔（事件 → 场景 → 章节 → 剧情线 → 卷 → 全书）。
- `server/memory/memory.ts` & `server/memory/context-selection.ts` & `server/core/provenance.ts`：词法混合检索（IDF 词重加权 + 实体共现加成 + 章节距离衰减）、查询形态门控向量召回、统一来源绑定与可见性过滤、整条目 Token 预算打包。
- `server/memory/embeddings.ts` 负责向量回填和查询缓存。模型未配置或向量覆盖不足时，检索回退到词法匹配。
- `server/memory/memory-graph.ts`：基于现有实体/关系/事件/段落/伏笔表的内存稀疏图，执行 10 轮 Personalized PageRank（HippoRAG 2 风格，`< 5ms`）实现跨百章多跳联想召回，并提供双时序事实覆盖/切片、伏笔健康巡检（遗忘/孤儿/铺垫不足预警）与后台 `consolidateSceneMemory`。

### 2.4 规划与审查
- `server/planning/planning-policy.ts` 校验并保存项目规划参数，按目标字数推算篇幅预算。具体规则见[规划策略](planning-policy.md)。
- `server/planning/planner.ts` 先拆出全书分卷与剧情线，再按卷并发生成逐章细纲，并将章节与节拍匹配。
- `server/planning/one-click.ts` 初始化世界设定与故事线，支持撤销新增内容。`server/planning/beat-chapters.ts` 根据节拍创建编号章节。
- `server/planning/review.ts` 负责章节预检、连续性审查与事实冲突比对。

### 2.5 文稿与项目数据
- `server/io/importer.ts` 提取并清洗 TXT、Markdown、DOCX、EPUB 和 PDF 文本，拆分章节。`server/io/analyzer.ts` 分批分析文稿、修复模型 JSON 并合并实体。
- `server/io/project-export.ts` 组装项目快照和分卷文稿。`server/io/exporter.ts` 将文稿输出为 TXT、Markdown、DOCX 或 EPUB。
- `server/core/backup.ts` 复用项目快照执行定时备份。数据库与备份默认存放在仓库根目录下的 `.data/`，可通过 `NOVELWEAVER_DATA_DIR` 指定数据目录。

### 2.6 局部改稿与任务执行
- `server/harness/` 管理工具协议、UTF-16 精确区间补丁、幂等回执与快照回放。
- `server/tasks/` 定义任务契约、配置与执行环境。`eval/task-env-bridge.ts` 提供 JSONL 跨进程接口。

---

## 三、前端工作台架构（`src/`）

- `src/activity-context.tsx`：挂载于路由之上的全局持久后台任务管理器，确保切页时不中断在途 SSE/生成请求，并驱动侧边栏「运转转圈特效」「后台完成小蓝点」以及「暂停并重新编辑」。
- `src/components/AppShell.tsx` & `src/components/ProjectSpine.tsx`：左上角品牌/项目书脊锚点与「返回书架首页」合一；侧边栏「总览看板」置顶，后续导航文案与术语随当前项目体裁动态适配；全站图标按钮配备即时悬停/键盘聚焦提示。
- `src/pages/CreateHome.tsx` & `src/components/LiveBlueprint.tsx`：书架首页、原地书脊展开的左右分栏初始化微画布（体裁 / 总字数 / 预计卷章规模 / 标签 / 灵感）、右侧实时骨架蓝图，以及 480ms 锚点塌缩吸附动效。
- `src/pages/StorylineStudio.tsx` & `src/components/OutlineTree.tsx` & `src/components/BookPipeline.tsx` & `src/components/PlotWorkshop.tsx`：统一「大纲与故事线」四级递归树（全书大纲 → 分卷细纲 → 逐章细纲 → 单章/全书正文）、4 阶段进度轨、五步创作向导（下方流式审核后采纳上移）、全书正文批量生成确认弹窗、分步剧情工坊与 8 阶段伏笔台账。
- `src/pages/WritingStudio.tsx` & `src/components/SuperAgentCopilot.tsx` & `src/components/SelectionActions.tsx`：默认折叠属性/摘要/细纲的 prose-first 写作台（正文纵向占比 77%–86%）、可拖拽双栏与四档预设、一键禅模式（Zen Mode）、划词上下文悬浮胶囊栏、实时 Agent 流水线步骤条、盲测读者 4 维情绪卡、一键写入/切下一章/写入新章节，以及 `Screenplay.tsx` / `GameScript.tsx` 专属排版预览。
- `src/components/OnboardingTour.tsx`：4 步交互式新手引导弹窗。

---

## 四、事务与质量保证

- **事务一致性**：导入建库、章节保存、历史恢复、Harness 补丁采纳与 Super Agent 场景提交均在 SQLite 单事务内完成，确保正文、历史快照、FTS 索引、来源有效性、读者快照与伏笔证据绝不出现半写入漂移。
- **自动化回归**：Vitest 从 `test/` 和 `eval/` 收集测试。`test/server/` 覆盖后端模块、API 与工作流，`test/` 根目录覆盖前端和跨端集成，`eval/` 负责质量回归。另可通过 `test/browser-workflows.mjs` 运行浏览器端到端测试。
- **离线验收**：CI 使用内存数据库运行检索、Harness 和任务场景，并通过 `pnpm harness:schemas` 与 `pnpm tasks:schemas` 验证契约可导出到 `eval/generated/`。
