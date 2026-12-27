import { z } from 'zod'
import { classifyEntityType, normalizeName as normalizedName, rolePair, isNominalRoleName, type KnownEntity } from '../memory/entity-ontology.ts'
export { rolePair } from '../memory/entity-ontology.ts'
import { jsonrepair } from 'jsonrepair'
import { structuredCompletion } from '../core/ai.ts'

export interface AnalysisChapter {
  id: string
  title: string
  content: string
}

const entitySchema = z.object({
  type: z.enum(['character', 'location', 'faction', 'system', 'item', 'world', 'term']),
  name: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  tier: z.enum(['main', 'supporting', 'npc']).optional().catch(undefined),
  summary: z.string().default(''),
  data: z.record(z.string(), z.unknown()).default({}),
  evidence: z.array(z.string()).default([]),
})
const eventSchema = z.object({
  title: z.string().min(1),
  summary: z.string().default(''),
  chapterTitle: z.string().default(''),
  storyTime: z.string().default(''),
  participants: z.array(z.string()).default([]),
  location: z.string().default(''),
  cause: z.string().default(''),
  consequence: z.string().default(''),
})
const relationSchema = z.object({
  from: z.string().min(1), to: z.string().min(1), type: z.string().default('association'), label: z.string().default(''),
  sentiment: z.enum(['positive', 'neutral', 'mixed', 'negative']).default('neutral'),
  strength: z.number().min(0).max(100).default(50), evidence: z.string().default(''),
})
const batchSchema = z.object({ entities: z.array(entitySchema), events: z.array(eventSchema), relations: z.array(relationSchema).default([]) })
const plotSchema = z.object({ plotlines: z.array(z.object({
  name: z.string().min(1),
  type: z.enum(['main', 'subplot', 'character', 'mystery', 'romance']).default('subplot'),
  summary: z.string().default(''),
  eventTitles: z.array(z.string()).default([]),
})) })

export type AnalysisEntity = z.infer<typeof entitySchema>
export type AnalysisEvent = z.infer<typeof eventSchema>
export type AnalysisPlotline = z.infer<typeof plotSchema>['plotlines'][number]
export type AnalysisRelation = z.infer<typeof relationSchema>

const systemPrompt = `你是严谨的中文小说文稿分析器。只提取原文明确支持的信息，不补写、不猜测。
人物必须是有专名的个体；“我、他、巫师、巡警、可以、如果”等代词、职业或普通词绝不是人物名。
地点、势力、体系和物品同样必须有明确专名。合并同一对象的简称、全名、译名，只在有原文证据时合并称谓，把其他称呼放入 aliases。
必须区分“普通别称”和“独立叙事身份”：禁止因名字相互包含就合并亲属或职务关系（例如周雨桐、周雨桐母亲、周雨桐医生各自独立）；但作品有意把化名、人格面具或不同公开身份作为独立身份叙述时，应保留为独立人物实体，并建立 type=\"same_person\"、label=\"同一人的不同身份\"的关系。没有原文证据不得建立身份关系。
人物标注 tier 为 main（主要角色）、supporting（次要角色）或 npc（一次登场的龙套）。npc 仅写一句身份和出现场景作为 summary，data 必须为空，不展开性格、弧光、秘密。
事件应是改变目标、关系、知识、资源或风险的具体情节，不要把目录和说明文字当事件。
所有提取内容都是候选，不得声称为正史。只返回有效 JSON，不要 Markdown。`

function balancedObjects(value: string) {
  const objects: string[] = []
  for (let start = value.indexOf('{'); start >= 0; start = value.indexOf('{', start + 1)) {
    let depth = 0; let quoted = false; let escaped = false
    for (let index = start; index < value.length; index += 1) {
      const char = value[index]
      if (quoted) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quoted = false
      } else if (char === '"') quoted = true
      else if (char === '{') depth += 1
      else if (char === '}' && --depth === 0) { objects.push(value.slice(start, index + 1)); break }
    }
    if (objects.length) break
  }
  return objects
}

