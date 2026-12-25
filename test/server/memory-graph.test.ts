import { describe, expect, it } from 'vitest'
import { sql } from '../../server/core/db.ts'
import { getFormatProfile, listFormatProfiles } from '../../server/formats/formats.ts'
import {
  coarseToFineRoute,
  consolidateSceneMemory,
  pprMultiHopSearch,
  queryFactsAtTick,
  scanForeshadowingHealth,
  supersedeFact,
} from '../../server/memory/memory-graph.ts'

describe('V2 Million-Word Memory Graph & Formats', () => {
  it('supports HippoRAG PPR multi-hop recall across entity-relation-event chains', () => {
    const project = sql.get<{ id: string }>("SELECT id FROM projects WHERE name='雾港纪事'")!
    const hits = pprMultiHopSearch(project.id, '林雾 第七码头', { limit: 8 })
    expect(hits.length).toBeGreaterThan(0)
    // Should reach multi-hop connected entities like 潮汐议会 or 林澈 or 季岚
    const labels = hits.map((h) => h.label)
    expect(labels.some((l) => ['林雾', '第七码头', '潮汐议会', '林澈', '季岚'].includes(l))).toBe(true)
  })

  it('supports Zep bi-temporal fact superseding and point-in-time queries', () => {
    const projectId = sql.id()
    const stamp = sql.now()
    sql.run(
      `INSERT INTO projects (id, name, genre, premise, status, word_goal, imported, created_at, updated_at, format_type)
       VALUES (?, '时序测试', '仙侠', '测试双时序', 'active', 1000000, 0, ?, ?, 'webnovel')`,
      projectId,
      stamp,
      stamp,
    )
    const oldId = sql.id()
    sql.run(
      `INSERT INTO story_facts (
        id, project_id, subject, predicate, value, source_chapter_id,
        introduced_position, importance, canon_status, evidence, created_at, updated_at
      ) VALUES (?, ?, '主角', '境界', '筑基期', NULL, 1, 80, 'canon', '第10章突破筑基', ?, ?)`,
      oldId,
      projectId,
      stamp,
      stamp,
    )
    sql.run(`INSERT INTO fact_temporal (fact_id, valid_from_tick, valid_to_tick, superseded_by) VALUES (?, 10, NULL, '')`, oldId)

    supersedeFact(projectId, oldId, {
      subject: '主角',
      predicate: '境界',
      value: '元婴期',
      introducedPosition: 300,
      storyTick: 300,
      evidence: '第300章渡劫成婴',
    })

    // Flashback query at tick 50 sees 筑基期
    const at50 = queryFactsAtTick(projectId, 50)
    expect(at50).toHaveLength(1)
    expect(at50[0].value).toBe('筑基期')

    // Current query at tick 350 sees 元婴期
    const at350 = queryFactsAtTick(projectId, 350)
    expect(at350).toHaveLength(1)
    expect(at350[0].value).toBe('元婴期')

    // Default active query excludes superseded facts
    const active = queryFactsAtTick(projectId)
    expect(active).toHaveLength(1)
    expect(active[0].value).toBe('元婴期')
  })

  it('routes coarse-to-fine across plotlines, beats, direct hits, and PPR hits', async () => {
    const project = sql.get<{ id: string }>("SELECT id FROM projects WHERE name='雾港纪事'")!
    const stamp = sql.now()
    const beatId = sql.id()
    sql.run(
      `INSERT INTO story_beats (id, project_id, title, goal, conflict, created_at, updated_at)
       VALUES (?, ?, '议会暗访', '林雾试探顾衡关于第七码头的秘密', '顾衡施压索要渗水地图', ?, ?)`,
      beatId,
      project.id,
      stamp,
      stamp,
    )
    const routed = await coarseToFineRoute(project.id, '第七码头 顾衡')
    expect(routed.matchedPlotlines.length).toBeGreaterThan(0)
    expect(routed.matchedBeats.some((b) => b.id === beatId)).toBe(true)
    expect(routed.directHits.length).toBeGreaterThan(0)
    expect(routed.multiHopHits.length).toBeGreaterThan(0)
  })

  it('detects forgotten and unverified-payoff foreshadowing & consolidates scene memory', () => {
    const project = sql.get<{ id: string }>("SELECT id FROM projects WHERE name='雾港纪事'")!
    const chapter = sql.get<{ id: string }>('SELECT id FROM chapters WHERE project_id = ? LIMIT 1', project.id)!
    const stamp = sql.now()
    const fId = sql.id()
    sql.run(
      `INSERT INTO foreshadowing (id, project_id, title, setup_chapter_id, payoff_chapter_id, status, notes, created_at)
       VALUES (?, ?, '缺角铜钥匙', ?, NULL, 'open', '暗柜钥匙', ?)`,
      fId,
      project.id,
      chapter.id,
      stamp,
    )
    sql.run(
      `INSERT INTO foreshadowing_meta (foreshadowing_id, stage, last_mentioned_position, updated_at)
       VALUES (?, 'noticed', 1, ?)`,
      fId,
      stamp,
    )
    const alerts = scanForeshadowingHealth(project.id, 10, 6)
    expect(alerts.some((a) => a.id === fId && a.alertType === 'forgotten')).toBe(true)

    consolidateSceneMemory(project.id, chapter.id, '林雾在石滩苏醒并拾得渗水地图', '林雾 地图')
    const saved = sql.get<{ summary: string }>(
      "SELECT summary FROM memory_summaries WHERE project_id = ? AND level = 'chapter' AND ref_id = ?",
      project.id,
      chapter.id,
    )
    expect(saved?.summary).toContain('渗水地图')
  })

  it('provides four built-in format profiles with screenplay and webnovel support', () => {
    const profiles = listFormatProfiles()
    expect(profiles.map((p) => p.id)).toEqual(['novel', 'webnovel', 'screenplay', 'short_drama'])
    expect(getFormatProfile('screenplay').editorStyle).toBe('fountain')
    expect(getFormatProfile('unknown').id).toBe('novel')
  })
})
