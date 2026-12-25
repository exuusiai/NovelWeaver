import { db, sql } from '../core/db.ts'
import { expandedTerms, searchMemory, type SearchHit } from './memory.ts'

export type ForeshadowingStage =
  | 'idea'
  | 'scheduled'
  | 'planted'
  | 'noticed'
  | 'reinforced'
  | 'partial_reveal'
  | 'paid_off'
  | 'retro_verified'

export const FORESHADOWING_STAGES: ForeshadowingStage[] = [
  'idea',
  'scheduled',
  'planted',
  'noticed',
  'reinforced',
  'partial_reveal',
  'paid_off',
  'retro_verified',
]

export interface GraphNode {
  id: string
  kind: 'entity' | 'event' | 'chunk' | 'foreshadowing'
  label: string
  chapterId: string | null
  content: string
}

export interface GraphEdge {
  to: string
  weight: number
  relation: string
}

interface ProjectGraphCache {
  version: string
  nodes: Map<string, GraphNode>
  adj: Map<string, GraphEdge[]>
}

const graphCache = new Map<string, ProjectGraphCache>()

function graphVersion(projectId: string): string {
  const row = sql.get<Record<string, unknown>>(
    `SELECT
      (SELECT COALESCE(MAX(updated_at), '') FROM entities WHERE project_id=?) e_ver,
      (SELECT COALESCE(MAX(updated_at), '') FROM events WHERE project_id=?) ev_ver,
      (SELECT COALESCE(MAX(updated_at), '') FROM relations WHERE project_id=?) r_ver,
      (SELECT COALESCE(MAX(updated_at), '') FROM foreshadowing_meta) f_ver,
      (SELECT COUNT(*) FROM memory_chunks WHERE project_id=?) m_cnt,
      (SELECT COALESCE(SUM(revision), 0) FROM chapters WHERE project_id=?) c_rev`,
    projectId,
    projectId,
    projectId,
    projectId,
    projectId,
  )
  return `${row?.e_ver || ''}:${row?.ev_ver || ''}:${row?.r_ver || ''}:${row?.f_ver || ''}:${row?.m_cnt || 0}:${row?.c_rev || 0}`
}

export function invalidateProjectGraph(projectId: string) {
  graphCache.delete(projectId)
}

function addUndirectedEdge(adj: Map<string, GraphEdge[]>, from: string, to: string, weight: number, relation: string) {
  if (from === to) return
  const listA = adj.get(from) || []
  listA.push({ to, weight, relation })
  adj.set(from, listA)
  const listB = adj.get(to) || []
  listB.push({ to: from, weight, relation })
  adj.set(to, listB)
}

