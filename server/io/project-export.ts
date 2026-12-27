import { readStyleAnchor } from '../super-agent/style.ts'
import { readPolicy } from '../planning/planning-policy.ts'
import { sql } from '../core/db.ts'
import { decodeRow } from '../routes/helpers.ts'

// Full-project JSON payload shared by the export route and the backup scheduler.
export function buildProjectExport(projectId: string) {
  return {
    planningPolicy: readPolicy(projectId),
    styleAnchor: readStyleAnchor(projectId),
    project: sql.get('SELECT * FROM projects WHERE id = ?', projectId),
    chapters: sql.all('SELECT * FROM chapters WHERE project_id = ? ORDER BY position', projectId),
    volumes: sql.all('SELECT * FROM volumes WHERE project_id = ? ORDER BY order_index', projectId),
    chapterMarks: sql.all(`SELECT m.* FROM chapter_marks m JOIN chapters c ON c.id=m.chapter_id
      WHERE c.project_id=?`, projectId),
    chapterVolumeBindings: sql.all(`SELECT b.* FROM chapter_volume_bindings b JOIN chapters c ON c.id=b.chapter_id
      WHERE c.project_id=? ORDER BY b.volume_id, b.order_index`, projectId),
    entities: sql.all<Record<string, unknown>>('SELECT * FROM entities WHERE project_id = ? ORDER BY type, name', projectId).map(decodeRow),
    plotlines: sql.all('SELECT * FROM plotlines WHERE project_id = ?', projectId),
    outlines: sql.all('SELECT * FROM story_outlines WHERE project_id = ? ORDER BY version DESC', projectId),
    events: sql.all<Record<string, unknown>>('SELECT * FROM events WHERE project_id = ? ORDER BY narrative_order', projectId).map(decodeRow),
    relations: sql.all('SELECT * FROM relations WHERE project_id = ?', projectId),
    foreshadowing: sql.all('SELECT * FROM foreshadowing WHERE project_id = ?', projectId),
    foreshadowingMeta: sql.all(`SELECT m.* FROM foreshadowing_meta m JOIN foreshadowing f
      ON f.id=m.foreshadowing_id WHERE f.project_id=?`, projectId),
    beats: sql.all('SELECT * FROM story_beats WHERE project_id = ? ORDER BY order_index', projectId),
    readerSnapshots: sql.all('SELECT * FROM reader_snapshots WHERE project_id = ? ORDER BY created_at', projectId),
    facts: sql.all('SELECT * FROM story_facts WHERE project_id = ? ORDER BY introduced_position, importance DESC', projectId),
    chapterOutlines: sql.all('SELECT * FROM chapter_outlines WHERE project_id = ? ORDER BY created_at', projectId),
    // 完整快照：以下为证据链与可复现性数据（正文记忆含向量可省重算；审查与
    // 生成记录保证"这条设定来自哪一版正文"可追溯）。FTS 索引可重建，不入包。
    memoryChunks: sql.all('SELECT * FROM memory_chunks WHERE project_id = ? ORDER BY created_at', projectId),
    imports: sql.all('SELECT * FROM imports WHERE project_id = ?', projectId),
    reviews: sql.all('SELECT * FROM reviews WHERE project_id = ? ORDER BY created_at', projectId),
    generations: sql.all('SELECT id, project_id, task_type, input, context_snapshot, output, model, created_at, usage, used FROM generations WHERE project_id = ? ORDER BY created_at', projectId),
    chapterRepairs: sql.all('SELECT r.* FROM chapter_repairs r JOIN chapter_history h ON h.id=r.history_id WHERE h.project_id=?', projectId),
    chapterHistory: sql.all(`SELECT h.* FROM chapter_history h JOIN chapters c ON c.id=h.chapter_id
      WHERE c.project_id=? ORDER BY h.created_at`, projectId),
    analysisRuns: sql.all('SELECT * FROM analysis_runs WHERE project_id = ? ORDER BY created_at', projectId),
    analysisJobs: sql.all('SELECT * FROM analysis_jobs WHERE project_id = ? ORDER BY created_at', projectId),
    sourceBindings: sql.all('SELECT * FROM source_bindings WHERE chapter_id IN (SELECT id FROM chapters WHERE project_id=?)',projectId),
    memoryScopes: sql.all('SELECT * FROM memory_scopes WHERE project_id=?',projectId),
    harnessDependencies: sql.all('SELECT * FROM harness_dependencies WHERE project_id=?',projectId),
    harnessEvidence: sql.all('SELECT * FROM harness_evidence WHERE project_id=?',projectId),
    harnessRuns: sql.all('SELECT * FROM harness_runs WHERE project_id=?',projectId),
    harnessReceipts: sql.all('SELECT * FROM harness_receipts WHERE project_id=?',projectId),
    harnessSnapshots: sql.all('SELECT * FROM harness_snapshots WHERE run_id IN (SELECT id FROM harness_runs WHERE project_id=?)',projectId),
    schemaVersion: 4,
    exportedAt: sql.now(),
  }
}

export interface ManuscriptChapterRow { id: string; title: string; content: string; volume_id: string | null; order_index: number | null; position: number }

// Volume-grouped chapters in reading order; unbound chapters go to a trailing group.
export function assembleManuscriptVolumes(projectId: string) {
  const volumeRows = sql.all<{ id: string; title: string }>('SELECT id, title FROM volumes WHERE project_id = ? ORDER BY order_index', projectId)
  // excluded=保留但不导出（备用结局等）：内容留在项目里，稿件导出排除
  const chapterRows = sql.all<ManuscriptChapterRow>(`SELECT c.id, c.title, c.content, b.volume_id, b.order_index, c.position FROM chapters c
    LEFT JOIN chapter_marks m ON m.chapter_id = c.id
    LEFT JOIN chapter_volume_bindings b ON b.chapter_id = c.id
    WHERE c.project_id = ? AND COALESCE(m.excluded, 0) = 0`, projectId)
  const volumes = volumeRows.map((volume) => ({
    title: volume.title,
    chapters: chapterRows
      .filter((chapter) => chapter.volume_id === volume.id)
      .sort((left, right) => (left.order_index ?? left.position) - (right.order_index ?? right.position))
      .map((chapter) => ({ title: chapter.title, content: chapter.content })),
  }))
  const unbound = chapterRows.filter((chapter) => !chapter.volume_id).sort((left, right) => left.position - right.position)
  if (unbound.length) volumes.push({ title: '未分卷', chapters: unbound.map((chapter) => ({ title: chapter.title, content: chapter.content })) })
  return volumes
}
