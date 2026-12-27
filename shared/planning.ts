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

export type ChapterArcRole = 'opening' | 'volume_opening' | 'development' | 'volume_finale' | 'climax' | 'finale'
export const arcBadges: Partial<Record<ChapterArcRole, string>> = {
  volume_finale: '卷末收束', climax: '全书总高潮', finale: '全书大结局',
}

// Zero-based positions in the full directory. Ending roles take precedence in short volumes.
export function chapterArcRole(volumeIndex: number, volumeCount: number, chapterIndex: number, chapterCount: number): ChapterArcRole {
  const remaining = chapterCount - chapterIndex
  const lastVolume = volumeIndex === volumeCount - 1
  if (lastVolume && remaining === 1) return 'finale'
  if (lastVolume && (remaining === 2 || remaining === 3)) return 'climax'
  if (remaining === 1) return 'volume_finale'
  if (chapterIndex === 0) return volumeIndex === 0 ? 'opening' : 'volume_opening'
  return 'development'
}

export function chapterArcRoles(volumes: { id: string; order_index: number }[],
  chapters: { id: string; position: number; volume_id?: string | null }[]) {
  const groups = new Map([...volumes].sort((a,b) => a.order_index - b.order_index || a.id.localeCompare(b.id))
    .map(v => [v.id, [] as string[]]))
  for (const c of [...chapters].sort((a,b) => a.position - b.position || a.id.localeCompare(b.id))) {
    const key = c.volume_id ?? ''
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(c.id)
  }
  const roles = new Map<string, ChapterArcRole>()
  ;[...groups.values()].forEach((ids, v) => ids.forEach((id, i) => roles.set(id, chapterArcRole(v, groups.size, i, ids.length))))
  return roles
}

export const finalePlan = '明确标记最后一卷为终卷，收束主线、回收核心伏笔、交代终局。终卷倒数第 2–3 章安排全书总高潮。最后一章必须是全书大结局，解决核心冲突，回应开篇命题，交代主要人物命运与情感归宿，写出落幕余韵。禁止以悬念、断章或新谜团结束全书。'
