import { readPolicy } from '../planning/planning-policy.ts'
import { chapterSubject, numberedTitle } from '../../shared/formats.ts'
import { Router } from 'express'
import { z } from 'zod'
import { db, sql } from '../core/db.ts'
import { getModelStatus } from '../core/ai.ts'
import { chapterOutlineMarkdown, decomposeOutline, matchPlanBeats, sameVolume, splitBook, splitVolume, type OutlineDecomposition, type PlanBeat, outlineDecompositionSchema } from '../planning/planner.ts'
import { asyncRoute, decodeRow, disconnectSignal, reorderPositionsByVolume, removeStalePlannedChapter, requireProject } from './helpers.ts'

const projectBeats = (id: string) => sql.all<PlanBeat>(
  `SELECT s.id,s.title,s.chapter_id,v.title AS volumeTitle FROM story_beats s
    LEFT JOIN chapter_volume_bindings b ON b.chapter_id=s.chapter_id
    LEFT JOIN volumes v ON v.id=COALESCE(b.volume_id,s.volume_id)
    WHERE s.project_id=? ORDER BY s.order_index,s.created_at`, id)

function writePlotlines(projectId: string, plotlines: OutlineDecomposition['plotlines'], stamp: string,
  result: { plotlines: number; events: number }) {
  const colors = ['#13766f', '#aa5a35', '#496982', '#8a6b38', '#665f91', '#47725a']
  plotlines.forEach((plotline, index) => {
    const existing = sql.get<{ id: string }>('SELECT id FROM plotlines WHERE project_id=? AND name=?', projectId, plotline.name)
    const plotlineId = existing?.id || sql.id()
    if (!existing) {
      sql.run('INSERT INTO plotlines (id,project_id,name,type,summary,color,status,created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', plotlineId, projectId, plotline.name, plotline.type, plotline.summary, plotline.color || colors[index % colors.length], 'active', stamp)
      result.plotlines += 1
    }
    plotline.events.forEach((event) => {
      const duplicate = sql.get('SELECT id FROM events WHERE project_id=? AND title=? AND summary=?', projectId, event.title, event.summary)
      if (duplicate) return
      const order = (sql.get<{ max: number }>('SELECT COALESCE(MAX(narrative_order), 0) max FROM events WHERE project_id=?', projectId)?.max ?? 0) + 1
      sql.run('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', sql.id(), projectId, event.title, event.summary, event.phase, order, 'planned', plotlineId, null, JSON.stringify(event.participants), event.location, event.cause, event.consequence, '{}', stamp, stamp)
      result.events += 1
    })
  })
}

function writePlannedChapter(projectId: string, chapterId: string, source: string | null,
  chapter: OutlineDecomposition['volumes'][number]['chapters'][number], title: string, number: number, stamp: string) {
  sql.run(`INSERT INTO chapters (id,project_id,title,position,status,summary,pov,target_words,created_at,updated_at)
    VALUES (?,?,?,?,'planned',?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,
    summary=excluded.summary,pov=excluded.pov,target_words=excluded.target_words,updated_at=excluded.updated_at`,
    chapterId, projectId, title, number - 1, chapter.summary, chapter.pov, chapter.targetWords, stamp, stamp)
  sql.run('INSERT OR IGNORE INTO chapter_marks (chapter_id,project_id,updated_at) VALUES (?,?,?)', chapterId, projectId, stamp)
  sql.run(`INSERT INTO chapter_outlines VALUES (?,?,?,?,'active',?,?) ON CONFLICT(chapter_id) DO UPDATE SET
    source_outline_id=excluded.source_outline_id,content=excluded.content,status='active',updated_at=excluded.updated_at`,
    chapterId, projectId, source, chapterOutlineMarkdown(chapter), stamp, stamp)
}

export const storyRouter = Router()

storyRouter.get('/api/projects/:projectId/plot', (req, res) => {
  requireProject(req.params.projectId)
  res.json({
    plotlines: sql.all('SELECT * FROM plotlines WHERE project_id = ? ORDER BY created_at', req.params.projectId),
    events: sql.all<Record<string, unknown>>('SELECT * FROM events WHERE project_id = ? ORDER BY narrative_order', req.params.projectId).map(decodeRow),
    foreshadowing: sql.all('SELECT * FROM foreshadowing WHERE project_id = ? ORDER BY created_at', req.params.projectId),
  })
})

