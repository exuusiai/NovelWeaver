import { readPolicy } from '../planning-policy.ts'
import { storedFormats } from '../../shared/formats.ts'
import { createNumberedChapter, type BeatOutline } from '../beat-chapters.ts'
import { commitSceneResult } from '../super-agent/writer-reader.ts'
import { readerSchema } from '../super-agent/reader-schema.ts'
import { Router } from 'express'
import { z } from 'zod'
import { db, sql } from '../db.ts'
import { chapterContentFingerprint } from '../importer.ts'
import { getModelStatus, summarizeWithModel } from '../ai.ts'
import { precheckChapter } from '../review.ts'
import {
  asyncRoute, disconnectSignal, bindChapterToVolume, chapterSelect, contentHash, ensureDefaultVolume, normalizeChapterPositions, reorderPositionsByVolume, rebuildChapterMemory,
  removeChapterWithMemory, requireProject, saveChapterHistory,
} from './helpers.ts'

export const chaptersRouter = Router()

chaptersRouter.get('/api/projects/:projectId/chapters', (req, res) => {
  requireProject(req.params.projectId)
  if (req.query.view === 'outline') {
    const rows = sql.all<{ content: string }>(`SELECT c.id,c.title,c.position,c.summary,c.updated_at,c.revision,c.content,c.target_words,b.volume_id,
      COALESCE(o.content,'') detailed_outline FROM chapters c LEFT JOIN chapter_volume_bindings b ON b.chapter_id=c.id
      LEFT JOIN chapter_outlines o ON o.chapter_id=c.id WHERE c.project_id=? ORDER BY c.position`, req.params.projectId)
    return res.json(rows.map(({ content, ...chapter }) => ({ ...chapter, word_count: content.replace(/\s/g, '').length })))
  }
  res.json(sql.all(`${chapterSelect('WHERE c.project_id = ?')} ORDER BY c.position`, req.params.projectId))
})

chaptersRouter.get('/api/projects/:projectId/volumes', (req, res) => {
  requireProject(req.params.projectId)
  ensureDefaultVolume(req.params.projectId)
  const volumes = sql.all<Record<string, unknown>>(`SELECT v.*,
    (SELECT COUNT(*) FROM chapter_volume_bindings b WHERE b.volume_id=v.id) chapter_count,
    (SELECT COALESCE(SUM(LENGTH(c.content)), 0) FROM chapter_volume_bindings b JOIN chapters c ON c.id=b.chapter_id WHERE b.volume_id=v.id) character_count
    FROM volumes v WHERE v.project_id=? ORDER BY v.order_index`, req.params.projectId)
  res.json(volumes)
})

chaptersRouter.post('/api/projects/:projectId/volumes', (req, res) => {
  requireProject(req.params.projectId)
  const body = z.object({ title: z.string().min(1), summary: z.string().default('') }).parse(req.body)
  const order = (sql.get<{ max: number }>('SELECT COALESCE(MAX(order_index), -1) max FROM volumes WHERE project_id=?', req.params.projectId)?.max ?? -1) + 1
  const volumeId = sql.id(); const stamp = sql.now()
  sql.run('INSERT INTO volumes VALUES (?, ?, ?, ?, ?, ?, ?)', volumeId, req.params.projectId, body.title, body.summary, order, stamp, stamp)
  res.status(201).json(sql.get('SELECT * FROM volumes WHERE id=?', volumeId))
})

chaptersRouter.patch('/api/volumes/:volumeId', (req, res) => {
  const current = sql.get<Record<string, unknown>>('SELECT * FROM volumes WHERE id=?', req.params.volumeId)
  if (!current) return res.status(404).json({ error: '卷不存在。' })
  const body = z.object({ title: z.string().min(1).optional(), summary: z.string().optional(), orderIndex: z.number().int().nonnegative().optional(), expectedUpdatedAt: z.string().optional() }).parse(req.body)
  if (body.expectedUpdatedAt && body.expectedUpdatedAt !== current.updated_at)
    return res.status(409).json({ error: '分卷已修改，请刷新后重试。' })
  sql.run('UPDATE volumes SET title=?, summary=?, order_index=?, updated_at=? WHERE id=?', body.title ?? current.title, body.summary ?? current.summary, body.orderIndex ?? current.order_index, sql.now(), req.params.volumeId)
  res.json(sql.get('SELECT * FROM volumes WHERE id=?', req.params.volumeId))
})

