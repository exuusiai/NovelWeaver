import { isNominalRoleName, normalizeName } from '../memory/entity-ontology.ts'
import { z } from 'zod'
import { aliases } from '../../shared/characters.ts'
import { cardData, characterProfiles } from '../core/characters.ts'
import { db, sql } from '../core/db.ts'
import { characterNameVariants, rolePair } from '../io/analyzer.ts'
import { decodeRow, recordEntityEdit, refreshEntityMemory, snapshotEntity } from './helpers.ts'

type Row = Record<string, unknown>
const fail = (message: string, status = 409): never => { throw Object.assign(new Error(message), { status }) }
const pairKey = (a: string, b: string) => JSON.stringify([a,b].sort())

export function duplicateGroups(projectId: string, allTypes = false) {
  const profiles = characterProfiles(projectId)
  const dismissed = new Set(sql.all<{ pair: string }>('SELECT pair FROM dismissed_entity_pairs WHERE project_id=?', projectId).map(r => r.pair))
  const cards = sql.all<{ id: string; name: string; type: string; data: string; updated_at: string }>(
    "SELECT id,name,type,data,updated_at FROM entities WHERE project_id=? AND (? OR type='character') AND canon_status!='deprecated' ORDER BY canon_status='canon' DESC,name,id", projectId, Number(allTypes))
  const distinct = new Set(sql.all<{ a: string; b: string }>(
    "SELECT from_entity_id a,to_entity_id b FROM relations WHERE project_id=? AND canon_status!='deprecated' AND type IN ('family','parent_of','sibling','same_person','identity_of','owns','member','located_at')",
    projectId).map(r => pairKey(r.a,r.b)))
  const identifiers = new Map<string,string[]>()
  const variants = new Map<string, typeof cards>()
  for (const card of cards) {
    const data = cardData(card.data)
    // Independent blocks for canonical spellings, aliases, full names and
    // title-stripped forms. Never use arbitrary prefix or surname overlap.
    const names = [card.name, ...aliases(data.aliases), ...aliases(data.fullName)].filter(n => !rolePair(n,card.name))
    identifiers.set(card.id,names)
    const keys = names.flatMap(n => card.type === 'character' ? [...characterNameVariants(n)] : [normalizeName(n)])
    for (const key of new Set(keys.filter(Boolean))) {
      const name = card.type + ':' + key
      if (!variants.has(name)) variants.set(name, [])
      variants.get(name)!.push(card)
    }
  }
  const allowed = (a: typeof cards[number], b: typeof cards[number]) =>
    !identifiers.get(a.id)!.some(n => rolePair(n,b.name)) && !identifiers.get(b.id)!.some(n => rolePair(n,a.name)) &&
    !distinct.has(pairKey(a.id,b.id)) &&
    !dismissed.has(pairKey(a.id, b.id)) && !dismissed.has(pairKey(a.name, b.name))
  // Group by a shared spelling, never by transitive similarity alone. If two
  // members cannot be combined, keep the other valid pairs available for review.
  const groups = new Map<string, { cards: typeof cards; sharedAliases: string[] }>()
  for (const [name, members] of variants) {
    if (members.length < 2) continue
    const sets = members.every((a,i) => members.slice(i+1).every(b => allowed(a,b)))
      ? [members] : members.flatMap((a,i) => members.slice(i+1).filter(b => allowed(a,b)).map(b => [a,b]))
    for (const set of sets) {
      const key = JSON.stringify(set.map(m => m.id))
      if (!groups.has(key)) groups.set(key, { cards: set, sharedAliases: [] })
      groups.get(key)!.sharedAliases.push(name.slice(name.indexOf(':')+1))
    }
  }
  const sorted = [...groups.values()].sort((a,b) => b.cards.length - a.cards.length)
  const covered = new Set<string>()
  return sorted.flatMap(({ cards, sharedAliases }) => {
    const pairs = cards.flatMap((a,i) => cards.slice(i+1).map(b => pairKey(a.id, b.id)))
    if (pairs.every(pair => covered.has(pair))) return []
    pairs.forEach(pair => covered.add(pair))
    const [left, right] = cards
    return [{
      leftId: left.id, leftName: left.name, rightId: right.id, rightName: right.name,
      reason: '规范名、全名、别称或称谓重合', sharedAliases,
      confidence: cards.some(c => isNominalRoleName(c.name)) ? .62
        : cards.every(c => normalizeName(c.name) === normalizeName(left.name)) ? .98
        : cards.length === 2 && sharedAliases.some(a => a.length > 1 && cards.some(c => normalizeName(c.name) === a) &&
            cards.some(c => aliases(cardData(c.data).aliases).some(n => normalizeName(n) === a))) ? .91 : .78,
      members: cards.map(({ id,name,updated_at }) => ({ id,name,updated_at, mentions: profiles.get(id)?.mentions ?? 0 })),
    }]
  })
}

