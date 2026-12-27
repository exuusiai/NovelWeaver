import { finalePlan } from '../../shared/planning.ts'
import type { PlanningPolicy } from '../../shared/planning.ts'
import { chapterSubject } from '../../shared/formats.ts'
import { excerpt } from '../core/excerpt.ts'
import { z } from 'zod'
import { structuredCompletion } from '../core/ai.ts'
import { parseModelJson } from '../io/analyzer.ts'

const eventSchema = z.object({
  title: z.string().min(1), summary: z.string().default(''), phase: z.string().default(''),
  participants: z.array(z.string()).default([]), location: z.string().default(''),
  cause: z.string().default(''), consequence: z.string().default(''),
})

const plotlineSchema = z.object({
  plotlines: z.array(z.object({
    name: z.string().min(1),
    type: z.enum(['main', 'subplot', 'character', 'mystery', 'romance', 'framework']).catch('subplot'),
    summary: z.string().default(''),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().catch(undefined),
    events: z.array(eventSchema).default([]),
  })),
})

const sceneSchema = z.object({
  title: z.string().default(''), objective: z.string().default(''), obstacle: z.string().default(''),
  information: z.string().default(''), turn: z.string().default(''),
}).refine(scene => Object.values(scene).some(value => value.trim()), { message: '场景缺少具体内容' })

const chapterSchema = z.object({
  title: z.string().trim().min(1), beatId: z.string().optional(), summary: z.string().default(''), pov: z.string().default(''),
  targetWords: z.coerce.number().int().min(500).max(20000).catch(3000),
  purpose: z.string().default(''), entryState: z.string().default(''),
  scenes: z.array(sceneSchema).min(1), exitState: z.string().default(''),
  continuity: z.array(z.string()).default([]), plotlineNames: z.array(z.string()).default([]),
})

const volumeSchema = z.object({
  volumes: z.array(z.object({
    title: z.string().min(1), summary: z.string().default(''),
    chapters: z.array(chapterSchema).min(1),
  })).min(1),
})

export const outlineDecompositionSchema = plotlineSchema.and(volumeSchema)
export type OutlineDecomposition = z.infer<typeof outlineDecompositionSchema>

const system = `你是小说策划编辑。根据已经确认的全书大纲进行结构拆分，不改写核心故事，不擅自把候选假设当正史。
可以处理单核、群像、单元剧、主线转移、多中心拼图和探索式故事，不得强制使用三幕式。
结构要求：默认拆出**恰好一条 main 主线**（全书核心冲突/追问的推进轴）+ 中长篇配置至少两条支线（人物弧/谜团/感情线/势力线）并写明交汇点。**但作者在大纲或梗概中声明短篇/单线/无支线时，服从作者**：主线唯一、支线可为 0、不强行分卷。群像故事的"主线"可以是反复出现的问题或场域，但必须存在且唯一。
只返回一个完整 JSON 对象，不要 Markdown、解释或思考过程。`

type Row = Record<string, unknown>
function record(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
}
function list(value: unknown) {
  return typeof value === 'string' ? value.split(/[、；\n]/).filter(Boolean) : value ?? []
}
function normalizeChapter(value: unknown) {
  const row = record(value)
  const summary = row.summary ?? row.outline ?? row.detailedOutline ?? row.synopsis
  const scenes = Array.isArray(row.scenes) && row.scenes.length ? row.scenes
    : typeof summary === 'string' && summary.trim() ? [summary] : []
  return {
    ...row, purpose: row.purpose ?? row.goal, title: row.title ?? row.chapterTitle ?? row.name, summary,
    chapterId: row.chapterId || undefined, beatId: row.beatId || undefined,
    targetWords: row.targetWords ?? row.target_words, pov: row.pov ?? '',
    scenes: scenes.map(scene => {
      if (typeof scene === 'string') return { title: scene }
      const item = record(scene)
      return { ...item, title: item.title ?? item.name, objective: item.objective ?? item.goal,
        obstacle: item.obstacle ?? item.conflict, information: item.information ?? item.summary ?? item.description }
    }),
    continuity: list(row.continuity), plotlineNames: list(row.plotlineNames ?? row.plotlines),
  }
}

