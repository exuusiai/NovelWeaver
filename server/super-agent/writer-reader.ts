import { isScriptFormat } from '../formats/format-renderers.ts'
import { writeScript } from '../formats/script-writer.ts'
import { chapterSecrets, leakedClauses, matchesProseRevision, writingBeat } from '../core/prose.ts'
import { chapterGoal, beatGoal } from '../../shared/prose.ts'
import { longFormat } from '../../shared/formats.ts'
import { buildGenreContract, validateGenreAlignment } from '../formats/genre-guard.ts'
import { jsonrepair } from 'jsonrepair'
import { db, sql } from '../core/db.ts'
import { chatCompletionStream, fastJsonCompletion, getModelStatus, getStrongModel } from '../core/ai.ts'
import { getFormatProfile, type FormatProfile, type FormatType } from '../formats/formats.ts'
import {
  coarseToFineRoute,
  consolidateSceneMemory,
  queryFactsAtTick,
  scanForeshadowingHealth,
  type ForeshadowingAlert,
  type ForeshadowingStage,
} from '../memory/memory-graph.ts'
import { parseModelJson } from '../io/analyzer.ts'
import { contentHash, rebuildChapterMemory, saveChapterHistory } from '../routes/helpers.ts'

export interface TargetReaderEffect {
  shouldNotice?: string[]
  shouldSuspect?: string[]
  mustNotKnow?: string[]
  desiredEmotion?: string
}

export interface SceneRunRequest {
  projectId: string
  chapterId?: string
  beatId?: string
  goal?: string
  formatType?: FormatType
  povName?: string
  storyTick?: number | null
  canWrite?: string[]
  secretConstraints?: string[]
  targetReaderEffect?: TargetReaderEffect
  foreshadowingIds?: string[]
  maxRevisions?: number
  useStrongWriter?: boolean
  skipReader?: boolean
  strictReader?: boolean
  replaceChapter?: boolean
  targetWords?: number
}

export interface ReaderState {
  knownFacts: string[]
  suspicions: string[]
  misconceptions: string[]
  rememberedClues: string[]
  openQuestions: string[]
  emotions: {
    curiosity: number
    tension: number
    surprise: number
    confusion: number
  }
  summary: string
}

export interface RuleIssue {
  type: 'secret_leak' | 'pov_violation' | 'fact_conflict' | 'format_violation' | 'missing_clue'
  severity: 'hard' | 'soft'
  message: string
  excerpt?: string
}

export interface RuleGuardResult {
  passed: boolean
  issues: RuleIssue[]
}

export interface ReaderComparisonResult {
  verdict: 'match' | 'clue_too_weak' | 'spoiled' | 'confused' | 'goal_conflict'
  passed: boolean
  summary: string
  rewriteGuidance: string
  exitLevel: 'none' | 'exit_1_rewrite' | 'exit_2_replan'
}

export interface ScoutReport {
  directHits: number
  multiHopHits: number
  activeFacts: number
  foreshadowingCount: number
  alerts: ForeshadowingAlert[]
  parallelMs: number
}

export interface SceneRunResult {
  projectId: string
  chapterId?: string
  beatId?: string
  formatType: FormatType
  prose: string
  attempts: number
  writerModel: string
  readerModel: string
  scoutReport: ScoutReport
  guard: RuleGuardResult
  readerState: ReaderState | null
  comparison: ReaderComparisonResult | null
  exitLevel: 'none' | 'exit_1_rewrite' | 'exit_2_replan'
  elapsedMs: number
}

export type SuperAgentEvent =
  | { type: 'stage'; stage: 'scouting' | 'drafting' | 'guarding' | 'reader_sim' | 'comparing' | 'rewriting' | 'ready'; message: string; elapsedMs: number }
  | { type: 'scout_report'; data: ScoutReport }
  | { type: 'reset' }
  | { type: 'delta'; text: string; attempt: number }
  | { type: 'adoptable'; prose: string; attempt: number; elapsedMs: number }
  | { type: 'guard'; data: RuleGuardResult; attempt: number }
  | { type: 'reader'; data: { readerState: ReaderState; comparison: ReaderComparisonResult }; attempt: number }
  | { type: 'done'; result: SceneRunResult }
  | { type: 'error'; message: string }

// Physically isolated input type for Blind Reader: author secrets/plans CANNOT be passed here.
export interface BlindReaderInput {
  acceptedProseHistory: string
  previousReaderSnapshot: ReaderState | null
  candidateProse: string
  formatProfile: FormatProfile
}

