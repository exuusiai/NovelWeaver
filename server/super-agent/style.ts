import { sql } from '../core/db.ts'

export function readStyleAnchor(projectId: string) {
  return sql.get<{ voice: string }>('SELECT voice FROM project_style_anchors WHERE project_id=?', projectId)?.voice
}

export function saveStyleAnchor(projectId: string, voice: string) {
  if (!voice.trim()) return sql.run('DELETE FROM project_style_anchors WHERE project_id=?', projectId)
  return sql.run(`INSERT INTO project_style_anchors(project_id,voice) VALUES (?,?)
    ON CONFLICT(project_id) DO UPDATE SET voice=excluded.voice`, projectId, voice.trim())
}

export function styleAnchor(voice: string | undefined, previous: string) {
  const sample = previous.trimEnd().slice(-420)
  const sentences = sample.split(/[。！？!?\n]+/).filter(s => s.trim())
  const rhythm = sentences.length ? '前文平均句长约 ' + Math.round(sample.length / sentences.length) + ' 字，延续其语气与停顿。'
    : '贴近视角人物的感官，用动作带出情绪。'
  return ['【文风锚点】', voice || rhythm, '避开套话、堆叠比喻和总结式旁白。延续语感，避免复述。', sample].filter(Boolean).join('\n')
}