export function parseModelJson(raw: string) {
  if (!raw.trim()) throw new Error('模型返回了空内容。')
  const cleaned = raw.replace(/^\uFEFF/, '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<analysis>[\s\S]*?<\/analysis>/gi, '').trim()
  const fenced = [...cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1].trim())
  const sources = [...fenced, cleaned]
  const parseObject = (candidate: string) => {
    const parsed = JSON.parse(candidate) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON 顶层不是对象。')
    return parsed
  }
  for (const source of sources) {
    const start = source.indexOf('{'); const end = source.lastIndexOf('}')
    const candidates = [source, ...balancedObjects(source), ...(start >= 0 ? [source.slice(start, end >= start ? end + 1 : undefined)] : [])]
    for (const candidate of candidates) {
      try { return parseObject(candidate) } catch { /* try repaired JSON */ }
      try { return parseObject(jsonrepair(candidate)) } catch { /* try next candidate */ }
    }
  }
  throw new Error(`模型返回了 ${raw.length} 个字符，但内容不是有效 JSON。`)
}

async function structuredJson<T>(schema: z.ZodType<T>, prompt: string, stage: string, attempts = 2) {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const retry = attempt ? '\n\n上次响应无法解析。此次必须从 { 开始、以 } 结束，只输出一个符合上述字段结构的 JSON 对象；不要输出思考过程、解释或 Markdown。' : ''
    let raw: string
    try {
      raw = await structuredCompletion(systemPrompt, prompt + retry)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (!['MODEL_OUTPUT_TRUNCATED', 'MODEL_EMPTY_RESPONSE'].includes(code || '')) throw error
      lastError = error
      continue
    }
    try { return schema.parse(parseModelJson(raw)) }
    catch (error) { lastError = error }
  }
  const detail = lastError instanceof z.ZodError ? '返回 JSON 的字段结构不符合约定。' : (lastError as Error)?.message || '未知解析错误。'
  throw Object.assign(new Error(`${stage}失败：模型没有返回可用的结构化结果。${detail}`), { code: 'MODEL_JSON_INVALID' })
}

function batches(chapters: AnalysisChapter[], maxChars = 18000) {
  const output: AnalysisChapter[][] = []
  let current: AnalysisChapter[] = []
  let size = 0
  for (const chapter of chapters) {
    if (current.length && size + chapter.content.length > maxChars) { output.push(current); current = []; size = 0 }
    if (chapter.content.length > maxChars) {
      for (let offset = 0; offset < chapter.content.length; offset += maxChars) {
        output.push([{ ...chapter, title: `${chapter.title}（片段 ${Math.floor(offset / maxChars) + 1}）`, content: chapter.content.slice(offset, offset + maxChars) }])
      }
    } else { current.push(chapter); size += chapter.content.length }
  }
  if (current.length) output.push(current)
  return output
}

const characterSuffixes = [
  '主任医师', '副教授', '总经理', '董事长', '掌柜的', '大祭司', '工程师', '设计师', '魔法师', '预言家',
  '医师', '护士', '教授', '校长', '警官', '警探', '巡警', '刑警', '队长', '局长',
  '先生', '女士', '小姐', '夫人', '少爷', '神父', '牧师', '侦探', '律师', '记者', '掌柜', '船长',
].sort((left, right) => right.length - left.length)

export function characterNameVariants(value: string) {
  const normalized = normalizedName(value)
  const variants = new Set(normalized ? [normalized] : [])
  if (isNominalRoleName(value)) return variants
  for (const suffix of characterSuffixes) {
    if (!normalized.endsWith(suffix)) continue
    const base = normalized.slice(0, -suffix.length)
    if (base.length >= 2) variants.add(base)
  }
  return variants
}

