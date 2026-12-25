import { numberedTitle } from '../../shared/formats.ts'
import { sql } from '../core/db.ts'
import { readPolicy } from './planning-policy.ts'
import { bindChapterToVolume, ensureDefaultVolume, reorderPositionsByVolume } from '../routes/helpers.ts'

export interface BeatOutline {
  title: string
  goal: string
  conflict: string
  turn: string
}

function beatOutline(beat: BeatOutline) {
  return ['## ' + beat.title, '目标：' + beat.goal, '冲突：' + beat.conflict, '转折：' + beat.turn].join('\n\n')
}

// Called inside the transaction that binds the beat. No prose or secrets enter the outline.
export function createNumberedChapter(projectId: string, format: string, beat: BeatOutline | undefined, stamp: string,
  adoption?: { number: number; volumeId?: string }, plannedVolumeId?: string | null) {
  const chapterId = sql.id()
  const volumeId = adoption?.volumeId ?? plannedVolumeId ?? ensureDefaultVolume(projectId)
  const position = sql.get<{ n: number }>('SELECT COALESCE(MAX(position),-1)+1 n FROM chapters WHERE project_id=?', projectId)!.n
  if (adoption && adoption.number !== position + 1)
    throw Object.assign(new Error('章节顺序已变化，请刷新后重试。'), { status: 409 })
  sql.run(`INSERT INTO chapters (id,project_id,title,position,status,target_words,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`, chapterId, projectId, numberedTitle(format, position + 1, beat?.title),
    position, adoption ? 'draft' : 'planned', readPolicy(projectId).targetWordsPerChapter, stamp, stamp)
  sql.run('INSERT INTO chapter_marks (chapter_id,project_id,updated_at) VALUES (?,?,?)', chapterId, projectId, stamp)
  if (beat) sql.run(`INSERT INTO chapter_outlines (chapter_id,project_id,content,status,created_at,updated_at)
    VALUES (?,?,?,'active',?,?)`, chapterId, projectId, beatOutline(beat), stamp, stamp)
  bindChapterToVolume(projectId, chapterId, volumeId)
  if (plannedVolumeId) reorderPositionsByVolume(projectId)
  return { chapterId, volumeId }
}