export const mergeGroup = z.object({
  targetId: z.string().min(1), sourceIds: z.array(z.string().min(1)).min(1),
  versions: z.record(z.string(), z.string()).optional(),
})
type Group = z.infer<typeof mergeGroup>

function verify(projectId: string, ids: string[], versions?: Group['versions']) {
  return ids.map(id => {
    const row = snapshotEntity(id)
    if (!row || row.project_id !== projectId) return fail('档案不存在或不属于当前项目，请刷新后重新选择。', 400)
    if (versions && versions[id] !== row.updated_at) fail('档案已更新，请重新审阅。')
    return row
  })
}

export function dismissGroup(projectId: string, ids: string[]) {
  const rows = verify(projectId, [...new Set(ids)])
  db.transaction(() => {
    rows.forEach((a,i) => rows.slice(i+1).forEach(b => {
      const save = (key: string) => sql.run('INSERT OR IGNORE INTO dismissed_entity_pairs(project_id,pair) VALUES (?,?)', projectId, key)
      save(pairKey(String(a.id), String(b.id)))
      if (a.name !== b.name) save(pairKey(String(a.name), String(b.name)))
    }))
  })()
}

type Reference = { table: 'story_beats' | 'events'; id: string; field: 'participants' | 'pov_entity_id'; before: string; after: string }
type Snapshot = { entities: Row[]; relations: Row[]; removed?: Row[]; temporal?: Row[]; refs?: Reference[]; addedAliases?: string[]; mergedData?: string }

export type MergeUndo = { targetId: string; snapshot: Snapshot }
export function mergeGroups(projectId: string, groups: Group[], batchUndo?: MergeUndo[]) {
  const all = groups.flatMap(g => [g.targetId, ...g.sourceIds])
  if (new Set(all).size !== all.length) fail('同一档案不能重复合并，请检查保留项及各组选择。', 400)
  return db.transaction(() => groups.map(({ targetId, sourceIds, versions }) => {
    const entities = verify(projectId, [targetId, ...sourceIds], versions)
    const [target, ...sources] = entities
    const data = cardData(target.data)
    const old = aliases(data.aliases)
    const merged = aliases([...old, ...sources.flatMap(s => [s.name, ...aliases(cardData(s.data).aliases)])]).filter(n => n !== target.name)
    data.aliases = merged
    if (data.source === 'model-analysis') data.source = 'user-correction'
    const marks = sourceIds.map(() => '?').join(',')
    const relations = sql.all<Row>(`SELECT * FROM relations WHERE project_id=? AND
      (from_entity_id IN (${marks}) OR to_entity_id IN (${marks}))`, projectId, ...sourceIds, ...sourceIds)
    const snapshot: Snapshot = { entities, relations, removed: [], temporal: [], refs: [], mergedData: JSON.stringify(data), addedAliases: merged.filter(n => !old.includes(n)) }
    const move = (value: unknown) => sourceIds.includes(String(value)) ? targetId : value
    for (const r of relations) {
      const from = move(r.from_entity_id), to = move(r.to_entity_id)
      if (from === to) {
        snapshot.removed!.push(r)
        const temporal = sql.get<Row>('SELECT * FROM relation_temporal WHERE relation_id=?', r.id)
        if (temporal) snapshot.temporal!.push(temporal)
        sql.run('DELETE FROM relations WHERE id=?', r.id)
      } else {
        // Distinct records may have different time ranges or evidence.
        sql.run('UPDATE relations SET from_entity_id=?,to_entity_id=? WHERE id=?', from, to, r.id)
      }
    }
    for (const table of ['story_beats', 'events'] as const) {
      const rows = sql.all<{ id: string; participants: string; pov_entity_id?: string }>(
        `SELECT id,participants${table === 'story_beats' ? ',pov_entity_id' : ''} FROM ${table} WHERE project_id=?`, projectId)
      for (const row of rows) {
        const update = (field: Reference['field'], after: string) => {
          snapshot.refs!.push({ table, id: row.id, field, before: row[field]!, after })
          sql.run(`UPDATE ${table} SET ${field}=? WHERE id=?`, after, row.id)
        }
        if (row.pov_entity_id && sourceIds.includes(row.pov_entity_id)) update('pov_entity_id', targetId)
        let list: unknown
        try { list = JSON.parse(row.participants) } catch { continue }
        if (Array.isArray(list) && list.some(id => sourceIds.includes(id))) {
          const moved = list.map(move)
          const first = moved.indexOf(targetId)
          update('participants', JSON.stringify(moved.filter((id, i) => id !== targetId || i === first)))
        }
      }
    }
    sql.run('UPDATE entities SET data=?, updated_at=? WHERE id=?', JSON.stringify(data), sql.now(), targetId)
    for (const id of sourceIds) {
      sql.run("DELETE FROM memory_fts WHERE id IN (SELECT id FROM memory_chunks WHERE source_type='entity' AND source_id=?)", id)
      sql.run("DELETE FROM memory_chunks WHERE source_type='entity' AND source_id=?", id)
      sql.run('DELETE FROM entities WHERE id=?', id)
    }
    refreshEntityMemory(targetId)
    batchUndo?.push({ targetId, snapshot })
    const editId = batchUndo ? '' : recordEntityEdit(projectId, 'merge', targetId, snapshot, {
      targetId, sourceIds, label: sources.map(s => s.name).join('、') + ' → ' + target.name,
    })
    return { entity: decodeRow(snapshotEntity(targetId)!), editId }
  }))()
}

