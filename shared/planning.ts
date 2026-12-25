import { maxParts } from './formats.js'

export const presetStages = {
  light: ['构思', '已埋设', '已回收'],
  standard: ['构思', '埋设', '强化', '揭示', '回收'],
  mystery: ['提出想法', '已安排', '已植入', '读者注意', '再次强化', '部分揭示', '正式回收', '公平回溯'],
}

export interface PlanningPolicy {
  wordGoal: number
  targetWordsPerChapter: number
  plannedVolumes: number
  plannedChaptersPerVolume: number
  foreshadowingPreset: keyof typeof presetStages | 'custom'
  foreshadowingStages: string[]
  foreshadowingDensity: 'low' | 'medium' | 'high'
}

export function suggestVolumes(goal: number) {
  return Math.min(maxParts, Math.max(1, Math.ceil(goal / 150000)))
}

export function chaptersPerVolume(goal: number, volumes: number, words: number) {
  return Math.max(1, Math.round(goal / (volumes * words)))
}

export function planningPolicy(wordGoal: number, input: Partial<PlanningPolicy> = {}): PlanningPolicy {
  const plannedVolumes = input.plannedVolumes ?? suggestVolumes(wordGoal)
  const targetWordsPerChapter = input.targetWordsPerChapter ?? 3000
  const foreshadowingPreset = input.foreshadowingPreset ?? (input.foreshadowingStages ? 'custom' : 'standard')
  return {
    wordGoal, plannedVolumes, targetWordsPerChapter, foreshadowingPreset,
    plannedChaptersPerVolume: input.plannedChaptersPerVolume ?? chaptersPerVolume(wordGoal, plannedVolumes, targetWordsPerChapter),
    foreshadowingDensity: input.foreshadowingDensity ?? 'medium',
    foreshadowingStages: foreshadowingPreset === 'custom' ? input.foreshadowingStages ?? [] : [...presetStages[foreshadowingPreset]],
  }
}

// Keep the established stage IDs for the reader, evidence and health checks.
const keys = {
  light: ['idea', 'planted', 'paid_off'],
  standard: ['idea', 'planted', 'reinforced', 'partial_reveal', 'paid_off'],
  mystery: ['idea', 'scheduled', 'planted', 'noticed', 'reinforced', 'partial_reveal', 'paid_off', 'retro_verified'],
}
export function ledgerKeys(policy: PlanningPolicy) {
  return policy.foreshadowingPreset === 'custom' ? policy.foreshadowingStages : keys[policy.foreshadowingPreset]
}

export function ledgerIndex(policy: PlanningPolicy, stage: string, resolved: boolean) {
  const stages = ledgerKeys(policy)
  const exact = stages.indexOf(stage)
  if (exact >= 0) return exact
  if (resolved || stage === 'retro_verified' || stage === 'paid_off') return stages.length - 1
  if (policy.foreshadowingPreset === 'custom') return stage === 'idea' ? 0 : Math.min(1, stages.length - 2)
  const rank = keys.mystery.indexOf(stage)
  return Math.max(0, stages.filter(key => keys.mystery.indexOf(key) <= rank).length - 1)
}