function readPlan(raw: string, stage: 'volumes' | 'chapters'): Row {
  const text = raw.replace(/<(think|analysis)>[\s\S]*?<\/\1>/gi, '').trim()
    .replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '')
  if (text.startsWith('[')) {
    const rows = JSON.parse(text) as unknown[]
    return rows.some(item => Array.isArray(record(item).chapters)) ? { volumes: rows } : { [stage]: rows }
  }
  // jsonrepair can close a truncated array after its first valid item.
  // Reject incomplete containers before accepting its punctuation repairs.
  const body = text.slice(text.indexOf('{')).replace(/"(?:\\.|[^"\\])*"/g, '')
  if ((body.match(/\{/g)?.length ?? 0) !== (body.match(/\}/g)?.length ?? 0) ||
      (body.match(/\[/g)?.length ?? 0) !== (body.match(/\]/g)?.length ?? 0))
    throw new Error('JSON 未闭合')
  const parsed = record(parseModelJson(text))
  const data = record(parsed.plan ?? parsed.data ?? parsed)
  const lines = data.plotlines ?? data.plotLines
  const plotlines = Array.isArray(lines) ? lines.map((line, i) => {
    const item = record(line)
    return {
      ...item, name: typeof line === 'string' ? line : item.name ?? item.title,
      type: item.type === '主线' || (!item.type && !i) ? 'main' : item.type,
      events: Array.isArray(item.events) ? item.events.map(event => typeof event === 'string' ? { title: event } : event) : item.events ?? [],
    }
  }) : lines
  return { ...data, plotlines }
}

async function parseStructured<T>(schema: z.ZodType<T>, prompt: string, signal: AbortSignal | undefined,
  stage: 'volumes' | 'chapters', normalize: (row: Row) => unknown, maxTokens = 16000): Promise<T> {
  const instructions = stage === 'volumes' ? system : '你是小说策划编辑。只展开当前指定卷，遵守原作设定和信息边界。只返回完整 JSON 对象。'
  let repair = ''
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    const raw = await structuredCompletion(instructions, prompt + repair, { maxTokens, timeoutMs: 240000, rejectLengthFinish: true, signal })
    signal?.throwIfAborted()
    try {
      return schema.parse(normalize(readPlan(raw, stage)))
    } catch (error) {
      const reason = error instanceof z.ZodError
        ? error.issues.slice(0, 4).map(i => i.path.join('.') + ' ' + i.message).join('；')
        : (error as Error).message
      if (attempt) throw Object.assign(new Error('拆分结构校验失败，已重试一次：' + reason), { status: 502 })
      repair = '\n上次结构有误：' + reason + '。请按示例重新输出完整 JSON，精简每项描述，不能省略本次要求的条目。'
    }
  }
}

export interface PlanBeat { id: string; title: string; chapter_id: string | null; volumeTitle?: string | null }

// Match each beat once, even when multiple volumes repeat a chapter name.
export function matchPlanBeats(plan: OutlineDecomposition, beats: PlanBeat[]) {
  const matches = new Map<OutlineDecomposition['volumes'][number]['chapters'][number], PlanBeat>()
  const chapters = plan.volumes.flatMap(v => v.chapters)
  const remaining = new Set(beats)
  for (const chapter of chapters) {
    if (!chapter.beatId) continue
    const beat = beats.find(b => b.id === chapter.beatId)
    if (!beat || !remaining.delete(beat)) throw Object.assign(new Error('拆分计划中的节拍不存在或重复。'), { status: 409 })
    matches.set(chapter, beat)
  }
  for (const byScene of [false, true]) {
    for (const chapter of chapters) {
      if (matches.has(chapter)) continue
      const titles = (byScene ? chapter.scenes : [chapter]).map(c => chapterSubject(c.title)).filter(Boolean)
      const beat = [...remaining].find(b => titles.includes(chapterSubject(b.title)))
      if (beat) { matches.set(chapter, beat); remaining.delete(beat) }
    }
  }
  return matches
}

export async function decomposeOutline(input: { planningPolicy?: PlanningPolicy; projectName: string; premise: string; outline: string; format?: string; beats?: PlanBeat[]; lines?: string[]; signal?: AbortSignal }) {
  const context = { planningPolicy: input.planningPolicy, name: input.projectName, premise: input.premise, outline: input.outline,
    format: input.format ?? 'novel', lines: input.lines ?? [], signal: input.signal }
  const book = await splitBook(context)
  context.lines = [...new Set([...context.lines, ...book.plotlines.map(p => p.name)])]
  const targets = book.volumes.map(item => ({
    item, previous: { chapters: [], beats: (input.beats ?? []).filter(beat =>
      beat.volumeTitle ? sameVolume(beat.volumeTitle, item.title) : book.volumes.length === 1) },
  }))
  const details = await splitVolumePlans(context, targets)
  const volumes = book.volumes.map((volume, i) => ({ ...volume, ...details[i] }))
  return outlineDecompositionSchema.parse({ plotlines: book.plotlines, volumes })
}

