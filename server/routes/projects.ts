import { protocols } from '../../shared/gateway.ts'
import { headerSchema } from '../core/model-protocols.ts'
import { readStyleAnchor, saveStyleAnchor } from '../super-agent/style.ts'
import { policyFromRow, policyPatch, readPolicy, resolvePolicy, savePolicy } from '../planning/planning-policy.ts'
import { maxParts, maxUnits, storedFormats } from '../../shared/formats.ts'
import fs from 'node:fs'
import { Router } from 'express'
import { z } from 'zod'
import { db, sql } from '../core/db.ts'
import { searchMemory } from '../memory/memory.ts'
import { getGenerationCredentials, getModelStatus, modelCatalog, normalizeBaseUrl, probeModel, setRuntimeConfig } from '../core/ai.ts'
import { runReview, selfAuditReviews } from '../planning/review.ts'
import { buildDocx, buildEpub, buildMarkdown, buildTxt, manuscriptContentTypes, manuscriptExtension, type ManuscriptFormat } from '../io/exporter.ts'
import { buildProjectExport, assembleManuscriptVolumes } from '../io/project-export.ts'
import { backupPath, listBackups } from '../core/backup.ts'
import { setEmbeddingAuto, kickBackfill, getEmbeddingSweepState, embeddingStatus, setEmbeddingModel } from '../memory/embeddings.ts'
import { asyncRoute, disconnectSignal, decodeRow, ensureDefaultVolume, volumeStats, requireProject } from './helpers.ts'

export const projectsRouter = Router()

projectsRouter.get('/api/health', (_req, res) => res.json({ ok: true, database: 'sqlite', model: getModelStatus() }))

projectsRouter.get('/api/projects', (_req, res) => {
  const projects = sql.all<{ word_goal: number; policy: string | null }>(`SELECT p.*, s.policy,
    (SELECT COUNT(*) FROM chapters c WHERE c.project_id = p.id) chapter_count,
    (SELECT COALESCE(SUM(LENGTH(c.content)), 0) FROM chapters c WHERE c.project_id = p.id) character_count,
    (SELECT COUNT(*) FROM entities e WHERE e.project_id = p.id) entity_count,
    (SELECT COUNT(*) FROM reviews r WHERE r.project_id = p.id AND r.status = 'open') open_review_count
    FROM projects p LEFT JOIN project_planning_policies s ON s.project_id=p.id ORDER BY p.updated_at DESC`)
  res.json(projects.map(({ policy, ...project }) => ({ ...project, planningPolicy: policyFromRow(project.word_goal, policy) })))
})

projectsRouter.post('/api/projects', (req, res) => {
  const body = z.object({
    formatType: z.enum(storedFormats).optional(), format_type: z.enum(storedFormats).optional(),
    name: z.string().min(1), genre: z.string().default(''), premise: z.string().default(''),
    wordGoal: z.number().int().positive().optional(), planningPolicy: policyPatch.optional(),
    styleAnchor: z.string().max(2000).optional(),
    plannedParts: z.number().int().positive().max(maxParts).optional(),
    unitsPerPart: z.number().int().positive().max(maxUnits).optional(),
  }).refine(b => Boolean(b.plannedParts) === Boolean(b.unitsPerPart)).parse(req.body)
  if (body.formatType && body.format_type && body.formatType !== body.format_type)
    return res.status(400).json({ error: '项目体裁字段不一致。' })
  const projectId = sql.id(); const stamp = sql.now()
  const goal = body.wordGoal ?? body.planningPolicy?.wordGoal ?? 100000
  const policy = resolvePolicy(goal, body.planningPolicy ?? (body.plannedParts && body.unitsPerPart ? {
    plannedVolumes: body.plannedParts, plannedChaptersPerVolume: body.unitsPerPart,
    targetWordsPerChapter: Math.min(20000, Math.max(500, Math.round(goal / (body.plannedParts * body.unitsPerPart)))),
  } : {}))
  db.transaction(() => {
    sql.run('INSERT INTO projects (id,name,genre,premise,word_goal,created_at,updated_at,format_type) VALUES (?,?,?,?,?,?,?,?)',
      projectId, body.name, body.genre, body.premise, goal, stamp, stamp, body.formatType ?? body.format_type ?? 'novel')
    savePolicy(projectId, policy)
    if (body.styleAnchor) saveStyleAnchor(projectId, body.styleAnchor)
    ensureDefaultVolume(projectId)
  })()
  res.status(201).json({ ...requireProject(projectId), styleAnchor: readStyleAnchor(projectId), planningPolicy: policy })
})

