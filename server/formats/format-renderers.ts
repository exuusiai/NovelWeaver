import { gameTree } from '../../shared/game-script.ts'
import { jsonrepair } from 'jsonrepair'
import { z } from 'zod'
import { internalThought } from '../../shared/screenplay.ts'

export type ScriptFormat = 'screenplay' | 'game_script'
export function isScriptFormat(value: unknown): value is ScriptFormat {
  return value === 'screenplay' || value === 'game_script'
}

// Layout belongs to the renderer. Fields cannot introduce extra lines or blocks.
const line = z.string().trim().min(1).regex(/^[^\r\n\u2028\u2029]+$/)
const name = line.regex(/^[^#\[△：:（）()【】。！？]+$/)
const identifier = line.regex(/^[\p{L}\p{N}_.-]+$/u)
const action = z.strictObject({
  type: z.literal('action'),
  text: line.refine(text => !internalThought.test(text), '动作只能描写可见、可闻的内容'),
  firstAppearances: z.array(name).optional(),
}).refine(block => block.firstAppearances?.every(person => block.text.includes(person)) ?? true,
  '首次出场的人名必须出现在动作中')

const block = z.discriminatedUnion('type', [
  action,
  z.strictObject({
    type: z.literal('dialogue'), character: name,
    voiceTag: z.enum(['', 'O.S.', 'V.O.']).optional(),
    parenthetical: line.optional(), line: line.refine(text => !/^[“「『"]/.test(text), '台词无需外层引号'),
  }),
  z.strictObject({ type: z.literal('sfx'), text: line }),
  z.strictObject({ type: z.literal('transition'), text: line }),
])
export const ScreenplayDocumentSchema = z.strictObject({
  scenes: z.array(z.strictObject({
    sceneNumber: z.number().int().positive(),
    intExt: z.enum(['内', '外', '内外']),
    location: line,
    timeOfDay: z.enum(['日', '夜', '晨', '昏', '瞬息']),
    weatherOrMood: line.optional(),
    blocks: z.array(block).min(1),
  })).min(1),
}).refine(({ scenes }) => scenes.every((s, i) => !i || s.sceneNumber > scenes[i - 1].sceneNumber),
  '场号必须按顺序递增')
export type ScreenplayDocument = z.infer<typeof ScreenplayDocumentSchema>

const stage = z.strictObject({
  kind: z.enum(['背景', 'BGM', 'SE', '特效', '立绘']), detail: line,
})
const sequenceItem = z.discriminatedUnion('type', [
  stage.extend({ type: z.literal('stage') }),
  z.strictObject({ type: z.literal('narration'), text: line }),
  z.strictObject({ type: z.literal('dialogue'), speaker: name, expression: line.optional(), text: line }),
])
export const GameScriptDocumentSchema = z.strictObject({
  sceneId: identifier, sceneName: line, prerequisite: line,
  charactersPresent: z.array(name), stageSetup: z.array(stage),
  sequence: z.array(sequenceItem).min(1),
  choices: z.array(z.strictObject({
    id: identifier, text: line, condition: line.optional(),
    effects: z.array(line.regex(/^(?:\[\s*[^\[\]\s][^\[\]]*\]|[^\[\]]+)$/)),
    nextNode: identifier, branchPreview: line.optional(),
  })).min(2),
}).refine(({ choices }) => new Set(choices.map(c => c.id)).size === choices.length, '选项 ID 不可重复')
export type GameScriptDocument = z.infer<typeof GameScriptDocumentSchema>

function readDocument(input: unknown): unknown {
  if (typeof input !== 'string') return input
  const raw = input.trim().replace(/^<think>[\s\S]*?<\/think>\s*/i, '')
    .replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, '').trim()
  if (!raw.startsWith('{') || !raw.endsWith('}')) throw new SyntaxError('需要完整的 JSON 对象')
  try { return JSON.parse(raw) } catch { return JSON.parse(jsonrepair(raw)) }
}

// Tolerate cosmetic model variations. Preserve unknown keys for strict validation.
type Fields = Record<string, unknown>
function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {}
}
function cleanOptional(row: Fields, ...keys: string[]) {
  for (const key of keys) {
    const value = row[key]
    if (value == null || (typeof value === 'string' && !value.trim())) delete row[key]
  }
}
function bare(text: string) {
  return text.trim().replace(/^[（(](.*)[）)]$/, '$1').trim()
}
function unquote(text: string) {
  return text.trim().replace(/^[“"「『](.*)[”"」』]$/, '$1').trim()
}

export function normalizeScreenplay(input: unknown): ScreenplayDocument {
  const doc = fields(readDocument(input))
  if (Array.isArray(doc.scenes)) doc.scenes = doc.scenes.map(value => {
    const scene = fields(value)
    cleanOptional(scene, 'weatherOrMood')
    if (typeof scene.sceneNumber === 'string' && /^\d+$/.test(scene.sceneNumber.trim()))
      scene.sceneNumber = Number(scene.sceneNumber)
    if (typeof scene.intExt === 'string') scene.intExt = scene.intExt.trim().replace(/景$/, '').replace('内/外', '内外')
    if (typeof scene.timeOfDay === 'string') scene.timeOfDay = scene.timeOfDay.trim().replace(/^白天$/, '日').replace(/^夜晚$/, '夜')
    if (Array.isArray(scene.blocks)) scene.blocks = scene.blocks.map(value => {
      const b = fields(value)
      if (b.type === 'dialogue') {
        cleanOptional(b, 'parenthetical', 'voiceTag')
        if (typeof b.character === 'string') {
          const parts = b.character.trim().match(/^(.+?)[（(]((?:O\.?S|V\.?O)\.?)[）)]$/i)
          if (parts && !b.voiceTag) [b.character, b.voiceTag] = [parts[1], parts[2]]
        }
        if (typeof b.voiceTag === 'string') {
          const tag = bare(b.voiceTag).toUpperCase().replace(/[.\s]/g, '')
          if (tag === 'OS' || tag === 'VO') b.voiceTag = tag[0] + '.' + tag[1] + '.'
        }
        if (typeof b.parenthetical === 'string') b.parenthetical = bare(b.parenthetical)
        if (typeof b.line === 'string') {
          let text = b.line.trim()
          const character = typeof b.character === 'string' ? b.character.trim() : ''
          if (character && text.startsWith(character) && /^[：:]/.test(text.slice(character.length)))
            text = text.slice(character.length + 1)
          b.line = unquote(text)
        }
      }
      if (b.type === 'action') {
        cleanOptional(b, 'firstAppearances')
        if (typeof b.firstAppearances === 'string') b.firstAppearances = b.firstAppearances.split(/[、，,]/)
        if (Array.isArray(b.firstAppearances)) b.firstAppearances = b.firstAppearances.map(n =>
          typeof n === 'string' ? n.trim().replace(/^△+/, '') : n)
      }
      return b
    })
    return scene
  })
  return ScreenplayDocumentSchema.parse(doc)
}

export function normalizeGameScript(input: unknown): GameScriptDocument {
  const doc = fields(readDocument(input))
  if (typeof doc.charactersPresent === 'string') doc.charactersPresent = doc.charactersPresent.split(/[、，,]/)
  if (Array.isArray(doc.sequence)) doc.sequence = doc.sequence.map(value => {
    const item = fields(value)
    if (item.type === 'dialogue') {
      cleanOptional(item, 'expression')
      if (typeof item.expression === 'string') item.expression = bare(item.expression)
    }
    return item
  })
  if (Array.isArray(doc.choices)) doc.choices = doc.choices.map(value => {
    const choice = fields(value)
    cleanOptional(choice, 'condition', 'branchPreview')
    if (typeof choice.id === 'number' && Number.isSafeInteger(choice.id)) choice.id = String(choice.id)
    if (typeof choice.text === 'string') choice.text = unquote(choice.text)
    if (typeof choice.effects === 'string') choice.effects = choice.effects.split(/[,，、]\s*(?=\[)/)
    return choice
  })
  return GameScriptDocumentSchema.parse(doc)
}

function appearanceMarker(doc: ScreenplayDocument) {
  const seen = new Set<string>()
  const declared = new Set<string>()
  const people = new Set<string>()
  for (const { blocks } of doc.scenes) for (const b of blocks) {
    if (b.type === 'action') for (const person of b.firstAppearances ?? []) {
      declared.add(person)
      people.add(person)
    }
    if (b.type === 'dialogue' && !b.voiceTag) people.add(b.character)
  }
  // Longest name wins when characters have overlapping names. Match literal names only.
  const names = [...people].sort((a, b) => b.length - a.length)
    .map(person => person.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = names.length ? new RegExp('(△?)(' + names.join('|') + ')', 'g') : null
  return (block: z.infer<typeof action>) => {
    const text = block.text.replace(/△+\s*/g, '△')
    if (!pattern) return text
    return text.replace(pattern, (_, marker: string, person: string, offset: number) => {
      // A cue alone does not establish an on-screen appearance. With no annotation,
      // only infer an introduction from the subject at the start of an action.
      const inferred = !declared.has(person) && !block.firstAppearances && offset === 0
      if (seen.has(person) || !(marker || inferred || block.firstAppearances?.includes(person))) return person
      seen.add(person)
      return '△' + person
    })
  }
}

export function renderScreenplay(doc: ScreenplayDocument) {
  const paragraphs: string[] = []
  const mark = appearanceMarker(doc)
  for (const scene of doc.scenes) {
    paragraphs.push([`场${scene.sceneNumber}.`, scene.intExt, scene.location, scene.weatherOrMood, scene.timeOfDay]
      .filter(Boolean).join(' '))
    for (const b of scene.blocks) {
      switch (b.type) {
        case 'action': paragraphs.push(mark(b)); break
        case 'dialogue':
          paragraphs.push([b.character + (b.voiceTag ? `（${b.voiceTag}）` : ''),
            b.parenthetical && `（${bare(b.parenthetical)}）`, unquote(b.line)].filter(Boolean).join('\n'))
          break
        case 'sfx': paragraphs.push('【音效】' + b.text.replace(/^【音效】/, '')); break
        case 'transition': paragraphs.push('【转场】' + b.text.replace(/^【转场】/, '')); break
      }
    }
  }
  return paragraphs.join('\n\n')
}

function stageLine(item: z.infer<typeof stage>) {
  return `[演出：${item.kind} -> ${item.detail}]`
}
export function renderGameScript(doc: GameScriptDocument) {
  const lines = [
    '# 场景ID：' + doc.sceneId, '# 场景名称：' + doc.sceneName,
    '# 前置条件：' + doc.prerequisite, '# 场上角色：' + (doc.charactersPresent.join('、') || '无'),
    '-'.repeat(80), ...doc.stageSetup.map(stageLine), '',
  ]
  for (const item of doc.sequence) {
    switch (item.type) {
      case 'stage': lines.push(stageLine(item)); break
      case 'narration': lines.push('[旁白]', item.text, ''); break
      case 'dialogue':
        lines.push(item.speaker + (item.expression ? `（${bare(item.expression)}）` : '') + '：' + item.text)
        break
    }
  }
  if (lines.at(-1)) lines.push('')
  lines.push(gameTree)
  doc.choices.forEach((choice, index) => {
    const effects = choice.effects.map(effect => '[' + effect.trim().replace(/^\[(.*)\]$/, '$1').trim() + ']')
    lines.push(`  - 选项 ${index + 1}：“${unquote(choice.text)}”`)
    if (choice.condition) lines.push('    -> 条件：' + choice.condition)
    lines.push('    -> 跳转至：' + choice.nextNode, '    -> 变量变动：' + (effects.join(', ') || '无'))
    if (choice.branchPreview) lines.push('    -> 分支预览：' + choice.branchPreview)
  })
  return lines.join('\n')
}
