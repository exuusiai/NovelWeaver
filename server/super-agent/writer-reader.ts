import { castPriority } from '../core/characters.ts'
import { endingContract, endingRole, payoffList, roleForChapter, unpaidClues } from '../planning/ending.ts'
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
import { arbitrate, authorContext, resolveComparison, type ArbiterInput } from './arbiter.ts'
import { projectSecretsToBehavioralCues, writerFilter } from './projection.ts'
import { buildReaderMemory, recentChapters } from './reader-memory.ts'
import { collectLocks, planPatch } from './patch.ts'
import { readStyleAnchor, styleAnchor } from './style.ts'
import type { HarnessDiagnostics, ReaderComparisonResult, ReaderState } from '../../shared/writer-reader.ts'
export type { ReaderState, ReaderComparisonResult } from '../../shared/writer-reader.ts'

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
  diagnostics?: HarnessDiagnostics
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
  finale?: boolean
  acceptedProseHistory: string
  recalledPassages?: string[]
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
    args: ArbiterInput,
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

  const direct = secretConstraints.filter(secret => secret.trim() && trimmed.includes(secret))
  for (const clause of new Set([...leakedClauses(trimmed, secretConstraints), ...direct])) {
    issues.push({
      type: 'secret_leak',
      severity: 'hard',
      message: '候选正文疑似提前揭示了受保护的信息。请改用动作、停顿或潜台词。',
      excerpt: clause,
    })
  }

  return {
    passed: !issues.some((i) => i.severity === 'hard'),
    issues,
  }
}

async function defaultBlindReader(input: BlindReaderInput, signal?: AbortSignal): Promise<ReaderState> {
  const system = `你是一名普通但认真的首次阅读读者，正在读一部${input.formatProfile.label}。
先顺着故事读。用第一人称随口说说刚才发生了什么、你有什么感觉。哪一两处具体细节让你停了一下？${input.finale ? '这是全书大结局。凭直觉评价结局收束感与伏笔回收满足度，哪些人物有了归宿、哪些承诺仍悬着？在 naturalReaction 和 summary 写出具体感受。无需猜测下一章，curiosity 低不扣分。' : '凭直觉，你猜接下来会怎样？没有特别在意的地方可以留空，不必寻找谜底。'}
只根据已经读到的文字作答。再整理读到这里的累计印象，保留仍成立的旧印象，区分确知和猜测。读不懂的地方如实说。
只返回 JSON 对象，包含 naturalReaction（第一反应）、highlightedQuotes（本场原文短语数组，最多两处）、suspicions（${input.finale ? '可留空' : '第一项写直觉猜测'}）、knownFacts、misconceptions、rememberedClues、openQuestions（以上均为字符串数组）、emotions（curiosity、tension、surprise、confusion 各 0~100）和 summary（第一人称简述，80字以内）。`
  const user = [
    input.previousReaderSnapshot && '【上次读完的印象】\n' + JSON.stringify(input.previousReaderSnapshot),
    input.recalledPassages?.length && '【读过的原句】\n' + input.recalledPassages.join('\n…\n'),
    input.acceptedProseHistory && '【最近读过的正文】\n' + input.acceptedProseHistory,
    '【当前新读到的场景正文】\n' + input.candidateProse,
  ].filter(Boolean).join('\n\n')

  const { text } = await fastJsonCompletion(system, user, { signal })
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
    summary: parsed.summary || '读者完成了本场阅读。',
    naturalReaction: typeof parsed.naturalReaction === 'string' ? parsed.naturalReaction : undefined,
    highlightedQuotes: Array.isArray(parsed.highlightedQuotes)
      ? parsed.highlightedQuotes.filter(q => typeof q === 'string' && q.trim() && input.candidateProse.includes(q)).slice(0, 2)
      : undefined,
  }
}