export interface WriterReaderAdapters {
  writerStream?: (
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    options: { modelOverride?: string; signal?: AbortSignal; maxTokens?: number },
  ) => AsyncGenerator<{ type: 'delta'; text: string } | { type: 'done'; text: string }>
  blindReader?: (input: BlindReaderInput, signal?: AbortSignal) => Promise<ReaderState>
  comparator?: (
    args: {
      goal: string
      targetReaderEffect: TargetReaderEffect
      secretConstraints: string[]
      readerState: ReaderState
      attempt: number
      maxRevisions: number
    },
    signal?: AbortSignal,
  ) => Promise<ReaderComparisonResult>
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  try {
    return JSON.parse(cleaned) as T
  } catch {
    try {
      return JSON.parse(jsonrepair(cleaned)) as T
    } catch {
      return fallback
    }
  }
}

export function runDeterministicGuard(
  prose: string,
  secretConstraints: string[],
  formatProfile: FormatProfile,
  contract = buildGenreContract(formatProfile.id, []),
): RuleGuardResult {
  const issues: RuleIssue[] = validateGenreAlignment(prose, contract, 'scene').issues.map(message => ({
    type: 'format_violation', severity: 'soft', message,
  }))
  const trimmed = prose.trim()
  if (trimmed.length < 30) {
    issues.push({
      type: 'missing_clue',
      severity: trimmed ? 'soft' : 'hard',
      message: trimmed ? '正文较短，可按需要补充动作与变化。' : '未生成正文。',
    })
  }

  for (const clause of leakedClauses(trimmed, secretConstraints)) {
    issues.push({
      type: 'secret_leak',
      severity: 'hard',
      message: `候选正文疑似直接写破了禁止提前透露的秘密：「${clause}」。请改为通过动作、停顿或潜台词暗示。`,
      excerpt: clause,
    })
  }

  return {
    passed: !issues.some((i) => i.severity === 'hard'),
    issues,
  }
}

async function defaultBlindReader(input: BlindReaderInput, signal?: AbortSignal): Promise<ReaderState> {
  const prevSummary = input.previousReaderSnapshot
    ? `此前读者认知快照：\n- 已知事实：${input.previousReaderSnapshot.knownFacts.join('；') || '无'}\n- 已有怀疑：${input.previousReaderSnapshot.suspicions.join('；') || '无'}\n- 记住线索：${input.previousReaderSnapshot.rememberedClues.join('；') || '无'}`
    : '这是读者首次进入该故事线。'

  const system = `你是一名普通但认真的首次阅读读者（Blind Reader），正在阅读一部${input.formatProfile.label}。
严格规则：
1. 你完全不知道作者的后续大纲或隐藏真相，只能根据「已读前文」和「当前这一场正文」形成理解。
2. 严禁过度脑补正文没有提供的答案；如果没看懂某段冲突或人物动机，请诚实报告高困惑度（confusion 0~100）。
3. summary 用第一人称说说刚读完的感受。rememberedClues 优先摘录让你在意的原文细节，suspicions 可以写有依据的后续猜测。
4. 必须严格输出 JSON 对象，包含字段：
   knownFacts (string[]), suspicions (string[]), misconceptions (string[]), rememberedClues (string[]), openQuestions (string[]),
   emotions ({ curiosity: 0-100, tension: 0-100, surprise: 0-100, confusion: 0-100 }), summary (string, <= 80字)。`

  const user = `${prevSummary}\n\n【已接受前文摘要/片段】\n${input.acceptedProseHistory.slice(-2400) || '（无前文）'}\n\n【当前新读到的场景正文】\n${input.candidateProse.slice(0, 6000)}\n\n请只基于上述正文，返回你的真实阅读状态 JSON。`

  const { text } = await fastJsonCompletion(system, user, { signal })
  const fallback: ReaderState = {
    knownFacts: [],
    suspicions: [],
    misconceptions: [],
    rememberedClues: [],
    openQuestions: [],
    emotions: { curiosity: 50, tension: 50, surprise: 30, confusion: 20 },
    summary: '读者完成了本场阅读。',
  }
  const score = (value: unknown, fallback: number) => Number.isFinite(Number(value)) ? Number(value) : fallback
  const parsed = parseModelJson(text) as Partial<ReaderState>
  if (!parsed.emotions || typeof parsed.summary !== 'string') throw new Error('盲测读者返回的结果不完整，请重试。')
  return {
    knownFacts: Array.isArray(parsed.knownFacts) ? parsed.knownFacts.map(String) : [],
    suspicions: Array.isArray(parsed.suspicions) ? parsed.suspicions.map(String) : [],
    misconceptions: Array.isArray(parsed.misconceptions) ? parsed.misconceptions.map(String) : [],
    rememberedClues: Array.isArray(parsed.rememberedClues) ? parsed.rememberedClues.map(String) : [],
    openQuestions: Array.isArray(parsed.openQuestions) ? parsed.openQuestions.map(String) : [],
    emotions: {
      curiosity: score(parsed.emotions?.curiosity, 50),
      tension: score(parsed.emotions?.tension, 50),
      surprise: score(parsed.emotions?.surprise, 30),
      confusion: score(parsed.emotions?.confusion, 20),
    },
    summary: String(parsed.summary || fallback.summary),
  }
}

