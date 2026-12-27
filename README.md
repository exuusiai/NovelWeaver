<h1 align="center">NovelWeaver</h1>

<p align="center">
  <b>本地优先的长篇叙事创作 Agent 工作台 · A Local-First AI Workbench for Long-Form Novels, Screenplays &amp; Game Scripts</b>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/React-19-149eca" alt="React 19" />
  <img src="https://img.shields.io/badge/Express-5-000000" alt="Express 5" />
  <img src="https://img.shields.io/badge/SQLite-FTS5%20%2B%20HippoRAG%20PPR-003b57" alt="SQLite FTS5 + HippoRAG PPR" />
  <img src="https://img.shields.io/badge/TypeScript-strict-3178c6" alt="TypeScript" />
  <img src="https://img.shields.io/badge/tests-276%20passed-2ea44f" alt="tests" />
  <img src="https://img.shields.io/badge/CI-GitHub%20Actions-2088ff" alt="ci" />
  <img src="https://img.shields.io/badge/%E8%AF%84%E6%B5%8B-%E5%9F%BA%E7%BA%BF%2B%E5%9B%9E%E5%BD%92%E9%97%A8-8b5cf6" alt="eval" />
</p>

---

## ⚡ 项目定位

**NovelWeaver** 面向需要长期连载与严密结构的长篇创作者，覆盖三大长篇文本体裁：
- **长篇小说 / 百万字网文**：分卷 → 章节 → 场景节拍；人物弧线、跨章伏笔回收与设定零吃书
- **长篇影视剧本**：幕 → 序列 → 场次；强制符合中国影视行业标准格式（`场X. 内/外 地点 时间`、`△` 首次出场、纯视听动作、`O.S./V.O.`、对白块）
- **长篇游戏文案（RPG / AVG / 视觉小说）**：主线章 → 任务节点 → 分支对话树；强制包含 `# 场景ID`、`[演出：背景/BGM/立绘]`、`[旁白]`、条件分支、好感/状态变量变动与节点跳转

> 核心理念：**已写出的事实 ≠ 作者后续计划 ≠ 读者实际看到的理解**。
>
> NovelWeaver 不是一个“一次性吐出一段看起来能用、却很快吃书剧透”的聊天框，而是一套 **Super Agent 双层调度 + Writer–Reader 双视角物理隔离 Harness + 四层百万字级记忆引擎 + 四级递归大纲流水线** 的完整本地优先创作工作台。

---

## ✨ 核心特性

### 1. 三段式心流创作工作台（选定 → 初始化 → 沉浸创作）
- **书架首页与书脊展开**：进入工作台即见精致书封项目书架与「+ 创作新项目」卡片；点击原地平滑展开为左右分栏初始化微画布（左侧设定体裁、书名、目标总字数、预计卷/章规模、题材标签与灵感；右侧实时渲染 **Live Blueprint 骨架缩略图**）。
- **锚点塌缩与交错入场**：确认创建后，设定卡片平滑塌缩并吸附至侧边栏左上角成为「项目书脊锚点」（与「返回创作首页」合一），工作台主画布与工具栏按序就位。
- **把版面还给正文**：写作台默认折叠章节属性、摘要与细纲单行条（正文纵向占比 **77%–86%**），支持四档布局预设、拖拽分栏分隔条、**一键禅模式（Zen Mode）** 与 **划词上下文悬浮胶囊栏**（选中即唤起 `[扩写]` `[调节奏]` `[核对设定]` `[局部改稿]`）。
- **跨页后台持续生成**：全局任务上下文托管所有长耗时生成，切换页面不中断，左侧导航栏自动显示**运转中转圈特效**与**后台完成小蓝点**，随时可「暂停并重新编辑」。
- **内置 4 步交互式新手教程**：首次访问自动引导，顶栏可随时重看。

### 2. Super Agent 双层架构 + Writer–Reader 双视角 Harness
- **Layer 1 导演调度层**：使用作者配置的主模型或精修模型，并行派发只读取证（粗到细检索 + HippoRAG 多跳 + 双时序事实 + 伏笔台账 + 上场读者快照，耗时 `< 10ms`），Token-by-Token 真流式推送正文。
- **信息物理分层**：Writer 上下文强制切分为 `CAN_WRITE`（可直接写进正文）、`SECRET_CONSTRAINTS`（只能暗中影响潜台词与动作，严禁说破）与 `TARGET_READER_EFFECT`（希望读者注意/怀疑/禁知什么）。
- **物理隔离盲测读者（Blind Reader）**：代码级隔离——盲测读者**只能读取已接受历史正文 + 上场读者认知快照 + 当前候选正文**，绝不接触作者秘密或后续大纲，诚实输出新知、怀疑、记住的线索、开放问题与 4 维情绪指标（好奇 / 紧张 / 惊讶 / 困惑）。
- **双级失败回路 & 原子提交**：
  - **Exit 1（定向局部重写）**：初检发现秘密直说/体裁违规，或盲测读者提示太弱/泄密/困惑 → 定向重写当前场；
  - **Exit 2（回退故事线）**：连续重写仍目标冲突 → 提示作者回到大纲调整信息揭示顺序；
  - **原子提交 + 后台整理**：通过后在单 SQLite 事务内同步更新正文、章节历史、检索块、读者快照、伏笔证据链与节拍状态，并异步触发 `Sleep Consolidation` 零阻塞更新分层摘要与内存图缓存。