storyRouter.get('/api/projects/:projectId/outlines', (req, res) => {
  requireProject(req.params.projectId)
  res.json(sql.all('SELECT * FROM story_outlines WHERE project_id=? ORDER BY version DESC, created_at DESC', req.params.projectId))
})

storyRouter.post('/api/projects/:projectId/outlines', (req, res) => {
  requireProject(req.params.projectId)
  const body = z.object({
    title: z.string().min(1).default('全书大纲'), content: z.string().regex(/\S/),
    parentId: z.string().nullable().optional(), sourcePrompt: z.string().default(''),
    status: z.enum(['candidate', 'current', 'archived']).default('candidate'),
  }).parse(req.body)
  const version = (sql.get<{ max: number }>('SELECT COALESCE(MAX(version), 0) max FROM story_outlines WHERE project_id=?', req.params.projectId)?.max ?? 0) + 1
  const outlineId = sql.id(); const stamp = sql.now()
  db.transaction(() => {
    if (body.status === 'current') sql.run("UPDATE story_outlines SET status='archived', updated_at=? WHERE project_id=? AND status='current'", stamp, req.params.projectId)
    sql.run('INSERT INTO story_outlines VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', outlineId, req.params.projectId, body.title, body.content, version, body.parentId ?? null, body.status, body.sourcePrompt, stamp, stamp)
  })()
  res.status(201).json(sql.get('SELECT * FROM story_outlines WHERE id=?', outlineId))
})

storyRouter.patch('/api/outlines/:outlineId', (req, res) => {
  const current = sql.get<Record<string, unknown>>('SELECT * FROM story_outlines WHERE id=?', req.params.outlineId)
  if (!current) return res.status(404).json({ error: '大纲版本不存在。' })
  const body = z.object({ title: z.string().min(1).optional(), content: z.string().regex(/\S/).optional(), status: z.enum(['candidate', 'current', 'archived']).optional() }).parse(req.body)
  const stamp = sql.now()
  db.transaction(() => {
    if (body.status === 'current') sql.run("UPDATE story_outlines SET status='archived', updated_at=? WHERE project_id=? AND status='current' AND id!=?", stamp, current.project_id, req.params.outlineId)
    sql.run('UPDATE story_outlines SET title=?, content=?, status=?, updated_at=? WHERE id=?', body.title ?? current.title, body.content ?? current.content, body.status ?? current.status, stamp, req.params.outlineId)
  })()
  res.json(sql.get('SELECT * FROM story_outlines WHERE id=?', req.params.outlineId))
})

storyRouter.post('/api/outlines/:outlineId/decompose', asyncRoute(async (req, res) => {
  const outline = sql.get<{ id: string; project_id: string; title: string; content: string }>('SELECT id, project_id, title, content FROM story_outlines WHERE id=?', req.params.outlineId)
  if (!outline) return res.status(404).json({ error: '大纲版本不存在。' })
  if (!getModelStatus().configured) throw Object.assign(new Error('需要先配置可用的模型 API，才能把大纲可靠地拆分为剧情线和章节细纲。'), { status: 409, code: 'MODEL_REQUIRED' })
  const project = requireProject(outline.project_id)
  const started = Date.now()
  const plan = await decomposeOutline({ planningPolicy: readPolicy(outline.project_id), projectName: String(project.name), premise: String(project.premise), outline: outline.content, format: String(project.format_type), beats: projectBeats(outline.project_id), lines: planningContext(outline.project_id).lines, signal: disconnectSignal(res) })
  res.json({ plan, elapsedMs: Date.now() - started, sourceOutline: { id: outline.id, title: outline.title } })
}))