// Read the live editor buffer without invoking the writer or recording a snapshot.
export async function readDraft(input: {
  prose: string
  goal: string
  secretConstraints: string[]
  targetReaderEffect: TargetReaderEffect
}, formatProfile: FormatProfile, signal: AbortSignal) {
  const readerState = await defaultBlindReader({
    acceptedProseHistory: '', previousReaderSnapshot: null, candidateProse: input.prose, formatProfile,
  }, signal)
  const comparison = await defaultComparator({
    readerState, goal: input.goal, secretConstraints: input.secretConstraints,
    targetReaderEffect: input.targetReaderEffect, attempt: 0, maxRevisions: 1,
  }, signal)
  return { readerState, comparison }
}

async function defaultComparator(
  args: {
    goal: string
    targetReaderEffect: TargetReaderEffect
    secretConstraints: string[]
    readerState: ReaderState
    attempt: number
    maxRevisions: number
  },
  signal?: AbortSignal,
): Promise<ReaderComparisonResult> {
  const system = `你是 Writer-Reader 闭环中的「预期读者效果比对裁判」。
比较「作者希望读者产生的反应」与「盲测读者的实际反应」，判断属于哪一种情况：
- match：读者注意到了关键线索/怀疑，没有猜破禁止透露的秘密，且困惑度不高（<65）。
- clue_too_weak：读者完全没注意到应埋设的伏笔或异常。
- spoiled：读者已经猜到了禁止透露的完整真相或答案。
- confused：读者困惑度高（>=65）或无法理解当前场景发生了什么。
- goal_conflict：预期目标之间存在内在逻辑矛盾（例如既要求保密又要求彻底揭晓）。

必须严格输出 JSON：
{
  "verdict": "match" | "clue_too_weak" | "spoiled" | "confused" | "goal_conflict",
  "passed": boolean,
  "summary": "一句简洁结论",
  "rewriteGuidance": "若未通过，给 Writer 的具体局部修改指令（不得泄露秘密给读者）；若通过则为空字符串"
}`

  const user = `【本场目标】${args.goal}
【希望读者注意】${(args.targetReaderEffect.shouldNotice || []).join('；') || '无特殊指定'}
【希望读者怀疑】${(args.targetReaderEffect.shouldSuspect || []).join('；') || '无特殊指定'}
【禁止读者此时知道】${[...(args.targetReaderEffect.mustNotKnow || []), ...args.secretConstraints].join('；') || '无'}
【盲测读者实际反应】
- 明确知道：${args.readerState.knownFacts.join('；') || '无'}
- 产生怀疑：${args.readerState.suspicions.join('；') || '无'}
- 记住线索：${args.readerState.rememberedClues.join('；') || '无'}
- 开放问题：${args.readerState.openQuestions.join('；') || '无'}
- 情绪：好奇=${args.readerState.emotions.curiosity} 紧张=${args.readerState.emotions.tension} 惊讶=${args.readerState.emotions.surprise} 困惑=${args.readerState.emotions.confusion}
- 总结：${args.readerState.summary}`

  const { text } = await fastJsonCompletion(system, user, { signal })
  const parsed = parseModelJson(text) as Partial<ReaderComparisonResult>
  const verdict = parsed.verdict
  if (!verdict || !['match', 'clue_too_weak', 'spoiled', 'confused', 'goal_conflict'].includes(verdict))
    throw new Error('盲测比对结果格式无效，请重试。')
  const passed = verdict === 'match' && parsed.passed !== false
  const exitLevel: ReaderComparisonResult['exitLevel'] = passed
    ? 'none'
    : verdict === 'goal_conflict' || args.attempt >= args.maxRevisions
      ? 'exit_2_replan'
      : 'exit_1_rewrite'

  return {
    verdict,
    passed,
    summary: String(parsed.summary || '完成读者反应比对。'),
    rewriteGuidance: String(parsed.rewriteGuidance || ''),
    exitLevel,
  }
}