projectsRouter.get('/api/projects/:projectId/planning-policy', (req, res) => {
  res.json(readPolicy(req.params.projectId))
})

projectsRouter.patch('/api/projects/:projectId/planning-policy', (req, res) => {
  const id = req.params.projectId
  const current = readPolicy(id)
  const patch = policyPatch.parse(req.body)
  const policy = resolvePolicy(patch.wordGoal ?? current.wordGoal, patch, current)
  db.transaction(() => savePolicy(id, policy))()
  res.json(policy)
})

projectsRouter.get('/api/projects/:projectId', (req, res) => {
  const id = req.params.projectId
  const project = requireProject(id)
  const metrics = sql.get(`SELECT
    (SELECT COUNT(*) FROM chapters WHERE project_id = @id) chapters,
    (SELECT COALESCE(SUM(LENGTH(content)), 0) FROM chapters WHERE project_id = @id) characters,
    (SELECT COUNT(*) FROM entities WHERE project_id = @id) entities,
    (SELECT COUNT(*) FROM entities WHERE project_id = @id AND type = 'character') roles,
    (SELECT COUNT(*) FROM plotlines WHERE project_id = @id) plotlines,
    (SELECT COUNT(*) FROM events WHERE project_id = @id) events,
    (SELECT COUNT(*) FROM foreshadowing WHERE project_id = @id) foreshadowing,
    (SELECT COUNT(*) FROM foreshadowing WHERE project_id = @id AND status != 'resolved') open_foreshadowing,
    (SELECT COUNT(*) FROM reviews WHERE project_id = @id AND status = 'open') open_reviews`, { id })
  // A preview must not create a default volume or send manuscript text.
  const volumes = req.query.view === 'review' ? volumeStats(id).map(({ id, title, chapter_count, character_count }) =>
    ({ id, title, chapter_count, character_count })) : undefined
  res.json({ ...project, metrics, volumes, styleAnchor: readStyleAnchor(id), planningPolicy: readPolicy(id) })
})

projectsRouter.patch('/api/projects/:projectId', (req, res) => {
  const body = z.object({
    name: z.string().trim().min(1).optional(), genre: z.string().optional(), premise: z.string().optional(),
    status: z.enum(['active', 'completed']).optional(), wordGoal: z.number().int().positive().optional(),
    planningPolicy: policyPatch.optional(),
    styleAnchor: z.string().max(2000).optional(),
  }).parse(req.body)
  const current = requireProject(req.params.projectId)
  const goal = body.wordGoal ?? body.planningPolicy?.wordGoal ?? Number(current.word_goal)
  const policy = resolvePolicy(goal, body.planningPolicy ?? {}, readPolicy(req.params.projectId))
  db.transaction(() => {
    sql.run(`UPDATE projects SET name=?, genre=?, premise=?, status=?, word_goal=?, updated_at=? WHERE id=?`,
      body.name ?? current.name, body.genre ?? current.genre, body.premise ?? current.premise,
      body.status ?? current.status, goal, sql.now(), req.params.projectId)
    if (body.styleAnchor !== undefined) saveStyleAnchor(req.params.projectId, body.styleAnchor)
    if (body.wordGoal !== undefined || body.planningPolicy) savePolicy(req.params.projectId, policy)
  })()
  res.json({ ...requireProject(req.params.projectId), styleAnchor: readStyleAnchor(req.params.projectId), planningPolicy: policy })
})

projectsRouter.delete('/api/projects/:projectId', (req, res) => {
  requireProject(req.params.projectId)
  const memoryIds = sql.all<{ id: string }>('SELECT id FROM memory_chunks WHERE project_id = ?', req.params.projectId)
  const transaction = db.transaction(() => {
    memoryIds.forEach(({ id }) => sql.run('DELETE FROM memory_fts WHERE id = ?', id))
    sql.run('DELETE FROM projects WHERE id = ?', req.params.projectId)
  })
  transaction()
  res.status(204).end()
})

