import { repairOutline, repairRequest } from '../super-agent/auto-repair.ts'
import { readPolicy } from '../planning/planning-policy.ts'
import { ledgerKeys } from '../../shared/planning.ts'
import { isTransient } from '../../shared/transient.ts'
import { chatCompletionStream, fastJsonCompletion } from '../core/ai.ts'
import { readerSchema } from '../super-agent/reader-schema.ts'
import { buildGenreContract, validateGenreAlignment } from '../formats/genre-guard.ts'
import { contentHash, disconnectSignal, requireProject } from './helpers.ts'
import multer from 'multer'
import { extractText } from '../io/importer.ts'
import { creationInput, oneClick, undoAdditions } from '../planning/one-click.ts'
import { storedFormats } from '../../shared/formats.ts'
import express from 'express'
import { z } from 'zod'
import { createNumberedChapter, type BeatOutline } from '../planning/beat-chapters.ts'
import { db, sql } from '../core/db.ts'
import { getFormatProfile, listFormatProfiles } from '../formats/formats.ts'
import {
  coarseToFineRoute,
  scanForeshadowingHealth,
} from '../memory/memory-graph.ts'
import { attachReaderSnapshot, commitSceneResult, readDraft, runSuperAgentSceneStream } from '../super-agent/writer-reader.ts'

export const v2Router = express.Router()

const wrap = (fn: express.RequestHandler): express.RequestHandler => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next)

const referenceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } })

v2Router.post('/api/v2/reference', (req, res) => {
  referenceUpload.single('file')(req, res, async error => {
    if (error || !req.file || !/\.(txt|md|docx)$/i.test(req.file.originalname))
      return res.status(400).json({ error: '请选择 5 MB 以内的 TXT、MD 或 DOCX 文件。' })
    try {
      const text = (await extractText(req.file)).trim()
      if (!text) return res.status(400).json({ error: '参考文件没有可用文字。' })
      res.json({ reference: text.slice(0, 12000), truncated: text.length > 12000 })
    } catch {
      res.status(400).json({ error: '无法读取参考文件，请检查内容和格式。' })
    }
  })
})

for (const scope of ['bootstrap', 'beats', 'world'] as const) {
  v2Router.post(`/api/v2/projects/:projectId/one-click-${scope}`, wrap(async (req, res) => {
    res.json(await oneClick(String(req.params.projectId), scope, creationInput.parse(req.body ?? {}), disconnectSignal(res)))
  }))
}

v2Router.post('/api/v2/projects/:projectId/one-click-undo', (req, res) => {
  const { undoId, entities, beats } = z.object({
    undoId: z.string().min(1), entities: z.array(z.string()).max(20), beats: z.array(z.string()).max(15),
  }).parse(req.body)
  undoAdditions(req.params.projectId, undoId, entities, beats)
  res.json({ ok: true })
})

v2Router.patch('/api/plotlines/:id', wrap((req, res) => {
  const body = z.object({
    name: z.string().trim().min(1), summary: z.string(),
    type: z.string().trim().min(1).optional(), status: z.string().trim().min(1).optional(),
    priority: z.enum(['high', 'normal', 'low']).optional(),
  }).parse(req.body)
  const update = sql.run(`UPDATE plotlines SET name=?,summary=?,type=COALESCE(?,type),
    status=COALESCE(?,status),priority=COALESCE(?,priority) WHERE id=?`,
    body.name, body.summary, body.type ?? null, body.status ?? null, body.priority ?? null, req.params.id)
  if (!update.changes) return res.status(404).json({ error: '故事线不存在。' })
  res.json({ ok: true })
}))