chaptersRouter.delete('/api/volumes/:volumeId', (req, res) => {
  const current = sql.get<{ project_id: string }>('SELECT project_id FROM volumes WHERE id=?', req.params.volumeId)
  if (!current) return res.status(404).json({ error: '卷不存在。' })
  const fallback = sql.get<{ id: string }>('SELECT id FROM volumes WHERE project_id=? AND id<>? ORDER BY order_index LIMIT 1', current.project_id, req.params.volumeId)
  if (!fallback) return res.status(409).json({ error: '项目至少需要保留一卷。' })
  db.transaction(() => {
    sql.all<{ chapter_id: string }>('SELECT chapter_id FROM chapter_volume_bindings WHERE volume_id=? ORDER BY order_index', req.params.volumeId).forEach((row) => bindChapterToVolume(current.project_id, row.chapter_id, fallback.id))
    sql.run('DELETE FROM volumes WHERE id=?', req.params.volumeId)
    reorderPositionsByVolume(current.project_id)
  })()
  res.status(204).end()
})

chaptersRouter.post('/api/projects/:projectId/chapters', (req, res) => {
  const projectId = req.params.projectId
  const project = requireProject(projectId)
  // A candidate and its new destination must succeed together, including beat reassignment.
  if (req.body?.adopt) {
    const input = z.object({
      sourceId: z.string(), baseRevision: z.number().int(), number: z.number().int().positive(),
      beatId: z.string().optional(), prose: z.string().regex(/\S/), formatType: z.enum(storedFormats),
      readerState: readerSchema.nullish(),
    }).parse(req.body.adopt)
    const id = db.transaction(() => {
      const conflict = () => Object.assign(new Error('章节、体裁或节拍已变化，请刷新后重试。'), { status: 409 })
      if (project.format_type !== input.formatType ||
        !sql.get('SELECT 1 FROM chapters WHERE id=? AND project_id=? AND revision=?', input.sourceId, projectId, input.baseRevision)) throw conflict()
      const beat = input.beatId ? sql.get<BeatOutline>(
        'SELECT title,goal,conflict,turn FROM story_beats WHERE id=? AND project_id=? AND chapter_id=?',
        input.beatId, projectId, input.sourceId) : undefined
      if (input.beatId && !beat) throw conflict()
      const volume = sql.get<{ id: string }>('SELECT id FROM volumes WHERE project_id=? ORDER BY order_index DESC LIMIT 1', projectId)
      const { chapterId, volumeId } = createNumberedChapter(projectId, input.formatType, beat, sql.now(),
        { number: input.number, volumeId: volume?.id })
      if (beat) sql.run('UPDATE story_beats SET chapter_id=?,volume_id=? WHERE id=?', chapterId, volumeId, input.beatId)
      commitSceneResult({ projectId, chapterId, formatType: input.formatType, beatId: input.beatId,
        prose: input.prose, readerState: input.readerState })
      return chapterId
    })()
    return res.status(201).json(sql.get(chapterSelect('WHERE c.id=?'), id))
  }
  const body = z.object({ title: z.string().min(1), content: z.string().default(''), summary: z.string().default(''), pov: z.string().default(''), targetWords: z.number().int().positive().default(() => readPolicy(req.params.projectId).targetWordsPerChapter), detailedOutline: z.string().optional(), afterChapterId: z.string().nullable().optional() }).parse(req.body)
  const after = body.afterChapterId ? sql.get<{ position: number; project_id: string }>('SELECT position, project_id FROM chapters WHERE id = ?', body.afterChapterId) : undefined
  if (after && after.project_id !== req.params.projectId) return res.status(400).json({ error: '插入位置不属于当前项目。' })
  const position = after ? after.position + 1 : (sql.get<{ max: number }>('SELECT COALESCE(MAX(position), -1) max FROM chapters WHERE project_id = ?', req.params.projectId)?.max ?? -1) + 1
  const chapterId = sql.id(); const stamp = sql.now()
  db.transaction(() => {
    if (after) sql.run('UPDATE chapters SET position=position+1 WHERE project_id=? AND position>=?', req.params.projectId, position)
    sql.run(`INSERT INTO chapters (id, project_id, title, content, position, status, summary, pov, target_words, created_at, updated_at, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, chapterId, req.params.projectId, body.title,
      body.content, position, 'draft', body.summary, body.pov, body.targetWords, stamp, stamp, contentHash(body.content))
    sql.run('INSERT INTO chapter_marks (chapter_id, project_id, bookmarked, importance, note, updated_at) VALUES (?, ?, ?, ?, ?, ?)', chapterId, req.params.projectId, 0, 'normal', '', stamp)
    if (body.detailedOutline) {
      saveChapterHistory({ id: chapterId, project_id: req.params.projectId, title: body.title, content: body.content, summary: body.summary })
      sql.run('INSERT INTO chapter_outlines (project_id,chapter_id,content,status,created_at,updated_at) VALUES (?,?,?,?,?,?)',
        req.params.projectId, chapterId, body.detailedOutline, 'active', stamp, stamp)
    }
    const afterBinding = body.afterChapterId ? sql.get<{ volume_id: string; order_index: number }>('SELECT volume_id, order_index FROM chapter_volume_bindings WHERE chapter_id=?', body.afterChapterId) : undefined
    if (afterBinding) {
      sql.run('UPDATE chapter_volume_bindings SET order_index=order_index+1 WHERE volume_id=? AND order_index>?', afterBinding.volume_id, afterBinding.order_index)
      sql.run('INSERT INTO chapter_volume_bindings VALUES (?,?,?)', chapterId, afterBinding.volume_id, afterBinding.order_index + 1)
    } else bindChapterToVolume(req.params.projectId, chapterId)
    reorderPositionsByVolume(req.params.projectId)
    if (chapterContentFingerprint(body.content)) {
      rebuildChapterMemory(req.params.projectId, chapterId, body.title, body.content, body.summary)
      sql.run('UPDATE projects SET updated_at=? WHERE id=?', stamp, req.params.projectId)
    }
  })()
  res.status(201).json(sql.get(chapterSelect('WHERE c.id = ?'), chapterId))
})

chaptersRouter.patch('/api/chapters/:chapterId', (req, res) => {
  const current = sql.get<Record<string, unknown>>('SELECT * FROM chapters WHERE id = ?', req.params.chapterId)
  if (!current) return res.status(404).json({ error: '章节不存在。' })
  const body = z.object({ title: z.string().optional(), content: z.string().optional(), summary: z.string().optional(), pov: z.string().optional(), status: z.string().optional(), targetWords: z.number().int().positive().optional(), position: z.number().int().nonnegative().optional(), storyTick: z.number().int().nullable().optional(), detailedOutline: z.string().optional(), expectedUpdatedAt: z.string().optional(), baseRevision: z.number().int().positive().optional() }).parse(req.body)
  // 乐观并发控制：另一窗口已保存过（updated_at 前移）而本次还基于旧版本提交 → 409，
  // 绝不静默覆盖。客户端可带服务器新 updated_at 重试（明确选择"用我的版本"）。
  if ((body.baseRevision !== undefined && body.baseRevision !== current.revision) || (body.expectedUpdatedAt && body.expectedUpdatedAt !== current.updated_at)) {
    return res.status(409).json({ error: '此章已在另一窗口修改，为防覆盖未保存本次更改。', conflict: true, serverChapter: sql.get(chapterSelect('WHERE c.id = ?'), req.params.chapterId) })
  }
  const outlineBefore = sql.get<{ content: string }>('SELECT content FROM chapter_outlines WHERE chapter_id=?', req.params.chapterId)?.content ?? ''
  const outlineChanged = body.detailedOutline !== undefined && body.detailedOutline !== outlineBefore
  // 正文或细纲变化都留快照：细纲单独改动同样可从历史恢复
  if ((body.content !== undefined && chapterContentFingerprint(String(current.content)) !== chapterContentFingerprint(body.content)) || outlineChanged) {
    saveChapterHistory({ id: String(current.id), project_id: String(current.project_id), title: String(current.title), content: String(current.content), summary: String(current.summary ?? '') })
  }
  const contentChanged = body.content !== undefined && body.content !== current.content
  const positionChanged = body.position !== undefined && body.position !== current.position
  const nextSummary = contentChanged && (body.summary === undefined || body.summary === current.summary) ? '' : body.summary ?? current.summary
  db.transaction(() => {
    if (body.detailedOutline !== undefined) {
      // 细纲与正文走同一条自动保存链路：作者不需要知道"细纲要单独存"。
      // chapter_outlines 以 chapter_id 为主键（无 id 列），upsert 按 chapter_id 定位。
      const existing = sql.get<{ chapter_id: string }>('SELECT chapter_id FROM chapter_outlines WHERE chapter_id=?', req.params.chapterId)
      if (existing) sql.run("UPDATE chapter_outlines SET content=?, status=CASE WHEN status='archived' THEN status ELSE 'active' END, updated_at=? WHERE chapter_id=?", body.detailedOutline, sql.now(), req.params.chapterId)
      else sql.run('INSERT INTO chapter_outlines (project_id, chapter_id, content, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', current.project_id, req.params.chapterId, body.detailedOutline, 'active', sql.now(), sql.now())
    }
    sql.run(`UPDATE chapters SET title=?, content=?, summary=?, pov=?, status=?, target_words=?, position=?, content_hash=?, story_tick=?, updated_at=? WHERE id=?`,
      body.title ?? current.title, body.content ?? current.content, nextSummary, body.pov ?? current.pov,
      body.status ?? current.status, body.targetWords ?? current.target_words, body.position ?? current.position,
      contentChanged ? contentHash(String(body.content ?? current.content)) : current.content_hash, body.storyTick === undefined ? current.story_tick : body.storyTick, sql.now(), req.params.chapterId)
    if (contentChanged) {
      // 正文变更：结构化数据（实体/事件/事实）基于旧稿，标记该章分析结果过期；
      // analyzed_hash 置空后由分析中心展示"已过期"，重新分析完成时回写新 hash
      sql.run('UPDATE chapters SET analyzed_hash = ? WHERE id = ?', '', req.params.chapterId)
      rebuildChapterMemory(String(current.project_id), req.params.chapterId, String(body.title ?? current.title), String(body.content), String(nextSummary))
    }
    if (!contentChanged && (body.title !== undefined || body.summary !== undefined))
      rebuildChapterMemory(String(current.project_id), req.params.chapterId, String(body.title ?? current.title), String(current.content), String(nextSummary))
    if (positionChanged) normalizeChapterPositions(String(current.project_id))
    sql.run('UPDATE projects SET updated_at=? WHERE id=?', sql.now(), current.project_id)
  })()
  res.json(sql.get(chapterSelect('WHERE c.id = ?'), req.params.chapterId))
})

chaptersRouter.get('/api/chapters/:chapterId/history', (req, res) => {
  const chapter = sql.get<{ project_id: string }>('SELECT project_id FROM chapters WHERE id = ?', req.params.chapterId)
  if (!chapter) return res.status(404).json({ error: '章节不存在。' })
  const rows = sql.all<{ id: string; title: string; summary: string; word_count: number; content: string; created_at: string }>(
    'SELECT id, title, summary, word_count, content, created_at, detailed_outline FROM chapter_history WHERE chapter_id = ? ORDER BY created_at DESC', req.params.chapterId)
  res.json(rows.map(({ content, ...row }) => ({ ...row, preview: content.replace(/\s+/g, ' ').slice(0, 120), fullContent: content })))
})

chaptersRouter.post('/api/chapters/:chapterId/history/:historyId/restore', (req, res) => {
  const chapter = sql.get<Record<string, unknown>>('SELECT * FROM chapters WHERE id = ?', req.params.chapterId)
  if (!chapter) return res.status(404).json({ error: '章节不存在。' })
  const version = sql.get<{ id: string; title: string; content: string; summary: string; detailed_outline?: string }>(
    'SELECT id, title, content, summary, detailed_outline FROM chapter_history WHERE id = ? AND chapter_id = ?', req.params.historyId, req.params.chapterId)
  if (!version) return res.status(404).json({ error: '历史版本不存在。' })
  const stamp = sql.now()
  db.transaction(() => {
    saveChapterHistory({ id: String(chapter.id), project_id: String(chapter.project_id), title: String(chapter.title), content: String(chapter.content), summary: String(chapter.summary ?? '') })
    sql.run(`UPDATE chapters SET title=?, content=?, summary=?, content_hash=?, analyzed_hash='', updated_at=? WHERE id=?`,
      version.title, version.content, version.summary, contentHash(version.content), stamp, req.params.chapterId)
    // 细纲随正文回到同一版本：快照里有细纲才覆盖（老快照无细纲时保持现状）
    if (version.detailed_outline !== undefined) {
      const existingOutline = sql.get<{ chapter_id: string }>('SELECT chapter_id FROM chapter_outlines WHERE chapter_id=?', req.params.chapterId)
      if (existingOutline) sql.run('UPDATE chapter_outlines SET content=?, updated_at=? WHERE chapter_id=?', version.detailed_outline, stamp, req.params.chapterId)
      else sql.run('INSERT INTO chapter_outlines (project_id, chapter_id, content, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', chapter.project_id, req.params.chapterId, version.detailed_outline, 'active', stamp, stamp)
    }
    // 恢复旧稿 = 正文回到旧版本：记忆重建 + analyzed_hash 清空（分析结果视为过期）
    rebuildChapterMemory(String(chapter.project_id), req.params.chapterId, version.title, version.content, version.summary)
    sql.run('UPDATE projects SET updated_at=? WHERE id=?', stamp, chapter.project_id)
  })()
  res.json(sql.get(chapterSelect('WHERE c.id = ?'), req.params.chapterId))
})

chaptersRouter.patch('/api/chapters/:chapterId/outline', (req, res) => {
  const chapter = sql.get<{ id: string; project_id: string; title: string; content: string; summary: string }>(
    'SELECT id,project_id,title,content,summary FROM chapters WHERE id=?', req.params.chapterId)
  if (!chapter) return res.status(404).json({ error: '章节不存在。' })
  const body = z.object({ content: z.string(), status: z.enum(['candidate', 'active', 'archived']).optional() }).parse(req.body)
  const current = sql.get<{ content: string }>('SELECT content FROM chapter_outlines WHERE chapter_id=?', chapter.id)
  const stamp = sql.now()
  db.transaction(() => {
    if (body.content !== (current?.content ?? '')) saveChapterHistory(chapter)
    sql.run(`INSERT INTO chapter_outlines VALUES (?, ?, NULL, ?, ?, ?, ?)
      ON CONFLICT(chapter_id) DO UPDATE SET content=excluded.content, status=excluded.status, updated_at=excluded.updated_at`,
    chapter.id, chapter.project_id, body.content, body.status ?? 'active', stamp, stamp)
  })()
  res.json(sql.get(chapterSelect('WHERE c.id=?'), req.params.chapterId))
})

chaptersRouter.patch('/api/chapters/:chapterId/mark', (req, res) => {
  const current = sql.get<{ id: string; project_id: string }>('SELECT id, project_id FROM chapters WHERE id = ?', req.params.chapterId)
  if (!current) return res.status(404).json({ error: '章节不存在。' })
  const body = z.object({ bookmarked: z.boolean().optional(), importance: z.enum(['normal', 'important', 'critical']).optional(), note: z.string().max(500).optional(), excluded: z.boolean().optional() }).parse(req.body)
  const existing = sql.get<{ bookmarked: number; importance: string; note: string; excluded: number }>('SELECT bookmarked, importance, note, excluded FROM chapter_marks WHERE chapter_id = ?', current.id)
  sql.run(`INSERT INTO chapter_marks (chapter_id, project_id, bookmarked, importance, note, excluded, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chapter_id) DO UPDATE SET bookmarked=excluded.bookmarked, importance=excluded.importance, note=excluded.note, excluded=excluded.excluded, updated_at=excluded.updated_at`,
  current.id, current.project_id, body.bookmarked === undefined ? existing?.bookmarked ?? 0 : Number(body.bookmarked), body.importance ?? existing?.importance ?? 'normal', body.note ?? existing?.note ?? '', body.excluded === undefined ? existing?.excluded ?? 0 : Number(body.excluded), sql.now())
  res.json(sql.get(chapterSelect('WHERE c.id = ?'), current.id))
})

chaptersRouter.patch('/api/chapters/:chapterId/volume', (req, res) => {
  const chapter = sql.get<{ project_id: string }>('SELECT project_id FROM chapters WHERE id=?', req.params.chapterId)
  if (!chapter) return res.status(404).json({ error: '章节不存在。' })
  const body = z.object({ volumeId: z.string(), orderIndex: z.number().int().nonnegative().optional() }).parse(req.body)
  const volume = sql.get<{ project_id: string }>('SELECT project_id FROM volumes WHERE id=?', body.volumeId)
  if (!volume || volume.project_id !== chapter.project_id) return res.status(400).json({ error: '目标卷无效。' })
  bindChapterToVolume(chapter.project_id, req.params.chapterId, body.volumeId)
  if (body.orderIndex !== undefined) sql.run('UPDATE chapter_volume_bindings SET order_index=? WHERE chapter_id=?', body.orderIndex, req.params.chapterId)
  // 移卷后按卷序重算全局 position：目录/导出/前后章/AI 截至本章保持同一阅读顺序
  reorderPositionsByVolume(chapter.project_id)
  res.json(sql.get(chapterSelect('WHERE c.id=?'), req.params.chapterId))
})

chaptersRouter.delete('/api/chapters/:chapterId', (req, res) => {
  const current = sql.get<{ project_id: string }>('SELECT project_id FROM chapters WHERE id = ?', req.params.chapterId)
  if (!current) return res.status(404).json({ error: '章节不存在。' })
  db.transaction(() => {
    removeChapterWithMemory(req.params.chapterId)
    const remaining = sql.all<{ id: string }>('SELECT id FROM chapters WHERE project_id = ? ORDER BY position, created_at', current.project_id)
    remaining.forEach((chapter, position) => sql.run('UPDATE chapters SET position=? WHERE id=?', position, chapter.id))
    sql.run('UPDATE projects SET updated_at=? WHERE id=?', sql.now(), current.project_id)
  })()
  res.status(204).end()
})

chaptersRouter.get('/api/chapters/:chapterId/precheck', (req, res) => {
  const chapter = sql.get<{ id: string }>('SELECT id FROM chapters WHERE id = ?', req.params.chapterId)
  if (!chapter) return res.status(404).json({ error: '章节不存在。' })
  res.json({ issues: precheckChapter(req.params.chapterId) })
})

chaptersRouter.post('/api/chapters/:chapterId/summary/rewrite', asyncRoute(async (req, res) => {
  const current = sql.get<{ id: string; project_id: string; title: string; content: string; summary: string; revision: number }>(
    'SELECT id, project_id, title, content, summary, revision FROM chapters WHERE id = ?', req.params.chapterId)
  if (!current) return res.status(404).json({ error: '章节不存在。' })
  if (req.body?.baseRevision !== undefined && req.body.baseRevision !== current.revision)
    return res.status(409).json({ error: '章节已修改，请刷新后重新生成摘要。' })
  if (current.content.replace(/\s/g, '').length < 40) return res.status(400).json({ error: '正文太短，先写一些内容再生成摘要。' })
  if (!getModelStatus().configured) {
    throw Object.assign(new Error('章节摘要重写需要模型 API；配置后可用。本地规则模式不会用截断冒充摘要。'), { status: 409, code: 'MODEL_REQUIRED' })
  }
  const signal = disconnectSignal(res)
  const summary = await summarizeWithModel(current.title, current.content, signal)
  signal.throwIfAborted()
  if (sql.get<{revision:number}>('SELECT revision FROM chapters WHERE id=?',current.id)?.revision!==current.revision) return res.status(409).json({error:'摘要生成期间正文已变化，请重新生成。',code:'VERSION_CONFLICT'})
  const stamp = sql.now()
  db.transaction(() => {
    sql.run('UPDATE chapters SET summary=?, updated_at=? WHERE id=?', summary, stamp, current.id)
    rebuildChapterMemory(current.project_id, current.id, current.title, current.content, summary)
    sql.run('UPDATE projects SET updated_at=? WHERE id=?', stamp, current.project_id)
  })()
  res.json(sql.get(chapterSelect('WHERE c.id = ?'), current.id))
}))