### 3. 四级递归大纲流水线 & 严格 JSON 体裁渲染
- **统一「大纲与故事线」中心**：彻底打通 **`全书总大纲 → 分卷细纲 → 逐章细纲 → 单章/全书正文`** 四级工作流：
  - 五步创作向导支持「AI 下方流式输出 → 审阅 → 点击『↑ 采纳填入上方输入框』」；
  - 多卷拆分采用真正的**两阶段多调用架构**（1 次全书分卷调用 + 每卷独立并发逐章拆分调用），杜绝一次性吐几十章导致的截断与校验失败；
  - 支持 **一键生成全书正文**（启动前弹出 Token 与耗时风险确认窗，支持仅生成空白章、极速/双视角模式与中途暂停保留已完成章节）；
  - 内置 **分步剧情工坊**（专用结构化方向推演接口，3 秒内给出 3 套结构化剧情方向卡）。
- **剧本 & 游戏文案严格 JSON 约束渲染**：
  - 影视剧本与游戏文案由模型输出受 Zod 严格校验的结构化 JSON（失败自动修复一次），再由确定性渲染器输出 100% 行业标准文本，配合 **题材/体裁对齐守卫（`genre-guard`）** 防止题材串台与小说化跑偏。

### 4. 百万字级四层记忆引擎 & 可复现评测体系
- **L0 原文证据库**：SQLite WAL + FTS5 trigram 中文子串检索 + 门控向量召回 + UTF-16 精确锚定，原文永不丢失。
- **L1 双时序知识图谱（Zep / Graphiti 风格）**：`fact_temporal` / `relation_temporal` 维护 `valid_from_tick / valid_to_tick / superseded_by`，新状态关闭旧边而不删除历史，倒叙写作可按时间刻度精准切片。
- **L2 故事线与 8 阶段伏笔台账**：覆盖 `idea → scheduled → planted → noticed → reinforced → partial_reveal → paid_off → retro_verified`，后台巡检自动预警遗忘伏笔与孤儿伏笔。
- **L3 读者快照、H-MEM 粗到细金字塔 & 内存 HippoRAG PPR**：在已有 SQLite 实体/关系/事件/段落表之上维护轻量内存稀疏图，10 轮 Personalized PageRank `< 5ms` 实现跨数百章多跳暗线联想召回。
- **质量回归门**：74 条检索金标准 + 29 条提取 GT + 审查金丝雀 + 20 项 Harness 场景 + 30 项任务适配场景 + 2pp 指标回归门。

---

## 🗺️ 系统架构与核心工作流矢量图

> 完整交互版蓝图见 [docs/diagrams/blueprints.html](docs/diagrams/blueprints.html)

### 1. 重构后的用户使用模式图（体裁先行 · 一键生成与微调）
![用户使用模式图](docs/diagrams/01-user-journey-mode.svg)

### 2. Super Agent + 百万字级四层记忆 Harness 架构图
![Harness 分层系统架构图](docs/diagrams/02-harness-architecture.svg)

### 3. Writer–Reader 双视角执行工作流图
![Agent 双视角执行工作流图](docs/diagrams/03-agent-workflow.svg)

---

## 🚀 快速开始

| 前置条件 | 版本要求 | 说明 |
|---|---|---|
| Node.js | `22.x`（`>=22 <23`） | 必须（匹配 `better-sqlite3` 原生绑定） |
| pnpm | `10.x` | 推荐（`corepack enable` 或 `npm i -g pnpm`） |
| 模型网关 | 可选 | 支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Gemini REST |

未配置时以本地模式启动。可在设置页选择服务商预设并编辑地址、协议、模型和认证信息。设置页的修改仅在当前服务进程生效，所有项目共用，重启后恢复环境变量配置。多人部署时请分别运行服务实例以隔离凭据。