// 项目快照恢复：接受完整导出 JSON，重建为**新项目**（原名 + 恢复日期），不覆盖现有数据。
// 三条硬规则：(1) 全部业务表 ID 重建并重映射引用——原项目还在时不再 UNIQUE 冲突；
// (2) 导出时 decodeRow 展开的 JSON 字段在入库前重新字符串化；(3) 章节标记（书签/关键/不导出）随行恢复。
projectsRouter.post('/api/projects/restore', asyncRoute(async (req, res) => {
  const payload = req.body as Record<string, unknown> & { project?: Record<string, unknown>; schemaVersion?: number }
  const source = payload.project
  if (!source || !source.name) return res.status(400).json({ error: '这不是有效的项目备份文件（缺少 project 字段）。' })
  const newId = sql.id(); const stamp = sql.now()
  const restoredName = `${String(source.name)}（恢复 ${new Date().toLocaleDateString('zh-CN')}）`
  const remap = (rows: unknown): Array<Record<string, unknown>> => Array.isArray(rows) ? rows as Array<Record<string, unknown>> : []

  // 1) 逐表重建 ID；引用列在插入时查映射替换
  const idMaps: Record<string, Map<string, string>> = { chapters: new Map(), volumes: new Map(), entities: new Map(), events: new Map(), plotlines: new Map(), story_outlines: new Map(), foreshadowing: new Map(), story_facts: new Map(), memory_chunks: new Map(), relations: new Map(), chapter_history: new Map(), chapter_outlines: new Map(), reviews: new Map(), generations: new Map(), imports: new Map(), analysis_runs: new Map(), story_beats: new Map(), reader_snapshots: new Map() }
  const regen = (table: string, oldId: unknown): string => {
    const key = String(oldId || '')
    const map = idMaps[table]
    if (!map) return key
    if (!map.has(key)) map.set(key, sql.id())
    return map.get(key)!
  }
  // JSON 列：decodeRow 展开的对象/数组重新字符串化
  const jsonColumns = new Set(['data', 'evidence', 'participants', 'knowledge', 'details', 'result', 'ai_suggestion', 'usage', 'context_snapshot', 'diagnostics', 'chapters', 'fingerprints', 'before', 'after', 'metrics', 'disagreements'])
  const prepare = (table: string, row: Record<string, unknown>, refs: Record<string, string>) => {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(row)) {
      let final = value
      if (key === 'project_id') final = newId
      else if (refs[key] && value) final = regen(refs[key], value)
      if (jsonColumns.has(key) && (typeof final === 'object' && final !== null)) final = JSON.stringify(final)
      out[key] = final
    }
    if (table === 'memory_chunks' && row.source_id) {
      if (row.source_type === 'chapter') out.source_id = regen('chapters', row.source_id)
      if (row.source_type === 'entity') out.source_id = regen('entities', row.source_id)
    }
    if (table === 'reviews' && out.evidence) {
      const evidence: string[] = JSON.parse(String(out.evidence))
      const ids = evidence.map(id => Object.values(idMaps).find(map => map.has(id))?.get(id) ?? id)
      out.evidence = JSON.stringify(ids)
      if (typeof out.fingerprint === 'string' && out.fingerprint.includes('|')) {
        const prefix = out.fingerprint.slice(0, out.fingerprint.lastIndexOf('|') + 1)
        out.fingerprint = prefix + [...ids].sort().join(',').slice(0, 120)
      }
    }
    return out
  }
  const insertRows = (table: string, rows: Array<Record<string, unknown>>, refs: Record<string, string> = {}, withId = true) => {
    if (!rows.length) return
    const columns = new Set(sql.all<{ name: string }>(`PRAGMA table_info(${table})`).map(column => column.name))
    for (const row of rows) {
      const prepared = prepare(table, row, refs)
      if (withId && prepared.id) prepared.id = regen(table, prepared.id)
      const keys = Object.keys(prepared)
      if (!keys.length || keys.some(key => !columns.has(key))) {
        throw Object.assign(new Error(`备份中的 ${table} 字段与当前版本不兼容。`), { status: 400 })
      }
      try {
        sql.run(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map((key) => prepared[key]))
      } catch (error) {
        throw new Error(`恢复 ${table} 时失败：${(error as Error).message}（字段：${keys.join(',')}）`)
      }
    }
  }

  db.transaction(() => {
    sql.run('INSERT INTO projects (id, name, genre, premise, status, word_goal, imported, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      newId, restoredName, String(source.genre || ''), String(source.premise || ''), String(source.status || 'active'), Number(source.word_goal) || 100000, source.imported ? 1 : 0, String(source.created_at || stamp), stamp)

    sql.run('UPDATE projects SET format_type=?, import_revision=?, planned_parts=?, units_per_part=? WHERE id=?',
      String(source.format_type || 'novel'), Number(source.import_revision) || 0, Number(source.planned_parts) || null, Number(source.units_per_part) || null, newId)
    if (typeof payload.styleAnchor === 'string') saveStyleAnchor(newId, payload.styleAnchor.slice(0, 2000))
    savePolicy(newId, resolvePolicy(Number(source.word_goal) || 100000, policyPatch.parse(payload.planningPolicy ?? {})))
    insertRows('volumes', remap(payload.volumes))
    insertRows('chapters', remap(payload.chapters))
    insertRows('chapter_marks', remap(payload.chapterMarks), { chapter_id: 'chapters' }, false)
    insertRows('chapter_volume_bindings', remap(payload.chapterVolumeBindings), { chapter_id: 'chapters', volume_id: 'volumes' }, false)
    insertRows('entities', remap(payload.entities), { source_chapter_id: 'chapters' })
    insertRows('plotlines', remap(payload.plotlines))
    insertRows('story_outlines', remap(payload.outlines).sort((a, b) => Number(a.version) - Number(b.version)), { parent_id: 'story_outlines' })
    insertRows('events', remap(payload.events), { chapter_id: 'chapters', plotline_id: 'plotlines' })
    insertRows('relations', remap(payload.relations), { from_entity_id: 'entities', to_entity_id: 'entities' })
    insertRows('foreshadowing', remap(payload.foreshadowing), { setup_chapter_id: 'chapters', payoff_chapter_id: 'chapters' })
    insertRows('foreshadowing_meta', remap(payload.foreshadowingMeta), { foreshadowing_id: 'foreshadowing' }, false)
    insertRows('story_beats', remap(payload.beats), { chapter_id: 'chapters', plotline_id: 'plotlines', volume_id: 'volumes', pov_entity_id: 'entities' })
    insertRows('reader_snapshots', remap(payload.readerSnapshots), { chapter_id: 'chapters', beat_id: 'story_beats' })
    insertRows('story_facts', remap(payload.facts), { source_chapter_id: 'chapters' })
    insertRows('chapter_outlines', remap(payload.chapterOutlines), { chapter_id: 'chapters', source_outline_id: 'story_outlines' }, false)
    insertRows('memory_chunks', remap(payload.memoryChunks), { chapter_id: 'chapters' })
    insertRows('imports', remap(payload.imports))
    insertRows('reviews', remap(payload.reviews))
    insertRows('generations', remap(payload.generations))
    insertRows('chapter_history', remap(payload.chapterHistory), { chapter_id: 'chapters' })
    const repairPlan = (raw: unknown) => JSON.stringify(
      z.array(z.object({ id:z.string() }).passthrough()).parse(JSON.parse(String(raw)))
        .map(b => ({ ...b,id:regen('story_beats',b.id) })))
    insertRows('chapter_repairs',remap(payload.chapterRepairs).map(r => ({
      ...r,before_plan:repairPlan(r.before_plan),after_plan:repairPlan(r.after_plan),
    })),{ history_id:'chapter_history' },false)
    insertRows('analysis_runs', remap(payload.analysisRuns))
    // 记忆 FTS 重建
    sql.run(`INSERT INTO memory_fts (id, project_id, content, summary, keywords)
      SELECT id, project_id, content, summary, keywords FROM memory_chunks WHERE project_id = ?`, newId)
  })()
  res.status(201).json({ id: newId, name: restoredName, schemaVersion: payload.schemaVersion ?? null, chapters: remap(payload.chapters).length })
}))