// Called within the undo transaction. Preserve unrelated later edits on the target.
export function undoMerge(snapshot: Snapshot, targetId: string) {
  const target = snapshotEntity(targetId)
  if (!target) return fail('保留项已被移除，请先撤销后续合并。')
  const before = snapshot.entities.find(e => e.id === targetId)!
  const sources = snapshot.entities.filter(e => e.id !== targetId)
  const ids = new Set(sources.map(s => s.id))
  const data = cardData(target.data)
  const previous = cardData(before.data)
  const added = snapshot.addedAliases ?? sources.flatMap(s => [String(s.name), ...aliases(cardData(s.data).aliases)])
  const rest = aliases(data.aliases).filter(n => !added.includes(n))
  data.aliases = aliases([...aliases(previous.aliases), ...rest])
  if (!aliases(data.aliases).length && !('aliases' in previous)) delete data.aliases
  if (previous.source === 'model-analysis' && data.source === 'user-correction') data.source = previous.source
  sql.run('UPDATE entities SET data=?,updated_at=? WHERE id=?',
    snapshot.mergedData === target.data ? before.data : JSON.stringify(data), sql.now(), targetId)
  for (const e of sources) {
    if (snapshotEntity(String(e.id))) fail('原档案已恢复，请刷新后检查。')
    sql.run('INSERT INTO entities VALUES (?,?,?,?,?,?,?,?,?,?,?)', e.id,e.project_id,e.type,e.name,e.summary,e.data,e.canon_status,e.confidence,e.source_chapter_id,e.created_at,e.updated_at)
  }
  for (const r of snapshot.relations) {
    if (snapshot.removed?.some(item => item.id === r.id) || (!snapshot.removed && !sql.get('SELECT id FROM relations WHERE id=?', r.id))) {
      sql.run('INSERT INTO relations (id,project_id,from_entity_id,to_entity_id,type,label,sentiment,strength,valid_from,valid_to,created_at,canon_status,evidence,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        r.id,r.project_id,r.from_entity_id,r.to_entity_id,r.type,r.label,r.sentiment,r.strength,r.valid_from,r.valid_to,r.created_at,r.canon_status ?? 'candidate',r.evidence ?? '',r.updated_at ?? '')
    } else for (const field of ['from_entity_id','to_entity_id']) {
      if (ids.has(r[field])) sql.run(`UPDATE relations SET ${field}=? WHERE id=? AND ${field}=?`, r[field], r.id, targetId)
    }
  }
  for (const t of snapshot.temporal ?? []) sql.run('INSERT INTO relation_temporal VALUES (?,?,?,?)', t.relation_id,t.valid_from_tick,t.valid_to_tick,t.superseded_by)
  for (const ref of snapshot.refs ?? []) {
    if (!['story_beats','events'].includes(ref.table) || !['participants','pov_entity_id'].includes(ref.field)) fail('无效修订。')
    const result = sql.run(`UPDATE ${ref.table} SET ${ref.field}=? WHERE id=? AND ${ref.field}=?`, ref.before, ref.id, ref.after)
    if (result.changes) continue
    // Two unrelated groups can share a scene. Undo only this group's slots
    // when a later merge has already changed other participants.
    if (ref.field === 'participants') {
      const row = sql.get<{ participants: string }>(`SELECT participants FROM ${ref.table} WHERE id=?`, ref.id)
      let current: unknown
      try { current = JSON.parse(row?.participants ?? 'null') } catch { /* report a conflict below */ }
      if (Array.isArray(current) && current.filter(id => id === targetId).length === 1 && !current.some(id => ids.has(id))) {
        const original: string[] = JSON.parse(ref.before)
        const belongs = (id: string) => id === targetId || ids.has(id)
        const after: string[] = JSON.parse(ref.after)
        if (after.length === current.length && after.indexOf(targetId) === current.indexOf(targetId)) {
          const others = current.filter(id => id !== targetId)
          let next = 0
          current = original.map(id => belongs(id) ? id : others[next++])
        } else {
          current.splice(current.indexOf(targetId), 1, ...original.filter(belongs))
        }
        sql.run(`UPDATE ${ref.table} SET participants=? WHERE id=?`, JSON.stringify(current), ref.id)
        continue
      }
    }
    fail('关联记录已更新，请先撤销较新的合并或检查参与者。')
  }
  snapshot.entities.forEach(e => refreshEntityMemory(String(e.id)))
}
