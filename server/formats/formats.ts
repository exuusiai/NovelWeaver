import { longFormats, type FormatType } from '../../shared/formats.ts'
export type { FormatType } from '../../shared/formats.ts'

export interface FormatProfile {
  id: FormatType
  label: string
  shortLabel: string
  tagline: string
  hierarchyLabels: {
    group: string
    unit: string
    beat: string
  }
  defaultTargetWords: number
  editorStyle: 'prose' | 'fountain' | 'script_cards'
  writerDirectives: string[]
  readerFocus: string[]
  ruleChecks: string[]
  beatTypes: Array<{ id: string; label: string }>
  placeholderPrompt: string
}

export const FORMAT_PROFILES: Record<FormatType, FormatProfile> = {
  novel: {
    id: 'novel',
    label: '长篇小说 / 百万字网文',
    shortLabel: '小说',
    tagline: '经营人物弧线、跨卷伏笔、爽点兑现与章末钩子',
    hierarchyLabels: { group: '分卷', unit: '章节', beat: '场景节拍' },
    defaultTargetWords: 3000,
    editorStyle: 'prose',
    writerDirectives: [
      '通过具体动作、感官细节和潜台词推进剧情，避免直接解释人物隐藏动机。',
      '严格遵守视角人物的当前认知边界，不替读者提前揭晓作者秘密。',
      '沿人物弧线安排爽点兑现和跨卷伏笔，章末留下下一场推动力。',
    ],
    readerFocus: ['悬念与怀疑感', '伏笔自然度', '人物动机可信度', '困惑度控制'],
    ruleChecks: ['pov_boundary', 'fact_consistency', 'secret_leak', 'foreshadowing_evidence'],
    beatTypes: [
      { id: 'setup', label: '铺垫' },
      { id: 'inciting', label: '触发' },
      { id: 'rising', label: '推进' },
      { id: 'reveal', label: '揭示' },
      { id: 'climax', label: '高潮' },
      { id: 'aftermath', label: '余波' },
    ],
    placeholderPrompt: '根据本场节拍目标与可写范围生成正文，暗中遵守隐藏真相但不说破。',
  },
  webnovel: {
    id: 'webnovel',
    label: '百万字网文连载',
    shortLabel: '网文',
    tagline: '强节奏、副本/大卷推进、爽点兑现、章末钩子与跨百章设定零吃书',
    hierarchyLabels: { group: '大卷/副本', unit: '连载章', beat: '爽点/钩子节拍' },
    defaultTargetWords: 2500,
    editorStyle: 'prose',
    writerDirectives: [
      '节奏明快，段落紧凑，每 500-800 字有一次信息增量或冲突升级。',
      '严格核对境界/战力/道具/势力等双时序状态，杜绝吃书与战力崩坏。',
      '章末必须留下明确的悬念钩子或期待感，驱动读者追更。',
    ],
    readerFocus: ['追更钩子强度', '爽点兑现感', '设定清晰度', '跨章伏笔记忆'],
    ruleChecks: ['pov_boundary', 'fact_consistency', 'secret_leak', 'chapter_hook'],
    beatTypes: [
      { id: 'hook', label: '开篇钩子' },
      { id: 'suppress', label: '压抑蓄势' },
      { id: 'payoff', label: '爽点爆发' },
      { id: 'upgrade', label: '升级/获宝' },
      { id: 'cliffhanger', label: '章末卡点' },
    ],
    placeholderPrompt: '按网文节奏推进本章核心冲突，保持战力与道具一致，章末留强钩子。',
  },
  screenplay: {
    id: 'screenplay',
    label: '长篇剧本（影视 / 剧集）',
    shortLabel: '剧本',
    tagline: '标准中文影视剧本排版、视听防独白检查与 IBSEN 潜台词推演',
    hierarchyLabels: { group: '幕', unit: '序列', beat: '场次' },
    defaultTargetWords: 1200,
    editorStyle: 'fountain',
    writerDirectives: [
      '每场场标独占一行，格式为「场X. 内/外/内外 地点 [天气或氛围] 日/夜/晨/昏/瞬息」，例如「场1. 外 废弃工厂外 雾 夜」。按前文延续场号。',
      '动作仅写当下镜头可见、麦克风可听的内容，禁止心理描写。人物首次出场在动作中标注△，例如「△林宇（30岁，刑警）推开铁门。」',
      '角色名独占一行，画外对白加（O.S.），旁述或配音加（V.O.）。可选的括号表演提示单独一行，另起一行写台词，不加引号或角色名前缀。各段空行分隔，音效与转场独立成段。',
      '运用戏剧反讽与 IBSEN 潜台词：角色台词表意与隐藏动机形成张力。',
    ],
    readerFocus: ['画面感与可执行性', '对白潜台词张力', '观众信息差', '场次转场流畅度'],
    ruleChecks: ['audiovisual_only', 'screenplay_format', 'secret_leak', 'fact_consistency'],
    beatTypes: [
      { id: 'opening_image', label: '开场画面' },
      { id: 'confrontation', label: '对手戏冲突' },
      { id: 'turn', label: '戏剧转折' },
      { id: 'dramatic_irony', label: '戏剧反讽' },
      { id: 'button', label: '场尾定格' },
    ],
    placeholderPrompt: '按标准影视剧本格式写出本场戏，纯视听动作与潜台词对白，不写不可拍摄的内心独白。',
  },
  game_script: {
    id: 'game_script',
    label: '长篇游戏文案（RPG / 叙事游戏 / 视觉小说）',
    shortLabel: '游戏文案',
    tagline: '用任务目标驱动分支对话，跟踪好感与状态变量，规划多结局收敛',
    hierarchyLabels: { group: '主线章', unit: '任务节点', beat: '分支对话' },
    defaultTargetWords: 1500,
    editorStyle: 'script_cards',
    writerDirectives: [
      '每个节点依次标明 # 场景ID、# 场景名称、# 前置条件、# 场上角色。沿用已规划的节点 ID。',
      '按时序写 [演出：背景 -> 地点] 等演出指令、[旁白] 后换行的叙述及「角色（表情）：对白」。演出类型限背景、BGM、SE、特效、立绘。',
      '以「--- 【对话树 / 分支选项】 ---」列出至少两个玩家选项，分别标明条件（可选）、-> 跳转至、-> 变量变动（如 [Favor_Aly += 2]）与可选的分支预览。',
      '每个选择标明好感增减、道具消耗与状态变量变化，禁止引用尚未取得的信息。',
      '为分支安排汇合点，保留关键选择对多结局的影响。',
    ],
    readerFocus: ['选择的代价', '反馈可见性', '状态一致性', '结局可达性'],
    ruleChecks: ['state_consistency', 'branch_convergence', 'secret_leak', 'fact_consistency'],
    beatTypes: [
      { id: 'quest', label: '接取任务' },
      { id: 'choice', label: '分支选择' },
      { id: 'consequence', label: '状态反馈' },
      { id: 'merge', label: '分支收敛' },
      { id: 'ending', label: '结局判定' },
    ],
    placeholderPrompt: '写出任务对白、玩家选项、状态变化和后续跳转。',
  },
  short_drama: {
    id: 'short_drama',
    label: '短剧分集脚本',
    shortLabel: '短剧',
    tagline: '1-2 分钟单集结构、30 秒强冲突反转、极致情绪卡点与强商业付费钩子',
    hierarchyLabels: { group: '季 / 单元', unit: '分集', beat: '30秒卡点' },
    defaultTargetWords: 800,
    editorStyle: 'fountain',
    writerDirectives: [
      '前 5 秒直入冲突，对白短促有力、情绪外化，避免冗长铺垫。',
      '每 30 秒安排一次反转或信息冲击，集尾必须卡在最高情绪点或惊天反转处。',
      '格式清晰标出【场次】【画面/动作】【台词】【音效/特写提示】。',
    ],
    readerFocus: ['前5秒抓人度', '反转冲击力', '情绪爽感', '集尾付费卡点'],
    ruleChecks: ['audiovisual_only', 'fast_pacing', 'secret_leak', 'cliffhanger_ending'],
    beatTypes: [
      { id: 'cold_open', label: '5秒抓人' },
      { id: 'escalation', label: '冲突升级' },
      { id: 'twist', label: '强反转' },
      { id: 'payoff_slap', label: '打脸/高燃' },
      { id: 'cliffhanger', label: '付费卡点' },
    ],
    placeholderPrompt: '写出一集高密度短剧脚本：5秒入戏、30秒小反转、结尾强卡点，附画面与特写提示。',
  },
}

export function getFormatProfile(formatType?: string | null): FormatProfile {
  if (formatType && Object.hasOwn(FORMAT_PROFILES, formatType)) {
    return FORMAT_PROFILES[formatType as FormatType]
  }
  return FORMAT_PROFILES.novel
}

// Keep the original catalog for callers that enumerate legacy formats.
export function listFormatProfiles(catalog: 'legacy' | 'long' = 'legacy'): FormatProfile[] {
  return catalog === 'long' ? longFormats.map(id => FORMAT_PROFILES[id])
    : ['novel', 'webnovel', 'screenplay', 'short_drama'].map(getFormatProfile)
}