projectsRouter.get('/api/projects/:projectId/search', asyncRoute(async (req, res) => {
  const projectId = String(req.params.projectId)
  requireProject(projectId)
  const query = String(req.query.q || '')
  const chapterId = typeof req.query.chapterId === 'string' ? req.query.chapterId : undefined
  res.json({ query, results: await searchMemory(projectId, query, Number(req.query.limit || 15), chapterId) })
}))

projectsRouter.get('/api/model', (_req, res) => res.json({ ...getModelStatus(), embedding: embeddingStatus() }))
const gatewayForm = z.object({
  protocol: z.enum(protocols).optional(),
  baseUrl: z.string().trim().url().refine(value => {
    const url = new URL(value)
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash
  }, '请填写不含凭据和查询参数的 HTTP(S) 服务地址。').transform(normalizeBaseUrl).optional(),
  apiKey: z.string().trim().optional(), extraHeaders: headerSchema.optional(),
  keyless: z.boolean().optional(), model: z.string().trim().min(1).optional(), strongModel: z.string().trim().optional(),
  embeddingModel: z.string().optional(), clearKey: z.boolean().optional(),
})
function gatewayConfig(body: z.infer<typeof gatewayForm>) {
  const current = getGenerationCredentials()
  const baseUrl = body.baseUrl ?? current.baseUrl
  const protocol = body.protocol ?? current.protocol
  const changed = baseUrl !== current.baseUrl || protocol !== current.protocol
  const keyless = body.clearKey || body.apiKey ? false : body.keyless ?? (!changed && current.keyless)
  // Never forward a saved credential (including private custom headers) to another gateway.
  const apiKey = body.clearKey || keyless ? '' : body.apiKey || (!changed ? current.apiKey : '')
  const extraHeaders = body.clearKey ? {} : body.extraHeaders ?? (changed ? {} : current.extraHeaders)
  return { protocol, baseUrl, apiKey, extraHeaders, keyless,
    model: body.model ?? (changed ? '' : current.model),
    strongModel: body.strongModel ?? (changed ? '' : current.strongModel) }
}
projectsRouter.post('/api/model', (req, res) => {
  const body = gatewayForm.parse(req.body)
  const config = gatewayConfig(body)
  if (!body.clearKey && !config.apiKey && !config.keyless)
    return res.status(400).json({ error: '请填写 API Key，更换网关时需要重新填写。本地免密服务可选择免密。' })
  const previous = getGenerationCredentials()
  const status = setRuntimeConfig(config)
  if (body.clearKey || body.embeddingModel !== undefined || previous.baseUrl !== config.baseUrl || previous.protocol !== config.protocol)
    setEmbeddingModel(body.clearKey ? '' : body.embeddingModel || '')
  res.json({ ...status, embedding: embeddingStatus() })
})
projectsRouter.post('/api/model/probe', asyncRoute(async (req, res) => { res.json(await probeModel(req.body?.generate === true)) }))
// 向量化控制：作者可暂停后台发送，或手动触发一次处理
projectsRouter.post('/api/embeddings/auto', (req, res) => {
  const body = z.object({ enabled: z.boolean() }).parse(req.body)
  setEmbeddingAuto(body.enabled)
  res.json({ ...embeddingStatus(), auto: body.enabled })
})
projectsRouter.post('/api/embeddings/backfill-now', asyncRoute(async (_req, res) => {
  await kickBackfill(true)
  res.json(embeddingStatus())
}))
// 拉取网关可用模型列表：用户不必猜测模型名。只读探测，不触碰运行时配置。
projectsRouter.post('/api/model/catalog', asyncRoute(async (req, res) => {
  const config = gatewayConfig(gatewayForm.required({ baseUrl: true }).parse(req.body))
  res.json({ models: await modelCatalog(config) })
}))