// HippoRAG 2-inspired lightweight in-memory heterogeneous graph over existing SQLite tables.
// Connects entities <-> relations <-> events <-> memory_chunks <-> foreshadowing with zero external DB.
export function buildProjectGraph(projectId: string): ProjectGraphCache {
  const version = graphVersion(projectId)
  const cached = graphCache.get(projectId)
  if (cached && cached.version === version) return cached

  const nodes = new Map<string, GraphNode>()
  const adj = new Map<string, GraphEdge[]>()
  const entityNameToNode = new Map<string, string>()

  const entities = sql.all<{ id: string; name: string; type: string; summary: string; data: string; source_chapter_id: string | null }>(
    'SELECT id, name, type, summary, data, source_chapter_id FROM entities WHERE project_id = ?',
    projectId,
  )
  for (const e of entities) {
    const nodeId = `entity:${e.id}`
    nodes.set(nodeId, {
      id: nodeId,
      kind: 'entity',
      label: e.name,
      chapterId: e.source_chapter_id,
      content: `${e.name}（${e.type}）：${e.summary}`,
    })
    entityNameToNode.set(e.name.toLowerCase(), nodeId)
    try {
      const data = JSON.parse(e.data || '{}') as { aliases?: unknown }
      if (Array.isArray(data.aliases)) {
        for (const alias of data.aliases) {
          if (typeof alias === 'string' && alias.trim()) entityNameToNode.set(alias.trim().toLowerCase(), nodeId)
        }
      }
    } catch { /* ignore */ }
  }

  const relations = sql.all<{ from_entity_id: string; to_entity_id: string; label: string; type: string; strength: number }>(
    `SELECT r.from_entity_id, r.to_entity_id, r.label, r.type, r.strength
     FROM relations r LEFT JOIN relation_temporal rt ON rt.relation_id = r.id
     WHERE r.project_id = ? AND COALESCE(rt.superseded_by, '') = ''`,
    projectId,
  )
  for (const r of relations) {
    const fromId = `entity:${r.from_entity_id}`
    const toId = `entity:${r.to_entity_id}`
    if (nodes.has(fromId) && nodes.has(toId)) {
      const weight = Math.max(0.25, Math.min(1, (r.strength || 50) / 100))
      addUndirectedEdge(adj, fromId, toId, weight, r.label || r.type || 'related')
    }
  }

  const events = sql.all<{ id: string; title: string; summary: string; participants: string; location: string; chapter_id: string | null }>(
    'SELECT id, title, summary, participants, location, chapter_id FROM events WHERE project_id = ?',
    projectId,
  )
  for (const ev of events) {
    const evNodeId = `event:${ev.id}`
    nodes.set(evNodeId, {
      id: evNodeId,
      kind: 'event',
      label: ev.title,
      chapterId: ev.chapter_id,
      content: `${ev.title}：${ev.summary}`,
    })
    let participants: string[] = []
    try { participants = JSON.parse(ev.participants || '[]') } catch { /* ignore */ }
    for (const p of participants) {
      const target = entityNameToNode.get(String(p).trim().toLowerCase())
      if (target) addUndirectedEdge(adj, evNodeId, target, 0.85, 'participant')
    }
    if (ev.location) {
      const locNode = entityNameToNode.get(ev.location.trim().toLowerCase())
      if (locNode) addUndirectedEdge(adj, evNodeId, locNode, 0.7, 'location')
    }
  }

  // Cap chunk indexing in graph to most recent/important 1200 chunks to keep PPR < 5ms even on million-word books.
  const chunks = sql.all<{ id: string; chapter_id: string | null; content: string; summary: string; keywords: string }>(
    "SELECT id, chapter_id, content, summary, keywords FROM memory_chunks WHERE project_id = ? AND source_type = 'chapter' ORDER BY importance DESC, created_at DESC LIMIT 1200",
    projectId,
  )
  const entityNames = [...entityNameToNode.entries()].filter(([name]) => name.length >= 2)
  for (const ch of chunks) {
    const chNodeId = `chunk:${ch.id}`
    nodes.set(chNodeId, {
      id: chNodeId,
      kind: 'chunk',
      label: ch.summary || ch.content.slice(0, 40),
      chapterId: ch.chapter_id,
      content: ch.content,
    })
    const hay = `${ch.summary} ${ch.keywords} ${ch.content}`.toLowerCase()
    let linked = 0
    for (const [name, eNodeId] of entityNames) {
      if (hay.includes(name)) {
        addUndirectedEdge(adj, chNodeId, eNodeId, 0.6, 'mentions')
        linked += 1
        if (linked >= 10) break
      }
    }
  }

  const clues = sql.all<{ id: string; title: string; notes: string; author_truth: string; setup_chapter_id: string | null }>(
    `SELECT f.id, f.title, f.notes, COALESCE(m.author_truth, '') author_truth, f.setup_chapter_id
     FROM foreshadowing f LEFT JOIN foreshadowing_meta m ON m.foreshadowing_id = f.id
     WHERE f.project_id = ?`,
    projectId,
  )
  for (const clue of clues) {
    const fNodeId = `foreshadowing:${clue.id}`
    nodes.set(fNodeId, {
      id: fNodeId,
      kind: 'foreshadowing',
      label: clue.title,
      chapterId: clue.setup_chapter_id,
      content: `${clue.title}：${clue.notes || clue.author_truth}`,
    })
    const hay = `${clue.title} ${clue.notes}`.toLowerCase()
    for (const [name, eNodeId] of entityNames) {
      if (hay.includes(name)) addUndirectedEdge(adj, fNodeId, eNodeId, 0.75, 'foreshadows')
    }
  }

  const built: ProjectGraphCache = { version, nodes, adj }
  graphCache.set(projectId, built)
  if (graphCache.size > 12) graphCache.delete(graphCache.keys().next().value as string)
  return built
}

export interface PprHit {
  nodeId: string
  kind: GraphNode['kind']
  label: string
  chapterId: string | null
  content: string
  pprScore: number
  hops: number
}

