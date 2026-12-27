import { isNominalRoleName, rolePair } from '../memory/entity-ontology.ts'
import { sql } from './db.ts'
import { aliases, characterTier, type CharacterTier } from '../../shared/characters.ts'

export function cardData(raw: unknown): Record<string, unknown> {
  try {
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch { /* Legacy free-text cards can still be merged. */ }
  return {}
}

export function sceneNote(summary: string) {
  return (summary.trim().match(/^[^。！？!?\n]+[。！？!?]?/)?.[0] || '').slice(0, 100)
}

/** Sparse weighted PageRank. Normalize rows once, redistribute dangling mass. */
export function weightedPageRank(graph: Map<number,number>[]) {
  const n = graph.length
  let rank = new Float64Array(n).fill(1 / n), next = new Float64Array(n)
  const offsets = new Uint32Array(n + 1)
  for (let i = 0; i < n; i++) offsets[i+1] = offsets[i] + graph[i].size
  const targets = new Uint32Array(offsets[n]), weights = new Float64Array(offsets[n])
  let pos = 0
  for (const row of graph) {
    let sum = 0
    for (const w of row.values()) sum += w
    for (const [j,w] of row) {
      targets[pos] = j
      weights[pos++] = .85 * w / sum
    }
  }
  for (let k = 0; k < 18; k++) {
    let mass = .15
    for (let i = 0; i < n; i++) if (offsets[i] === offsets[i+1]) mass += .85 * rank[i]
    next.fill(mass / n)
    for (let i = 0; i < n; i++)
      for (let p = offsets[i]; p < offsets[i+1]; p++) next[targets[p]] += rank[i] * weights[p]
    const swap = next
    next = rank
    rank = swap
  }
  return rank
}

const active = /^(?:[ \t]*(?:[：:「“]|[（(][^）)\n]{0,16}[）)]\s*[：:]?|[】\]]\s*[：:]?|\r?\n)|(?:低声|轻声|忽然|突然|终于|又|便|随即|立刻|缓缓|转身|也)?(?:说|道[：，]|问|喊|答|叫|反驳|笑|摇头|点头|开口|决定|发现|取出|拔出|冲|走|拿|伸|推|拦|举|抬|看|寻找|追|拒绝|转身|打开|选择|下令|启动|按下|击|救|调查|驾驶|尝试|赶到|发出|签下|接过|读|写|跑)|\s+(?:says?|said|asks?|asked|replied|decides?|takes?|opens?)\b)/i

type Profile = {
  names: string[]; mentions: number; chapters: number; tier: CharacterTier
  volumeCount: number; volumeDispersion: number; chapterDispersion: number
  pageRank: number; dispersion: number; agency: number; coreLink: number; salience: number
}
const profileCache = new Map<string, { key: string; profiles: Map<string, Profile> }>()

