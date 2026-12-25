export const longFormats = ['novel', 'screenplay', 'game_script'] as const
export const storedFormats = [...longFormats, 'webnovel', 'short_drama'] as const
export type LongFormat = typeof longFormats[number]
export type FormatType = typeof storedFormats[number]

export function longFormat(value?: string | null): LongFormat {
  if (value === 'short_drama' || value === 'screenplay') return 'screenplay'
  return value === 'game_script' ? value : 'novel'
}

export function chapterNumber(format: string, number: number) {
  const kind = longFormat(format)
  if (kind === 'game_script') return '任务' + String(number).padStart(2, '0')
  return '第' + number + (kind === 'screenplay' ? '场' : '章')
}

export function chapterSubject(title: string) {
  return title.trim().replace(/^(?:第\s*[零〇一二三四五六七八九十百千万两\d]+\s*[章场]|任务\s*\d+)\s*[·.：:、—-]?\s*/, '')
}

export function numberedTitle(format: string, number: number, title = '') {
  return [chapterNumber(format, number), chapterSubject(title)].filter(Boolean).join(' · ')
}

export const structureUnits = {
  novel: ['卷', '章'],
  screenplay: ['幕', '场'],
  game_script: ['主线章', '任务'],
} as const

export const maxParts = 100
export const maxUnits = 1000

type PlannedProject = {
  planningPolicy?: import('./planning.ts').PlanningPolicy
  format_type?: unknown; word_goal?: unknown; planned_parts?: unknown; units_per_part?: unknown
}

export function plannedUnitWords(project?: PlannedProject) {
  if (project?.planningPolicy) return project.planningPolicy.targetWordsPerChapter
  const total = Number(project?.planned_parts) * Number(project?.units_per_part)
  return total > 0 && project?.word_goal ? Math.max(1, Math.round(Number(project.word_goal) / total)) : undefined
}

export function blueprintSummary(project: PlannedProject) {
  const [part, unit] = structureUnits[longFormat(String(project.format_type))]
  const parts = project.planningPolicy?.plannedVolumes ?? Number(project.planned_parts)
  const units = project.planningPolicy?.plannedChaptersPerVolume ?? Number(project.units_per_part)
  const words = Number(project.word_goal)
  if (!parts || !units || !words) return ''
  return `目标 ${words} 字，预计 ${parts} ${part}，每${part} ${units} ${unit}，共 ${parts * units} ${unit}，每${unit}约 ${plannedUnitWords(project)} 字。`
}
