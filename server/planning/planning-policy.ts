import { z } from 'zod'
import { maxParts, maxUnits } from '../../shared/formats.ts'
import { planningPolicy, type PlanningPolicy } from '../../shared/planning.ts'
import { sql } from '../core/db.ts'

export const policyFields = z.object({
  wordGoal: z.number().int().positive().max(100000000),
  targetWordsPerChapter: z.number().int().min(500).max(20000),
  plannedVolumes: z.number().int().positive().max(maxParts),
  plannedChaptersPerVolume: z.number().int().positive().max(maxUnits),
  foreshadowingPreset: z.enum(['light', 'standard', 'mystery', 'custom']),
  foreshadowingStages: z.array(z.string().trim().min(1).max(60)).min(2).max(32)
    .refine(stages => new Set(stages).size === stages.length, '阶段名称不能重复'),
  foreshadowingDensity: z.enum(['low', 'medium', 'high']),
})
export const policyPatch = policyFields.partial().strict()

export function resolvePolicy(goal: number, patch: Partial<PlanningPolicy>, previous?: PlanningPolicy) {
  const next = { ...previous, ...patch }
  if (previous) {
    const changed = goal !== previous.wordGoal || next.plannedVolumes !== previous.plannedVolumes ||
      next.targetWordsPerChapter !== previous.targetWordsPerChapter
    if (changed && patch.plannedChaptersPerVolume === undefined) delete next.plannedChaptersPerVolume
    if (patch.foreshadowingStages && !patch.foreshadowingPreset) next.foreshadowingPreset = 'custom'
    if (patch.foreshadowingPreset === 'custom' && previous.foreshadowingPreset !== 'custom' && !patch.foreshadowingStages)
      delete next.foreshadowingStages
  }
  return policyFields.parse(planningPolicy(goal, next))
}

export function policyFromRow(goal: number, policy: string | null) {
  return policy ? { ...JSON.parse(policy), wordGoal: goal } as PlanningPolicy : planningPolicy(goal)
}

export function readPolicy(id: string) {
  const row = sql.get<{ word_goal: number; policy: string | null }>(`SELECT p.word_goal, s.policy FROM projects p
    LEFT JOIN project_planning_policies s ON p.id=s.project_id WHERE p.id=?`, id)
  if (!row) throw Object.assign(new Error('项目不存在。'), { status: 404 })
  return policyFromRow(row.word_goal, row.policy)
}

export function savePolicy(id: string, policy: PlanningPolicy) {
  sql.run(`INSERT INTO project_planning_policies(project_id,policy) VALUES (?,?)
    ON CONFLICT(project_id) DO UPDATE SET policy=excluded.policy`, id, JSON.stringify(policy))
  sql.run('UPDATE projects SET word_goal=?, planned_parts=?, units_per_part=?, updated_at=? WHERE id=?',
    policy.wordGoal, policy.plannedVolumes, policy.plannedChaptersPerVolume, sql.now(), id)
}
