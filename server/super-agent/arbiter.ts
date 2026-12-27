import { fastJsonCompletion } from '../core/ai.ts'
import { sql } from '../core/db.ts'
import { parseModelJson } from '../io/analyzer.ts'
import type { queryFactsAtTick } from '../memory/memory-graph.ts'
import type { ArbiterClass, ReaderComparisonResult, ReaderState } from '../../shared/writer-reader.ts'
import type { TargetReaderEffect } from './writer-reader.ts'

type Fact = { subject: string; predicate: string; value: string; holderId?: string }

export interface ArbiterInput {
  finale?: boolean
  payoffChecklist?: string[]
  goal: string
  targetReaderEffect: TargetReaderEffect
  secretConstraints: string[]
  readerState: ReaderState
  attempt: number
  maxRevisions: number
  canWrite?: string[]
  activeFacts?: Fact[]
  characterBeliefs?: Fact[]
  candidateProse?: string
}

export function authorContext(projectId: string, facts: ReturnType<typeof queryFactsAtTick>) {
  const scopes = new Map(sql.all<{ item_id: string; audience: string; holder: string }>(
    `SELECT item_id,json_extract(metadata,'$.audience') audience,json_extract(metadata,'$.holderId') holder
     FROM memory_scopes WHERE project_id=? AND kind='fact'`, projectId).map(s => [s.item_id, s]))
  const activeFacts: Fact[] = []
  const characterBeliefs: Fact[] = []
  for (const { id, subject, predicate, value, canon_status } of facts) {
    const scope = scopes.get(id)
    if (canon_status === 'deprecated') continue
    if (scope?.audience === 'belief' || canon_status === 'rumor' || canon_status === 'belief')
      characterBeliefs.push({ subject, predicate, value, holderId: scope?.holder })
    else if (canon_status === 'canon') activeFacts.push({ subject, predicate, value })
  }
  return { activeFacts, characterBeliefs }
}

const branches: ArbiterClass[] = ['character_lie_overturned', 'legitimate_reveal', 'compatible_addition', 'true_violation']
const strings = (value: unknown) => Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string' && !!s.trim()) : []

// V1 adapters may only return a verdict. Enforce the same stop rules on
// both paths: attempt 1 is the draft, not the first revision.
export function resolveComparison(raw: Partial<ReaderComparisonResult>, input: ArbiterInput): ReaderComparisonResult {
  const verdict = raw.verdict
  if (!verdict || !['match', 'clue_too_weak', 'spoiled', 'confused', 'goal_conflict'].includes(verdict))
    throw new Error('盲测比对结果格式无效，请重试。')
  const branch = raw.arbiterClass
  if (branch !== undefined && !branches.includes(branch)) throw new Error('双视角裁决分类无效，请重试。')
  const passed = verdict === 'match' && raw.passed !== false && branch !== 'true_violation'
  const arbiterClass = passed ? branch ?? 'compatible_addition' : 'true_violation'
  const flaggedSentences = strings(raw.flaggedSentences)
  const unresolvable = verdict === 'goal_conflict' && !flaggedSentences.some(s => input.candidateProse?.includes(s))
  const replan = unresolvable || raw.exitLevel === 'exit_2_replan' || input.attempt > input.maxRevisions
  const summary = String(raw.summary || '完成读者反应比对。')
  const guidance = String(raw.rewriteGuidance || '')
  return {
    verdict, passed, arbiterClass, summary,
    rationale: String(raw.rationale || summary),
    flaggedSentences,
    lockedClues: strings(raw.lockedClues),
    rewriteGuidance: passed ? '' : [guidance, replan ? '请作者决定是否调整揭示顺序或拆分本场目标。' : ''].filter(Boolean).join(' '),
    exitLevel: passed ? 'none' : replan ? 'exit_2_replan' : 'exit_1_rewrite',
  }
}

export async function arbitrate(input: ArbiterInput, signal?: AbortSignal) {
  const system = `你是双视角裁决器（预期读者效果比对裁判）。对照作者侧约束、正文与独立读者报告。先区分客观事实与角色的主观说法。
${input.finale ? '【全书大结局】重点评价结局收束感与伏笔回收满足度。对照 payoffChecklist、读者反应和正文，逐项判断核心伏笔是否兑现、主冲突是否解决、主要角色是否有情感和命运落点，在 rationale 中列明依据。允许已到期的真相揭晓，仍须服从明确的保密约束。无需追读悬念或高好奇心。核心承诺落空、断章或新设未解谜团应判 true_violation / goal_conflict，给出具体收束建议。' : ''}
裁决 arbiterClass 必须四选一：
character_lie_overturned：有意推翻角色谎言、错误认知或不可靠叙述，客观正史仍成立。
legitimate_reveal：揭示或反转符合本场目标及允许公开的信息，且未越过保密边界。
compatible_addition：兼容正史的细节增补，或没有实质偏差。
true_violation：违反正史、泄密、关键线索过弱、严重困惑（confusion>=65）或目标冲突。真违规优先于前三项；仅有预期内的怀疑不算泄密。
前三项 passed=true、verdict=match。真违规 passed=false，verdict 从 spoiled、clue_too_weak、confused、goal_conflict 中选择，正史矛盾归 goal_conflict。若作者目标本身互相矛盾，flaggedSentences 留空，交由作者决定。可局部修复时逐字摘录有问题的句子，缺线索时摘录最适合补入的一句。修改建议只描述可见动作，不复述隐藏答案。
只返回 JSON 对象，含 arbiterClass、verdict、passed、summary、rationale（区分正史与角色认知的依据）、rewriteGuidance、flaggedSentences（原句数组）、lockedClues（读者已注意的原文短语数组）。`
  const { readerState, candidateProse, attempt, maxRevisions, ...author } = input
  const user = '【作者侧】' + JSON.stringify(author) + '\n【候选正文】' + candidateProse + '\n【盲测读者实际反应】' + JSON.stringify(readerState)
  const { text } = await fastJsonCompletion(system, user, { signal })
  return parseModelJson(text) as Partial<ReaderComparisonResult>
}