export function mergeEntities(items: AnalysisEntity[], relations: AnalysisRelation[] = []) {
  const merged: AnalysisEntity[] = []
  const blocks = new Map<string, Set<AnalysisEntity>>()
  const distinct = new Set(relations.filter(r => ['same_person','identity_of','family','parent_of','sibling'].includes(r.type))
    .flatMap(r => [normalizedName(r.from),normalizedName(r.to)]))
  for (const item of items) {
    item.aliases = item.aliases.filter(name => !rolePair(item.name, name))
    const exact = normalizedName(item.name)
    const names = [item.name,...item.aliases]
    const keys = new Set(names.flatMap(n => item.type === 'character' ? [...characterNameVariants(n)] : [normalizedName(n)])
      .filter(Boolean).map(n => item.type + ':' + n))
    const candidates = new Set<AnalysisEntity>()
    for (const key of keys) for (const c of blocks.get(key) ?? []) {
      if (normalizedName(c.name) !== exact && (distinct.has(exact) || distinct.has(normalizedName(c.name)) ||
          names.some(n => rolePair(c.name,n)) || c.aliases.some(n => rolePair(item.name,n)))) continue
      candidates.add(c)
    }
    // An ambiguous alias does not authorize joining two existing groups.
    const existing = [...candidates].find(c => normalizedName(c.name) === exact) ??
      (candidates.size === 1 ? [...candidates][0] : undefined)
    for (const key of keys) {
      if (!blocks.has(key)) blocks.set(key,new Set())
      blocks.get(key)!.add(existing ?? item)
    }
    if (!existing) { merged.push(item); continue }
    if (!existing.tier) existing.tier = item.tier
    existing.aliases = [...new Set([...existing.aliases, item.name, ...item.aliases].filter((name) => name !== existing.name))]
    existing.evidence = [...new Set([...existing.evidence, ...item.evidence])].slice(0, 8)
    existing.summary = existing.summary.length >= item.summary.length ? existing.summary : item.summary
    existing.data = { ...existing.data, ...Object.fromEntries(Object.entries(item.data).filter(([, value]) => value !== '' && value != null)) }
  }
  return merged
}

export interface AnalysisOptions {
  knownEntities?: KnownEntity[]
  concurrency?: number
  continueOnError?: boolean
  onProgress?: (progress: { completed: number; total: number; chapterIds: string[]; stage: string }) => void | Promise<void>
  shouldPause?: () => boolean
}

// Workers report completions immediately, but return rows in manuscript order.
async function mapBatches<T>(groups: AnalysisChapter[][], options: AnalysisOptions,
  stage: string, work: (group: AnalysisChapter[], index: number) => Promise<T>) {
  const rows: T[] = []
  let next = 0, completed = 0
  let stopped = false
  async function worker() {
    while (!stopped && next < groups.length) {
      const index = next++
      const group = groups[index]
      try {
        await checkpoint(options)
        rows[index] = await work(group, index)
        await options.onProgress?.({ completed: ++completed, total: groups.length, chapterIds: group.map(c => c.id), stage })
      } catch (error) {
        stopped = true
        throw error
      }
    }
  }
  const concurrency = Math.max(1, Math.min(2, options.concurrency || 1))
  const workers = Array.from({ length: Math.min(groups.length, concurrency) }, worker)
  const failed = (await Promise.allSettled(workers)).find(r => r.status === 'rejected')
  if (failed) throw failed.reason
  return rows
}

async function checkpoint(options: AnalysisOptions) {
  while (options.shouldPause?.()) await new Promise(resolve => setTimeout(resolve, 300))
}

const rosterSchema = z.object({
  characters: z.array(z.object({
    name: z.string().min(1),
    aliases: z.array(z.string()).default([]),
    role: z.string().default(''),
    evidence: z.string().default(''),
  })).default([]),
  worldNotes: z.string().default(''),
})

export type CharacterRoster = z.infer<typeof rosterSchema>

const chineseNamePattern = /^[\u4e00-\u9fff·]{2,8}$/

