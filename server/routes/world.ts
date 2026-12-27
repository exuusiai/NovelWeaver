import { applyAudit, selection, semanticAudit, undoAudit } from './entity-audit.ts'
import { Router } from 'express'
import { z } from 'zod'
import { db, sql } from '../core/db.ts'
import { aliases, tiers } from '../../shared/characters.ts'
import { cardData, characterProfiles } from '../core/characters.ts'
import { duplicateGroups, dismissGroup, mergeGroup, mergeGroups, undoMerge } from './entity-merge.ts'
import { decodeRow, recordEntityEdit, refreshEntityMemory, requireProject, snapshotEntity } from './helpers.ts'

export const worldRouter = Router()

worldRouter.get('/api/projects/:projectId/entities', (req, res) => {
  requireProject(req.params.projectId)
  if (req.query.starter === '1') {
    return res.json(sql.all(`SELECT id, name, summary FROM entities
      WHERE project_id=? AND json_valid(data) AND json_extract(data,'$.source')='one-click'
      ORDER BY created_at DESC LIMIT 12`, req.params.projectId))
  }
  const type = typeof req.query.type === 'string' ? req.query.type : ''
  const rows = type ? sql.all<Record<string, unknown>>('SELECT * FROM entities WHERE project_id = ? AND type = ? ORDER BY name', req.params.projectId, type)
    : sql.all<Record<string, unknown>>('SELECT * FROM entities WHERE project_id = ? ORDER BY type, name', req.params.projectId)
  const profiles = characterProfiles(req.params.projectId)
  res.json(rows.map(row => {
    const profile = profiles.get(String(row.id))
    return { ...decodeRow(row), data: cardData(row.data), tier: profile?.tier, mentions: profile?.mentions, chapterCount: profile?.chapters, salience: profile?.salience, volumeDispersion: profile?.volumeDispersion }
  }))
})

worldRouter.get('/api/projects/:projectId/entities/semantic-audit', (req, res) => {
  requireProject(req.params.projectId)
  res.json(semanticAudit(req.params.projectId))
})

worldRouter.post('/api/projects/:projectId/entities/semantic-audit/apply', (req, res) => {
  requireProject(req.params.projectId)
  res.json(applyAudit(req.params.projectId,selection.parse(req.body)))
})

worldRouter.get('/api/projects/:projectId/entities/duplicate-suggestions', (req, res) => {
  requireProject(req.params.projectId)
  res.json(duplicateGroups(req.params.projectId))
})

worldRouter.post('/api/projects/:projectId/entities/duplicate-suggestions/dismiss', (req, res) => {
  requireProject(req.params.projectId)
  const { ids } = z.object({ ids: z.array(z.string()).min(2) }).parse(req.body)
  dismissGroup(req.params.projectId, ids)
  res.json({ ok: true })
})