export function chapterOutlineMarkdown(chapter: OutlineDecomposition['volumes'][number]['chapters'][number]) {
  const scenes = chapter.scenes.map((scene, index) => `### 场景 ${index + 1}：${scene.title || '未命名场景'}\n\n- **目标**：${scene.objective}\n- **阻力**：${scene.obstacle}\n- **信息增量**：${scene.information}\n- **转折**：${scene.turn}`).join('\n\n')
  const continuity = chapter.continuity.length ? chapter.continuity.map((item) => `- ${item}`).join('\n') : '- 暂无额外约束'
  return `## 章节职责\n\n${chapter.purpose}\n\n## 进入状态\n\n${chapter.entryState}\n\n## 场景序列\n\n${scenes}\n\n## 退出状态\n\n${chapter.exitState}\n\n## 连续性约束\n\n${continuity}\n\n## 关联剧情线\n\n${chapter.plotlineNames.join('、') || '暂未绑定'}`
}

const plannedChapters = z.array(chapterSchema.extend({
  chapterId: z.string().optional(),
  canWrite: z.array(z.string()).optional(),
  secretConstraints: z.array(z.string()).optional(),
  targetReaderEffect: z.object({ shouldNotice: z.array(z.string()).default([]), mustNotKnow: z.array(z.string()).default([]) }).optional(),
}))
const chapterPlan = z.object({ chapters: plannedChapters.min(1) })

const bookPlan = z.object({
  volumes: z.array(z.object({
    title: z.string().trim().min(1), summary: z.string().trim().min(1),
    chapterCount: z.coerce.number().int().positive().max(1000).optional(),
    volumeIndex: z.coerce.number().int().nonnegative().optional(),
  })).min(1)
    .refine(rows => new Set(rows.map(row => row.title)).size === rows.length),
  plotlines: plotlineSchema.shape.plotlines.default([]),
})
type BookContext = { planningPolicy?: PlanningPolicy; format: string; name: string; premise: string; outline: string; lines: string[]; signal?: AbortSignal }
function bookContext(input: BookContext, includeOutline = true) {
  return JSON.stringify({
    planningPolicy: input.planningPolicy, format: input.format, name: excerpt(input.name, 160), premise: excerpt(input.premise, 2500),
    outline: includeOutline ? excerpt(input.outline, 24000) : undefined, plotlines: input.lines.slice(0, 40).map(line => line.slice(0, 100)),
  })
}