export async function* runSuperAgentSceneStream(
  request: SceneRunRequest,
  options: { signal?: AbortSignal; adapters?: WriterReaderAdapters } = {},
): AsyncGenerator<SuperAgentEvent> {
  const startedAt = Date.now()
  const elapsed = () => Date.now() - startedAt
  const project = sql.get<{ id: string; name: string; premise: string; genre: string; format_type: string }>(
    'SELECT id, name, premise, genre, format_type FROM projects WHERE id = ?',
    request.projectId,
  )
  if (!project) {
    yield { type: 'error', message: '项目不存在。' }
    return
  }

  const formatProfile = getFormatProfile(project.format_type)
  const contract = buildGenreContract(formatProfile.id, project.genre, project.premise)
  if (request.formatType && longFormat(request.formatType) !== longFormat(formatProfile.id)) {
    yield { type: 'error', message: '项目体裁已变更，请刷新后重试。' }
    return
  }
  const maxRevisions = Math.max(0, Math.min(3, request.maxRevisions ?? 2))
  const modelStatus = getModelStatus()
  const writerModel = request.useStrongWriter ? getStrongModel() : modelStatus.model
  const readerModel = modelStatus.model

  // A chapter URL or API client may not have selected a beat explicitly.
  const beat = writingBeat(request.projectId, request.chapterId, request.beatId)
  if ((request.beatId && !beat) || (beat?.chapter_id && request.chapterId && beat.chapter_id !== request.chapterId)) {
    yield { type: 'error', message: '节拍或关联章节已变化，请重新选择。' }
    return
  }
  const beatId = beat?.id
  const chapterId = request.chapterId || beat?.chapter_id || undefined
  const storyTick = request.storyTick === undefined ? beat?.story_tick : request.storyTick
  const canWrite = request.canWrite?.length ? request.canWrite : parseJsonSafe<string[]>(beat?.can_write || '[]', [])
  const effect = parseJsonSafe<TargetReaderEffect>(beat?.target_reader_effect || '{}', {}) || {}
  const targetReaderEffect = {
    ...effect,
    ...request.targetReaderEffect,
    mustNotKnow: [...new Set([...(Array.isArray(effect.mustNotKnow) ? effect.mustNotKnow : []), ...(request.targetReaderEffect?.mustNotKnow ?? [])])],
  }
  const secretConstraints = [...new Set([
    ...(request.secretConstraints || []), ...chapterSecrets(request.projectId, chapterId),
    ...(!beat?.chapter_id && beat ? parseJsonSafe<string[]>(beat.secret_constraints, []) : []),
  ])]

  // Layer 1: Parallel Read-Only Scouting
  yield { type: 'stage', stage: 'scouting', message: 'Layer 1 并行取证：粗到细检索 + HippoRAG 多跳 + 双时序事实 + 伏笔台账...', elapsedMs: elapsed() }
  const scoutStart = Date.now()
  const chapter = chapterId
    ? sql.get<{ id: string; title: string; position: number; pov: string; story_tick: number | null; summary: string; content: string; detailed_outline: string; volume: string; arc: string }>(
        `SELECT c.id,c.title,c.position,c.pov,c.story_tick,c.summary,c.content,o.content detailed_outline,v.title volume,v.summary arc
         FROM chapters c LEFT JOIN chapter_outlines o ON o.chapter_id=c.id
         LEFT JOIN chapter_volume_bindings b ON b.chapter_id=c.id LEFT JOIN volumes v ON v.id=b.volume_id
         WHERE c.id=? AND c.project_id=?`,
        chapterId, request.projectId,
      )
    : undefined
  if (chapterId && !chapter) {
    yield { type: 'error', message: '目标章节不属于当前项目。' }
    return
  }
  const goal = request.goal?.trim() || (chapter ? chapterGoal(chapter, beat) : beat && beatGoal(beat)) || '承接前文并推进剧情'
  const effectiveTick = storyTick ?? chapter?.story_tick ?? null
  const currentPos = chapter?.position ?? 9999

  const [routed, activeFacts, clues, prevReaderRow, priorChapters] = await Promise.all([
    coarseToFineRoute(request.projectId, `${goal} ${request.povName || chapter?.pov || ''}`, {
      currentChapterId: chapterId,
      limit: 6,
      excludeFuture: true,
    }),
    Promise.resolve(queryFactsAtTick(request.projectId, effectiveTick)),
    Promise.resolve(
      sql.all<{
        id: string
        title: string
        stage: string
        author_truth: string
        target_reader_effect: string
        misdirection_plan: string
        notes: string
      }>(
        `SELECT f.id, f.title, COALESCE(m.stage, 'idea') stage, COALESCE(m.author_truth, '') author_truth,
                COALESCE(m.target_reader_effect, '') target_reader_effect, COALESCE(m.misdirection_plan, '') misdirection_plan, f.notes
         FROM foreshadowing f LEFT JOIN foreshadowing_meta m ON m.foreshadowing_id = f.id
         WHERE f.project_id = ? AND f.status != 'resolved'`,
        request.projectId,
      ),
    ),
    Promise.resolve(
      sql.get<{
        known_facts: string
        suspicions: string
        misconceptions: string
        remembered_clues: string
        open_questions: string
        emotions: string
        summary: string
      }>(
        `SELECT known_facts, suspicions, misconceptions, remembered_clues, open_questions, emotions, summary
         FROM reader_snapshots WHERE project_id = ? AND chapter_position <= ?
         ORDER BY chapter_position DESC, created_at DESC LIMIT 1`,
        request.projectId,
        currentPos,
      ),
    ),
    Promise.resolve(
      sql.all<{ title: string; summary: string; content: string }>(
        `SELECT title, summary, content FROM chapters WHERE project_id = ? AND position < ? ORDER BY position DESC LIMIT 2`,
        request.projectId,
        currentPos,
      ),
    ),
  ])

  const alerts = scanForeshadowingHealth(request.projectId, currentPos)
  const selectedClues = request.foreshadowingIds?.length
    ? clues.filter((c) => request.foreshadowingIds!.includes(c.id))
    : clues.slice(0, 4)

  // Auto-add foreshadowing author truths to secretConstraints so Writer never spoils them unless explicitly allowed
  for (const clue of selectedClues) {
    if (clue.author_truth && !['paid_off', 'retro_verified'].includes(clue.stage)) {
      if (!secretConstraints.includes(clue.author_truth)) secretConstraints.push(clue.author_truth)
    }
  }

  const scoutReport: ScoutReport = {
    directHits: routed.directHits.length,
    multiHopHits: routed.multiHopHits.length,
    activeFacts: activeFacts.length,
    foreshadowingCount: selectedClues.length,
    alerts,
    parallelMs: Date.now() - scoutStart,
  }
  yield { type: 'scout_report', data: scoutReport }

  const previousReaderSnapshot: ReaderState | null = prevReaderRow
    ? {
        knownFacts: parseJsonSafe(prevReaderRow.known_facts, []),
        suspicions: parseJsonSafe(prevReaderRow.suspicions, []),
        misconceptions: parseJsonSafe(prevReaderRow.misconceptions, []),
        rememberedClues: parseJsonSafe(prevReaderRow.remembered_clues, []),
        openQuestions: parseJsonSafe(prevReaderRow.open_questions, []),
        emotions: parseJsonSafe(prevReaderRow.emotions, { curiosity: 50, tension: 50, surprise: 30, confusion: 20 }),
        summary: prevReaderRow.summary,
      }
    : null

  const acceptedProseHistory = priorChapters
    .reverse()
    .map((c) => `【${c.title}】\n${c.summary || c.content.slice(-1200)}`)
    .join('\n\n')

  const script = isScriptFormat(formatProfile.id) ? formatProfile.id : undefined
  const writerStreamFn = options.adapters?.writerStream ?? chatCompletionStream
  const blindReaderFn = options.adapters?.blindReader ?? defaultBlindReader
  const comparatorFn = options.adapters?.comparator ?? defaultComparator

  const writerSystem = `你是 NovelWeaver 的资深${formatProfile.label}主笔（Writer Agent）。
【体裁规范】
${formatProfile.writerDirectives.join('\n')}
遵守以下约束，禁止引入 forbiddenDrift 中的元素：${JSON.stringify(contract)}

【Writer-Reader 信息分层铁律】
- 「可以直接写进正文」的信息用于推进动作、对话和细节。
- 「只能暗中遵守的秘密」只能用来决定人物的微表情、停顿、回避与潜台词，**绝对禁止**在旁白或不知情角色的内心中直接说破答案！
- 题材要素用于指导全书，单章无需逐项点题。正文无需引用标签。
${script ? "按下方 JSON 契约提交本场内容。" : "- 直接输出本章正文（或标准剧本格式），不要输出“好的”“以下是正文”等元说明。"}`

  const contextSection = [
    `作品：《${project.name}》（${formatProfile.label}）｜前提：${project.premise}`,
    chapter ? `当前单元：${chapter.title}（视角：${request.povName || chapter.pov || '未指定'}）` : '',
    chapter?.volume ? `【所属卷 · 作者规划，不提前揭示】${chapter.volume}：${chapter.arc.slice(0, 3000)}` : '',
    chapter?.detailed_outline && !goal.includes(chapter.detailed_outline.trim()) ? `【本章细纲 · 仅作写作指引，遵守保密边界】\n${chapter.detailed_outline.slice(0, 16000)}` : '',
    script && chapter ? `当前单元序号：${chapter.position + 1}。承接已有场号或节点，避免重复使用编号。` : '',
    acceptedProseHistory ? `【前文章节】\n${acceptedProseHistory}` : '',
    chapter?.content.trim() && !request.replaceChapter ? `【本章已有正文末尾，接续写作，避免重复】\n${chapter.content.slice(-2400)}` : '',
    `目标字数：约 ${request.targetWords || formatProfile.defaultTargetWords} 字`,
    activeFacts.length
      ? `【当前时间点有效正史事实】\n${activeFacts.slice(0, 12).map((f) => `- ${f.subject}·${f.predicate}：${f.value}`).join('\n')}`
      : '',
    routed.directHits.length
      ? `【直接证据片段】\n${routed.directHits.slice(0, 4).map((h) => `- ${h.content.slice(0, 180)}`).join('\n')}`
      : '',
    routed.multiHopHits.length
      ? `【HippoRAG 多跳关联线索】\n${routed.multiHopHits.slice(0, 4).map((h) => `- (${h.hops}跳) ${h.label}：${h.content.slice(0, 120)}`).join('\n')}`
      : '',
    selectedClues.length
      ? `【相关伏笔台账】\n${selectedClues.map((c) => `- ${c.title}（阶段:${c.stage}）｜预期读者效果：${c.target_reader_effect || c.notes}`).join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n')

  let prose = ''
  let guard: RuleGuardResult = { passed: true, issues: [] }
  let readerState: ReaderState | null = null
  let comparison: ReaderComparisonResult | null = null
  let feedbackForRewrite = ''
  let attempts = 0

  for (let attempt = 1; attempt <= maxRevisions + 1; attempt += 1) {
    attempts = attempt
    readerState = null
    comparison = null
    yield {
      type: 'stage',
      stage: attempt === 1 ? 'drafting' : 'rewriting',
      message: attempt === 1 ? `Writer (${writerModel}) ${script ? '正在生成并校验本场结构' : '正在流式生成本场正文'}...` : `失败出口 1：正在根据反馈进行第 ${attempt - 1} 轮定向局部重写...`,
      elapsedMs: elapsed(),
    }

    const writerUser = `${contextSection}

【本场目标】
${goal}

【可以直接写进正文（CAN_WRITE）】
${canWrite.length ? canWrite.map((x) => `- ${x}`).join('\n') : '- 围绕本场目标展开具体动作与对话'}

【只能暗中遵守、严禁直接说破的秘密（SECRET_CONSTRAINTS）】
${secretConstraints.length ? secretConstraints.map((x) => `- ${x}`).join('\n') : '- 无额外保密项'}

【希望读者读完后的状态（TARGET_READER_EFFECT）】
- 应注意：${(targetReaderEffect.shouldNotice || []).join('；') || '自然推进剧情'}
- 应怀疑：${(targetReaderEffect.shouldSuspect || []).join('；') || '无'}
- 禁止猜破：${(targetReaderEffect.mustNotKnow || []).join('；') || '同保密项'}
${feedbackForRewrite ? `\n【上一版修改指令（仅修正问题，保留已写好的部分）】\n${feedbackForRewrite}` : ''}`

    if (script) {
      const result = await writeScript(script, writerSystem, writerUser, {
        signal: options.signal, modelOverride: writerModel, writerStream: options.adapters?.writerStream,
      })
      prose = result.text
      yield { type: 'delta', text: prose, attempt }
    } else {
      prose = ''
      for await (const chunk of writerStreamFn(
        [
          { role: 'system', content: writerSystem },
          { role: 'user', content: writerUser },
        ],
        { modelOverride: writerModel, signal: options.signal, maxTokens: 16000 },
      )) {
        if (chunk.type === 'reset') {
          prose = ''
          yield { type: 'reset' }
        } else if (chunk.type === 'delta') {
          prose += chunk.text
          yield { type: 'delta', text: chunk.text, attempt }
        } else if (chunk.type === 'done' && !prose) {
          prose = chunk.text
        }
      }
    }

    if (!prose.trim()) throw new Error('模型未生成正文，请重试。')
    // Step 4: Deterministic Rule & Leak Guard
    yield { type: 'stage', stage: 'guarding', message: 'Rule & Leak Guard 正在检查事实、体裁规范与提前泄密...', elapsedMs: elapsed() }
    guard = runDeterministicGuard(prose, [...new Set([...secretConstraints, ...(targetReaderEffect.mustNotKnow ?? [])])], formatProfile, contract)
    yield { type: 'guard', data: guard, attempt }

    if (!guard.passed) {
      feedbackForRewrite = guard.issues.map((i) => `- [${i.type}] ${i.message}`).join('\n')
      if (attempt <= maxRevisions) continue
      comparison = {
        verdict: 'spoiled',
        passed: false,
        summary: '多次重写后仍未通过规则与防泄密硬检，建议调整本场任务或拆分信息揭示节奏。',
        rewriteGuidance: feedbackForRewrite,
        exitLevel: 'exit_2_replan',
      }
      break
    }

    if (!request.strictReader) yield { type: 'adoptable', prose, attempt, elapsedMs: elapsed() }
    if (request.skipReader && !request.strictReader) {
      readerState = null
      comparison = {
        verdict: 'match',
        passed: true,
        summary: '已按极速模式跳过盲测读者模拟。',
        rewriteGuidance: '',
        exitLevel: 'none',
      }
      break
    }

    // Step 5: Physically Isolated Blind Reader Simulation
    yield { type: 'stage', stage: 'reader_sim', message: 'Blind Reader（物理隔离 · 仅读正文）正在模拟首次阅读反应...', elapsedMs: elapsed() }
    readerState = await blindReaderFn(
      {
        acceptedProseHistory,
        previousReaderSnapshot,
        candidateProse: prose,
        formatProfile,
      },
      options.signal,
    )

    // Step 6: Compare Expected vs Actual Reader Reaction
    yield { type: 'stage', stage: 'comparing', message: '正在比对预期读者反应与盲测实际反应...', elapsedMs: elapsed() }
    comparison = await comparatorFn(
      {
        goal,
        targetReaderEffect,
        secretConstraints,
        readerState,
        attempt,
        maxRevisions,
      },
      options.signal,
    )
    yield { type: 'reader', data: { readerState, comparison }, attempt }

    if (!request.strictReader || comparison.passed || comparison.exitLevel === 'exit_2_replan') break
    feedbackForRewrite = `盲测读者反馈（${comparison.verdict}）：${comparison.summary}\n定向修改建议：${comparison.rewriteGuidance}`
  }

  const exitLevel = comparison?.exitLevel ?? (guard.passed ? 'none' : 'exit_2_replan')
  const message = !guard.passed ? '规则检查未通过，请调整本场目标后重试。'
    : request.skipReader && !request.strictReader ? '规则检查通过，已跳过盲测。'
    : comparison?.passed ? '双视角检验通过。'
    : request.strictReader ? '严格门禁未通过，请调整故事线后重试。' : '盲测有建议，请审阅后决定是否写入。'
  yield { type: 'stage', stage: 'ready', message, elapsedMs: elapsed() }

  yield {
    type: 'done',
    result: {
      projectId: request.projectId,
      chapterId,
      beatId,
      formatType: formatProfile.id,
      prose,
      attempts,
      writerModel,
      readerModel,
      scoutReport,
      guard,
      readerState,
      comparison,
      exitLevel,
      elapsedMs: elapsed(),
    },
  }
}

export interface CommitSceneInput {
  formatType?: FormatType
  baseRevision?: number
  projectId: string
  chapterId?: string
  beatId?: string
  prose: string
  mode?: 'append' | 'replace'
  readerState?: ReaderState | null
  foreshadowingUpdates?: Array<{
    id: string
    nextStage: ForeshadowingStage
    quote?: string
    salience?: 'none' | 'low' | 'medium' | 'high' | 'spoiled'
  }>
}

function insertReaderSnapshot(projectId: string, chapterId: string, beatId: string | undefined,
  position: number, revision: number, reader: ReaderState, stamp: string) {
  sql.run(`INSERT INTO reader_snapshots (
    id, project_id, chapter_id, beat_id, chapter_position, chapter_revision,
    known_facts, suspicions, misconceptions, remembered_clues, open_questions, emotions, summary, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  sql.id(), projectId, chapterId || null, beatId || null, position, revision,
  JSON.stringify(reader.knownFacts), JSON.stringify(reader.suspicions), JSON.stringify(reader.misconceptions),
  JSON.stringify(reader.rememberedClues), JSON.stringify(reader.openQuestions), JSON.stringify(reader.emotions),
  reader.summary, stamp)
}

// A delayed review may arrive after the author has edited or restored this chapter.
export function attachReaderSnapshot(input: {
  projectId: string; chapterId: string; beatId?: string; chapterRevision: number; prose: string; readerState: ReaderState
}) {
  return db.transaction(() => {
    const row = sql.get<{ position: number; content: string }>(
      'SELECT position, content FROM chapters WHERE id=? AND project_id=? AND revision=?',
      input.chapterId, input.projectId, input.chapterRevision)
    if (!row || !row.content.endsWith(input.prose.trimStart())) return false
    if (input.beatId && !sql.get('SELECT id FROM story_beats WHERE id=? AND project_id=? AND chapter_id=?',
      input.beatId, input.projectId, input.chapterId)) return false
    if (sql.get('SELECT id FROM reader_snapshots WHERE chapter_id=? AND chapter_revision=?', input.chapterId, input.chapterRevision)) return false
    insertReaderSnapshot(input.projectId, input.chapterId, input.beatId, row.position, input.chapterRevision, input.readerState, sql.now())
    return true
  })()
}

// Atomic commit: chapter prose + history + memory chunks + reader snapshot + foreshadowing evidence + beat status.
// Background Sleep Consolidation runs asynchronously after returning.
export function commitSceneResult(input: CommitSceneInput) {
  const stamp = sql.now()
  let updatedChapterId = input.chapterId || ''
  let chapterPosition = 0
  let chapterRevision = 1

  db.transaction(() => {
    const project = sql.get<{ format_type: string }>('SELECT format_type FROM projects WHERE id=?', input.projectId)
    if (!project || (input.formatType && longFormat(project.format_type) !== longFormat(input.formatType)))
      throw Object.assign(new Error('项目体裁已变更，请刷新后重新生成。'), { status: 409 })
    if (input.beatId && !sql.get('SELECT id FROM story_beats WHERE id=? AND project_id=? AND (chapter_id IS NULL OR chapter_id=?)', input.beatId, input.projectId, input.chapterId ?? null))
      throw Object.assign(new Error('节拍或关联章节已变化。'), { status: 409 })
    if (input.chapterId) {
      const ch = sql.get<{ id: string; title: string; content: string; summary: string; position: number; revision: number; prose_revision: number | null }>(
        'SELECT id, title, content, summary, position, revision, prose_revision FROM chapters WHERE id = ? AND project_id = ?',
        input.chapterId,
        input.projectId,
      )
      if (!ch) throw Object.assign(new Error('章节不存在或不属于当前项目。'), { status: 404 })
      if (input.baseRevision !== undefined && !matchesProseRevision(ch, input.baseRevision))
        throw Object.assign(new Error('章节已修改，请刷新后再采纳。'), { status: 409 })
      chapterPosition = ch.position
      const nextContent = input.mode === 'replace' || !ch.content.trim()
        ? input.prose
        : `${ch.content.trimEnd()}\n\n${input.prose.trimStart()}`
      saveChapterHistory({ ...ch, project_id: input.projectId })
      sql.run("UPDATE chapters SET content=?, summary='', content_hash=?, analyzed_hash='', updated_at=? WHERE id=?",
        nextContent, contentHash(nextContent), stamp, ch.id)
      sql.run('UPDATE projects SET updated_at=? WHERE id=?', stamp, input.projectId)
      rebuildChapterMemory(input.projectId, ch.id, ch.title, nextContent, '')
      const refreshed = sql.get<{ revision: number }>('SELECT revision FROM chapters WHERE id = ?', ch.id)
      chapterRevision = refreshed?.revision ?? ch.revision + 1
      updatedChapterId = ch.id
    }

    if (input.readerState) insertReaderSnapshot(input.projectId, updatedChapterId, input.beatId,
      chapterPosition, chapterRevision, input.readerState, stamp)

    for (const upd of input.foreshadowingUpdates || []) {
      const existing = sql.get<{ evidence_refs: string }>(
        'SELECT evidence_refs FROM foreshadowing_meta WHERE foreshadowing_id = ?',
        upd.id,
      )
      const refs = parseJsonSafe<Array<Record<string, unknown>>>(existing?.evidence_refs || '[]', [])
      if (upd.quote) {
        refs.push({
          chapterId: updatedChapterId || null,
          quote: upd.quote.slice(0, 240),
          stage: upd.nextStage,
          recordedAt: stamp,
        })
      }
      sql.run(
        `INSERT INTO foreshadowing_meta (foreshadowing_id, stage, actual_reader_salience, evidence_refs, last_mentioned_position, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(foreshadowing_id) DO UPDATE SET
           stage = excluded.stage,
           actual_reader_salience = excluded.actual_reader_salience,
           evidence_refs = excluded.evidence_refs,
           last_mentioned_position = excluded.last_mentioned_position,
           updated_at = excluded.updated_at`,
        upd.id,
        upd.nextStage,
        upd.salience || 'medium',
        JSON.stringify(refs),
        chapterPosition,
        stamp,
      )
      if (upd.nextStage === 'paid_off' || upd.nextStage === 'retro_verified') {
        sql.run("UPDATE foreshadowing SET status = 'resolved', payoff_chapter_id = COALESCE(payoff_chapter_id, ?) WHERE id = ?", updatedChapterId || null, upd.id)
      }
    }

    if (input.beatId) {
      sql.run("UPDATE story_beats SET status = 'done', chapter_id=COALESCE(chapter_id,?), updated_at = ? WHERE id = ?", input.chapterId ?? null, stamp, input.beatId)
    }
  })()

  // Non-blocking Sleep Consolidation
  if (updatedChapterId) {
    const summaryHint = input.readerState?.summary || input.prose.slice(0, 120)
    setImmediate(() => {
      try {
        consolidateSceneMemory(input.projectId, updatedChapterId, summaryHint)
      } catch { /* ignore background error */ }
    })
  }

  return {
    ok: true,
    chapterId: updatedChapterId || null,
    chapterRevision,
    committedAt: stamp,
  }
}