export function characterProfiles(projectId: string) {
  const cards = sql.all<{ id: string; name: string; data: string }>(
    "SELECT id,name,data FROM entities WHERE project_id=? AND type='character' AND canon_status!='deprecated' ORDER BY id", projectId)
  // Mask complete non-character names as well: a visit to someone's office
  // does not put the owner on stage.
  const objects = sql.all<{ name: string; data: string }>(
    "SELECT name,data FROM entities WHERE project_id=? AND type!='character' AND canon_status!='deprecated' ORDER BY id", projectId)
  const chapters = sql.all<{ id: string; revision: number; pov: string; volume: string | null }>(
    "SELECT c.id,c.revision,c.pov,b.volume_id volume FROM chapters c LEFT JOIN chapter_volume_bindings b ON b.chapter_id=c.id WHERE c.project_id=? ORDER BY c.position,c.id", projectId)
  const lines = sql.all<{ name: string; summary: string }>(
    "SELECT name,summary FROM plotlines WHERE project_id=? AND (type='main' OR priority='core') AND status!='deprecated'", projectId)
  const viewpoints = sql.all<{ id: string }>("SELECT DISTINCT pov_entity_id id FROM story_beats WHERE project_id=? AND pov_entity_id!=''", projectId)
  const relations = sql.all<{ a: string; b: string; strength: number }>(
    "SELECT from_entity_id a,to_entity_id b,strength FROM relations WHERE project_id=? AND canon_status!='deprecated'", projectId)
  const key = JSON.stringify([cards, objects, chapters, lines, viewpoints, relations])
  const cached = profileCache.get(projectId)
  if (cached?.key === key) return cached.profiles

  const profiles = new Map<string, Profile>()
  const byId = new Map(cards.map((c,i) => [c.id,i]))
  const names = new Map<string, number>()
  const rows = cards.map((card,i) => {
    const list = [...new Set([card.name, ...aliases(cardData(card.data).aliases).filter(a => !rolePair(card.name,a))].filter(Boolean))]
    const p: Profile = { names: list, mentions: 0, chapters: 0, tier: 'supporting', volumeCount: 0,
      volumeDispersion: 0, chapterDispersion: 0, pageRank: 0, dispersion: 0, agency: 0, coreLink: 0, salience: 0 }
    profiles.set(card.id,p)
    for (const n of list) names.set(n, names.has(n) ? -1 : i)
    return p
  })
  for (let i = 0; i < cards.length; i++) names.set(cards[i].name,i)
  for (const card of objects) for (const n of [card.name,...aliases(cardData(card.data).aliases)])
    if (n && !names.has(n) && !rolePair(n,card.name)) names.set(n,-1)
  const spans = cards.map(() => new Set<string>())
  const graph = cards.map(() => new Map<number,number>())
  const connect = (a: number, b: number, weight: number) => {
    if (a === b) return
    graph[a].set(b, (graph[a].get(b) ?? 0) + weight)
    graph[b].set(a, (graph[b].get(a) ?? 0) + weight)
  }
  for (const edge of relations) {
    const a = byId.get(edge.a), b = byId.get(edge.b)
    if (a !== undefined && b !== undefined && edge.strength > 0) connect(a,b,edge.strength / 25)
  }
  function cooccur(seen: Set<number>, weight: number) {
    if (seen.size < 2) return
    const cast = [...seen]
    // Bound the impact and cost of a long credits roll or a crowd scene.
    const window = Math.min(24, cast.length - 1)
    for (let i = 0; i < cast.length; i++)
      for (let j = i+1; j < cast.length && j <= i+window; j++) connect(cast[i],cast[j],weight / window)
  }
  const count = chapters.length
  const useVolumes = new Set(chapters.map(c => c.volume).filter(Boolean)).size > 1
  const segments = useVolumes ? new Set(chapters.map(c => c.volume)).size : Math.max(1, Math.min(8, Math.ceil(count / 4)))
  const part = new Map(chapters.map((c,i) => [c.id, useVolumes ? c.volume ?? 'unbound' : String(Math.floor(i * segments / count))]))
  const pov = new Set([...chapters.map(c => c.pov), ...viewpoints.map(v => v.id)].filter(Boolean))
  const coreActors = new Set<number>()
  if (names.size && cards.length) {
    const pattern = new RegExp([...names.keys()].sort((a,b) => b.length - a.length)
      .map(name => name.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&')).join('|'), 'gu')
    for (const { id,content } of sql.all<{ id: string; content: string }>("SELECT id,content FROM chapters WHERE project_id=? AND content!=''", projectId)) {
      const chapter = new Set<number>(), paragraph = new Set<number>()
      let end = 0
      for (const match of content.matchAll(pattern)) {
        const i = names.get(match[0])!
        if (i < 0) continue
        if (paragraph.size && content.slice(end,match.index).includes('\n')) {
          cooccur(paragraph,2)
          paragraph.clear()
        }
        end = match.index + match[0].length
        if (active.test(content.slice(end,end+30))) rows[i].agency++
        rows[i].mentions++
        chapter.add(i)
        paragraph.add(i)
      }
      cooccur(paragraph,2)
      cooccur(chapter,1)
      for (const i of chapter) {
        spans[i].add(part.get(id)!)
        rows[i].chapters++
      }
    }
    for (const line of lines) for (const text of [line.name,line.summary]) {
      for (const match of text.matchAll(pattern)) {
        const i = names.get(match[0])!
        if (i < 0) continue
        const subject = active.test(text.slice(match.index + match[0].length))
        rows[i].coreLink = Math.max(rows[i].coreLink, subject ? .9 : .4)
        if (subject) coreActors.add(i)
      }
    }
  }
  const rank = weightedPageRank(graph)
  const maxRank = rank.reduce((a,b) => Math.max(a,b),0) || 1
  const maxAgency = rows.reduce((a,p) => Math.max(a,p.agency),1)
  const eligible: number[] = []
  rows.forEach((p,i) => {
    const card = cards[i], data = cardData(card.data)
    const override = characterTier(data.tierOverride)
    const perspective = pov.has(card.id) || p.names.some(n => pov.has(n))
    if (perspective) p.coreLink = 1
    p.volumeCount = spans[i].size
    p.volumeDispersion = p.volumeCount / segments
    p.chapterDispersion = p.chapters / Math.max(1,count)
    p.dispersion = .55 * p.chapterDispersion + .45 * p.volumeDispersion
    p.pageRank = rank[i]
    const centrality = graph[i].size || p.chapters ? rank[i] / maxRank : 0
    p.salience = .35 * centrality + .30 * p.dispersion + .20 * Math.sqrt(p.agency / maxAgency) + .15 * p.coreLink
    if (override) { p.tier = override; return }
    if (isNominalRoleName(card.name)) {
      p.tier = p.volumeCount >= 2 && p.dispersion >= .25 && p.salience >= .6 ? 'supporting' : 'npc'
      return
    }
    // Early outlines have little prose. Use planned POVs and active main-line
    // subjects as provisional leads under the same top-K limit.
    const planned = count <= 2 && (perspective || coreActors.has(i)) && p.salience >= .13
    const single = count === 1 && p.agency >= 2 && p.salience >= .65
    const sustained = p.chapters >= Math.max(2, Math.ceil(count * .06)) &&
      p.volumeCount >= Math.min(2,segments) && p.volumeDispersion >= .4
    const recurrent = p.chapters >= 2 && (segments < 3 || p.volumeCount > 1 || p.chapterDispersion >= .08)
    p.tier = recurrent || !p.mentions && data.tierHint !== 'npc' ? 'supporting' : 'npc'
    if (single || planned || sustained && p.salience >= .48 && (count > 2 || !pov.size && !coreActors.size)) eligible.push(i)
  })
  const limit = Math.min(8, Math.max(3, Math.ceil(Math.sqrt(rows.length))))
  eligible.sort((a,b) => rows[b].salience - rows[a].salience || rows[b].chapters - rows[a].chapters)
  for (const i of eligible.slice(0,limit)) rows[i].tier = 'main'
  if (profileCache.size >= 8) profileCache.delete(profileCache.keys().next().value!)
  profileCache.set(projectId, { key, profiles })
  return profiles
}

export function castPriority(projectId: string, goal: string, chapterId?: string) {
  const scene = chapterId && sql.get<{ text: string }>(`SELECT c.title||' '||c.pov||' '||c.summary||' '||c.content||' '||COALESCE(o.content,'') text
    FROM chapters c LEFT JOIN chapter_outlines o ON o.chapter_id=c.id WHERE c.project_id=? AND c.id=?`, projectId, chapterId)
  const text = goal + '\n' + (scene ? scene.text : '')
  const priorities = new Map<string, number>()
  for (const [id, profile] of characterProfiles(projectId)) {
    const explicit = profile.names.some(n => text.includes(n))
    priorities.set(id, explicit ? 20 : profile.tier === 'main' ? 14 : profile.tier === 'supporting' ? 5 : -1)
  }
  return (id: string) => priorities.get(id) ?? 0
}