// 第一遍：全书快扫产出候选人物名册。分批读全文，每批只提取"有专名的出场人物"，
// 不做摘要和关系——任务简单、prompt 短，漏检率远低于一次性结构化抽取。
// 这是 MiroFish 本体约束思想的移植：先对语料建立"该找什么"的先验，再定向抽取。
export async function buildCharacterRoster(chapters: AnalysisChapter[], options: AnalysisOptions = {}, maxChars = 24000) {
  const scanned: z.infer<typeof rosterSchema>['characters'] = []
  const notes: string[] = []
  const chunks = batches(chapters, maxChars)
  const results = await mapBatches(chunks, options, 'roster', async (group, index) => {
    const manuscript = group.map((chapter) => `<<<${chapter.title}>>>\n${chapter.content}`).join('\n')
    const result = await structuredJson(rosterSchema, `通读以下文稿片段，列出其中**出场并有名字的角色**（主角、配角、被提及的历史人物都要）。
对每个角色：name 用最常见的称呼写法（2-8 个汉字，或带·的译名）；aliases 收录该片段中的其他称呼（全名、简称、称号、昵称）；role 用不超过 15 字说明身份（如"男主角，卡佩家族次子"）；evidence 引一句能证明其出场的原文（不超过 30 字）。
注意：只列角色（人），不列地点、组织、物品、概念；代词（我、他）与职业统称（国王、主教）不是名字，除非它在该片段被当作专名使用；宁多勿漏，后续会做全书频次核验。
同时用一句 worldNotes（不超过 50 字）概括该片段的题材与叙事背景。
返回：{"characters":[{"name":"","aliases":[],"role":"","evidence":""}],"worldNotes":""}\n${manuscript}`, `人物名册快扫 ${index + 1}/${chunks.length}`)
    return result
  })
  for (const result of results) {
    scanned.push(...result.characters)
    if (result.worldNotes) notes.push(result.worldNotes)
  }
  // 只按完整名称和显式别名归并，短名可能只是另一实体的所属人。
  const merged: typeof scanned = []
  for (const candidate of scanned) {
    const check = classifyEntityType({ ...candidate, type: 'character', summary: candidate.role }, [], options)
    if (check.confidence >= .8 && check.type !== 'character') continue
    candidate.aliases = candidate.aliases.filter(name => !rolePair(candidate.name, name))
    const names = new Set([candidate.name, ...candidate.aliases].map(normalizedName).filter(Boolean))
    const hit = merged.find((existing) => {
      if (rolePair(candidate.name, existing.name)) return false
      const existingNames = new Set([existing.name, ...existing.aliases].map(normalizedName))
      return [...names].some((name) => [...existingNames].some((other) => other && !rolePair(name, other) && name === other))
    })
    if (!hit) { merged.push(candidate); continue }
    hit.aliases = [...new Set([...hit.aliases, candidate.name, ...candidate.aliases].filter((name) => name && name !== hit.name))].slice(0, 10)
    if (!hit.role && candidate.role) hit.role = candidate.role
    if (!hit.evidence && candidate.evidence) hit.evidence = candidate.evidence
  }
  return { roster: merged, worldNotes: notes.slice(0, 3).join('；') }
}

// 频次核验：名册候选必须在正文里真实出现（防快扫幻觉），频次同时是重要度信号
export function verifyRosterAgainstText(roster: CharacterRoster['characters'], chapters: AnalysisChapter[]) {
  const corpus = chapters.map((chapter) => chapter.content).join('\n')
  return roster
    .map((entry) => {
      let count = 0
      for (const name of [entry.name, ...entry.aliases]) {
        if (!name) continue
        let from = corpus.indexOf(name)
        while (from >= 0) { count += 1; from = corpus.indexOf(name, from + name.length) }
      }
      return { ...entry, mentions: count }
    })
    .filter((entry) => entry.mentions > 0)
    .sort((left, right) => right.mentions - left.mentions)
}

// Allow exact roster matches to rescue untyped entries. Substrings often describe an owner.
export function rectifyEntityTypes<T extends { type: string; name: string; aliases: string[]; summary?: string }>(entities: T[], verifiedRoster: Array<{ name: string; aliases: string[]; role?: string }>) {
  const names = new Set(verifiedRoster.flatMap(c => [c.name, ...c.aliases]).map(normalizedName))
  return entities.map(e => {
    const check = classifyEntityType(e)
    if (check.confidence >= .8) return { ...e, type: check.type } as T
    if (['term','system'].includes(e.type) && names.has(normalizedName(e.name))) return { ...e, type: 'character' }
    return e
  })
}

