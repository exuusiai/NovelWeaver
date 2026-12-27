import { z } from 'zod'
import { aliases, characterTier } from '../../shared/characters.ts'
import { cardData, characterProfiles } from '../core/characters.ts'
import { db, sql } from '../core/db.ts'
import { classifyEntityType, normalizeName, rolePair } from '../memory/entity-ontology.ts'
import { duplicateGroups, mergeGroups, undoMerge, type MergeUndo } from './entity-merge.ts'
import { contentHash, recordEntityEdit, refreshEntityMemory, snapshotEntity } from './helpers.ts'

type Card = { id: string; name: string; type: string; summary: string; data: string; updated_at: string }
type Edge = { id: string; from_entity_id: string; to_entity_id: string; type: string; updated_at: string }
type Undo = { fields: { id: string; field: 'type' | 'tier'; before?: string; after: string }[]; links: Edge[]; merges: MergeUndo[] }
const conflict = (): never => { throw Object.assign(new Error('建议或关联记录已变化，请刷新后重新审阅。'), { status: 409 }) }

export function semanticAudit(projectId: string) {
  const cards = sql.all<Card>("SELECT * FROM entities WHERE project_id=? AND canon_status!='deprecated' ORDER BY name,id", projectId)
  const edges = sql.all<Edge>("SELECT * FROM relations WHERE project_id=? AND canon_status!='deprecated' ORDER BY id", projectId)
  const profiles = characterProfiles(projectId)
  const adjacent = new Map<string,Edge[]>()
  for (const edge of edges) for (const id of [edge.from_entity_id,edge.to_entity_id]) {
    if (!adjacent.has(id)) adjacent.set(id,[])
    adjacent.get(id)!.push(edge)
  }
  const byName = new Map<string,Set<Card>>()
  for (const c of cards) for (const n of [c.name,...aliases(cardData(c.data).aliases)]) {
    if (rolePair(c.name,n)) continue
    const key = normalizeName(n)
    if (!byName.has(key)) byName.set(key,new Set())
    byName.get(key)!.add(c)
  }
  const reclassify = [], tierAdjustments = []
  for (const card of cards) {
    const { id, name, type } = card
    const related = adjacent.get(id) ?? []
    const check = classifyEntityType(card,related)
    if (type !== check.type) {
      const owners = [...byName.get(normalizeName(check.ownerName ?? '')) ?? []].filter(c =>
        ['character','faction'].includes(c.type) && c.id !== id)
      const owner = owners.length === 1 && check.relationType &&
        !related.some(r => r.from_entity_id === owners[0].id || r.to_entity_id === owners[0].id)
        ? { id: owners[0].id, name: owners[0].name, type: check.relationType } : undefined
      reclassify.push({ id, name, from: type, to: check.type, reason: check.reason, confidence: check.confidence, owner })
      continue
    }
    const p = profiles.get(id), data = cardData(card.data)
    if (!p || characterTier(data.tierOverride)) continue
    const from = characterTier(data.tier) ?? 'supporting'
    if (from === p.tier) continue
    tierAdjustments.push({ id, name, from, to: p.tier, salience: p.salience, chapterCount: p.chapters,
      volumeDispersion: p.volumeDispersion, volumeCount: p.volumeCount, confidence: check.nominal ? .98 : .85,
      reason: check.nominal ? check.reason : '按共现关系、出场跨度、行动与主线参与度校准' })
  }
  const manual = new Set(cards.filter(c => characterTier(cardData(c.data).tierOverride)).map(c => c.id))
  const moved = new Set(reclassify.map(c => c.id))
  const merges = duplicateGroups(projectId,true).filter(g => g.members.every(m => !moved.has(m.id))).map(group => {
    const members = [...group.members].sort((a,b) => Number(manual.has(b.id)) - Number(manual.has(a.id)))
    const [target,...sources] = members
    const confidence = sources.some(m => manual.has(m.id)) ? .5 : group.confidence
    return { ...group, members, confidence, id: contentHash(JSON.stringify(members)), targetId: target.id, sourceIds: sources.map(m => m.id) }
  })
  const suggestions = { reclassify, merges, tierAdjustments }
  return { ...suggestions, version: contentHash(JSON.stringify([cards,edges,suggestions])) }
}

