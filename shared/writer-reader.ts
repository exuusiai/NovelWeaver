export type ArbiterClass = 'character_lie_overturned' | 'legitimate_reveal' | 'compatible_addition' | 'true_violation'

export interface ReaderState {
  knownFacts: string[]
  suspicions: string[]
  misconceptions: string[]
  rememberedClues: string[]
  openQuestions: string[]
  emotions: { curiosity: number; tension: number; surprise: number; confusion: number }
  summary: string
  naturalReaction?: string
  highlightedQuotes?: string[]
}

export interface ReaderComparisonResult {
  verdict: 'match' | 'clue_too_weak' | 'spoiled' | 'confused' | 'goal_conflict'
  passed: boolean
  summary: string
  rewriteGuidance: string
  exitLevel: 'none' | 'exit_1_rewrite' | 'exit_2_replan'
  arbiterClass?: ArbiterClass
  rationale?: string
  lockedClues?: string[]
  flaggedSentences?: string[]
}

export interface HarnessDiagnostics {
  projection: { count: number; cues: string[] }
  readerMemory: { recentScenes: number; hasSnapshot: boolean; recallHits: number } | null
  revisionCap: number
  lockedClues: string[]
  patches: Array<{ round: number; targets: number[]; changed: number[]; lockedClues: string[] }>
}