function seedPrompt(text: string, options: AnalysisOptions) {
  const known = (options.knownEntities ?? []).filter(k => [k.name, ...k.aliases ?? []].some(n => text.includes(n)))
    .slice(0, 80).map(k => [k.type, k.name, ...k.aliases?.slice(0, 4) ?? []].join('|')).join('\n').slice(0, 3500)
  return '【项目本体种子，类型|规范名|别称】只复用原文确有的对象，允许新实体。\n' + known +
    '\n按中心语拆分所属关系，X的公司、X的办公室、X的物品、X的助理分别建 faction、location、item、character，与 X 分开，用 member、located_at、owns 或 association 连边。省略“的”也一样。不得把所有者当别名，不得将职务、亲属并入本人。\n'
}

export function reconcileBatch(batch: z.infer<typeof batchSchema>, options: AnalysisOptions) {
  const known = options.knownEntities ?? []
  const seeds = new Map<string,KnownEntity[]>()
  for (const k of known) for (const n of new Set([k.name,...k.aliases ?? []].map(normalizedName))) {
    if (rolePair(n,k.name)) continue
    if (!seeds.has(n)) seeds.set(n,[])
    seeds.get(n)!.push(k)
  }
  const names = new Map<string, Set<string>>()
  const corrections = new Map<string,string>()
  const checked = batch.entities.map(entity => {
    const matches = seeds.get(normalizedName(entity.name)) ?? []
    const check = classifyEntityType(entity, batch.relations, { knownEntities: matches })
    if (check.confidence >= .8 && check.type !== entity.type) {
      entity.data.typeCorrection = { from: entity.type, to: check.type, confidence: check.confidence, reason: check.reason }
      entity.type = check.type as AnalysisEntity['type']
    }
    const canonical = matches.filter(k => k.type === entity.type)
    if (canonical.length === 1 && entity.name !== canonical[0].name) {
      corrections.set(entity.name, canonical[0].name)
      entity.aliases.push(entity.name)
      entity.name = canonical[0].name
    }
    entity.aliases = entity.aliases.filter(n => n !== entity.name && !rolePair(n,entity.name))
    if (entity.type !== 'character') delete entity.tier
    return { entity, check }
  })
  for (const k of [...known, ...batch.entities]) {
    if (!['character','faction'].includes(k.type)) continue
    for (const n of [k.name, ...k.aliases ?? []]) {
      if (rolePair(k.name,n)) continue
      const key = normalizedName(n)
      if (!names.has(key)) names.set(key,new Set())
      names.get(key)!.add(k.name)
    }
  }
  for (const edge of batch.relations) {
    edge.from = corrections.get(edge.from) ?? edge.from
    edge.to = corrections.get(edge.to) ?? edge.to
  }
  for (const { entity, check } of checked) {
    if (!check.ownerName || !check.relationType || check.confidence < .8) continue
    const owners = [...names.get(normalizedName(check.ownerName)) ?? []]
    const from = owners[0]
    if (owners.length !== 1 || from === entity.name) continue
    if (!batch.relations.some(r => r.from === from && r.to === entity.name || r.to === from && r.from === entity.name))
      batch.relations.push({ from, to: entity.name, type: check.relationType, label: '所属关联', evidence: entity.name, strength: 40, sentiment: 'neutral' })
  }
  for (const event of batch.events) {
    event.participants = event.participants.map(n => corrections.get(n) ?? n)
    event.location = corrections.get(event.location) ?? event.location
  }
  return batch
}

