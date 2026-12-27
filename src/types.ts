import type { FormatType } from '../shared/formats.ts'
export type { FormatType, LongFormat } from '../shared/formats.ts'

export interface FormatProfile {
  id: FormatType
  label: string
  shortLabel: string
  tagline: string
  hierarchyLabels: { group: string; unit: string; beat: string }
  defaultTargetWords: number
  editorStyle: 'prose' | 'fountain' | 'script_cards'
  writerDirectives: string[]
  readerFocus: string[]
  ruleChecks: string[]
  beatTypes: Array<{ id: string; label: string }>
  placeholderPrompt: string
}

export interface StoryBeat {
  id: string
  project_id: string
  plotline_id: string | null
  chapter_id: string | null
  volume_id: string | null
  title: string
  beat_type: string
  order_index: number
  story_tick: number | null
  status: 'planned' | 'drafting' | 'verified' | 'done' | 'conflict'
  goal: string
  conflict: string
  turn: string
  pov_entity_id: string
  participants: string
  location: string
  can_write: string
  secret_constraints: string
  target_reader_effect: string
  foreshadowing_actions: string
  format_meta: string
  created_at: string
  updated_at: string
}

export interface ForeshadowingV2 {
  id: string
  project_id: string
  title: string
  setup_chapter_id: string | null
  payoff_chapter_id: string | null
  status: string
  notes: string
  stage: string
  author_truth: string
  target_reader_effect: string
  actual_reader_salience: string
  misdirection_plan: string
  evidence_refs: string
  payoff_prerequisites: string
  last_mentioned_position: number
}

export interface Project {
  id: string
  name: string
  genre: string
  premise: string
  format_type?: FormatType
  status: string
  word_goal: number
  planningPolicy?: import('../shared/planning.ts').PlanningPolicy
  planned_parts?: number | null
  units_per_part?: number | null
  imported: number
  created_at: string
  updated_at: string
  chapter_count?: number
  character_count?: number
  entity_count?: number
  open_review_count?: number
  metrics?: {
    chapters: number
    characters: number
    entities: number
    roles: number
    plotlines: number
    foreshadowing: number
    events: number
    open_foreshadowing: number
    open_reviews: number
  }
}

export interface Chapter {
  id: string
  project_id: string
  title: string
  content: string
  position: number
  status: string
  summary: string
  pov: string
  target_words: number
  updated_at: string
  revision: number
  story_tick?: number | null
  content_hash?: string
  analyzed_hash?: string
  excluded?: number
  outline_source?: string
  bookmarked: number
  importance: 'normal' | 'important' | 'critical'
  mark_note: string
  volume_id: string | null
  volume_title: string | null
  volume_order_index: number | null
  detailed_outline: string
  outline_status: string
}

export interface ChapterHistory {
  repair_summary?: string
  id: string
  chapter_id: string
  title: string
  summary: string
  word_count: number
  preview: string
  created_at: string
  fullContent?: string
  detailed_outline?: string
}

export interface PrecheckIssue {
  category: string
  severity: string
  title: string
  description: string
}

export interface ProjectStats {
  chapters: number
  wordsTotal: number
  generations: { total: number; appended: number; discarded: number; acceptanceRate: number | null }
  reviews: { open: number; resolved: number; resolutionRate: number | null }
  historyVersions: number
  tokenCalibration: { samples: number; avgRatio: number } | null
}

export type VolumeSummary = Pick<Volume, 'id' | 'title' | 'chapter_count' | 'character_count'>

export interface Volume {
  updated_at: string
  id: string
  project_id: string
  title: string
  summary: string
  order_index: number
  chapter_count: number
  character_count: number
}

export interface Entity {
  tier?: import('../shared/characters.js').CharacterTier
  mentions?: number
  chapterCount?: number
  id: string
  project_id: string
  type: string
  name: string
  summary: string
  data: Record<string, unknown>
  canon_status: string
  confidence: number
  updated_at: string
  source_chapter_id?: string | null
}