// Personalized PageRank multi-hop associative recall (< 5ms on sparse narrative graphs).
export function pprMultiHopSearch(
  projectId: string,
  query: string,
  options: { limit?: number; alpha?: number; iterations?: number; excludeKinds?: Array<GraphNode['kind']> } = {},
): PprHit[] {
  const { limit = 8, alpha = 0.25, iterations = 10, excludeKinds = [] } = options
  const graph = buildProjectGraph(projectId)
  if (graph.nodes.size === 0) return []

  const { terms, entityNames } = expandedTerms(projectId, query)
  const seeds = new Map<string, number>()
  const normalizedQuery = query.trim().toLowerCase()

  for (const [nodeId, node] of graph.nodes) {
    const hay = `${node.label} ${node.content}`.toLowerCase()
    let seedScore = 0
    for (const name of entityNames) {
      if (node.kind === 'entity' && node.label.toLowerCase() === name.toLowerCase()) seedScore += 3
      else if (hay.includes(name.toLowerCase())) seedScore += 1
    }
    for (const term of terms) {
      if (term.length >= 2 && hay.includes(term.toLowerCase())) seedScore += 0.5
    }
    if (normalizedQuery && node.label.toLowerCase().includes(normalizedQuery)) seedScore += 2
    if (seedScore > 0) seeds.set(nodeId, seedScore)
  }

  if (seeds.size === 0) return []
  const seedTotal = [...seeds.values()].reduce((s, v) => s + v, 0)
  const personalization = new Map<string, number>()
  for (const [id, score] of seeds) personalization.set(id, score / seedTotal)

  // BFS hop distances from seed nodes for explainability
  const hops = new Map<string, number>()
  const queue: string[] = []
  for (const id of seeds.keys()) {
    hops.set(id, 0)
    queue.push(id)
  }
  let head = 0
  while (head < queue.length) {
    const curr = queue[head++]
    const currHop = hops.get(curr) ?? 0
    if (currHop >= 3) continue
    for (const edge of graph.adj.get(curr) || []) {
      if (!hops.has(edge.to)) {
        hops.set(edge.to, currHop + 1)
        queue.push(edge.to)
      }
    }
  }

  let ranks = new Map<string, number>(personalization)
  for (let iter = 0; iter < iterations; iter += 1) {
    const next = new Map<string, number>()
    for (const [id, pVal] of personalization) {
      next.set(id, alpha * pVal)
    }
    for (const [nodeId, rVal] of ranks) {
      if (rVal <= 1e-7) continue
      const edges = graph.adj.get(nodeId)
      if (!edges || edges.length === 0) {
        for (const [sid, pVal] of personalization) {
          next.set(sid, (next.get(sid) || 0) + (1 - alpha) * rVal * pVal)
        }
        continue
      }
      const weightSum = edges.reduce((s, e) => s + e.weight, 0)
      for (const edge of edges) {
        const contrib = (1 - alpha) * rVal * (edge.weight / weightSum)
        next.set(edge.to, (next.get(edge.to) || 0) + contrib)
      }
    }
    ranks = next
  }

  const excluded = new Set(excludeKinds)
  return [...ranks.entries()]
    .map(([nodeId, score]) => {
      const node = graph.nodes.get(nodeId)!
      return {
        nodeId,
        kind: node.kind,
        label: node.label,
        chapterId: node.chapterId,
        content: node.content,
        pprScore: Number(score.toFixed(4)),
        hops: hops.get(nodeId) ?? 99,
      }
    })
    .filter((item) => !excluded.has(item.kind) && item.pprScore > 0.001)
    .sort((a, b) => b.pprScore - a.pprScore)
    .slice(0, limit)
}

// H-MEM coarse-to-fine routing: locate relevant plotlines & volumes first, then drill into chapters/beats/chunks.
export interface CoarseToFineResult {
  matchedPlotlines: Array<{ id: string; name: string; summary: string; score: number }>
  matchedBeats: Array<{ id: string; title: string; chapterId: string | null; goal: string; score: number }>
  directHits: SearchHit[]
  multiHopHits: PprHit[]
}