storyRouter.post('/api/outlines/:outlineId/apply-decomposition', (req, res) => {
  const outline = sql.get<{ id: string; project_id: string }>('SELECT id, project_id FROM story_outlines WHERE id=?', req.params.outlineId)
  if (!outline) return res.status(404).json({ error: '大纲版本不存在。' })
  const plan = outlineDecompositionSchema.parse(req.body.plan)
  const stamp = sql.now()
  const result = { plotlines: 0, events: 0, volumes: 0, chapters: 0, skippedChapters: 0, removedStaleChapters: 0, removedVolumes: 0, removedTitles: [] as string[] }
  db.transaction(() => {
    // Only replace empty scaffolding. A short line of prose or a manually edited
    // outline is author work, even when the chapter still has planned status.
    const stalePlanned = sql.all<{ id: string; title: string }>(
      `SELECT id, title FROM chapters WHERE project_id=? AND status='planned' AND content=''
        AND NOT EXISTS (SELECT 1 FROM chapter_outlines o WHERE o.chapter_id=chapters.id AND o.updated_at<>chapters.updated_at AND o.updated_at<>o.created_at)
        AND NOT EXISTS (SELECT 1 FROM chapter_history h WHERE h.chapter_id=chapters.id)
        AND NOT EXISTS (SELECT 1 FROM story_beats b WHERE b.chapter_id=chapters.id)`, outline.project_id)
    const staleIds = new Set(stalePlanned.map((chapter) => chapter.id))
    const planVolumeTitles = new Set(plan.volumes.map((volume) => volume.title))
    const staleVolumeIds = new Set<string>()
    for (const volume of sql.all<{ id: string; title: string }>('SELECT id, title FROM volumes WHERE project_id=?', outline.project_id)) {
      if (!staleIds.size || plan.volumes.some(v => sameVolume(v.title, volume.title))) continue
      const bindings = sql.all<{ chapter_id: string }>('SELECT chapter_id FROM chapter_volume_bindings WHERE volume_id=?', volume.id)
      if (bindings.length && bindings.every((binding) => staleIds.has(binding.chapter_id))) staleVolumeIds.add(volume.id)
    }
    stalePlanned.forEach((chapter) => removeStalePlannedChapter(chapter.id))
    staleVolumeIds.forEach((volumeId) => sql.run('DELETE FROM volumes WHERE id=?', volumeId))

    result.removedStaleChapters = stalePlanned.length
    result.removedVolumes = staleVolumeIds.size
    result.removedTitles = stalePlanned.map((chapter) => chapter.title)

    writePlotlines(outline.project_id, plan.plotlines, stamp, result)
    const projectId = outline.project_id
    const format = String(requireProject(projectId).format_type)
    const matches = matchPlanBeats(plan, projectBeats(projectId))
    const existing = sql.all<{ id: string; title: string; editable: number }>(`SELECT c.id,c.title,
      (c.status='planned' AND c.content=''
        AND NOT EXISTS (SELECT 1 FROM chapter_outlines o WHERE o.chapter_id=c.id AND o.updated_at<>c.updated_at AND o.updated_at<>o.created_at)
        AND NOT EXISTS (SELECT 1 FROM chapter_history h WHERE h.chapter_id=c.id))
      AS editable FROM chapters c WHERE project_id=? ORDER BY position`, projectId)
    const used = new Set<string>()
    const volumes = sql.all<{ id: string; title: string }>('SELECT id,title FROM volumes WHERE project_id=? ORDER BY order_index', projectId)
    const usedVolumes = new Set<string>()
    const titles = new Set<string>()
    const reserved = new Set([...matches.values()].map(b => b.chapter_id))
    let number = 0
    plan.volumes.forEach((volume, volumeIndex) => {
      const available = volumes.filter(v => !usedVolumes.has(v.id))
      const row = available.find(v => v.title === volume.title)
        ?? available.find(v => sameVolume(v.title, volume.title))
        ?? (volumeIndex === 0 ? available.find(v =>
          ['第一卷','第一幕','主线第一章'].includes(v.title) && !planVolumeTitles.has(v.title)
          && !sql.get(`SELECT 1 FROM chapter_volume_bindings b JOIN chapters c ON b.chapter_id=c.id
            WHERE b.volume_id=? AND (c.status!='planned' OR c.content!='')`, v.id)) : undefined)
      const volumeId = row?.id ?? sql.id()
      usedVolumes.add(volumeId)
      sql.run(`INSERT INTO volumes VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        title=excluded.title,summary=excluded.summary,order_index=excluded.order_index,updated_at=excluded.updated_at`,
        volumeId, projectId, volume.title, volume.summary, volumeIndex, stamp, stamp)
      result.volumes += 1
      volume.chapters.forEach((chapter, index) => {
        number++
        const beat = matches.get(chapter)
        const subject = chapterSubject(chapter.title)
        // Preserve authored Chinese chapter headings. Renumber generated headings in plan order.
        const title = /^第[零〇一二三四五六七八九十百千万两]+章/.test(chapter.title)
          && (format === 'novel' || format === 'webnovel') && !titles.has(chapter.title)
          ? chapter.title : numberedTitle(format, number, chapter.title)
        titles.add(title)
        const available = existing.filter(c => !used.has(c.id) && (!reserved.has(c.id) || beat?.chapter_id === c.id))
        const previous = available.find(c => c.id === beat?.chapter_id && (c.editable || chapterSubject(c.title) === subject))
          ?? available.find(c => c.title === title || c.title === chapter.title)
          ?? available.find(c => subject && chapterSubject(c.title) === subject)
        const chapterId = previous?.id ?? sql.id()
        used.add(chapterId)
        if (previous && !previous.editable) {
          result.skippedChapters++
        } else {
          writePlannedChapter(projectId, chapterId, outline.id, chapter, title, number, stamp)
          result.chapters++
        }
        sql.run(`INSERT INTO chapter_volume_bindings VALUES (?,?,?) ON CONFLICT(chapter_id) DO UPDATE SET
          volume_id=excluded.volume_id,order_index=excluded.order_index`, chapterId, volumeId, index)
        if (beat) sql.run('UPDATE story_beats SET chapter_id=?,volume_id=?,updated_at=? WHERE id=?', chapterId, volumeId, stamp, beat.id)
      })
    })
    // Keep other chapters in relative order after the planned entries in their own volumes.
    volumes.filter(v => !usedVolumes.has(v.id)).forEach((v, i) =>
      sql.run('UPDATE volumes SET order_index=? WHERE id=?', plan.volumes.length + i, v.id))
    for (const volumeId of usedVolumes) {
      const rows = sql.all<{ chapter_id: string }>('SELECT chapter_id FROM chapter_volume_bindings WHERE volume_id=? ORDER BY order_index', volumeId)
      const others = rows.filter(r => !used.has(r.chapter_id))
      others.forEach((r, i) => sql.run('UPDATE chapter_volume_bindings SET order_index=? WHERE chapter_id=?', rows.length - others.length + i, r.chapter_id))
    }
    reorderPositionsByVolume(projectId)
    sql.run('UPDATE projects SET updated_at=? WHERE id=?', stamp, outline.project_id)
  })()
  res.status(201).json(result)
})

