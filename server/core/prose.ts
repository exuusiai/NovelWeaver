import { sql } from './db.ts'

interface WritingBeat {
  id: string
  chapter_id: string | null
  title: string
  goal: string
  conflict: string
  turn: string
  story_tick: number | null
  can_write: string
  secret_constraints: string
  target_reader_effect: string
}

export function writingBeat(projectId: string, chapterId?: string, beatId?: string) {
  if (beatId) return sql.get<WritingBeat>('SELECT * FROM story_beats WHERE project_id=? AND id=?', projectId, beatId)
  if (chapterId) return sql.get<WritingBeat>(
    'SELECT * FROM story_beats WHERE project_id=? AND chapter_id=? ORDER BY order_index,created_at LIMIT 1',
    projectId, chapterId)
}

// A chapter may have several beats. Keep every secret in force, including
// when the client selects just one beat or supplies a custom scene goal.
export function chapterSecrets(projectId: string, chapterId?: string) {
  if (!chapterId) return []
  const rows = sql.all<Pick<WritingBeat, 'secret_constraints' | 'target_reader_effect'>>(
    'SELECT secret_constraints,target_reader_effect FROM story_beats WHERE project_id=? AND chapter_id=?', projectId, chapterId)
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  return [...new Set(rows.flatMap(row => {
    try {
      return [...strings(JSON.parse(row.secret_constraints || '[]')),
        ...strings(JSON.parse(row.target_reader_effect || '{}')?.mustNotKnow)]
    } catch { throw new Error('无法读取本章节拍的保密约束，请检查故事线。') }
  }))]
}

export function leakedClauses(prose: string, secrets: string[]) {
  const clauses = secrets.flatMap(secret => secret.split(/[，。；、：,.;:!\n]+/).map(part => part.trim()))
  return [...new Set(clauses.filter(clause => clause.length >= 6 && prose.includes(clause)))]
}

// Metadata-only autosaves advance revision without changing the source prose.
export function matchesProseRevision(chapter: { revision: number; prose_revision: number | null }, base: number) {
  return base <= chapter.revision && base >= (chapter.prose_revision ?? chapter.revision)
}