projectsRouter.get('/api/projects/:projectId/reviews', (req, res) => {
  requireProject(req.params.projectId)
  res.json(sql.all<Record<string, unknown>>('SELECT * FROM reviews WHERE project_id = ? ORDER BY CASE severity WHEN \'high\' THEN 1 WHEN \'medium\' THEN 2 ELSE 3 END, created_at DESC', req.params.projectId).map(decodeRow))
})
projectsRouter.post('/api/projects/:projectId/reviews/run', (req, res) => { requireProject(req.params.projectId); res.json({ issues: runReview(req.params.projectId) }) })
// AI 自审：对未预判的 open 审查项做一次预判（可自动/建议忽略/需人工），写回 ai_suggestion
projectsRouter.post('/api/projects/:projectId/reviews/self-audit', asyncRoute(async (req, res) => {
  const projectId = String(req.params.projectId)
  requireProject(projectId)
  res.json(await selfAuditReviews(projectId, disconnectSignal(res)))
}))
// 按建议批量处理：auto_resolve → resolved，suggest_ignore → ignored；needs_human 保持 open
projectsRouter.post('/api/projects/:projectId/reviews/apply-suggestions', asyncRoute(async (req, res) => {
  const rows = sql.all<{ id: string; ai_suggestion: string }>("SELECT id, ai_suggestion FROM reviews WHERE project_id = ? AND status = 'open' AND ai_suggestion != '' AND category NOT LIKE 'fact-%'", req.params.projectId)
  let applied = 0
  for (const row of rows) {
    try {
      const suggestion = JSON.parse(row.ai_suggestion) as { verdict: string }
      if (suggestion.verdict === 'auto_resolve') { sql.run("UPDATE reviews SET status = 'resolved' WHERE id = ?", row.id); applied += 1 }
      else if (suggestion.verdict === 'suggest_ignore') { sql.run("UPDATE reviews SET status = 'ignored' WHERE id = ?", row.id); applied += 1 }
    } catch { /* malformed suggestion stays for manual review */ }
  }
  res.json({ applied })
}))
projectsRouter.post('/api/reviews/:reviewId/adjudicate', (req, res) => {
  const { chosenId, outcome } = z.object({ chosenId: z.string(), outcome: z.enum(['adopt', 'discard']) }).parse(req.body)
  const issue = sql.get<{ project_id: string; evidence: string }>(
    "SELECT project_id, evidence FROM reviews WHERE id=? AND category='fact-conflict' AND status='open'", req.params.reviewId)
  if (!issue) return res.status(409).json({ error: '审查项已变化，请重新运行审查。' })
  const ids = JSON.parse(issue.evidence) as string[]
  if (ids.length !== 2 || !ids.includes(chosenId) || !ids.every(id => sql.get(
    "SELECT id FROM story_facts WHERE project_id=? AND id=? AND canon_status!='deprecated'", issue.project_id, id)))
    return res.status(409).json({ error: '冲突事实已变化，请重新运行审查。' })
  db.transaction(() => {
    for (const id of ids) {
      if (outcome === 'discard' && id !== chosenId) continue
      sql.run('UPDATE story_facts SET canon_status=?, updated_at=? WHERE id=?',
        outcome === 'adopt' && id === chosenId ? 'canon' : 'deprecated', sql.now(), id)
    }
    sql.run("UPDATE reviews SET status='resolved' WHERE id=?", req.params.reviewId)
  })()
  res.json({ ok: true })
})
projectsRouter.patch('/api/reviews/:reviewId', (req, res) => {
  const status = z.object({ status: z.enum(['open', 'resolved', 'ignored']) }).parse(req.body).status
  if (!sql.run('UPDATE reviews SET status=? WHERE id=?', status, req.params.reviewId).changes)
    return res.status(404).json({ error: '审查项已不存在，请刷新。' })
  res.json(decodeRow(sql.get<Record<string, unknown>>('SELECT * FROM reviews WHERE id = ?', req.params.reviewId)!))
})