export async function coarseToFineRoute(
  projectId: string,
  query: string,
  options: { currentChapterId?: string; limit?: number; excludeFuture?: boolean } = {},
): Promise<CoarseToFineResult> {
  const { terms } = expandedTerms(projectId, query)
  const scoreText = (text: string) => {
    const low = text.toLowerCase()
    return terms.reduce((s, t) => s + (low.includes(t.toLowerCase()) ? Math.min(t.length, 6) : 0), 0)
  }

  const plotlines = sql.all<{ id: string; name: string; summary: string }>(
    'SELECT id, name, summary FROM plotlines WHERE project_id = ?',
    projectId,
  )
  const matchedPlotlines = plotlines
    .map((p) => ({ ...p, score: scoreText(`${p.name} ${p.summary}`) }))
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)

  const beats = sql.all<{ id: string; title: string; chapter_id: string | null; goal: string; conflict: string }>(
    'SELECT id, title, chapter_id, goal, conflict FROM story_beats WHERE project_id = ?',
    projectId,
  )
  const matchedBeats = beats
    .map((b) => ({
      id: b.id,
      title: b.title,
      chapterId: b.chapter_id,
      goal: b.goal,
      score: scoreText(`${b.title} ${b.goal} ${b.conflict}`),
    }))
    .filter((b) => b.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)

  const directHits = await searchMemory(projectId, query, options.limit ?? 8, options.currentChapterId, {
    excludeFuture: options.excludeFuture,
  })
  const multiHopHits = pprMultiHopSearch(projectId, query, {
    limit: 6,
    excludeKinds: ['foreshadowing'],
  })

  return { matchedPlotlines, matchedBeats, directHits, multiHopHits }
}

// Zep / Graphiti bi-temporal edge closing: supersede old fact without deleting historical audit trail.
export function supersedeFact(
  projectId: string,
  oldFactId: string,
  next: {
    subject: string
    predicate: string
    value: string
    sourceChapterId?: string | null
    introducedPosition?: number
    storyTick: number
    evidence?: string
    canonStatus?: string
  },
): { newFactId: string; closedFactId: string } {
  const newFactId = sql.id()
  const stamp = sql.now()
  db.transaction(() => {
    sql.run(
      `INSERT INTO fact_temporal (fact_id, valid_from_tick, valid_to_tick, superseded_by)
       VALUES (?, NULL, ?, ?)
       ON CONFLICT(fact_id) DO UPDATE SET valid_to_tick = excluded.valid_to_tick, superseded_by = excluded.superseded_by`,
      oldFactId,
      next.storyTick,
      newFactId,
    )
    sql.run('UPDATE story_facts SET updated_at = ? WHERE id = ? AND project_id = ?', stamp, oldFactId, projectId)
    sql.run(
      `INSERT INTO story_facts (
        id, project_id, subject, predicate, value, source_chapter_id,
        introduced_position, importance, canon_status, evidence, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 75, ?, ?, ?, ?)`,
      newFactId,
      projectId,
      next.subject,
      next.predicate,
      next.value,
      next.sourceChapterId ?? null,
      next.introducedPosition ?? 0,
      next.canonStatus ?? 'canon',
      next.evidence ?? '',
      stamp,
      stamp,
    )
    sql.run(
      `INSERT INTO fact_temporal (fact_id, valid_from_tick, valid_to_tick, superseded_by) VALUES (?, ?, NULL, '')`,
      newFactId,
      next.storyTick,
    )
  })()
  invalidateProjectGraph(projectId)
  return { newFactId, closedFactId: oldFactId }
}

export function queryFactsAtTick(projectId: string, storyTick?: number | null) {
  if (storyTick === null || storyTick === undefined) {
    return sql.all<{
      id: string
      subject: string
      predicate: string
      value: string
      canon_status: string
      valid_from_tick: number | null
      valid_to_tick: number | null
      superseded_by: string
      evidence: string
    }>(
      `SELECT f.id, f.subject, f.predicate, f.value, f.canon_status,
              t.valid_from_tick, t.valid_to_tick, COALESCE(t.superseded_by, '') superseded_by, f.evidence
       FROM story_facts f LEFT JOIN fact_temporal t ON t.fact_id = f.id
       WHERE f.project_id = ? AND COALESCE(t.superseded_by, '') = '' ORDER BY f.introduced_position ASC`,
      projectId,
    )
  }
  return sql.all<{
    id: string
    subject: string
    predicate: string
    value: string
    canon_status: string
    valid_from_tick: number | null
    valid_to_tick: number | null
    superseded_by: string
    evidence: string
  }>(
    `SELECT f.id, f.subject, f.predicate, f.value, f.canon_status,
            t.valid_from_tick, t.valid_to_tick, COALESCE(t.superseded_by, '') superseded_by, f.evidence
     FROM story_facts f LEFT JOIN fact_temporal t ON t.fact_id = f.id
     WHERE f.project_id = ?
       AND (t.valid_from_tick IS NULL OR t.valid_from_tick <= ?)
       AND (t.valid_to_tick IS NULL OR t.valid_to_tick > ?)
     ORDER BY f.introduced_position ASC`,
    projectId,
    storyTick,
    storyTick,
  )
}