// Read the live editor buffer without invoking the writer or recording a snapshot.
export async function readDraft(input: {
  chapterId?: string
  projectId?: string
  prose: string
  goal: string
  secretConstraints: string[]
  targetReaderEffect: TargetReaderEffect
}, formatProfile: FormatProfile, signal: AbortSignal) {
  const finale = !!input.projectId && roleForChapter(input.projectId, input.chapterId) === 'finale'
  const readerState = await defaultBlindReader({
    finale,
    acceptedProseHistory: '', previousReaderSnapshot: null, candidateProse: input.prose, formatProfile,
  }, signal)
  const args = {
    ...(finale ? { finale, payoffChecklist: unpaidClues(input.projectId!).map(c => c.title) } : {}),
    readerState, goal: input.goal, secretConstraints: input.secretConstraints, candidateProse: input.prose,
    targetReaderEffect: input.targetReaderEffect, attempt: 0, maxRevisions: 1,
    ...(input.projectId && authorContext(input.projectId, queryFactsAtTick(input.projectId))),
  }
  const comparison = resolveComparison(await arbitrate(args, signal), args)
  comparison.lockedClues = collectLocks(input.prose, [], input.targetReaderEffect.shouldNotice ?? [], readerState, comparison)
  return { readerState, comparison }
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
  const maxRevisions = Math.max(0, Math.min(2, Math.floor(request.maxRevisions ?? 2)))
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
    ...targetReaderEffect.mustNotKnow, ...(request.secretConstraints || []), ...chapterSecrets(request.projectId, chapterId),
    ...(!beat?.chapter_id && beat ? parseJsonSafe<string[]>(beat.secret_constraints, []) : []),
  ].map(s => s.trim()).filter(Boolean))]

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
  const arc = roleForChapter(request.projectId, chapterId)
  const finale = arc === 'finale'
  const cast = castPriority(request.projectId, [goal, request.povName, ...canWrite].join(' '), chapterId)
  const effectiveTick = storyTick ?? chapter?.story_tick ?? null
  const currentPos = chapter?.position ?? 9999

  const [routed, activeFacts, clues] = await Promise.all([
    coarseToFineRoute(request.projectId, `${goal} ${request.povName || chapter?.pov || ''}`, {
      currentChapterId: chapterId,
      limit: 6,
      excludeFuture: true,
    }),
    Promise.resolve(queryFactsAtTick(request.projectId, effectiveTick)),
    Promise.resolve(unpaidClues(request.projectId)),
  ])

  const alerts = scanForeshadowingHealth(request.projectId, currentPos)
  const selectedClues = endingRole(arc) ? clues : request.foreshadowingIds?.length
    ? clues.filter((c) => request.foreshadowingIds!.includes(c.id))
    : clues.slice(0, 4)

  // Only lift automatic secrecy at payoff. Explicit beat and author restrictions remain in force.
  for (const clue of selectedClues) {
    if (endingRole(arc) && (finale || !clue.payoff_chapter_id || clue.payoff_chapter_id === chapterId)) continue
    if (clue.author_truth) {
      if (!secretConstraints.includes(clue.author_truth)) secretConstraints.push(clue.author_truth)
    }
  }

  const related = routed.multiHopHits.filter(hit => hit.kind !== 'foreshadowing' && cast(hit.nodeId.replace(/^entity:/, '')) >= 0)
    .sort((a,b) => cast(b.nodeId.replace(/^entity:/, '')) - cast(a.nodeId.replace(/^entity:/, '')))
  const evidence = routed.directHits.filter(hit => hit.sourceType !== 'foreshadowing' && cast(hit.sourceId) >= 0)
    .sort((a,b) => cast(b.sourceId) - cast(a.sourceId))
  const scoutReport: ScoutReport = {
    directHits: evidence.length,
    multiHopHits: related.length,
    activeFacts: activeFacts.length,
    foreshadowingCount: selectedClues.length,
    alerts,
    parallelMs: Date.now() - scoutStart,
  }
  yield { type: 'scout_report', data: scoutReport }

  const filter = writerFilter(secretConstraints, [...canWrite, ...(targetReaderEffect.shouldNotice ?? [])])
  const projection = projectSecretsToBehavioralCues(secretConstraints)
  projection.cues = projection.cues.map(filter)
  const required = (targetReaderEffect.shouldNotice ?? []).filter(phrase => filter(phrase) === phrase)
  const diagnostics: HarnessDiagnostics = {
    projection, revisionCap: maxRevisions, readerMemory: null, lockedClues: [...required], patches: [],
  }
  const author = authorContext(request.projectId, activeFacts)
  // No chapter means no proven reading boundary. Never assume the entire
  // manuscript has already been read for an unbound beat.
  const previous = chapter ? recentChapters(request.projectId, chapter.position) : []
  const anchor = styleAnchor(readStyleAnchor(request.projectId), previous.at(-1)?.content ?? '')
  const acceptedProseHistory = previous.map(c => c.content.slice(-1500)).join('\n\n')

  const script = isScriptFormat(formatProfile.id) ? formatProfile.id : undefined
  const writerStreamFn = options.adapters?.writerStream ?? chatCompletionStream
  const blindReaderFn = options.adapters?.blindReader ?? defaultBlindReader
  const comparatorFn = options.adapters?.comparator ?? arbitrate

  const writerSystem = filter(`你是 NovelWeaver 的资深${formatProfile.label}主笔（Writer Agent）。
【体裁规范】
${formatProfile.writerDirectives.join('\n')}
遵守以下约束，禁止引入 forbiddenDrift 中的元素：${JSON.stringify(contract)}

【Writer-Reader 信息分层铁律】
- 「可以直接写进正文」的信息用于推进动作、对话和细节。
- 让行为提示落在视角人物可见的动作、可听的声音和对话节奏里。
- 题材要素用于指导全书，单章无需逐项点题。正文无需引用标签。
${endingContract(arc)}
${script ? "按下方 JSON 契约提交本场内容。" : ""}`)

  const contextSection = [
    payoffList(selectedClues, arc, chapterId),
    `作品：《${project.name}》（${formatProfile.label}）｜前提：${project.premise}`,
    chapter ? `当前单元：${chapter.title}（视角：${request.povName || chapter.pov || '未指定'}）` : '',
    chapter?.volume ? `【所属卷 · 作者规划，不提前揭示】${chapter.volume}：${chapter.arc.slice(0, 3000)}` : '',
    chapter?.detailed_outline && !goal.includes(chapter.detailed_outline.trim()) ? `【本章细纲 · 仅作写作指引，遵守保密边界】\n${chapter.detailed_outline.slice(0, 16000)}` : '',
    script && chapter ? `当前单元序号：${chapter.position + 1}。承接已有场号或节点，避免重复使用编号。` : '',
    acceptedProseHistory ? `【前文章节】\n${acceptedProseHistory}` : '',
    chapter?.content.trim() && !request.replaceChapter ? `【本章已有正文末尾，接续写作，避免重复】\n${chapter.content.slice(-2400)}` : '',
    `目标字数：约 ${request.targetWords || formatProfile.defaultTargetWords} 字`,
    author.activeFacts.length
      ? `【当前时间点有效正史事实】\n${author.activeFacts.slice(0, 12).map((f) => `- ${f.subject}·${f.predicate}：${f.value}`).join('\n')}`
      : '',
    evidence.length
      ? `【直接证据片段】\n${evidence.slice(0, 4).map((h) => `- ${h.content.slice(0, 180)}`).join('\n')}`
      : '',
    related.length
      ? `【HippoRAG 多跳关联线索】\n${related.slice(0, 4).map((h) => `- (${h.hops}跳) ${h.label}：${h.content.slice(0, 120)}`).join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n')

  let prose = ''
  let guard: RuleGuardResult = { passed: true, issues: [] }
  let readerState: ReaderState | null = null
  let comparison: ReaderComparisonResult | null = null
  let patch: ReturnType<typeof planPatch> | undefined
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

    const writerUser = filter(`${contextSection}

【本场目标】
${goal}

【可以直接写进正文（CAN_WRITE）】
${canWrite.length ? canWrite.map((x) => `- ${x}`).join('\n') : '- 围绕本场目标展开具体动作与对话'}

【行为导演提示】
${projection.cues.map(cue => '- ' + cue).join('\n') || '让人物的选择推动情节。'}

【希望读者读完后的状态（TARGET_READER_EFFECT）】
- 应注意：${required.join('；') || '自然推进剧情'}
- 应怀疑：${finale ? '无需制造新的悬念，关注命运与伏笔落点' : (targetReaderEffect.shouldSuspect || []).join('；') || '无'}
- 情绪：${targetReaderEffect.desiredEmotion || '自然流露'}
${patch?.prompt ?? ''}

${anchor}`)

    let output = ''
    if (script) {
      const result = await writeScript(script, writerSystem, writerUser, {
        signal: options.signal, modelOverride: writerModel, writerStream: options.adapters?.writerStream,
      })
      output = result.text
      if (!patch) yield { type: 'delta', text: output, attempt }
    } else {
      for await (const chunk of writerStreamFn(
        [
          { role: 'system', content: writerSystem + (patch ? '\n本轮只返回指定的 JSON 句子补丁。' : '\n直接输出本章正文，省略元说明。') },
          { role: 'user', content: writerUser },
        ],
        { modelOverride: writerModel, signal: options.signal, maxTokens: 16000 },
      )) {
        if (chunk.type === 'reset') {
          output = ''
          if (!patch) yield { type: 'reset' }
        } else if (chunk.type === 'delta') {
          output += chunk.text
          if (!patch) yield { type: 'delta', text: chunk.text, attempt }
        } else if (chunk.type === 'done' && !output) {
          output = chunk.text
        }
      }
    }

    if (patch) {
      const applied = patch.apply(output)
      prose = applied.prose
      diagnostics.patches.push({ round: attempt - 1, targets: patch.targets, changed: applied.changed, lockedClues: diagnostics.lockedClues })
      yield { type: 'delta', text: prose, attempt }
    } else prose = output
    if (!prose.trim()) throw new Error('模型未生成正文，请重试。')
    // Step 4: Deterministic Rule & Leak Guard
    yield { type: 'stage', stage: 'guarding', message: 'Rule & Leak Guard 正在检查事实、体裁规范与提前泄密...', elapsedMs: elapsed() }
    guard = runDeterministicGuard(prose, secretConstraints, formatProfile, contract)
    yield { type: 'guard', data: guard, attempt }

    if (!guard.passed) {
      const guidance = '用人物的停顿、动作或周围声响替换直白解释。'
      if (attempt <= maxRevisions) {
        const flags = guard.issues.flatMap(issue => issue.excerpt ? [issue.excerpt] : [])
        patch = planPatch(prose, flags, diagnostics.lockedClues, guidance, script, true)
        continue
      }
      comparison = {
        verdict: 'spoiled', passed: false, arbiterClass: 'true_violation', lockedClues: diagnostics.lockedClues,
        summary: '未通过防泄密硬检。', rationale: '正文仍直接透露了受保护的信息。',
        rewriteGuidance: '请作者调整揭示顺序或拆分本场目标。', exitLevel: 'exit_2_replan',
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
    // The editor can reorder or delete the target while generation streams.
    // Never use an old, higher reading boundary in that case.
    const livePosition = chapterId && sql.get<{ position: number }>(
      'SELECT position FROM chapters WHERE project_id=? AND id=?', request.projectId, chapterId)
    const boundary = chapter && livePosition ? Math.min(chapter.position, livePosition.position) : -1
    const memory = buildReaderMemory(request.projectId, boundary, prose, request.replaceChapter ? undefined : chapterId)
    diagnostics.readerMemory = memory.stats
    readerState = await blindReaderFn({ ...memory.input, ...(finale && { finale }), candidateProse: prose, formatProfile }, options.signal)

    yield { type: 'stage', stage: 'comparing', message: '正在对照正史、角色认知与读者的第一印象…', elapsedMs: elapsed() }
    const args: ArbiterInput = {
      goal, targetReaderEffect, secretConstraints, readerState, attempt, maxRevisions, canWrite,
      ...author, candidateProse: prose,
      ...(finale && { finale, payoffChecklist: selectedClues.map(c => c.title + ' · ' + (c.author_truth || c.notes).slice(0, 300)) }),
    }
    comparison = resolveComparison(await comparatorFn(args, options.signal), args)
    diagnostics.lockedClues = collectLocks(prose, diagnostics.lockedClues, required, readerState, comparison)
      .filter(phrase => filter(phrase) === phrase)
    comparison.lockedClues = diagnostics.lockedClues
    yield { type: 'reader', data: { readerState, comparison }, attempt }

    if (!request.strictReader || comparison.passed || attempt > maxRevisions ||
      comparison.exitLevel === 'exit_2_replan' && !request.replaceChapter) break
    patch = planPatch(prose, comparison.flaggedSentences ?? [], diagnostics.lockedClues,
      comparison.rewriteGuidance || '在标记句中补清动作与因果。', script)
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
      diagnostics,
      guard,
      readerState,
      comparison,
      exitLevel,
      elapsedMs: elapsed(),
    },
  }
}

export interface CommitSceneInput {
  needsReview?: boolean
  beatVersions?: Record<string,string>
  expectedOutline?: string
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
      if (input.expectedOutline !== undefined) {
        const outline = sql.get<{ content: string }>('SELECT content FROM chapter_outlines WHERE chapter_id=?',ch.id)
        if ((outline?.content ?? '') !== input.expectedOutline)
          throw Object.assign(new Error('细纲已变化，请核对草稿后再采纳。'),{ status:409 })
      }
      const versions = input.beatVersions
      if (versions) {
        const linked = sql.all<{ id: string; updated_at: string }>('SELECT id,updated_at FROM story_beats WHERE project_id=? AND chapter_id=?',input.projectId,ch.id)
        if (linked.length !== Object.keys(versions).length || linked.some(b => versions[b.id] !== b.updated_at))
          throw Object.assign(new Error('节拍约束已变化，请核对草稿后再采纳。'),{ status:409 })
      }
      chapterPosition = ch.position
      const nextContent = input.mode === 'replace' || !ch.content.trim()
        ? input.prose
        : `${ch.content.trimEnd()}\n\n${input.prose.trimStart()}`
      saveChapterHistory({ ...ch, project_id: input.projectId })
      sql.run("UPDATE chapters SET content=?, summary='', content_hash=?, analyzed_hash='', updated_at=? WHERE id=?",
        nextContent, contentHash(nextContent), stamp, ch.id)
      if (input.needsReview) sql.run("UPDATE chapters SET status='needs_review' WHERE id=?", ch.id)
      else sql.run("UPDATE chapters SET status='draft' WHERE id=? AND status='needs_review'",ch.id)
      sql.run('UPDATE projects SET updated_at=? WHERE id=?', stamp, input.projectId)
      rebuildChapterMemory(input.projectId, ch.id, ch.title, nextContent, '')
      const refreshed = sql.get<{ revision: number }>('SELECT revision FROM chapters WHERE id = ?', ch.id)
      chapterRevision = refreshed?.revision ?? ch.revision + 1
      updatedChapterId = ch.id
    }

    if (!input.needsReview && input.readerState) insertReaderSnapshot(input.projectId, updatedChapterId, input.beatId,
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

    if (input.needsReview) {
      sql.run("UPDATE story_beats SET status='conflict',updated_at=? WHERE project_id=? AND chapter_id=?",stamp,input.projectId,updatedChapterId)
    } else if (input.beatVersions) {
      sql.run("UPDATE story_beats SET status='done',updated_at=? WHERE project_id=? AND chapter_id=?",stamp,input.projectId,updatedChapterId)
    } else if (input.beatId) {
      sql.run("UPDATE story_beats SET status = 'done', chapter_id=COALESCE(chapter_id,?), updated_at = ? WHERE id = ?", input.chapterId ?? null, stamp, input.beatId)
    }
  })()

  // Non-blocking Sleep Consolidation
  if (updatedChapterId && !input.needsReview) {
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