const ids = z.array(z.string().min(1)).refine(items => new Set(items).size === items.length,'不能重复选择同一项').default([])
export const selection = z.object({ version: z.string(), reclassify: ids, ownerLinks: ids, tierAdjustments: ids, merges: ids })

export function applyAudit(projectId: string, selected: z.infer<typeof selection>) {
  return db.transaction(() => {
    const report = semanticAudit(projectId)
    if (report.version !== selected.version) return conflict()
    const count = selected.reclassify.length + selected.tierAdjustments.length + selected.merges.length
    if (!count || selected.ownerLinks.some(id => !selected.reclassify.includes(id))) return conflict()
    const snapshot: Undo = { fields: [], links: [], merges: [] }
    const stamp = sql.now()
    for (const id of selected.reclassify) {
      const item = report.reclassify.find(c => c.id === id)
      if (!item) return conflict()
      snapshot.fields.push({ id, field: 'type', before: item.from, after: item.to })
      sql.run('UPDATE entities SET type=?,updated_at=? WHERE id=?',item.to,stamp,id)
      if (selected.ownerLinks.includes(id)) {
        if (!item.owner) return conflict()
        const linkId = sql.id()
        sql.run("INSERT INTO relations (id,project_id,from_entity_id,to_entity_id,type,label,created_at,updated_at,canon_status,evidence) VALUES (?,?,?,?,?,'所属关联',?,?,'candidate',?)",
          linkId,projectId,item.owner.id,id,item.owner.type,stamp,stamp,item.name)
        snapshot.links.push(sql.get<Edge>('SELECT * FROM relations WHERE id=?',linkId)!)
      }
      refreshEntityMemory(id)
    }
    for (const id of selected.tierAdjustments) {
      const item = report.tierAdjustments.find(c => c.id === id)
      if (!item) return conflict()
      const data = cardData(snapshotEntity(id)!.data)
      snapshot.fields.push({ id, field: 'tier', before: data.tier as string | undefined, after: item.to })
      data.tier = item.to
      sql.run('UPDATE entities SET data=?,updated_at=? WHERE id=?',JSON.stringify(data),stamp,id)
      refreshEntityMemory(id)
    }
    const groups = selected.merges.map(id => report.merges.find(g => g.id === id) ?? conflict())
    mergeGroups(projectId,groups,snapshot.merges)
    const editId = recordEntityEdit(projectId,'semantic-audit',null,snapshot,{ label: count + ' 项' })
    return { editId, count }
  })()
}

// Reverse the exact order of the batch. Never overwrite later edits to unrelated fields.
export function undoAudit(snapshot: Undo) {
  for (const { snapshot: merge, targetId } of snapshot.merges.reverse()) undoMerge(merge,targetId)
  for (const link of snapshot.links) {
    if (JSON.stringify(sql.get('SELECT * FROM relations WHERE id=?',link.id)) !== JSON.stringify(link)) conflict()
    sql.run('DELETE FROM relations WHERE id=?',link.id)
  }
  for (const { id,field,before,after } of snapshot.fields.reverse()) {
    const row = snapshotEntity(id) ?? conflict()
    if (field === 'type') {
      if (row.type !== after) conflict()
      sql.run('UPDATE entities SET type=?,updated_at=? WHERE id=?',before,sql.now(),id)
    } else {
      const data = cardData(row.data)
      if (data.tier !== after) conflict()
      data.tier = before
      sql.run('UPDATE entities SET data=?,updated_at=? WHERE id=?',JSON.stringify(data),sql.now(),id)
    }
    refreshEntityMemory(id)
  }
}
