import { describe, expect, it } from 'vitest'
import {
  ScreenplayDocumentSchema, GameScriptDocumentSchema, renderScreenplay, renderGameScript,
  normalizeScreenplay, normalizeGameScript, type GameScriptDocument, type ScreenplayDocument,
} from '../../server/formats/format-renderers.ts'
import { buildGenreContract, validateGenreAlignment } from '../../server/formats/genre-guard.ts'
import { writeScript } from '../../server/formats/script-writer.ts'

const scene: ScreenplayDocument['scenes'][number] = {
  sceneNumber: 1, intExt: '外', location: '废弃工厂外', weatherOrMood: '雾', timeOfDay: '夜',
  blocks: [
    { type: 'action', text: '浓重的夜雾笼罩着废弃工厂。' },
    { type: 'action', text: '林宇（30岁，刑警队副队长）猫腰潜行至大门前。', firstAppearances: ['林宇'] },
    { type: 'dialogue', character: '林宇', parenthetical: '压低声音，对着对讲机', line: '老陈，收到没有？' },
    { type: 'dialogue', character: '老陈', voiceTag: 'O.S.', line: '马上撤出来！' },
  ],
}
const game: GameScriptDocument = {
  sceneId: 'SCN_01_Alley_Night', sceneName: '雨夜的旧巷', prerequisite: '无', charactersPresent: ['玩家', '艾莉丝'],
  stageSetup: [{ kind: '背景', detail: '巷口·雨夜' }, { kind: 'BGM', detail: '低沉钢琴与雨声' }],
  sequence: [
    { type: 'narration', text: '雨下到第三个小时……' },
    { type: 'stage', kind: '立绘', detail: '艾莉丝进场 · 位置：中央 · 表情：严肃' },
    { type: 'dialogue', speaker: '艾莉丝', expression: '严肃', text: '这么晚了还独自在治安区晃悠？' },
  ],
  choices: [
    { id: 'A', text: '我是来找你的。', effects: ['[Favor_Aly += 2]', 'Flag_Truth = 1'], nextNode: 'SCN_01_Branch_A' },
    { id: 'B', text: '只是路过。', effects: ['Favor_Aly -= 1'], nextNode: 'SCN_01_Branch_B' },
  ],
}

describe('screenplay documents', () => {
  it('renders a canonical scene and passes its own genre guard', () => {
    const text = renderScreenplay(ScreenplayDocumentSchema.parse({ scenes: [scene] }))
    expect(text).toBe(`场1. 外 废弃工厂外 雾 夜

浓重的夜雾笼罩着废弃工厂。

△林宇（30岁，刑警队副队长）猫腰潜行至大门前。

林宇
（压低声音，对着对讲机）
老陈，收到没有？

老陈（O.S.）
马上撤出来！`)
    expect(validateGenreAlignment(text, buildGenreContract('screenplay', [])).issues).toEqual([])
    expect(validateGenreAlignment(text, buildGenreContract('novel', [])).passed).toBe(false)
  })
  it('marks each first appearance once across scenes, respects existing triangles and renders voice-over', () => {
    const doc = normalizeScreenplay({ scenes: [scene, { ...scene, sceneNumber: 2, intExt: '内外', timeOfDay: '瞬息',
      weatherOrMood: null, blocks: [
        { type: 'action', text: '△林宇、△老陈跟着小李下车。', firstAppearances: ['小李', '林宇', '老陈'] },
        { type: 'dialogue', character: '老陈（VO）', line: '“天快亮了。”' },
        { type: 'sfx', text: '汽笛声。' }, { type: 'transition', text: '淡出' },
      ] }] })
    expect(renderScreenplay(doc)).toContain('场2. 内外 废弃工厂外 瞬息\n\n林宇、△老陈跟着△小李下车。\n\n老陈（V.O.）\n天快亮了。\n\n【音效】汽笛声。\n\n【转场】淡出')
  })
  it('recognizes on-screen cues, de-duplicates markers and strips repeated dialogue labels', () => {
    const doc = normalizeScreenplay({ scenes: [{ ...scene, blocks: [
      { type: 'action', text: '小李推门。' },
      { type: 'dialogue', character: '小李', line: '小李：“有人吗？”' },
      { type: 'action', text: '△小李再次推门。' },
    ] }] })
    expect(renderScreenplay(doc)).toContain('△小李推门。\n\n小李\n有人吗？\n\n小李再次推门。')
  })
  it('repairs fenced JSON and cosmetic variations without filling missing content', () => {
    const raw = JSON.stringify({ scenes: [{ ...scene, sceneNumber: '01', intExt: '外景', timeOfDay: '夜晚',
      blocks: [{ type: 'dialogue', character: '老陈', voiceTag: 'os', parenthetical: '(低声)', line: '撤！' }] }] })
    expect(renderScreenplay(normalizeScreenplay('```json\n' + raw.slice(0, -1) + ',}\n```')))
      .toBe('场1. 外 废弃工厂外 雾 夜\n\n老陈（O.S.）\n（低声）\n撤！')
    expect(() => normalizeScreenplay('{"scenes":[')).toThrow()
  })
  it('rejects schema drift, missing content and internal thoughts', () => {
    for (const patch of [
      { sceneNumber: '1' }, { sceneNumber: 0 }, { timeOfDay: '下午' }, { intExt: '外景' }, { note: '秘密' },
      { blocks: [] }, { blocks: [{ type: 'dialogue', character: '林', voiceTag: 'OS', line: '啊' }] },
      { blocks: [{ type: 'action', text: '他心想这下糟了。' }] },
      { blocks: [{ type: 'action', text: '灯熄灭。', firstAppearances: ['林'] }] },
      { blocks: [{ type: 'action', text: '灯熄灭。', secret: true }] }, { location: '门外\n内' },
    ]) expect(ScreenplayDocumentSchema.safeParse({ scenes: [{ ...scene, ...patch }] }).success).toBe(false)
    expect(ScreenplayDocumentSchema.safeParse({ scenes: [scene, scene] }).success).toBe(false)
  })
})