// Creative suggestions are reviewed by the author. They are not evidence-backed artifacts.
function planningContext(id: string) {
  const project = requireProject(id)
  const premise = String(project.premise || '')
  const contract = buildGenreContract(String(project.format_type), String(project.genre), premise)
  const outline = sql.get<{ content: string }>(
    "SELECT content FROM story_outlines WHERE project_id=? AND status='current'", id)
  const events = sql.all('SELECT title,substr(summary,1,180) summary FROM events WHERE project_id=? ORDER BY narrative_order DESC LIMIT 6', id)
  const context = JSON.stringify({ name: project.name, premise: premise.slice(0, 2400),
    outline: outline?.content.slice(0, 5000), events: events.reverse(), contract })
  return { context, contract }
}

const phrase = z.string().trim().min(1)
const directionList = z.array(z.object({
  title: phrase, advances: phrase, cost: phrase, relation: phrase, novel: z.array(phrase).default([]),
})).length(3).refine(rows => new Set(rows.map(row => row.title)).size === 3)

v2Router.post('/api/v2/projects/:projectId/plot-directions', wrap(async (req, res) => {
  const { context, contract } = planningContext(String(req.params.projectId))
  const { instruction } = z.object({ instruction: z.string().max(1000).default('') }).parse(req.body ?? {})
  const { text } = await fastJsonCompletion(
    '你是剧情编辑。遵守体裁和原作设定，构思三个互不相同的下一场剧情方向。每项一句短句，新增设定仅列为提议。只输出 JSON 对象。',
    `返回 {"directions":[{"title":"方向名","advances":"具体推进","cost":"代价","relation":"关系变化","novel":["新提议"]}]}，数组必须正好三项。\n作品资料：${context}\n作者偏好：${instruction}`,
    { signal: disconnectSignal(res), maxTokens: 1100, timeoutMs: 30000 })
  let parsed
  try { parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')) } catch { /* validated below */ }
  const result = directionList.safeParse(Array.isArray(parsed) ? parsed : parsed?.directions)
  if (!result.success) return res.status(422).json({ error: '这次没能整理出三个完整方向。请换一批，或补充剧情偏好。' })
  const check = validateGenreAlignment(JSON.stringify(result.data), contract, 'beats')
  if (!check.passed) return res.status(422).json({ error: '方向与作品设定不符。' + check.repairInstructions })
  res.json({ directions: result.data })
}))

v2Router.post('/api/v2/projects/:projectId/plot-draft-stream', wrap(async (req, res) => {
  const { context, contract } = planningContext(String(req.params.projectId))
  const { prompt } = z.object({ prompt: phrase.max(60000) }).parse(req.body)
  const signal = disconnectSignal(res)
  res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' })
  res.flushHeaders()
  try {
    for await (const chunk of chatCompletionStream([
      { role: 'system', content: '你是剧情编辑。只写供作者审阅的创作草案。遵循下列作品资料和体裁约束：' + context },
      { role: 'user', content: prompt },
    ], { signal, maxTokens: 3000 })) {
      if (chunk.type === 'done') {
        const check = validateGenreAlignment(chunk.text, contract, 'beats')
        if (!check.passed) throw new Error('草案与作品设定不符。' + check.repairInstructions)
      }
      res.write(`data: ${JSON.stringify({ type: chunk.type, text: chunk.text })}\n\n`)
    }
  } catch (error) {
    if (!signal.aborted) res.write(`data: ${JSON.stringify({ type: 'error', message: (error as Error).message })}\n\n`)
  } finally { res.end() }
}))

v2Router.post('/api/v2/genre-check', (req, res) => {
  const input = z.object({
    projectId: z.string().min(1).optional(),
    formatType: z.enum(storedFormats).optional(),
    genreTags: z.union([z.string(), z.array(z.string())]).default([]),
    premise: z.string().default(''),
    contentText: z.string().trim().min(1).max(200000),
    scope: z.enum(['full', 'scene', 'world', 'beats', 'bootstrap']).default('full'),
  }).parse(req.body)
  if (!input.projectId && !input.formatType) return res.status(400).json({ error: '请指定项目或体裁。' })
  const project = input.projectId && requireProject(input.projectId)
  const contract = project
    ? buildGenreContract(String(project.format_type), String(project.genre), String(project.premise))
    : buildGenreContract(input.formatType!, input.genreTags, input.premise)
  res.json({ contract, ...validateGenreAlignment(input.contentText, contract, input.scope) })
})

v2Router.get('/api/v2/formats', (_req, res) => {
  res.json({ formats: listFormatProfiles('long') })
})

v2Router.patch('/api/projects/:projectId/format', wrap((req, res) => {
  const body = z.object({ formatType: z.enum(storedFormats) }).parse(req.body)
  const existing = sql.get('SELECT id FROM projects WHERE id = ?', req.params.projectId)
  if (!existing) return res.status(404).json({ error: '项目不存在。' })
  sql.run('UPDATE projects SET format_type = ?, updated_at = ? WHERE id = ?', body.formatType, sql.now(), req.params.projectId)
  res.json({ ok: true, formatType: body.formatType, profile: getFormatProfile(body.formatType) })
}))

// Storyline Beats CRUD
v2Router.get('/api/projects/:projectId/beats', wrap((req, res) => {
  const rows = sql.all('SELECT * FROM story_beats WHERE project_id = ? ORDER BY order_index ASC, created_at ASC', req.params.projectId)
  res.json({ beats: rows })
}))

function chapterVolume(projectId: string, chapterId: string) {
  const chapter = sql.get<{ volume_id: string | null }>(`SELECT b.volume_id FROM chapters c
    LEFT JOIN chapter_volume_bindings b ON b.chapter_id=c.id WHERE c.id=? AND c.project_id=?`, chapterId, projectId)
  if (!chapter) throw Object.assign(new Error('章节不存在或不属于当前项目。'), { status: 400 })
  return chapter.volume_id
}

v2Router.post('/api/projects/:projectId/beats', wrap((req, res) => {
  const body = z.object({
    title: z.string().min(1),
    plotlineId: z.string().nullable().optional(),
    chapterId: z.string().nullable().optional(),
    volumeId: z.string().nullable().optional(),
    beatType: z.string().default('rising'),
    orderIndex: z.number().int().optional(),
    storyTick: z.number().int().nullable().optional(),
    goal: z.string().default(''),
    conflict: z.string().default(''),
    turn: z.string().default(''),
    povEntityId: z.string().default(''),
    participants: z.array(z.string()).default([]),
    location: z.string().default(''),
    canWrite: z.array(z.string()).default([]),
    secretConstraints: z.array(z.string()).default([]),
    targetReaderEffect: z.record(z.string(), z.unknown()).default({}),
    foreshadowingActions: z.array(z.record(z.string(), z.unknown())).default([]),
    formatMeta: z.record(z.string(), z.unknown()).default({}),
  }).parse(req.body)

  const id = sql.id()
  const stamp = sql.now()
  if (body.volumeId && !sql.get('SELECT id FROM volumes WHERE id=? AND project_id=?', body.volumeId, req.params.projectId))
    return res.status(400).json({ error: '分卷不属于当前项目。' })
  const nextOrder = body.orderIndex ?? ((sql.get<{ n: number }>('SELECT COUNT(*) n FROM story_beats WHERE project_id = ?', req.params.projectId)?.n ?? 0))
  sql.run(
    `INSERT INTO story_beats (
      id, project_id, plotline_id, chapter_id, volume_id, title, beat_type, order_index, story_tick, status,
      goal, conflict, turn, pov_entity_id, participants, location, can_write, secret_constraints,
      target_reader_effect, foreshadowing_actions, format_meta, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    req.params.projectId,
    body.plotlineId ?? null,
    body.chapterId ?? null,
    body.chapterId ? chapterVolume(String(req.params.projectId), body.chapterId) : body.volumeId ?? null,
    body.title,
    body.beatType,
    nextOrder,
    body.storyTick ?? null,
    body.goal,
    body.conflict,
    body.turn,
    body.povEntityId,
    JSON.stringify(body.participants),
    body.location,
    JSON.stringify(body.canWrite),
    JSON.stringify(body.secretConstraints),
    JSON.stringify(body.targetReaderEffect),
    JSON.stringify(body.foreshadowingActions),
    JSON.stringify(body.formatMeta),
    stamp,
    stamp,
  )
  res.status(201).json(sql.get('SELECT * FROM story_beats WHERE id = ?', id))
}))

v2Router.post('/api/projects/:projectId/beats/:beatId/chapter', (req, res) => {
  const { projectId, beatId } = req.params
  const project = requireProject(projectId)
  const chapterId = db.transaction(() => {
    const beat = sql.get<BeatOutline & { chapter_id: string | null; volume_id: string | null }>(
      'SELECT * FROM story_beats WHERE id=? AND project_id=?', beatId, projectId)
    if (!beat) throw Object.assign(new Error('节拍不存在。'), { status: 404 })
    if (beat.chapter_id) return beat.chapter_id
    const stamp = sql.now()
    if (beat.volume_id && !sql.get('SELECT id FROM volumes WHERE id=? AND project_id=?', beat.volume_id, projectId))
      throw Object.assign(new Error('分卷不存在。'), { status: 409 })
    const created = createNumberedChapter(projectId, String(project.format_type), beat, stamp, undefined, beat.volume_id)
    sql.run('UPDATE story_beats SET chapter_id=?,volume_id=?,updated_at=? WHERE id=?', created.chapterId, created.volumeId, stamp, beatId)
    sql.run('UPDATE projects SET updated_at=? WHERE id=?', stamp, projectId)
    return created.chapterId
  })()
  res.json({ chapterId })
})

v2Router.patch('/api/beats/:beatId', wrap((req, res) => {
  const current = sql.get<Record<string, unknown>>('SELECT * FROM story_beats WHERE id = ?', req.params.beatId)
  if (!current) return res.status(404).json({ error: '节拍不存在。' })
  const body = z.object({
    title: z.string().optional(),
    plotlineId: z.string().nullable().optional(),
    chapterId: z.string().nullable().optional(),
    beatType: z.string().optional(),
    orderIndex: z.number().int().optional(),
    storyTick: z.number().int().nullable().optional(),
    status: z.enum(['planned', 'drafting', 'verified', 'done', 'conflict']).optional(),
    goal: z.string().optional(),
    conflict: z.string().optional(),
    turn: z.string().optional(),
    povEntityId: z.string().optional(),
    participants: z.array(z.string()).optional(),
    location: z.string().optional(),
    canWrite: z.array(z.string()).optional(),
    secretConstraints: z.array(z.string()).optional(),
    targetReaderEffect: z.record(z.string(), z.unknown()).optional(),
    foreshadowingActions: z.array(z.record(z.string(), z.unknown())).optional(),
    formatMeta: z.record(z.string(), z.unknown()).optional(),
  }).parse(req.body)

  sql.run(
    `UPDATE story_beats SET
      title = ?, plotline_id = ?, chapter_id = ?, volume_id = ?, beat_type = ?, order_index = ?, story_tick = ?, status = ?,
      goal = ?, conflict = ?, turn = ?, pov_entity_id = ?, participants = ?, location = ?,
      can_write = ?, secret_constraints = ?, target_reader_effect = ?, foreshadowing_actions = ?, format_meta = ?, updated_at = ?
     WHERE id = ?`,
    body.title ?? current.title,
    body.plotlineId !== undefined ? body.plotlineId : current.plotline_id,
    body.chapterId !== undefined ? body.chapterId : current.chapter_id,
    body.chapterId === undefined ? current.volume_id : body.chapterId ? chapterVolume(String(current.project_id), body.chapterId) : null,
    body.beatType ?? current.beat_type,
    body.orderIndex ?? current.order_index,
    body.storyTick !== undefined ? body.storyTick : current.story_tick,
    body.status ?? current.status,
    body.goal ?? current.goal,
    body.conflict ?? current.conflict,
    body.turn ?? current.turn,
    body.povEntityId ?? current.pov_entity_id,
    body.participants ? JSON.stringify(body.participants) : current.participants,
    body.location ?? current.location,
    body.canWrite ? JSON.stringify(body.canWrite) : current.can_write,
    body.secretConstraints ? JSON.stringify(body.secretConstraints) : current.secret_constraints,
    body.targetReaderEffect ? JSON.stringify(body.targetReaderEffect) : current.target_reader_effect,
    body.foreshadowingActions ? JSON.stringify(body.foreshadowingActions) : current.foreshadowing_actions,
    body.formatMeta ? JSON.stringify(body.formatMeta) : current.format_meta,
    sql.now(),
    req.params.beatId,
  )
  res.json(sql.get('SELECT * FROM story_beats WHERE id = ?', req.params.beatId))
}))

v2Router.delete('/api/beats/:beatId', wrap((req, res) => {
  sql.run('DELETE FROM story_beats WHERE id = ?', req.params.beatId)
  res.json({ ok: true })
}))

// Project Foreshadowing Ledger + Health Alerts
v2Router.get('/api/projects/:projectId/foreshadowing-v2', wrap((req, res) => {
  const rows = sql.all(
    `SELECT f.*, COALESCE(m.stage, 'idea') stage, COALESCE(m.author_truth, '') author_truth,
            COALESCE(m.target_reader_effect, '') target_reader_effect,
            COALESCE(m.actual_reader_salience, 'none') actual_reader_salience,
            COALESCE(m.misdirection_plan, '') misdirection_plan,
            COALESCE(m.evidence_refs, '[]') evidence_refs,
            COALESCE(m.payoff_prerequisites, '[]') payoff_prerequisites,
            COALESCE(m.last_mentioned_position, -1) last_mentioned_position
     FROM foreshadowing f LEFT JOIN foreshadowing_meta m ON m.foreshadowing_id = f.id
     WHERE f.project_id = ? ORDER BY f.created_at DESC`,
    req.params.projectId,
  )
  const maxPos = sql.get<{ m: number }>('SELECT COALESCE(MAX(position), 0) m FROM chapters WHERE project_id = ?', req.params.projectId)?.m ?? 0
  const alerts = scanForeshadowingHealth(String(req.params.projectId), maxPos)
  res.json({ items: rows, alerts, stages: readPolicy(String(req.params.projectId)).foreshadowingStages })
}))

v2Router.patch('/api/foreshadowing/:id/meta', wrap((req, res) => {
  const body = z.object({
    title: z.string().trim().min(1).optional(),
    stage: z.string().trim().min(1).max(60).optional(),
    authorTruth: z.string().optional(),
    targetReaderEffect: z.string().optional(),
    actualReaderSalience: z.enum(['none', 'low', 'medium', 'high', 'spoiled']).optional(),
    misdirectionPlan: z.string().optional(),
    payoffPrerequisites: z.array(z.string()).optional(),
  }).parse(req.body)

  const clue = sql.get<{ project_id: string }>('SELECT project_id FROM foreshadowing WHERE id=?', req.params.id)
  if (!clue) return res.status(404).json({ error: '伏笔已不存在。' })
  const policy = readPolicy(clue.project_id)
  const keys = ledgerKeys(policy)
  if (body.stage && !keys.includes(body.stage)) return res.status(400).json({ error: '请使用当前规划规则中的伏笔阶段。' })
  const existing = sql.get<Record<string, unknown>>('SELECT * FROM foreshadowing_meta WHERE foreshadowing_id = ?', req.params.id)
  const stamp = sql.now()
  sql.run(
    `INSERT INTO foreshadowing_meta (
      foreshadowing_id, stage, author_truth, target_reader_effect, actual_reader_salience, misdirection_plan, payoff_prerequisites, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(foreshadowing_id) DO UPDATE SET
      stage = excluded.stage,
      author_truth = excluded.author_truth,
      target_reader_effect = excluded.target_reader_effect,
      actual_reader_salience = excluded.actual_reader_salience,
      misdirection_plan = excluded.misdirection_plan,
      payoff_prerequisites = excluded.payoff_prerequisites,
      updated_at = excluded.updated_at`,
    req.params.id,
    body.stage ?? existing?.stage ?? 'idea',
    body.authorTruth ?? existing?.author_truth ?? '',
    body.targetReaderEffect ?? existing?.target_reader_effect ?? '',
    body.actualReaderSalience ?? existing?.actual_reader_salience ?? 'none',
    body.misdirectionPlan ?? existing?.misdirection_plan ?? '',
    body.payoffPrerequisites ? JSON.stringify(body.payoffPrerequisites) : (existing?.payoff_prerequisites ?? '[]'),
    stamp,
  )
  if (body.title) sql.run('UPDATE foreshadowing SET title=? WHERE id=?', body.title, req.params.id)
  if (body.stage) {
    const resolved = body.stage === keys.at(-1) || (policy.foreshadowingPreset === 'mystery' && body.stage === 'paid_off')
    sql.run('UPDATE foreshadowing SET status=? WHERE id=?', resolved ? 'resolved' : body.stage === keys[0] ? 'open' : 'developing', req.params.id)
  }
  res.json({ ok: true })
}))

// Reader Epistemic Snapshots
v2Router.get('/api/projects/:projectId/reader-snapshots', wrap((req, res) => {
  const snapshots = sql.all(
    'SELECT * FROM reader_snapshots WHERE project_id = ? ORDER BY chapter_position DESC, created_at DESC LIMIT 30',
    req.params.projectId,
  )
  res.json({ snapshots })
}))

// HippoRAG PPR + Coarse-to-Fine Memory Search
v2Router.post('/api/projects/:projectId/memory/ppr-search', wrap(async (req, res) => {
  const body = z.object({
    query: z.string().min(1),
    currentChapterId: z.string().optional(),
    limit: z.number().int().min(1).max(20).optional(),
    excludeFuture: z.boolean().optional(),
  }).parse(req.body)
  const result = await coarseToFineRoute(String(req.params.projectId), body.query, {
    currentChapterId: body.currentChapterId,
    limit: body.limit,
    excludeFuture: body.excludeFuture,
  })
  res.json(result)
}))

v2Router.post('/api/v2/super-agent/read-draft', wrap(async (req, res) => {
  const input = z.object({
    projectId: z.string().min(1),
    chapterId: z.string().optional(),
    prose: z.string().max(6000).regex(/\S/),
    goal: z.string().default(''),
    secretConstraints: z.array(z.string()).default([]),
    targetReaderEffect: z.object({
      shouldNotice: z.array(z.string()).optional(),
      mustNotKnow: z.array(z.string()).optional(),
    }).default({}),
  }).parse(req.body)
  const project = requireProject(input.projectId)
  res.json(await readDraft(input, getFormatProfile(String(project.format_type)), disconnectSignal(res)))
}))

// True SSE Streaming Super Agent Writer-Reader Pipeline
v2Router.post('/api/v2/projects/:projectId/chapters/:chapterId/repair-outline', wrap(async (req,res) => {
  res.json(await repairOutline(String(req.params.projectId),String(req.params.chapterId),
    repairRequest.parse(req.body),disconnectSignal(res)))
}))

v2Router.post('/api/v2/super-agent/scene-stream', async (req, res) => {
  const parsed = z.object({
    projectId: z.string().min(1),
    chapterId: z.string().optional(),
    beatId: z.string().optional(),
    goal: z.string().default(''),
    formatType: z.enum(storedFormats).optional(),
    povName: z.string().optional(),
    storyTick: z.number().int().nullable().optional(),
    canWrite: z.array(z.string()).optional(),
    secretConstraints: z.array(z.string()).optional(),
    targetReaderEffect: z.object({
      shouldNotice: z.array(z.string()).optional(),
      shouldSuspect: z.array(z.string()).optional(),
      mustNotKnow: z.array(z.string()).optional(),
      desiredEmotion: z.string().optional(),
    }).optional(),
    foreshadowingIds: z.array(z.string()).optional(),
    maxRevisions: z.number().int().min(0).optional(),
    useStrongWriter: z.boolean().optional(),
    skipReader: z.boolean().optional(),
    strictReader: z.boolean().optional(),
    targetWords: z.number().int().optional(),
    replaceChapter: z.boolean().optional(),
  }).safeParse(req.body)

  if (!parsed.success) {
    return res.status(400).json({ error: '请求参数不合法', details: parsed.error.issues })
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders?.()

  const controller = new AbortController()
  res.on('close', () => controller.abort())

  try {
    for await (const event of runSuperAgentSceneStream(
      parsed.data,
      { signal: controller.signal },
    )) {
      if (controller.signal.aborted) break
      res.write(`data: ${JSON.stringify(event)}\n\n`)
    }
  } catch (error) {
    if (!controller.signal.aborted) res.write(`data: ${JSON.stringify({ type: 'error', message: (error as Error).message, retryable: isTransient(error) })}\n\n`)
  } finally {
    res.end()
  }
})

v2Router.post('/api/v2/super-agent/reader-snapshot', (req, res) => {
  const body = z.object({
    projectId: z.string().min(1), chapterId: z.string().min(1), beatId: z.string().optional(),
    chapterRevision: z.number().int().positive(), prose: z.string().regex(/\S/), readerState: readerSchema,
  }).parse(req.body)
  res.json({ attached: attachReaderSnapshot(body) })
})

// Atomic Commit of Approved Scene
v2Router.post('/api/v2/super-agent/commit', wrap((req, res) => {
  const body = z.object({
    projectId: z.string().min(1),
    chapterId: z.string().optional(),
    beatId: z.string().optional(),
    baseRevision: z.number().int().positive().optional(),
    needsReview: z.boolean().optional(),
    beatVersions: z.record(z.string(),z.string()).optional(),
    expectedOutline: z.string().optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
    prose: z.string().regex(/\S/),
    mode: z.enum(['append', 'replace']).optional(),
    formatType: z.enum(storedFormats).optional(),
    readerState: readerSchema.nullable().optional(),
    foreshadowingUpdates: z.array(z.object({
      id: z.string(),
      nextStage: z.enum(['idea', 'scheduled', 'planted', 'noticed', 'reinforced', 'partial_reveal', 'paid_off', 'retro_verified']),
      quote: z.string().optional(),
      salience: z.enum(['none', 'low', 'medium', 'high', 'spoiled']).optional(),
    })).optional(),
  }).parse(req.body)

  if (!body.chapterId) return res.status(400).json({ error: '请选择章节后采纳。' })
  if (!body.idempotencyKey) return res.json(commitSceneResult(body))

  // The client can lose the HTTP response after SQLite has already committed.
  // Save the receipt in the same transaction as history, prose and memory.
  const key = 'scene:' + body.idempotencyKey
  const fingerprint = contentHash(JSON.stringify(body))
  const receipt = db.transaction(() => {
    const prior = sql.get<{ fingerprint: string; result: string }>(
      'SELECT fingerprint,result FROM harness_receipts WHERE project_id=? AND idempotency_key=?', body.projectId, key)
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw Object.assign(new Error('写入标识已用于其他正文。'), { status: 409 })
      return JSON.parse(prior.result)
    }
    const result = commitSceneResult(body)
    sql.run('INSERT INTO harness_receipts VALUES (?,?,?,?)', body.projectId, key, fingerprint, JSON.stringify(result))
    return result
  })()
  res.json(receipt)
}))