projectsRouter.get('/api/projects/:projectId/generations', (req, res) => {
  requireProject(req.params.projectId)
  res.json(sql.all('SELECT id, task_type, input, output, model, created_at FROM generations WHERE project_id = ? ORDER BY created_at DESC LIMIT 30', req.params.projectId))
})

projectsRouter.get('/api/projects/:projectId/export', (req, res) => {
  requireProject(req.params.projectId)
  res.setHeader('Content-Disposition', `attachment; filename="novelweaver-${req.params.projectId}.json"`)
  res.json(buildProjectExport(req.params.projectId))
})

projectsRouter.get('/api/projects/:projectId/export/manuscript', asyncRoute(async (req, res) => {
  const project = requireProject(String(req.params.projectId))
  const requested = String(req.query.format || '')
  const format = (['txt', 'md', 'docx', 'epub'] as const).includes(requested as ManuscriptFormat) ? requested as ManuscriptFormat : 'md'
  const volumes = assembleManuscriptVolumes(String(req.params.projectId))
  const name = String(project.name || '未命名作品')
  const extension = manuscriptExtension(format)
  res.setHeader('Content-Type', manuscriptContentTypes[format])
  res.setHeader('Content-Disposition', `attachment; filename="manuscript.${extension}"; filename*=UTF-8''${encodeURIComponent(name)}.${extension}`)
  if (format === 'txt') res.send(buildTxt(name, volumes))
  else if (format === 'docx') res.send(await buildDocx(name, volumes))
  else if (format === 'epub') res.send(await buildEpub(name, volumes))
  else res.send(buildMarkdown(name, volumes))
}))

projectsRouter.get('/api/projects/:projectId/backups', (req, res) => {
  requireProject(req.params.projectId)
  res.json(listBackups(String(req.params.projectId)))
})

projectsRouter.get('/api/projects/:projectId/backups/:file', (req, res) => {
  requireProject(req.params.projectId)
  const file = backupPath(String(req.params.projectId), String(req.params.file))
  if (!file) return res.status(404).json({ error: '备份文件不存在。' })
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.file}"`)
  fs.createReadStream(file).pipe(res)
})