describe('game narrative documents', () => {
  it('keeps stage cues in sequence and formats branch effects exactly once', () => {
    const text = renderGameScript(GameScriptDocumentSchema.parse(game))
    expect(text).toBe(`# 场景ID：SCN_01_Alley_Night
# 场景名称：雨夜的旧巷
# 前置条件：无
# 场上角色：玩家、艾莉丝
--------------------------------------------------------------------------------
[演出：背景 -> 巷口·雨夜]
[演出：BGM -> 低沉钢琴与雨声]

[旁白]
雨下到第三个小时……

[演出：立绘 -> 艾莉丝进场 · 位置：中央 · 表情：严肃]
艾莉丝（严肃）：这么晚了还独自在治安区晃悠？

--- 【对话树 / 分支选项】 ---
  - 选项 1：“我是来找你的。”
    -> 跳转至：SCN_01_Branch_A
    -> 变量变动：[Favor_Aly += 2], [Flag_Truth = 1]
  - 选项 2：“只是路过。”
    -> 跳转至：SCN_01_Branch_B
    -> 变量变动：[Favor_Aly -= 1]`)
    const contract = buildGenreContract('game_script', [])
    expect(validateGenreAlignment(text, contract).issues).toEqual([])
    expect(validateGenreAlignment(text.replace(/.*跳转至：.*\n/, ''), contract).passed).toBe(false)
    expect(validateGenreAlignment(text, buildGenreContract('novel', [])).passed).toBe(false)
  })
  it('normalizes bracketed effects and optional conditions and previews', () => {
    const doc = normalizeGameScript({ ...game, charactersPresent: '玩家、艾莉丝', choices: [
      { ...game.choices[0], id: 1, text: '“走。”', effects: '[A += 1], [B = 0]', condition: '持有灯', branchPreview: '点亮灯。' },
      { ...game.choices[1], effects: [] },
    ] })
    const text = renderGameScript(doc)
    expect(text).toContain('选项 1：“走。”\n    -> 条件：持有灯')
    expect(text).toContain('变量变动：[A += 1], [B = 0]\n    -> 分支预览：点亮灯。')
    expect(text).toContain('变量变动：无')
  })
  it('rejects incomplete, ambiguous or extra fields', () => {
    const [a, b] = game.choices
    for (const patch of [
      { choices: [a] }, { choices: [a, a] }, { choices: [a, { ...b, nextNode: '' }] },
      { choices: [a, { ...b, effects: ['[]'] }] }, { choices: [a, { ...b, other: true }] },
      { sequence: [] }, { stageSetup: [{ kind: '音乐', detail: '钢琴' }] }, { other: null },
    ]) expect(GameScriptDocumentSchema.safeParse({ ...game, ...patch }).success).toBe(false)
  })
})

it('buffers injected JSON chunks, retries once, and supports legacy preformatted adapters', async () => {
  let calls = 0
  const result = await writeScript('screenplay', '主笔', '雨夜', {
    async *writerStream(messages) {
      const system = messages[0].content
      expect(system).toContain('additionalProperties')
      if (++calls === 2) expect(system).toContain('未通过校验')
      const raw = JSON.stringify({ scenes: calls === 1 ? [] : [scene] })
      yield { type: 'delta', text: raw.slice(0, 12) }
      yield { type: 'delta', text: raw.slice(12) }
      yield { type: 'done', text: raw }
    },
  })
  expect(calls).toBe(2)
  expect(result.text).toBe(renderScreenplay({ scenes: [scene] }))
  const legacy = '第1场 内景 旧钟楼档案室 夜\n门锁咔哒一响。'
  expect((await writeScript('screenplay', '', '', {
    async *writerStream() { yield { type: 'done', text: legacy } },
  })).text).toBe(legacy)
})