function cleanHeading(text: string) {
  return text.replace(/\*\*|__|`+/g, '').trim().replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '')
}

function volumeNumber(text: string) {
  const digits = text.replace(/[零〇一二三四五六七八九两]/g, c =>
    String(c === '两' ? 2 : c === '〇' ? 0 : '零一二三四五六七八九'.indexOf(c)))
  const [hundreds, rest] = digits.includes('百') ? digits.split('百') : ['0', digits]
  const [tens, units] = rest.includes('十') ? rest.split('十') : ['0', rest]
  return Number(hundreds || 1) * 100 + Number(tens || 1) * 10 + Number(units)
}

// Outline lines need a real separator. Model titles can also use dashes or dots.
function volumeKey(title: string, section = false) {
  const clean = cleanHeading(title).normalize('NFKC')
  const prefix = clean.match(/^(?:第\s*([零〇一二三四五六七八九十百两\d]+)\s*[卷部幕篇]|卷\s*([零〇一二三四五六七八九十百两\d]+)|vol(?:ume)?\.?\s*(\d+))/i)
  const rest = clean.slice(prefix?.[0].length ?? 0)
  const separator = section && prefix?.[2] ? /^(?:$|[\s:])/ : /^(?:$|[\s\p{P}])/u
  const numbered = prefix && separator.test(rest) && !/^[-–—]\d/.test(rest)
  const number = numbered ? volumeNumber(prefix[1] ?? prefix[2] ?? prefix[3]) : undefined
  const core = (numbered ? rest : clean).replace(/[\s\p{P}]/gu, '').toLowerCase()
  return { number, core }
}

export function sameVolume(left: string, right: string) {
  const a = volumeKey(left), b = volumeKey(right)
  return (a.number !== undefined && a.number === b.number) || (a.core !== '' && a.core === b.core)
}

function outlineSections(text: string) {
  const sections = new Map<number, { heading: string; body: string; count: number }>()
  let current
  for (const line of text.split(/\r?\n/)) {
    // Reject list markers before stripping punctuation, including bold list items.
    const bullet = /^\s*(?:[-+•–—]|\*\s|\d+[.)、])/.test(line)
    const number = bullet ? undefined : volumeKey(line, true).number
    if (number !== undefined) {
      current = sections.get(number) ?? { heading: cleanHeading(line), body: '', count: 0 }
      sections.set(number, current)
    }
    if (current) {
      current.body += line + '\n'
      if (/^[ \t#>*【-]*第[零〇一二三四五六七八九十百两\d]+[章场]/.test(line)) current.count++
    }
  }
  return [...sections.values()]
}

type Section = ReturnType<typeof outlineSections>[number]
type BookVolume = z.infer<typeof bookPlan>['volumes'][number]

function alignVolumes(sections: Section[], volumes: BookVolume[]) {
  const candidates = volumes.map(volume => ({ volume, ...volumeKey(volume.title) }))
  const remaining = new Set(candidates)
  const base = volumes.some(v => v.volumeIndex === 0) ? 0 : 1
  const missing: string[] = []
  const matched = sections.flatMap((section, index) => {
    const key = volumeKey(section.heading)
    const available = [...remaining]
    const match = available.find(v => v.number === key.number)
      ?? available.find(v => key.core && v.core === key.core)
      ?? available.find(v => v.volume.volumeIndex === index + base)
      // A bare heading like 第一卷 can be given a new, unnumbered name.
      ?? (!key.core && remaining.has(candidates[index]) && candidates[index].number === undefined
        ? candidates[index] : undefined)
    if (!match) {
      missing.push(section.heading)
      return []
    }
    remaining.delete(match)
    const chapterCount = Math.max(match.volume.chapterCount ?? 0, section.count) || undefined
    return [{ ...match.volume, chapterCount, source: section.body }]
  })
  if (missing.length) throw new Error('遗漏大纲中的分卷：' + missing.join('、'))
  return [...matched, ...[...remaining].map(({ volume }) => ({ ...volume, source: undefined }))]
}

export async function splitBook(input: BookContext) {
  const sections = outlineSections(input.outline)
  const headings = sections.map(section => section.heading)
  const policy = input.planningPolicy
  // A new volume count can intentionally regroup an older outline.
  const regroup = policy && sections.length > 0 && sections.length !== policy.plannedVolumes
  const schema = bookPlan.transform(plan => {
    const volumes = alignVolumes(regroup ? [] : sections, plan.volumes)
    if (!policy) return { ...plan, volumes }
    if (volumes.length !== policy.plannedVolumes)
      throw new Error(`规划要求 ${policy.plannedVolumes} 卷，实际返回 ${volumes.length} 卷。请核对大纲卷标或调整规划规则。`)
    return { ...plan, volumes: volumes.map(v => ({ ...v, source: regroup ? '' : v.source, chapterCount: policy.plannedChaptersPerVolume })) }
  })
  return parseStructured(schema, `${bookContext(input)}
把大纲拆成完整目录。将全书总大纲拆分为分卷细纲。只输出分卷和剧情线，禁止生成章节列表、场景或逐章细纲。按原文顺序覆盖全部卷直到结局，${regroup ? '按新卷数重新分配旧大纲的全部情节，卷标可变更' : '保留原卷标和标题'}，忽略倒计时等备注。原文卷标：${headings.join('、') || '未标明'}。小说按卷、剧本按幕、游戏按主线章。每卷用一两句话概括目标、冲突和卷末落点。${policy ? `按规划规则严格拆为 ${policy.plannedVolumes} 卷，每卷 chapterCount 为 ${policy.plannedChaptersPerVolume}，每章 ${policy.targetWordsPerChapter} 字，覆盖目标 ${policy.wordGoal} 字。按指定密度和阶段安排伏笔，分配跨卷推进与回收，末卷才收束全书。旧大纲篇幅与规则冲突时以规划规则为准。` : '仅原文明示章数时附整数 chapterCount。'}
${finalePlan}在终卷 summary 中明确交代冲突如何解决、伏笔如何兑现、主要人物最终去向。
复用已有剧情线，简述脉络，只列关键转折。只返回 JSON：
{"volumes":[{"title":"卷名","summary":"本卷细纲"}],"plotlines":[{"name":"剧情线名","type":"main","summary":"脉络","events":[{"title":"事件","summary":"变化","phase":"卷名"}]}]}`, input.signal, 'volumes', row => ({
    plotlines: row.plotlines,
    volumes: Array.isArray(row.volumes) ? row.volumes.map(value => {
      const v = record(value)
      const title = v.title ?? v.volumeTitle ?? v.name
      return { title: typeof title === 'string' ? cleanHeading(title) : title, summary: v.summary ?? v.outline ?? v.description,
        chapterCount: v.chapterCount ?? v.chapter_count, volumeIndex: v.volumeIndex }
    }) : [],
  }), Math.min(16000, Math.max(4096, (policy?.plannedVolumes ?? headings.length) * 256)))
}

type VolumeInput = { finalVolume?: boolean; title: string; summary: string; chapterCount?: number; source?: string; previousVolumeExit?: string }
type ExistingChapter = { id: string; title: string }

type VolumeTarget = { item: VolumeInput; previous?: { chapters: ExistingChapter[]; beats: PlanBeat[] } }

export async function splitVolumePlans(input: BookContext, targets: VolumeTarget[]) {
  const details: z.infer<typeof chapterPlan>[] = []
  const controller = new AbortController()
  const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal
  for (let i = 0; i < targets.length; i += 2) {
    signal.throwIfAborted()
    // Promise.all preserves book order even when the second volume finishes first.
    const batch = await Promise.all(targets.slice(i, i + 2).map(async ({ item, previous }, j) => {
      try {
        return await splitVolume({ ...input, signal }, { ...item, finalVolume: i + j === targets.length - 1 }, previous?.chapters ?? [], previous?.beats ?? [])
      } catch (error) {
        signal.throwIfAborted()
        controller.abort()
        throw Object.assign(new Error('《' + item.title + '》拆分失败。' + (error as Error).message), { status: 502 })
      }
    }))
    details.push(...batch)
  }
  return details
}

export async function splitVolume(input: BookContext, volume: VolumeInput, chapters: ExistingChapter[], beats: PlanBeat[]) {
  const plannedCount = volume.chapterCount ?? input.planningPolicy?.plannedChaptersPerVolume
  if (volume.source === undefined) {
    const sections = outlineSections(input.outline)
    const section = input.planningPolicy && sections.length !== input.planningPolicy.plannedVolumes ? undefined : sections.find(s => sameVolume(s.heading, volume.title))
    if (section) volume = { ...volume, source: section.body, chapterCount: volume.chapterCount ?? (section.count || undefined) }
  }
  if (volume.finalVolume === undefined) {
    const sections = outlineSections(input.outline)
    volume = { ...volume, finalVolume: sections.length
      ? sameVolume(sections.at(-1)!.heading, volume.title) : input.planningPolicy?.plannedVolumes === 1 }
  }
  const count = plannedCount ?? volume.chapterCount
  if (!count) return chapterBatch(input, volume, chapters, beats, 0)
  volume = { ...volume, chapterCount: count }
  const all: z.infer<typeof plannedChapters> = []
  let limit = 10
  while (all.length < count) {
    const end = Math.min(all.length + limit, count)
    for (let attempt = 0; all.length < end; attempt++) {
      const offset = all.length
      if (attempt > 2) throw Object.assign(new Error(
        `已补写两次，仍缺本卷第 ${offset + 1} 至第 ${end} 章。`), { status: 502 })
      try {
        const part = await chapterBatch(input, volume, chapters.slice(offset, end), beats.slice(offset, end),
          offset, end - offset, all.map(c => c.title), all.at(-1)?.exitState)
        all.push(...part.chapters)
      } catch (error) {
        if (end - offset === 1 || (error as { code?: string }).code !== 'MODEL_OUTPUT_TRUNCATED') throw error
        limit = Math.ceil((end - offset) / 2)
        break // restart at the first missing chapter with a smaller window
      }
    }
  }
  return { chapters: all }
}

function chapterBatch(input: BookContext, volume: VolumeInput, chapters: ExistingChapter[], beats: PlanBeat[],
  offset: number, size?: number, previous?: string[], previousExit = offset === 0 ? volume.previousVolumeExit : undefined) {
  const scope = {
    source: volume.source && excerpt(volume.source, 16000),
    previous: previous?.map(title => title.slice(0, 100)), previousExit: previousExit && excerpt(previousExit, 600), total: volume.chapterCount,
    title: volume.title.slice(0, 160), summary: excerpt(volume.summary, 12000),
    chapters: chapters.slice(0, 80).map(c => ({ chapterId: c.id, title: c.title.slice(0, 100) })),
    beats: beats.slice(0, 80).map(b => ({ beatId: b.id, chapterId: b.chapter_id, title: b.title.slice(0, 100) })),
  }
  const range = size ? '本次只列本卷第 ' + (offset + 1) + ' 至第 ' + (offset + size) + ' 章，共 ' + size + ' 章，不重复前批。'
    : '按顺序列出本卷全部章节。'
  const total = volume.chapterCount
  const last = !size || !total || offset + size === total
  const climax = volume.finalVolume && total && size
    ? [total - 2, total - 1].filter(n => n > offset && n <= offset + size) : []
  const direction = [
    volume.finalVolume ? '本卷为终卷，收束主线，回收核心伏笔。' : '本卷非终卷。',
    climax.length ? '第 ' + climax.join('、') + ' 章是全书总高潮，核心冲突进入决断。' : '',
    !last ? '本批未到卷末，不能提前收束。' : volume.finalVolume
      ? (total ? '第 ' + total + ' 章' : '本卷最后一章') + '必须写成全书大结局。' + finalePlan +
        '在终章 purpose、场景和 exitState 写明实际结局，已到期的真相放入 canWrite，禁止再列为 mustNotKnow 或 secretConstraints。'
      : '本卷最后一章完成卷末高潮收束，给后续卷留出空间。',
  ].join('')
  return parseStructured(chapterPlan, `${bookContext(input, false)}
仅拆分指定卷的逐章细纲：${JSON.stringify(scope)}
以本卷细纲为准，${range}剧本按场、游戏按任务。按 planningPolicy 的密度和阶段安排伏笔。承接前卷或前批退出状态，按本批在全卷中的位置推进。${direction}已有章节和节拍保留原名并分别带上原 chapterId、beatId，各用一次；新章省略 ID，标题不带编号。每章绑定剧情线，给出具体场景和信息边界，尚未到揭示时机的秘密只能放在保密字段。精简字段，返回完整 JSON：
{"chapters":[{"title":"章名","summary":"状态变化","pov":"视角","targetWords":${input.planningPolicy?.targetWordsPerChapter ?? 3000},"purpose":"职责","entryState":"进入状态","scenes":[{"title":"场景","objective":"目标","obstacle":"阻力","information":"可见信息","turn":"转折"}],"exitState":"退出状态","continuity":[],"plotlineNames":["剧情线名"],"canWrite":[],"secretConstraints":[],"targetReaderEffect":{"shouldNotice":[],"mustNotKnow":[]}}]}`, input.signal, 'chapters', row => {
    let group = row
    if (Array.isArray(row.volumes)) {
      if (row.volumes.length !== 1 || Array.isArray(row.chapters)) throw new Error('请只返回指定卷的章节')
      group = record(row.volumes[0])
      const title = group.title ?? group.volumeTitle ?? group.name
      if (typeof title !== 'string' || !sameVolume(title, volume.title)) throw new Error('缺少指定卷 ' + volume.title)
    }
    const chapters = Array.isArray(group.chapters) ? group.chapters.slice(0, size).map(record) : []
    if (chapters.some(c => c.volumeTitle && !sameVolume(String(c.volumeTitle), volume.title)) ||
        new Set(chapters.map(c => c.volumeIndex).filter(i => i != null)).size > 1)
      throw new Error('请只返回指定卷的章节')
    return { chapters: chapters.map(row => {
      const chapter = normalizeChapter(row)
      return input.planningPolicy ? { ...chapter, targetWords: input.planningPolicy.targetWordsPerChapter } : chapter
    }) }
  })
}