worldRouter.post('/api/projects/:projectId/entities', (req, res) => {
  requireProject(req.params.projectId)
  const body = z.object({ tier: z.enum(tiers).optional(), type: z.string().min(1), name: z.string().trim().min(1), summary: z.string().default(''), data: z.record(z.string(), z.unknown()).default({}), canonStatus: z.string().default('canon') }).parse(req.body)
  if (body.type === 'character' && body.tier) body.data.tierOverride = body.tier
  if ('aliases' in body.data) body.data.aliases = aliases(body.data.aliases)
  const entityId = sql.id(); const stamp = sql.now()
  sql.run(`INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, entityId, req.params.projectId, body.type,
    body.name, body.summary, JSON.stringify(body.data), body.canonStatus, 1, null, stamp, stamp)
  sql.addMemory(req.params.projectId, 'entity', entityId, `${body.name}：${body.summary}\n${JSON.stringify(body.data)}`, body.summary, `${body.name} ${body.type}`)
  res.status(201).json({ ...decodeRow(snapshotEntity(entityId)!), tier: characterProfiles(req.params.projectId).get(entityId)?.tier })
})

worldRouter.patch('/api/entities/:entityId', (req, res) => {
  const current = sql.get<Record<string, unknown>>('SELECT * FROM entities WHERE id = ?', req.params.entityId)
  if (!current) return res.status(404).json({ error: '设定不存在。' })
  const body = z.object({ tier: z.enum(tiers).nullable().optional(), expectedUpdatedAt: z.string().optional(), type: z.string().optional(), name: z.string().optional(), summary: z.string().optional(), data: z.record(z.string(), z.unknown()).optional(), canonStatus: z.string().optional(), confidence: z.number().min(0).max(1).optional() }).parse(req.body)
  if (body.expectedUpdatedAt && body.expectedUpdatedAt !== current.updated_at)
    return res.status(409).json({ error: '设定已修改，请刷新后检查最新内容。' })
  const data = body.data ?? cardData(current.data)
  if ('aliases' in data) data.aliases = aliases(data.aliases)
  if (body.tier === null) delete data.tierOverride
  else if (body.tier) data.tierOverride = body.tier
  else if (cardData(current.data).tierOverride) data.tierOverride = cardData(current.data).tierOverride
  sql.run(`UPDATE entities SET type=?, name=?, summary=?, data=?, canon_status=?, confidence=?, updated_at=? WHERE id=?`,
    body.type ?? current.type, body.name ?? current.name, body.summary ?? current.summary,
    JSON.stringify(data), body.canonStatus ?? current.canon_status,
    body.confidence ?? current.confidence, sql.now(), req.params.entityId)
  // 记忆一致性：作者改完人物卡，AI 必须立刻读到新资料。
  // 废弃的设定从检索记忆移除（不再喂给模型）；其余状态重建记忆。
  if ((body.canonStatus ?? current.canon_status) === 'deprecated') {
    const stale = sql.all<{ id: string }>('SELECT id FROM memory_chunks WHERE source_type=? AND source_id=?', 'entity', req.params.entityId)
    stale.forEach(({ id }) => sql.run('DELETE FROM memory_fts WHERE id=?', id))
    sql.run('DELETE FROM memory_chunks WHERE source_type=? AND source_id=?', 'entity', req.params.entityId)
  } else {
    refreshEntityMemory(req.params.entityId)
  }
  const entity = decodeRow(snapshotEntity(req.params.entityId)!)
  res.json({ ...entity, tier: characterProfiles(String(current.project_id)).get(req.params.entityId)?.tier })
})

worldRouter.delete('/api/entities/:entityId', (req, res) => {
  sql.run('DELETE FROM relations WHERE from_entity_id = ? OR to_entity_id = ?', req.params.entityId, req.params.entityId)
  // 删除设定时同步移除检索记忆，避免"已删除的设定又出现在 AI 上下文里"
  const memoryIds = sql.all<{ id: string }>('SELECT id FROM memory_chunks WHERE source_type=? AND source_id=?', 'entity', req.params.entityId)
  memoryIds.forEach(({ id }) => sql.run('DELETE FROM memory_fts WHERE id=?', id))
  sql.run('DELETE FROM memory_chunks WHERE source_type=? AND source_id=?', 'entity', req.params.entityId)
  sql.run('DELETE FROM entities WHERE id = ?', req.params.entityId)
  res.status(204).end()
})

worldRouter.get('/api/projects/:projectId/entity-edits', (req, res) => {
  requireProject(req.params.projectId)
  res.json(sql.all<Record<string, unknown>>('SELECT id,action,target_id,payload,undone,created_at FROM entity_edits WHERE project_id = ? ORDER BY rowid DESC', req.params.projectId).map(decodeRow))
})

worldRouter.post('/api/entities/:entityId/rename', (req, res) => {
  const current = snapshotEntity(req.params.entityId)
  if (!current) return res.status(404).json({ error: '设定不存在。' })
  const body = z.object({ name: z.string().min(1), aliases: z.array(z.string()).default([]) }).parse(req.body)
  const data = cardData(current.data); const oldName = String(current.name)
  data.aliases = [...new Set([...aliases(data.aliases), oldName, ...body.aliases])].filter((name) => name && name !== body.name)
  const editId = db.transaction(() => {
    sql.run('UPDATE entities SET name=?, data=?, updated_at=? WHERE id=?', body.name, JSON.stringify(data), sql.now(), req.params.entityId)
    refreshEntityMemory(req.params.entityId)
    return recordEntityEdit(String(current.project_id), 'rename', req.params.entityId, { entity: current }, { oldName, newName: body.name })
  })()
  res.json({ entity: decodeRow(snapshotEntity(req.params.entityId)!), editId })
})

worldRouter.post('/api/projects/:projectId/entities/merge', (req, res) => {
  const projectId = String(req.params.projectId); requireProject(projectId)
  res.json(mergeGroups(projectId, [mergeGroup.parse(req.body)])[0])
})

worldRouter.post('/api/projects/:projectId/entities/merge-batch', (req, res) => {
  const projectId = req.params.projectId
  requireProject(projectId)
  const { groups } = z.object({ groups: z.array(mergeGroup).min(1) }).parse(req.body)
  res.json({ results: mergeGroups(projectId, groups) })
})

worldRouter.post('/api/entities/:entityId/split', (req, res) => {
  const current = snapshotEntity(req.params.entityId)
  if (!current) return res.status(404).json({ error: '设定不存在。' })
  const body = z.object({ name: z.string().min(1), type: z.string().optional(), summary: z.string().default(''), aliases: z.array(z.string()).default([]), linkAsIdentity: z.boolean().default(false) }).parse(req.body)
  const newId = sql.id(); const stamp = sql.now(); const data = cardData(current.data)
  const existingAliases = aliases(data.aliases); data.aliases = existingAliases.filter((alias) => alias !== body.name && !body.aliases.includes(alias))
  const editId = db.transaction(() => {
    sql.run('UPDATE entities SET data=?, updated_at=? WHERE id=?', JSON.stringify(data), stamp, req.params.entityId)
    sql.run('INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', newId, current.project_id, body.type || current.type, body.name, body.summary, JSON.stringify({ aliases: body.aliases, source: 'user-correction' }), 'canon', 1, current.source_chapter_id || null, stamp, stamp)
    if (body.linkAsIdentity) sql.run('INSERT INTO relations (id,project_id,from_entity_id,to_entity_id,type,label,sentiment,strength,valid_from,valid_to,created_at,canon_status,evidence,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', sql.id(), current.project_id, req.params.entityId, newId, 'same_person', '同一人的不同身份', 'neutral', 100, '', '', stamp, 'canon', '作者拆分', stamp)
    refreshEntityMemory(req.params.entityId); refreshEntityMemory(newId)
    return recordEntityEdit(String(current.project_id), 'split', req.params.entityId, { entity: current }, { createdIds: [newId], label: body.name })
  })()
  res.status(201).json({ entity: decodeRow(snapshotEntity(newId)!), editId })
})

worldRouter.post('/api/entity-edits/:editId/undo', (req, res) => {
  const edit = sql.get<Record<string, unknown>>('SELECT * FROM entity_edits WHERE id = ?', req.params.editId)
  if (!edit) return res.status(404).json({ error: '修订记录不存在。' })
  if (edit.undone) return res.status(409).json({ error: '这次修订已经撤销。' })
  const decoded = decodeRow(edit); const snapshot = decoded.snapshot as { entity?: Record<string, unknown>; entities?: Record<string, unknown>[]; relations?: Record<string, unknown>[] }; const payload = decoded.payload as { createdIds?: string[] }
  db.transaction(() => {
    if (edit.action === 'semantic-audit') {
      undoAudit(decoded.snapshot as Parameters<typeof undoAudit>[0])
    } else if (edit.action === 'merge' && snapshot.entities) {
      undoMerge(snapshot as Parameters<typeof undoMerge>[0], String(edit.target_id))
    } else if (edit.action === 'split' && snapshot.entity) {
      payload.createdIds?.forEach((id) => {
        sql.run("DELETE FROM memory_fts WHERE id IN (SELECT id FROM memory_chunks WHERE source_type='entity' AND source_id=?)", id)
        sql.run("DELETE FROM memory_chunks WHERE source_type='entity' AND source_id=?", id)
        sql.run('DELETE FROM relations WHERE from_entity_id=? OR to_entity_id=?', id, id); sql.run('DELETE FROM entities WHERE id=?', id) }); const entity = snapshot.entity
      sql.run('UPDATE entities SET type=?, name=?, summary=?, data=?, canon_status=?, confidence=?, source_chapter_id=?, updated_at=? WHERE id=?', entity.type, entity.name, entity.summary, entity.data, entity.canon_status, entity.confidence, entity.source_chapter_id, entity.updated_at, entity.id); refreshEntityMemory(String(entity.id))
    } else if (edit.action === 'rename' && snapshot.entity) {
      // 字段级撤销：重命名只影响 name 与别名——之后作者保存的年龄/经历等字段
      // 全部保留，不再把整张人物卡回滚到操作前
      const before = snapshot.entity
      const current = sql.get<{ name: string; data: string }>('SELECT name, data FROM entities WHERE id = ?', String(before.id))
      if (!current) throw Object.assign(new Error('档案已被合并，请先撤销后续合并。'), { status: 409 })
      const data = cardData(current.data)
      data.aliases = aliases([...aliases(cardData(before.data).aliases), ...aliases(data.aliases)])
        .filter(name => name !== before.name)
      sql.run('UPDATE entities SET name=?, data=?, updated_at=? WHERE id=?', String(before.name), JSON.stringify(data), sql.now(), String(before.id))
      refreshEntityMemory(String(before.id))
    } else if (snapshot.entity) {
      const entity = snapshot.entity; sql.run('UPDATE entities SET type=?, name=?, summary=?, data=?, canon_status=?, confidence=?, source_chapter_id=?, updated_at=? WHERE id=?', entity.type, entity.name, entity.summary, entity.data, entity.canon_status, entity.confidence, entity.source_chapter_id, entity.updated_at, entity.id); refreshEntityMemory(String(entity.id))
    }
    sql.run('UPDATE entity_edits SET undone=1 WHERE id=?', req.params.editId)
  })()
  res.json({ ok: true })
})

worldRouter.get('/api/projects/:projectId/facts', (req, res) => {
  requireProject(req.params.projectId)
  res.json(sql.all(`SELECT f.*, c.title source_chapter_title FROM story_facts f
    LEFT JOIN chapters c ON c.id=f.source_chapter_id WHERE f.project_id=?
    ORDER BY f.introduced_position, f.importance DESC`, req.params.projectId))
})

worldRouter.post('/api/projects/:projectId/facts', (req, res) => {
  requireProject(req.params.projectId)
  const body = z.object({ subject: z.string().min(1), predicate: z.string().min(1), value: z.string().min(1), sourceChapterId: z.string().nullable().optional(), importance: z.number().int().min(0).max(100).default(50), canonStatus: z.enum(['candidate', 'canon', 'deprecated']).default('candidate'), evidence: z.string().default('') }).parse(req.body)
  const position = body.sourceChapterId ? sql.get<{ position: number }>('SELECT position FROM chapters WHERE id=?', body.sourceChapterId)?.position ?? 0 : 0
  const factId = sql.id(); const stamp = sql.now()
  sql.run('INSERT INTO story_facts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', factId, req.params.projectId, body.subject, body.predicate, body.value, body.sourceChapterId ?? null, position, body.importance, body.canonStatus, body.evidence, stamp, stamp)
  res.status(201).json(sql.get('SELECT * FROM story_facts WHERE id=?', factId))
})

worldRouter.patch('/api/facts/:factId', (req, res) => {
  const current = sql.get<Record<string, unknown>>('SELECT * FROM story_facts WHERE id=?', req.params.factId)
  if (!current) return res.status(404).json({ error: '事实不存在。' })
  const body = z.object({ subject: z.string().min(1).optional(), predicate: z.string().min(1).optional(), value: z.string().min(1).optional(), importance: z.number().int().min(0).max(100).optional(), canonStatus: z.enum(['candidate', 'canon', 'deprecated']).optional(), evidence: z.string().optional() }).parse(req.body)
  sql.run('UPDATE story_facts SET subject=?, predicate=?, value=?, importance=?, canon_status=?, evidence=?, updated_at=? WHERE id=?', body.subject ?? current.subject, body.predicate ?? current.predicate, body.value ?? current.value, body.importance ?? current.importance, body.canonStatus ?? current.canon_status, body.evidence ?? current.evidence, sql.now(), req.params.factId)
  res.json(sql.get('SELECT * FROM story_facts WHERE id=?', req.params.factId))
})

worldRouter.delete('/api/facts/:factId', (req, res) => {
  sql.run('DELETE FROM story_facts WHERE id=?', req.params.factId)
  res.status(204).end()
})

worldRouter.get('/api/projects/:projectId/graph', (req, res) => {
  requireProject(req.params.projectId)
  const entities = sql.all<Record<string, unknown>>('SELECT id, project_id, type, name, summary, data, canon_status, confidence, source_chapter_id, updated_at FROM entities WHERE project_id = ? ORDER BY type, name', req.params.projectId).map(decodeRow)
  const relations = sql.all<Record<string, unknown>>('SELECT * FROM relations WHERE project_id = ?', req.params.projectId)
  res.json({ entities, relations })
})

worldRouter.post('/api/projects/:projectId/relations', (req, res) => {
  requireProject(req.params.projectId)
  const body = z.object({ fromEntityId: z.string(), toEntityId: z.string(), type: z.string(), label: z.string().default(''), sentiment: z.string().default('neutral'), strength: z.number().int().min(0).max(100).default(50), validFrom: z.string().default(''), validTo: z.string().default('') }).parse(req.body)
  const relationId = sql.id()
  // 作者手动建立的关系直接是正史（与 AI 候选区分），否则"仅正史"视图看不到自己画的线
  sql.run('INSERT INTO relations (id, project_id, from_entity_id, to_entity_id, type, label, sentiment, strength, valid_from, valid_to, created_at, canon_status, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    relationId, req.params.projectId, body.fromEntityId, body.toEntityId, body.type, body.label, body.sentiment, body.strength, body.validFrom, body.validTo, sql.now(), 'canon', '作者手动建立')
  res.status(201).json(decodeRow(sql.get<Record<string, unknown>>('SELECT * FROM relations WHERE id = ?', relationId)!))
})

// 关系修订：作者改描述/强度/情感/生效区间，或确认候选、驳回错误推断
worldRouter.patch('/api/relations/:relationId', (req, res) => {
  const current = sql.get<Record<string, unknown>>('SELECT * FROM relations WHERE id = ?', req.params.relationId)
  if (!current) return res.status(404).json({ error: '关系不存在。' })
  const body = z.object({ type: z.string().optional(), label: z.string().optional(), sentiment: z.string().optional(), strength: z.number().int().min(0).max(100).optional(), validFrom: z.string().optional(), validTo: z.string().optional(), canonStatus: z.enum(['canon', 'candidate', 'deprecated']).optional() }).parse(req.body)
  sql.run('UPDATE relations SET type=?, label=?, sentiment=?, strength=?, valid_from=?, valid_to=?, canon_status=?, updated_at=? WHERE id=?',
    body.type ?? current.type, body.label ?? current.label, body.sentiment ?? current.sentiment,
    body.strength ?? current.strength, body.validFrom ?? current.valid_from, body.validTo ?? current.valid_to,
    body.canonStatus ?? current.canon_status, sql.now(), req.params.relationId)
  res.json(decodeRow(sql.get<Record<string, unknown>>('SELECT * FROM relations WHERE id = ?', req.params.relationId)!))
})

worldRouter.delete('/api/relations/:relationId', (req, res) => {
  sql.run('DELETE FROM relations WHERE id = ?', req.params.relationId)
  res.status(204).end()
})