```bash
# 1. 安装依赖
pnpm install

# 2. 配置本地环境变量（.env 已被 .gitignore 排除，密钥绝不入库）
cp .env.server.example .env
# 需要模型时填写 AI_PROTOCOL / AI_BASE_URL / AI_API_KEY / AI_MODEL，并设 NOVELWEAVER_OFFLINE=0
# 无需密钥的本地服务可显式设置 AI_KEYLESS=1，精修模型可单独填写 AI_STRONG_MODEL

# 3. 启动本地开发工作台（前端 http://127.0.0.1:5173，后端 API http://127.0.0.1:4300）
pnpm dev

# 4. 运行类型检查、全量测试与离线回归门
pnpm typecheck
NOVELWEAVER_DATA_DIR=:memory: pnpm test          # 缺少本地语料时，对应的可选测试自动跳过
NOVELWEAVER_DATA_DIR=:memory: NOVELWEAVER_OFFLINE=1 AI_API_KEY= pnpm eval
pnpm eval:harness                                # 20 项 Harness 离线验收
pnpm eval:tasks                                  # 30 项任务适配离线验收

# 5. 生产构建与启动（单端口 4300，默认仅监听 127.0.0.1）
pnpm build && pnpm start
```

---

## 🏗️ 系统架构速览

```text
React 19 + Vite（米黄绘图纸 + 深绿墨色工作台 · 全局后台任务上下文）
        │ /api（REST + 真流式 SSE）
        ▼
Express 5（按域拆分路由 + v2 Super Agent / 剧本 / 游戏文案 / 一键工作流路由）
        ├── Layer 1 · Super Agent 导演与调度层（并行取证 · 流式分发 · 双级失败分流）
        ├── Layer 2 · 专职 Worker 池（Writer / 严格 JSON 剧本与游戏渲染器 / Rule & Genre Guard / 物理隔离 Blind Reader / 后台 Sleep Consolidator）
        └── 领域模块（core 基础服务 · memory 检索 · planning 规划与审查 · formats 体裁 · io 导入导出）
        ▼
本地 SQLite WAL + FTS5 Trigram + 内存 HippoRAG PPR 稀疏图
  ├── L0 原文证据与版本绑定（chapters · memory_chunks · source_bindings）
  ├── L1 双时序事实与关系图谱（story_facts · relations · fact_temporal · relation_temporal）
  ├── L2 故事线节拍与 8 阶段伏笔台账（plotlines · story_beats · foreshadowing · foreshadowing_meta）
  └── L3 盲测读者认知快照与 H-MEM 分层摘要（reader_snapshots · memory_summaries）
```

详细模块职责与数据表设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，百万字篇幅预算与可配置伏笔规划流程见 [docs/planning-policy.md](docs/planning-policy.md)。

---

## 📁 目录结构

```text
NovelWeaver/
├── server/
│   ├── index.ts                Express 入口与路由装配
│   ├── core/                   SQLite、模型网关、类型、备份、来源追踪与正文工具
│   ├── memory/                 词法与向量检索、记忆图谱、上下文选择
│   ├── planning/               大纲拆分、规划策略、一键创建、节拍与连续性审查
│   ├── formats/                体裁规范、剧本生成、格式渲染与题材校验
│   ├── io/                     文稿导入与分析、项目与成稿导出
│   ├── routes/                 按业务划分的 HTTP 接口
│   ├── harness/                版本化改稿工具、执行器与快照回放
│   ├── tasks/                  任务契约、路由与执行环境
│   └── super-agent/            Writer–Reader 双视角生成与校验
├── src/
│   ├── main.tsx                React 入口
│   ├── App.tsx                 页面路由与应用上下文
│   ├── pages/                  书架、大纲与故事线、写作台等页面
│   └── components/             交互组件、创作工具与剧本预览
├── shared/                     前后端共用的体裁、规划、正文与流式协议
├── test/
│   ├── server/                 服务端单元测试、API 与工作流测试
│   ├── offline-setup.ts        Vitest 内存数据库与离线环境
│   └── browser-workflows.mjs   浏览器端到端测试
├── docs/
│   ├── ARCHITECTURE.md         模块职责与数据模型
│   ├── DEPLOYMENT.md           部署指南
│   ├── planning-policy.md      篇幅预算与伏笔规划
│   └── diagrams/               三张 SVG 流程图与交互蓝图
└── eval/                       评测脚本、回归测试与契约导出
    ├── baselines/              指标基线
    ├── fixtures/               合成测试数据
    ├── golden/                 金标准查询
    └── reports/                实验报告
```

前端与跨端集成测试位于 `test/` 根目录。运行 `pnpm harness:schemas` 和 `pnpm tasks:schemas` 可将工具与任务契约导出到 `eval/generated/`，生成文件由 Git 忽略。

---

## 📌 边界与安全说明

- **单机本地优先**：默认仅绑定 `127.0.0.1`，无外部账号依赖，全部创作数据存储在 `.data/`（已 `.gitignore`），支持全量 JSON 备份与 TXT / Markdown / DOCX / EPUB 导出。
- **密钥隔离**：API Key 刻意不持久化到数据库，也不进入任何 Git 提交或轨迹快照；生产部署请配合环境变量与反向代理鉴权（见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)）。