export interface ForeshadowingAlert {
  id: string
  title: string
  stage: string
  alertType: 'forgotten' | 'orphan' | 'unverified_payoff'
  message: string
}

export function scanForeshadowingHealth(projectId: string, currentPosition: number, forgetThreshold = 6): ForeshadowingAlert[] {
  const rows = sql.all<{
    id: string
    title: string
    stage: string
    status: string
    setup_chapter_id: string | null
    payoff_chapter_id: string | null
    last_mentioned_position: number
    evidence_refs: string
  }>(
    `SELECT f.id, f.title, COALESCE(m.stage, 'idea') stage, f.status, f.setup_chapter_id, f.payoff_chapter_id,
            COALESCE(m.last_mentioned_position, -1) last_mentioned_position, COALESCE(m.evidence_refs, '[]') evidence_refs
     FROM foreshadowing f LEFT JOIN foreshadowing_meta m ON m.foreshadowing_id = f.id
     WHERE f.project_id = ?`,
    projectId,
  )
  const chapterIds = new Set(
    sql.all<{ id: string }>('SELECT id FROM chapters WHERE project_id = ?', projectId).map((c) => c.id),
  )
  const alerts: ForeshadowingAlert[] = []
  for (const row of rows) {
    if (row.stage === 'retro_verified' || row.status === 'resolved') continue
    if (row.setup_chapter_id && !chapterIds.has(row.setup_chapter_id)) {
      alerts.push({
        id: row.id,
        title: row.title,
        stage: row.stage,
        alertType: 'orphan',
        message: `伏笔「${row.title}」绑定的埋设章节已不存在，需重新挂载或清理。`,
      })
      continue
    }
    if (row.payoff_chapter_id && !chapterIds.has(row.payoff_chapter_id)) {
      alerts.push({
        id: row.id,
        title: row.title,
        stage: row.stage,
        alertType: 'orphan',
        message: `伏笔「${row.title}」计划回收章节已不存在，可能沦为孤儿伏笔。`,
      })
    }
    if (
      ['planted', 'noticed', 'reinforced', 'partial_reveal'].includes(row.stage) &&
      row.last_mentioned_position >= 0 &&
      currentPosition - row.last_mentioned_position >= forgetThreshold
    ) {
      alerts.push({
        id: row.id,
        title: row.title,
        stage: row.stage,
        alertType: 'forgotten',
        message: `伏笔「${row.title}」已有 ${currentPosition - row.last_mentioned_position} 章未提及，建议在近期场景强化。`,
      })
    }
    if (row.stage === 'paid_off') {
      let refs: unknown[] = []
      try { refs = JSON.parse(row.evidence_refs || '[]') } catch { /* ignore */ }
      if (refs.length < 2) {
        alerts.push({
          id: row.id,
          title: row.title,
          stage: row.stage,
          alertType: 'unverified_payoff',
          message: `伏笔「${row.title}」已回收但前文铺垫证据不足（当前 ${refs.length} 条），可能显得突兀。`,
        })
      }
    }
  }
  return alerts
}

// Asynchronous Sleep Consolidation after a scene/chapter commit:
// updates hierarchical summary node and invalidates PPR graph cache without blocking the UI.
export function consolidateSceneMemory(
  projectId: string,
  chapterId: string,
  summaryText: string,
  keywords = '',
) {
  const stamp = sql.now()
  const existing = sql.get<{ id: string }>(
    "SELECT id FROM memory_summaries WHERE project_id = ? AND level = 'chapter' AND ref_id = ?",
    projectId,
    chapterId,
  )
  if (existing) {
    sql.run(
      'UPDATE memory_summaries SET summary = ?, keywords = ?, updated_at = ? WHERE id = ?',
      summaryText,
      keywords,
      stamp,
      existing.id,
    )
  } else {
    sql.run(
      `INSERT INTO memory_summaries (id, project_id, level, ref_id, parent_id, summary, keywords, child_ids, updated_at)
       VALUES (?, ?, 'chapter', ?, NULL, ?, ?, '[]', ?)`,
      sql.id(),
      projectId,
      chapterId,
      summaryText,
      keywords,
      stamp,
    )
  }
  invalidateProjectGraph(projectId)
}