storyRouter.post('/api/projects/:projectId/plotlines', (req, res) => {
  requireProject(req.params.projectId)
  const body = z.object({ name: z.string().min(1), type: z.string().default('main'), summary: z.string().default(''), color: z.string().default('#13766f') }).parse(req.body)
  const itemId = sql.id()
  sql.run('INSERT INTO plotlines (id,project_id,name,type,summary,color,status,created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', itemId, req.params.projectId, body.name, body.type, body.summary, body.color, 'active', sql.now())
  res.status(201).json(sql.get('SELECT * FROM plotlines WHERE id = ?', itemId))
})

storyRouter.post('/api/projects/:projectId/events', (req, res) => {
  requireProject(req.params.projectId)
  const body = z.object({ title: z.string().min(1), summary: z.string().default(''), storyTime: z.string().default(''), status: z.string().default('planned'), plotlineId: z.string().nullable().optional(), chapterId: z.string().nullable().optional(), participants: z.array(z.string()).default([]), location: z.string().default(''), cause: z.string().default(''), consequence: z.string().default('') }).parse(req.body)
  const order = (sql.get<{ max: number }>('SELECT COALESCE(MAX(narrative_order), 0) max FROM events WHERE project_id = ?', req.params.projectId)?.max ?? 0) + 1
  const eventId = sql.id(); const stamp = sql.now()
  sql.run(`INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, eventId, req.params.projectId, body.title,
    body.summary, body.storyTime, order, body.status, body.plotlineId ?? null, body.chapterId ?? null, JSON.stringify(body.participants),
    body.location, body.cause, body.consequence, '{}', stamp, stamp)
  res.status(201).json(decodeRow(sql.get<Record<string, unknown>>('SELECT * FROM events WHERE id = ?', eventId)!))
})

storyRouter.patch('/api/events/:eventId', (req, res) => {
  const current = sql.get<Record<string, unknown>>('SELECT * FROM events WHERE id = ?', req.params.eventId)
  if (!current) return res.status(404).json({ error: '事件不存在。' })
  const body = z.object({ title: z.string().optional(), summary: z.string().optional(), storyTime: z.string().optional(), status: z.string().optional(), plotlineId: z.string().nullable().optional(), chapterId: z.string().nullable().optional(), participants: z.array(z.string()).optional(), location: z.string().optional(), cause: z.string().optional(), consequence: z.string().optional(), narrativeOrder: z.number().int().optional() }).parse(req.body)
  sql.run(`UPDATE events SET title=?, summary=?, story_time=?, status=?, plotline_id=?, chapter_id=?, participants=?, location=?, cause=?, consequence=?, narrative_order=?, updated_at=? WHERE id=?`,
    body.title ?? current.title, body.summary ?? current.summary, body.storyTime ?? current.story_time, body.status ?? current.status,
    body.plotlineId === undefined ? current.plotline_id : body.plotlineId, body.chapterId === undefined ? current.chapter_id : body.chapterId,
    body.participants ? JSON.stringify(body.participants) : current.participants, body.location ?? current.location, body.cause ?? current.cause,
    body.consequence ?? current.consequence, body.narrativeOrder ?? current.narrative_order, sql.now(), req.params.eventId)
  res.json(decodeRow(sql.get<Record<string, unknown>>('SELECT * FROM events WHERE id = ?', req.params.eventId)!))
})

storyRouter.post('/api/projects/:projectId/foreshadowing', (req, res) => {
  requireProject(req.params.projectId)
  const body = z.object({ title: z.string().min(1), setupChapterId: z.string().nullable().optional(), payoffChapterId: z.string().nullable().optional(), status: z.string().default('open'), notes: z.string().default('') }).parse(req.body)
  const itemId = sql.id()
  sql.run('INSERT INTO foreshadowing VALUES (?, ?, ?, ?, ?, ?, ?, ?)', itemId, req.params.projectId, body.title, body.setupChapterId ?? null, body.payoffChapterId ?? null, body.status, body.notes, sql.now())
  res.status(201).json(sql.get('SELECT * FROM foreshadowing WHERE id = ?', itemId))
})

type Volume = { id: string; project_id: string; order_index: number; title: string; summary: string; updated_at: string }
const conflict = () => Object.assign(new Error('大纲、分卷或章节已变化，未写入。请刷新后重试。'), { status: 409 })

function planningContext(projectId: string) {
  if (!getModelStatus().configured) throw Object.assign(new Error('请先在设置中配置模型，再拆分细纲。'), { status: 409 })
  const project = requireProject(projectId)
  const book = sql.get<{ id: string; content: string }>(
    "SELECT id,content FROM story_outlines WHERE project_id=? AND status='current'", projectId)
  const lines = sql.all<{ name: string }>("SELECT name FROM plotlines WHERE project_id=? ORDER BY type='main' DESC,created_at", projectId)
  return {
    planningPolicy: readPolicy(projectId), bookId: book?.id, outline: book?.content ?? '', lines: lines.map(l => l.name),
    name: String(project.name), premise: String(project.premise), format: String(project.format_type),
  }
}

storyRouter.post('/api/outlines/:outlineId/split-volumes', asyncRoute(async (req, res) => {
  const book = sql.get<{ project_id: string }>('SELECT project_id FROM story_outlines WHERE id=?', req.params.outlineId)
  if (!book) return res.status(404).json({ error: '大纲不存在。' })
  const projectId = book.project_id
  const signal = disconnectSignal(res)
  const full = req.body?.includeChapters === true
  const snapshot = () => ({
    context: planningContext(projectId),
    volumes: sql.all<Volume>('SELECT * FROM volumes WHERE project_id=? ORDER BY order_index', projectId),
  })
  const before = snapshot()
  if (before.context.bookId !== req.params.outlineId) return res.status(409).json({ error: '请先采用此大纲版本。' })
  const plan = await splitBook({ ...before.context, signal })
  const result = { volumes: plan.volumes.length, plotlines: 0, events: 0, chapters: 0, skippedChapters: 0, beats: 0 }
  const remaining = new Set(before.volumes)
  const targets = plan.volumes.map((item, i) => {
    const row = [...remaining].find(v => v.title === item.title)
      ?? [...remaining].find(v => sameVolume(v.title, item.title)) ??
      (i === 0 && before.volumes.length === 1 && !before.volumes[0].summary &&
        ['第一卷','第一幕','主线第一章'].includes(before.volumes[0].title) &&
        !plan.volumes.some(v => v.title === before.volumes[0].title) ? before.volumes[0] : undefined)
    if (row) remaining.delete(row)
    return { item, id: row?.id ?? sql.id() }
  })
  // Persist the directory first so even a failed volume has a retry target.
  signal.throwIfAborted()
  db.transaction(() => {
    if (JSON.stringify(snapshot()) !== JSON.stringify(before)) throw conflict()
    const stamp = sql.now()
    writePlotlines(projectId, plan.plotlines, stamp, result)
    targets.forEach(({ item, id }, i) => {
      sql.run(`INSERT INTO volumes VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        title=excluded.title,summary=excluded.summary,order_index=excluded.order_index,updated_at=excluded.updated_at`,
        id, projectId, item.title, item.summary, i, stamp, stamp)
    })
    // Never discard unmatched volumes or move chapters between volumes.
    let index = plan.volumes.length
    for (const v of remaining) sql.run('UPDATE volumes SET order_index=? WHERE id=?', index++, v.id)
    reorderPositionsByVolume(projectId)
    sql.run('UPDATE projects SET updated_at=? WHERE id=?', stamp, projectId)
  })()
  const failedVolumes = []
  if (full) {
    const planned = targets.map(({ id, item }) => ({ item, initial: volumeSnapshot(id) }))
    let context = planningContext(projectId)
    let missingPositions = 0
    for (const { item, initial } of planned) {
      signal.throwIfAborted()
      try {
        // Earlier writes can introduce new plotlines. Other edits invalidate the snapshot.
        const current = { ...initial, context }
        if (JSON.stringify(volumeSnapshot(initial.volume.id)) !== JSON.stringify(current)) throw conflict()
        const counts = await splitAndSaveVolume(current, signal, item, missingPositions)
        result.chapters += counts.chapters
        result.beats += counts.beats
        result.skippedChapters += counts.skippedChapters
        context = planningContext(projectId)
      } catch (error) {
        signal.throwIfAborted()
        failedVolumes.push({ id: initial.volume.id, title: item.title, error: (error as Error).message })
        // Reserve chapter numbers for a retry of a missing middle volume.
        missingPositions += Math.max(0, (item.chapterCount ?? 0) - initial.chapters.length)
      }
    }
  }
  res.json({ ...result, failedVolumes })
}))

function volumeSnapshot(volumeId: string) {
  const volume = sql.get<Volume>('SELECT * FROM volumes WHERE id=?', volumeId)
  if (!volume) throw Object.assign(new Error('分卷不存在。'), { status: 404 })
  const projectId = volume.project_id
  const chapters = sql.all<{ id: string; title: string; editable: number }>(`SELECT c.id,c.title,c.updated_at,c.revision,
    o.updated_at outline_stamp,(c.content='' AND (c.status='planned' OR
        (c.status='draft' AND o.chapter_id IS NULL AND c.summary='' AND c.pov=''))
      AND NOT EXISTS (SELECT 1 FROM chapter_history h WHERE h.chapter_id=c.id)
      AND (o.chapter_id IS NULL OR (o.updated_at=c.updated_at AND (o.source_outline_id IS NOT NULL OR
        EXISTS (SELECT 1 FROM story_beats sb WHERE sb.chapter_id=c.id AND
          (json_extract(sb.format_meta,'$.createdChapterId')=c.id OR json_extract(sb.format_meta,'$.splitStamp')=o.updated_at))))))
      AS editable FROM chapters c JOIN chapter_volume_bindings b ON b.chapter_id=c.id
    LEFT JOIN chapter_outlines o ON o.chapter_id=c.id WHERE c.project_id=? AND b.volume_id=? ORDER BY b.order_index`, projectId, volumeId)
  const beats = sql.all<PlanBeat & { generated: number }>(`SELECT s.id,s.title,s.chapter_id,s.updated_at,
    (json_extract(s.format_meta,'$.splitStamp')=s.updated_at AND s.status='planned') generated
    FROM story_beats s LEFT JOIN chapter_volume_bindings b ON b.chapter_id=s.chapter_id
    WHERE s.project_id=? AND (b.volume_id=? OR (s.chapter_id IS NULL AND s.volume_id=?)) ORDER BY s.order_index`,
    projectId, volumeId, volumeId)
  const lastVolume = sql.get<{ id: string }>('SELECT id FROM volumes WHERE project_id=? ORDER BY order_index DESC,id DESC LIMIT 1', projectId)
  return { volume, chapters, beats, finalVolume: lastVolume?.id === volumeId, context: planningContext(projectId) }
}

storyRouter.post('/api/volumes/:volumeId/split-chapters', asyncRoute(async (req, res) => {
  res.json(await splitAndSaveVolume(volumeSnapshot(String(req.params.volumeId)), disconnectSignal(res)))
}))

async function splitAndSaveVolume(before: ReturnType<typeof volumeSnapshot>, signal: AbortSignal,
  volume: Parameters<typeof splitVolume>[1] = before.volume, missingPositions = 0) {
  const volumeId = before.volume.id
  // Read the prior ending only after the previous queued write has committed.
  const ending = sql.get<{ state: string }>(`SELECT COALESCE(NULLIF(s.turn,''),c.summary) state FROM volumes v
    JOIN chapter_volume_bindings b ON b.volume_id=v.id JOIN chapters c ON c.id=b.chapter_id
    LEFT JOIN story_beats s ON s.chapter_id=c.id
    WHERE v.project_id=? AND v.order_index=(SELECT MAX(order_index) FROM volumes WHERE project_id=? AND order_index<?)
    ORDER BY b.order_index DESC, s.order_index DESC LIMIT 1`,
    before.volume.project_id, before.volume.project_id, before.volume.order_index)
  const plan = await splitVolume({ ...before.context, signal }, { ...volume, finalVolume: before.finalVolume, previousVolumeExit: ending?.state },
    before.chapters, before.beats)
  signal.throwIfAborted()
  const result = { chapters: 0, skippedChapters: 0, beats: 0 }
  db.transaction(() => {
    if (JSON.stringify(volumeSnapshot(volumeId)) !== JSON.stringify(before)) throw conflict()
    const stamp = sql.now()
    writeVolumeChapters(before, plan, result, stamp, missingPositions)
    reorderPositionsByVolume(before.volume.project_id)
    sql.run('UPDATE projects SET updated_at=? WHERE id=?', stamp, before.volume.project_id)
  })()
  return result
}

function writeVolumeChapters(before: ReturnType<typeof volumeSnapshot>, plan: Awaited<ReturnType<typeof splitVolume>>,
  result: { chapters: number; skippedChapters: number; beats: number }, stamp: string, missingPositions: number) {
  const { volume, chapters, beats, context } = before
  const { id: volumeId, project_id: projectId } = volume
  const used = new Set<string>()
  const linked = new Set<string>()
  const offset = sql.get<{ n: number }>(`SELECT COUNT(*) n FROM chapter_volume_bindings b JOIN volumes v ON b.volume_id=v.id
    WHERE v.project_id=? AND v.order_index < (SELECT order_index FROM volumes WHERE id=?)`, projectId, volumeId)!.n
  let beatOrder = sql.get<{ n: number }>('SELECT COALESCE(MAX(order_index),-1)+1 n FROM story_beats WHERE project_id=?', projectId)!.n
  plan.chapters.forEach((chapter, index) => {
    const subject = chapterSubject(chapter.title)
    const match = beats.find(b => b.id === chapter.beatId)
    if (chapter.beatId && !match) throw conflict()
    const requestedId = chapter.chapterId || match?.chapter_id
    const previous = requestedId ? chapters.find(c => c.id === requestedId)
      : chapters.find(c => !used.has(c.id) && chapterSubject(c.title) === subject)
    if ((requestedId && !previous) || (previous && used.has(previous.id)) ||
        (match?.chapter_id && match.chapter_id !== previous?.id)) throw conflict()
    const id = previous?.id ?? sql.id()
    used.add(id)
    const beat = match ?? beats.find(b => b.chapter_id === id) ??
      beats.find(b => !b.chapter_id && !linked.has(b.id) && chapterSubject(b.title) === subject)
    if (beat && linked.has(beat.id)) throw conflict()
    if (beat) linked.add(beat.id)
    const number = offset + missingPositions + index + 1
    if (previous && !previous.editable) {
      result.skippedChapters++
    } else {
      writePlannedChapter(projectId, id, context.bookId ?? null, chapter,
        numberedTitle(context.format, number, chapter.title), number, stamp)
      result.chapters++
    }
    sql.run(`INSERT INTO chapter_volume_bindings VALUES (?,?,?) ON CONFLICT(chapter_id) DO UPDATE SET
      order_index=excluded.order_index`, id, volumeId, index)
    if (beat && (!beat.generated || (previous && !previous.editable))) {
      if (!beat.chapter_id) sql.run('UPDATE story_beats SET chapter_id=?,volume_id=?,updated_at=? WHERE id=?', id, volumeId, stamp, beat.id)
      return
    }
    if (previous && !previous.editable) return
    const lineName = chapter.plotlineNames.find(n => n.trim()) || context.lines[0] || '主线'
    let lineId = sql.get<{ id: string }>('SELECT id FROM plotlines WHERE project_id=? AND name=?', projectId, lineName)?.id
    if (!lineId) {
      lineId = sql.id()
      sql.run("INSERT INTO plotlines (id,project_id,name,type,summary,color,status,created_at) VALUES (?,?,?,?,'','#13766f','active',?)", lineId, projectId, lineName,
        context.lines.length ? 'subplot' : 'main', stamp)
      context.lines.push(lineName)
    }
    const scenes = chapter.scenes
    sql.run(`INSERT INTO story_beats (id,project_id,plotline_id,chapter_id,volume_id,title,order_index,goal,conflict,turn,
      can_write,secret_constraints,target_reader_effect,format_meta,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET plotline_id=excluded.plotline_id,
      chapter_id=excluded.chapter_id,volume_id=excluded.volume_id,title=excluded.title,goal=excluded.goal,
      conflict=excluded.conflict,turn=excluded.turn,can_write=excluded.can_write,secret_constraints=excluded.secret_constraints,
      target_reader_effect=excluded.target_reader_effect,format_meta=excluded.format_meta,updated_at=excluded.updated_at`,
      beat?.id ?? sql.id(), projectId, lineId, id, volumeId, chapter.title, beatOrder++,
      chapter.purpose || scenes[0].objective || chapter.summary, scenes.map(s => s.obstacle).filter(Boolean).join('；'),
      chapter.exitState || scenes.at(-1)!.turn, JSON.stringify(chapter.canWrite ?? scenes.map(s => s.information).filter(Boolean)),
      JSON.stringify(chapter.secretConstraints ?? []), JSON.stringify(chapter.targetReaderEffect ?? {}),
      JSON.stringify({ splitStamp: stamp }), stamp, stamp)
    result.beats++
  })
  chapters.filter(c => !used.has(c.id)).forEach((c, i) =>
    sql.run('UPDATE chapter_volume_bindings SET order_index=? WHERE chapter_id=?', plan.chapters.length + i, c.id))
}
