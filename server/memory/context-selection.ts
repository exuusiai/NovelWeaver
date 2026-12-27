import { castPriority } from '../core/characters.ts'
import { sql } from '../core/db.ts'
import { readPolicy } from '../planning/planning-policy.ts'
import { estimateTokens, searchMemory, type SearchHit } from './memory.ts'
import { memoryScope, visibilityReason, type Visibility } from '../core/provenance.ts'
import { chapterEvidence, recordEvidence, recordText, type Evidence } from '../harness/evidence.ts'

export interface SelectionItem {
  id: string
  kind: string
  label: string
  text: string
  priority: number
  tokens: number
  reason: string
  evidenceIds: string[]
}
export interface Selection {
  items: SelectionItem[]
  excluded: Array<{ id: string; kind: string; reason: string }>
  evidence: Evidence[]
  hits: SearchHit[]
  diagnostics: string[]
}
export async function selectSettings(projectId: string, query: string, view: Visibility = {}): Promise<Selection> {
  const diagnostics: string[] = []
  const boundary = view.chapterId
    ? sql.get<{ story_tick: number | null }>(
        'SELECT story_tick FROM chapters WHERE id=? AND project_id=?',
        view.chapterId,
        projectId,
      )
    : undefined
  if (view.chapterId && view.storyTick === undefined && boundary?.story_tick == null)
    diagnostics.push('story_time_unset:narrative_order_only')
  if (view.audience === 'character' && !view.holderId) diagnostics.push('character_identity_unset')
  const items: SelectionItem[] = []
  const excluded: Selection['excluded'] = []
  const evidence: Evidence[] = []
  const cast = castPriority(projectId, query, view.chapterId)
  const hits = await searchMemory(projectId, query, 100, view.chapterId, {
    excludeFuture: view.audience !== 'author' && Boolean(view.chapterId),
    lexicalOnly: process.env.NOVELWEAVER_OFFLINE === '1',
  })
  const add = (
    kind: string,
    id: string,
    label: string,
    text: string,
    priority: number,
    chapterId?: string | null,
    basis = 'explicit_setting',
  ) => {
    const reason = visibilityReason(projectId, kind, id, view, chapterId)
    if (reason) {
      excluded.push({ id, kind, reason })
      return
    }
    const ev = recordEvidence(projectId, kind, id, text, basis, chapterId ?? null)
    evidence.push(ev)
    items.push({
      id,
      kind,
      label,
      text: `【${kind}/${memoryScope(kind, id).audience || 'world'}】${text}`,
      priority,
      tokens: 0,
      reason: basis,
      evidenceIds: [ev.id],
    })
  }
  const project = sql.get<{ name: string; genre: string; premise: string }>(
    'SELECT name, genre, premise FROM projects WHERE id=?',
    projectId,
  )
  if (project)
    items.push({
      id: projectId,
      kind: 'project',
      label: '项目基线',
      text: `【项目】${project.name} ${project.genre}${view.audience === 'author' ? `\n核心命题：${project.premise}` : ''}`,
      priority: 100,
      tokens: 0,
      reason: 'project_identity',
      evidenceIds: [],
    })
  const tables = [
    {
      table: 'entities',
      kind: 'entity',
      title: 'name',
      source: 'source_chapter_id',
      where: "canon_status IN ('canon','candidate')",
      priority: 75,
    },
    {
      table: 'story_facts',
      kind: 'fact',
      title: 'subject',
      source: 'source_chapter_id',
      where: "canon_status IN ('canon','candidate')",
      priority: 85,
    },
    {
      table: 'events',
      kind: 'event',
      title: 'title',
      source: 'chapter_id',
      where: "status NOT IN ('rejected','deprecated')",
      priority: 65,
    },
    {
      table: 'relations',
      kind: 'relation',
      title: 'label',
      source: 'NULL',
      where: "canon_status IN ('canon','candidate')",
      priority: 70,
    },
    {
      table: 'foreshadowing',
      kind: 'foreshadowing',
      title: 'title',
      source: 'setup_chapter_id',
      where: "status != 'resolved'",
      priority: 88,
    },
    { table: 'chapters', kind: 'summary', title: 'title', source: 'id', where: "summary != ''", priority: 60 },
  ]
  for (const spec of tables) {
    const rows = sql.all<{ id: string; label: string; chapterId: string | null }>(
      `SELECT id, ${spec.title} label, ${spec.source} chapterId FROM ${spec.table} WHERE project_id=? AND ${spec.where} ORDER BY id`,
      projectId,
    )
    for (const row of rows) {
      if (spec.kind === 'entity' && cast(row.id) < 0) {
        excluded.push({ id: row.id, kind: spec.kind, reason: 'npc_outside_scene' })
        continue
      }
      // Relations require both endpoint cards to pass the same scope predicate.
      if (spec.kind === 'relation') {
        const relation = sql.get<{ from_entity_id: string; to_entity_id: string }>(
          'SELECT from_entity_id,to_entity_id FROM relations WHERE id=?',
          row.id,
        )!
        if (
          [relation.from_entity_id, relation.to_entity_id].some((id) => cast(id) < 0 || visibilityReason(projectId, 'entity', id, view))
        ) {
          excluded.push({ id: row.id, kind: spec.kind, reason: 'endpoint_scope' })
          continue
        }
      }
      if (
        spec.kind === 'event' &&
        view.audience !== 'author' &&
        sql.get<{ status: string }>('SELECT status FROM events WHERE id=?', row.id)?.status === 'planned'
      ) {
        excluded.push({ id: row.id, kind: spec.kind, reason: 'author_plan' })
        continue
      }
      const text = recordText(projectId, spec.kind, row.id) || ''
      if (spec.kind === 'relation') row.label = text.split('：')[0]
      const relevant = query.includes(row.label) || text.includes(query)
      add(spec.kind, row.id, row.label, text, spec.priority + (spec.kind === 'entity' ? cast(row.id) : 0) + (relevant ? 15 : 0), row.chapterId)
    }
  }
  for (const hit of hits) {
    if (hit.sourceType !== 'chapter' || !hit.chapterId) continue // structured sources pass the shared predicate above
    const reason = visibilityReason(projectId, 'chapter', hit.chapterId, view, hit.chapterId)
    if (reason) {
      excluded.push({ id: hit.id, kind: 'evidence', reason })
      continue
    }
    const chapter = sql.get<{ content: string }>('SELECT content FROM chapters WHERE id=?', hit.chapterId)
    const start = chapter?.content.indexOf(hit.content) ?? -1
    if (start < 0 || !hit.content) {
      excluded.push({ id: hit.id, kind: 'evidence', reason: 'unlocated_chunk' })
      continue
    }
    const ev = chapterEvidence(projectId, hit.chapterId, start, start + hit.content.length, hit.reason || hit.path)
    evidence.push(ev)
    items.push({
      id: ev.id,
      kind: 'evidence',
      label: ev.id,
      text: `[${ev.id}] ${ev.text}`,
      priority: 70 + hit.score * 20,
      tokens: 0,
      reason: hit.reason || 'retrieval',
      evidenceIds: [ev.id],
    })
  }
  items.forEach((item) => {
    item.tokens = estimateTokens(item.text)
  })
  return {
    items,
    diagnostics,
    excluded,
    evidence,
    hits: hits.filter(
      (hit) => hit.chapterId && !visibilityReason(projectId, 'chapter', hit.chapterId, view, hit.chapterId),
    ),
  }
}