export async function analyzeManuscript(chapters: AnalysisChapter[], options: AnalysisOptions = {}) {
  if (!chapters.length) return { entities: [], events: [], plotlines: [], relations: [], batches: 0, failures: [] as Array<{ chapterIds: string[]; message: string }>, roster: [] as CharacterRoster['characters'] }
  // 第一遍：全书人物名册（简单任务低漏检）+ 正文频次核验（防幻觉、定重要度）
  let verifiedRoster: Array<CharacterRoster['characters'][number] & { mentions: number }> = []
  try {
    const { roster } = await buildCharacterRoster(chapters, options)
    verifiedRoster = verifyRosterAgainstText(roster, chapters)
    await options.onProgress?.({ completed: 0, total: 1, chapterIds: [], stage: 'roster-verified' })
  } catch { /* 名册失败不阻塞主分析，回退单遍模式 */ }
  await checkpoint(options)
  const rosterDigest = verifiedRoster.length
    ? `\n【已确认出场人物名册（全书核验，按出场频次降序，抽取时必须使用这些规范名；每批遇到其中人物必须提取，不得改判为 term/system）】\n${verifiedRoster.slice(0, 60).map((entry) => `${entry.name}${entry.aliases.length ? `（又称：${entry.aliases.slice(0, 3).join('、')}）` : ''}${entry.role ? `｜${entry.role}` : ''}｜出场 ${entry.mentions} 次`).join('\n')}\n`
    : ''
  const entityRows: AnalysisEntity[] = []
  const eventRows: AnalysisEvent[] = []
  const relationRows: AnalysisRelation[] = []
  const chapterBatches = batches(chapters)
  let processedBatches = 0
  const failures: Array<{ chapterIds: string[]; message: string }> = []
  const analysisPrompt = (group: AnalysisChapter[]) => {
    const manuscript = group.map((chapter) => `\n<<<章节：${chapter.title}>>>\n${chapter.content}`).join('\n')
    return `${seedPrompt(manuscript, options)}${rosterDigest}分析以下文稿。返回：
{"entities":[{"type":"character|location|faction|system|item|world|term","name":"规范专名","aliases":[],"summary":"仅含明确事实的摘要","data":{},"evidence":["章节名：不超过40字的原文证据"]}],"events":[{"title":"事件名","summary":"事件发生了什么以及造成何种状态变化","chapterTitle":"原章节名","storyTime":"原文明示的时间或空字符串","participants":["规范人物名"],"location":"规范地点名或空字符串","cause":"明确原因或空字符串","consequence":"明确结果或空字符串"}],"relations":[{"from":"实体规范名","to":"实体规范名","type":"family|alliance|enemy|same_person|member|located_at 等","label":"中文关系标签","sentiment":"positive|neutral|mixed|negative","strength":50,"evidence":"简短原文依据"}]}
人物 tier 必填 main、supporting 或 npc。npc 只保留一句场景摘要和证据，data 留空。其他 data 按类型填写：人物 aliases/narrativeIdentities/role/fullName/pronouns/age/birth/species/occupation/faction/appearance/distinguishingMarks/health/personality/desire/need/fear/flaw/falseBelief/bottomLine/secret/strengths/weaknesses/abilities/knowledge/voice/mannerisms/background/trauma/arc/status/possessions；地点 geography/terrain/climate/districts/access/transport/population/species/governance/law/economy/resources/culture/language/religion/customs/food/architecture/hazards/history/currentConflict/sceneUse；势力 type/ideology/goal/leader/headquarters/hierarchy/ranks/recruitment/members/resources/territory/methods/laws/allies/enemies/reputation/internalConflict/history/status；体系 category/source/principles/tiers/acquisition/training/activation/abilities/cost/limitations/counters/exceptions/artifacts/users/institutions/socialImpact/history；物品 category/owner/creator/origin/appearance/material/function/activation/limitations/cost/status/location/history/symbolism；世界 era/calendar/geography/cosmology/species/politics/law/economy/resources/religion/technology/transport/languages/education/customs/dailyLife/conflicts/history；术语 definition/aliases/category/usage/origin/firstAppearance/relatedTerms/misconceptions。
保持精确简洁：summary、cause、consequence 和 data 中每个文本字段不超过 120 字；每个实体最多 2 条 evidence；数组去重且不超过 12 项。不要为了填满字段而推测。
${manuscript}`
  }
  const compactAnalysisPrompt = (group: AnalysisChapter[]) => {
    const manuscript = group.map((chapter) => `\n<<<章节：${chapter.title}>>>\n${chapter.content}`).join('\n')
    return `${seedPrompt(manuscript, options)}快速提取以下文稿中的专名实体、关键事件和明确关系。只输出紧凑 JSON：
{"entities":[{"type":"character|location|faction|system|item|world|term","name":"专名","aliases":[],"summary":"不超过60字","data":{},"evidence":["一条不超过30字的证据"]}],"events":[{"title":"不超过20字","summary":"不超过80字","chapterTitle":"章节名","participants":[],"location":"","cause":"","consequence":""}],"relations":[{"from":"实体名","to":"实体名","type":"association","label":"关系","sentiment":"neutral","strength":50,"evidence":"不超过30字"}]}
宁可省略次要细节，也必须返回完整闭合的 JSON。不要解释，不要思考过程，不要 Markdown。\n${manuscript}`
  }
  const analyzeGroup = async (group: AnalysisChapter[], label: string, depth = 0): Promise<z.infer<typeof batchSchema>> => {
    processedBatches += 1
    try {
      const size = group.reduce((sum, chapter) => sum + chapter.content.length, 0)
      return reconcileBatch(await structuredJson(batchSchema, analysisPrompt(group), label, size <= 6000 ? 2 : 1), options)
    } catch (error) {
      const code = (error as { code?: string }).code
      const size = group.reduce((sum, chapter) => sum + chapter.content.length, 0)
      const retryable = ['MODEL_JSON_INVALID', 'MODEL_OUTPUT_TRUNCATED', 'MODEL_EMPTY_RESPONSE'].includes(code || '')
      if (!retryable) throw error
      if (size <= 3500 || depth >= 3) {
        return reconcileBatch(await structuredJson(batchSchema, compactAnalysisPrompt(group), `${label}（精简字段模式）`, 2), options)
      }
      const smaller = batches(group, Math.max(3500, Math.ceil(size / 2)))
      if (smaller.length < 2) throw error
      const combined: z.infer<typeof batchSchema> = { entities: [], events: [], relations: [] }
      for (const [partIndex, part] of smaller.entries()) {
        await checkpoint(options)
        const parsed = await analyzeGroup(part, `${label}（自适应拆分 ${partIndex + 1}/${smaller.length}）`, depth + 1)
        combined.entities.push(...parsed.entities)
        combined.events.push(...parsed.events)
        combined.relations.push(...parsed.relations)
      }
      return combined
    }
  }
  const results = await mapBatches(chapterBatches, options, 'extracting', async (group, index) => {
    try {
      return await analyzeGroup(group, `第 ${index + 1}/${chapterBatches.length} 批文稿分析`)
    } catch (error) {
      if (!options.continueOnError) throw error
      return { chapterIds: [...new Set(group.map(c => c.id))], message: (error as Error).message }
    }
  })
  await checkpoint(options)
  for (const parsed of results) {
    if ('message' in parsed) failures.push(parsed)
    else {
      entityRows.push(...parsed.entities)
      eventRows.push(...parsed.events)
      relationRows.push(...parsed.relations)
    }
  }

  const reconciled = reconcileBatch({ entities: rectifyEntityTypes(entityRows, verifiedRoster), relations: relationRows, events: eventRows }, options)
  const entities = mergeEntities(reconciled.entities, relationRows)
  const eventKey = new Set<string>()
  const events = eventRows.filter((event) => {
    const key = `${event.chapterTitle}|${event.title}|${event.summary.slice(0, 40)}`
    if (eventKey.has(key)) return false
    eventKey.add(key); return true
  })
  const digest = events.slice(0, 220).map((event, index) => `${index + 1}. [${event.chapterTitle}] ${event.title}：${event.summary}`).join('\n')
  const plotlines = (await structuredJson(plotSchema, `根据按叙事顺序排列的事件，归纳真实存在的剧情线。不要套用三幕式，不要凭空补情节。返回：
{"plotlines":[{"name":"剧情线名称","type":"main|subplot|character|mystery|romance","summary":"核心问题、发展和当前状态","eventTitles":["完全匹配的事件名"]}]}
至少有一条主线；只保留贯穿两个以上事件的线索。若没有足够事件，返回空数组。\n\n${digest}`, '剧情线归纳')).plotlines
  await checkpoint(options)
  const relationKeys = new Set<string>()
  const relations = relationRows.filter((relation) => {
    const key = `${relation.from}|${relation.to}|${relation.type}`
    if (relationKeys.has(key) || relation.from === relation.to) return false
    relationKeys.add(key); return true
  })
  return { entities, events, plotlines, relations, batches: processedBatches, failures, roster: verifiedRoster }
}