export interface Plotline {
  priority: string
  id: string
  name: string
  type: string
  summary: string
  color: string
  status: string
}

export interface StoryOutline {
  id: string
  project_id: string
  title: string
  content: string
  version: number
  parent_id: string | null
  status: 'candidate' | 'current' | 'archived'
  source_prompt: string
  created_at: string
  updated_at: string
}

export interface OutlineDecomposition {
  plotlines: Array<{
    name: string
    type: string
    summary: string
    color?: string
    events: Array<{ title: string; summary: string; phase: string; participants: string[]; location: string; cause: string; consequence: string }>
  }>
  volumes: Array<{
    title: string
    summary: string
    chapters: Array<{
      title: string
      summary: string
      pov: string
      targetWords: number
      purpose: string
      entryState: string
      scenes: Array<{ title: string; objective: string; obstacle: string; information: string; turn: string }>
      exitState: string
      continuity: string[]
      plotlineNames: string[]
    }>
  }>
}

export interface StoryEvent {
  id: string
  title: string
  summary: string
  story_time: string
  narrative_order: number
  status: string
  plotline_id: string | null
  chapter_id: string | null
  participants: string[]
  location: string
  cause: string
  consequence: string
}

export interface Foreshadowing {
  id: string
  title: string
  setup_chapter_id: string | null
  payoff_chapter_id: string | null
  status: string
  notes: string
}

export interface Relation {
  id: string
  from_entity_id: string
  to_entity_id: string
  type: string
  label: string
  sentiment: string
  strength: number
  valid_from?: string
  valid_to?: string
  canon_status?: string
  evidence?: string
}

export interface ReviewIssue {
  id: string
  category: string
  severity: string
  title: string
  description: string
  evidence: string[]
  status: string
  created_at: string
  ai_suggestion?: { verdict: 'auto_resolve' | 'suggest_ignore' | 'needs_human'; rationale: string; action: string } | null
}

export interface SearchHit {
  id: string
  sourceType: string
  sourceId: string
  chapterId: string | null
  content: string
  summary: string
  keywords: string
  score: number
  chapterDistance?: number | null
  reason?: string
  path?: 'lexical' | 'vector'
}

export interface ContextReport {
  tokenBudget: number
  estimatedTokens: number
  included: Array<{ kind: string; label: string; tokens: number }>
  trimmed: Array<{ kind: string; label: string; tokens: number }>
}

export interface StoryFact {
  id: string
  subject: string
  predicate: string
  value: string
  source_chapter_id: string | null
  source_chapter_title?: string | null
  importance: number
  canon_status: 'candidate' | 'canon' | 'deprecated'
  evidence: string
}

export interface GenerationResult {
  verification?: { hints?: string[] } | null
  executionStatus?: 'candidate' | 'pending'
  message?: string
  generationId?: string
  output: string
  model: string
  citations: SearchHit[]
  contextReport?: ContextReport
  /** 生成时绑定的章节与任务：防止跨章节/跨任务误采纳 */
  chapterId?: string
  task?: string
  /** 生成时捕获的选区快照：局部改写候选替换时回到原文位置 */
  selectionSnapshot?: { chapterId: string; text: string; start: number; end: number }
}

export interface AnalysisJob {
  id: string
  project_id: string
  incremental: number
  replace_candidates: number
  status: 'queued' | 'running' | 'paused' | 'canceled' | 'partial' | 'completed' | 'failed'
  stage: string
  progress: number
  message: string
  error: string
  result: { totalChapters?: number; updatedEntities?: number; facts?: number; entities?: number; events?: number; plotlines?: number; relations?: number; batches?: number; failures?: Array<{ chapterIds: string[]; message: string }>; disagreements?: Array<{ kind: string; label: string; detail: string }> }
  created_at: string
  updated_at: string
}

export interface ImportPreviewChapter {
  title: string
  content: string
  summary: string
  position: number
}

export interface EntityEdit {
  id: string
  action: string
  target_id: string | null
  payload: Record<string, unknown>
  undone: number
  created_at: string
}