export function planningLine(value: string, limit: number) {
  const chars = Array.from(value.slice(0, limit * 2 + 2).replace(/\s+/g, ' ').trim())
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('')
}

// Unlike retrieval, planning reads only structured metadata. Never fall back to
// chapter content, memory chunks or generated excerpts for a missing summary.
export function packPlanningContext(projectId: string, view: Visibility, selection: Selection, budget: number, goal = '') {
  const author = view.audience === 'author'
  const add = (kind: string, id: string, label: string, text: string, priority: number) => {
    selection.items.push({ kind, id, label, text, priority, tokens: estimateTokens(text),
      reason: 'planning_digest', evidenceIds: [] })
  }
  const project = sql.get<{ name: string; genre: string; premise: string }>(
    'SELECT name,genre,premise FROM projects WHERE id=?', projectId)!
  add('project', projectId, '项目基线', `【项目】${planningLine(project.name, 60)} ${planningLine(project.genre, 40)}` +
    (author ? `\n核心命题：${planningLine(project.premise, 700)}` : ''), 990)
  if (author) {
    add('planning_policy', 'policy', '篇幅与伏笔规划', `【规划规则】${JSON.stringify(readPolicy(projectId))}`, 1000)
    const lines = sql.all<{ id: string; name: string; summary: string }>(
      `SELECT id,name,summary FROM plotlines WHERE project_id=? AND status='active'
       ORDER BY type='main' DESC,created_at,id LIMIT 6`, projectId)
    lines.forEach((line, index) => add('plotline', line.id, '活跃剧情线',
      `【剧情线】${planningLine(line.name, 24)}：${planningLine(line.summary, 80)}`, 850 - index))
  }
  const cast = castPriority(projectId, goal, view.chapterId)
  const entities = sql.all<{ id: string; name: string; summary: string; source_chapter_id: string | null }>(
    `SELECT id,name,summary,source_chapter_id FROM entities WHERE project_id=? AND canon_status='canon'
     ORDER BY confidence DESC,type='character' DESC,updated_at DESC,id`, projectId).filter(e => cast(e.id) >= 0).sort((a,b) => cast(b.id) - cast(a.id))
  let count = 0
  for (const entity of entities) {
    if (visibilityReason(projectId, 'entity', entity.id, view, entity.source_chapter_id)) continue
    add('entity', entity.id, '正史设定', `【正史】${planningLine(entity.name, 20)}：${planningLine(entity.summary, 48)}`, 800 - count)
    if (++count === 10) break
  }

  type Volume = { id: string; title: string; summary: string }
  type Chapter = Volume & { volume_id: string | null; position: number }
  const volumes = author ? sql.all<Volume>(
    'SELECT id,title,summary FROM volumes WHERE project_id=? ORDER BY order_index,id', projectId) : []
  const groups = new Map(volumes.map(v => [v.id, { ...v, bullets: [] as string[] }]))
  const unbound = { id: 'unbound', title: author ? '未分卷' : '章节', summary: '', bullets: [] as string[] }
  const chapters = sql.all<Chapter>(
    `SELECT c.id,c.title,c.summary,c.position,b.volume_id FROM chapters c
     LEFT JOIN chapter_volume_bindings b ON b.chapter_id=c.id WHERE c.project_id=? ORDER BY c.position,c.id`, projectId)
  for (const chapter of chapters) {
    if (visibilityReason(projectId, 'summary', chapter.id, view, chapter.id)) continue
    const title = planningLine(chapter.title, 18)
    const summary = planningLine(chapter.summary, 30)
    const bullet = `- ${chapter.position + 1}. ${title}${summary ? '：' + summary : ''}`
    if (chapter.id === view.chapterId) add('summary', chapter.id, '当前章节', '【当前章】' + bullet, 960)
    const group = groups.get(chapter.volume_id ?? '') ?? unbound
    group.bullets.push(bullet)
  }
  if (unbound.bullets.length) groups.set(unbound.id, unbound)

  // Count JSON escapes and divide the remaining space proportionally among
  // volumes. Sample throughout each one so its ending survives compression.
  const cost = (text: string) => estimateTokens(JSON.stringify(text))
  const headers = [...groups.values()].map(v => ({
    ...v, heading: `【${planningLine(v.title, 32)} · ${v.bullets.length}章】${planningLine(v.summary, 100)}`,
  }))
  const headerCost = headers.reduce((sum, v) => sum + cost(v.heading) + 2, 0)
  const base = packContext(selection, budget, cost)
  const remaining = Math.max(0, budget - cost(base.text) - headerCost)
  const total = headers.reduce((sum, v) => sum + v.bullets.length, 0)
  let kept = 0
  for (const [index, v] of headers.entries()) {
    const size = v.bullets.length
    const share = remaining * size / Math.max(1, total)
    let slots = size
    let sampled = v.bullets
    while (slots > 0) {
      const tokens = cost(sampled.join('\n'))
      if (tokens <= share) break
      slots = Math.min(slots - 1, Math.floor(slots * share / tokens))
      sampled = Array.from({ length: slots }, (_, i) =>
        v.bullets[slots === 1 ? size - 1 : Math.round(i * (size - 1) / (slots - 1))])
    }
    kept += sampled.length
    add('volume', v.id, planningLine(v.title, 32), [v.heading, ...sampled].join('\n'), 700 - index)
  }
  if (kept < total) selection.diagnostics.push(`chapter_sample:${kept}/${total}`)
  return packContext(selection, budget, cost)
}

// Whole-item packing preserves quotations and source locations. Oversize items are
// excluded rather than silently truncating evidence into a different proposition.
export function packContext(selection: Selection, tokenBudget: number, cost = estimateTokens) {
  const included: SelectionItem[] = []
  const trimmed: Array<SelectionItem & { reason: string }> = []
  let text = ''
  for (const item of [...selection.items].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))) {
    const next = text ? `${text}\n\n${item.text}` : item.text
    if (cost(next) <= tokenBudget) {
      included.push(item)
      text = next
    } else trimmed.push({ ...item, reason: 'token_budget' })
  }
  const evidenceIds = new Set(included.flatMap((i) => i.evidenceIds))
  return {
    text,
    evidence: selection.evidence.filter((e) => evidenceIds.has(e.id)),
    report: {
      tokenBudget,
      estimatedTokens: text ? estimateTokens(text) : 0,
      included,
      trimmed,
      excluded: selection.excluded,
      truncation: 'whole_item_only',
      diagnostics: selection.diagnostics,
    },
  }
}
