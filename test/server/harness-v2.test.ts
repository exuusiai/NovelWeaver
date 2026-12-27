import { afterEach, describe, expect, it, vi } from 'vitest'
import { sql } from '../../server/core/db.ts'
import * as ai from '../../server/core/ai.ts'
import { setMemoryScope } from '../../server/core/provenance.ts'
import { rebuildChapterMemory } from '../../server/routes/helpers.ts'
import { buildReaderMemory } from '../../server/super-agent/reader-memory.ts'
import { planPatch } from '../../server/super-agent/patch.ts'
import { saveStyleAnchor } from '../../server/super-agent/style.ts'
import { readerSchema } from '../../server/super-agent/reader-schema.ts'
import {
  commitSceneResult, runSuperAgentSceneStream,
  type ReaderState, type SceneRunRequest, type SuperAgentEvent, type WriterReaderAdapters,
} from '../../server/super-agent/writer-reader.ts'

const reader: ReaderState = {
  knownFacts: ['雨停了'], suspicions: ['她会回来'], misconceptions: ['以为船开了'],
  rememberedClues: ['灯芯'], openQuestions: ['谁点的灯？'], summary: '船还在。',
  emotions: { curiosity: 50, surprise: 40, confusion: 10, tension: 30 },
}
const scene = '灯芯轻轻颤了一下。\r\n\r\n  木门开了。她捡起一块没有棱角的石头，攥在手里。'
const stamp = sql.now()
function book() {
  const projectId = sql.id()
  sql.run('INSERT INTO projects(id,name,created_at,updated_at) VALUES(?,?,?,?)', projectId, '夜航', stamp, stamp)
  function chapter(position: number, content = '', status = 'draft') {
    const id = sql.id()
    sql.run(`INSERT INTO chapters(id,project_id,title,content,status,summary,position,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`, id, projectId, '标题里的剧透', content, status, '大纲摘要', position, stamp, stamp)
    if (content) rebuildChapterMemory(projectId, id, '标题里的剧透', content, '大纲摘要')
    return id
  }
  return { projectId, chapter }
}

async function run(request: SceneRunRequest, adapters: WriterReaderAdapters) {
  const events: SuperAgentEvent[] = []
  for await (const event of runSuperAgentSceneStream(request, { adapters })) events.push(event)
  const done = events.at(-1)
  if (done?.type !== 'done') throw new Error(JSON.stringify(done))
  return { events, result: done.result }
}

afterEach(() => vi.restoreAllMocks())

describe('Harness v2', () => {
  it('projects secrets across prompts, filters a leaking draft and ends both passes in the previous voice', async () => {
    const { projectId, chapter } = book()
    const truth = '青鸾代号属于掌柜'
    const end = '水声沿着石阶一层层落下去。'.repeat(50)
    chapter(0, end)
    const chapterId = chapter(1)
    saveStyleAnchor(projectId, '克制的第一人称，长短句相间')
    sql.run('UPDATE projects SET premise=? WHERE id=?', truth + '。青鸾的印记。', projectId)
    const prompts: string[] = []
    const { result } = await run({
      projectId, chapterId, goal: '开门。' + truth, secretConstraints: [truth],
      targetReaderEffect: { mustNotKnow: ['雁阵'], shouldNotice: ['灯芯'] },
    }, {
      async *writerStream(messages) {
        expect(JSON.stringify(messages)).not.toMatch(/青鸾|雁阵|SECRET_CONSTRAINTS/)
        prompts.push(messages[1].content)
        yield { type: 'delta', text: prompts.length === 1 ? scene.replace('木门开了', truth)
          : JSON.stringify({ patches: [{ id: 2, text: '木门开了。' }] }) }
      },
      async blindReader(input) {
        expect(JSON.stringify(input)).not.toMatch(/青鸾|雁阵|标题里的剧透|大纲摘要/)
        return reader
      },
      async comparator(input) {
        expect(input.secretConstraints).toContain(truth)
        return { verdict: 'match', passed: true, summary: '读懂了', rewriteGuidance: '', exitLevel: 'none' }
      },
    })
    expect(result.prose).toBe(scene)
    expect(prompts).toHaveLength(2)
    expect(result.diagnostics?.projection.count).toBe(2)
    for (const prompt of prompts) {
      for (const cue of result.diagnostics!.projection.cues) expect(prompt).toContain(cue)
      expect(prompt.indexOf('克制的第一人称')).toBeGreaterThan(prompt.indexOf('TARGET_READER_EFFECT'))
      expect(prompt).toContain('避开套话')
      expect(prompt.endsWith(end.slice(-420))).toBe(true)
    }
    expect(prompts[1]).toContain('ConWriter')
    expect(result.diagnostics?.patches[0].changed).toEqual([2])
  })

  it('reads two whole scenes and a current snapshot, recalls only earlier published text, and rejects stale and cross-project hits', async () => {
    const { projectId, chapter } = book()
    const old = chapter(0, '缺角铜钥匙落进了井里。', 'imported')
    chapter(1, '缺角铜钥匙压在计划书下。', 'planned')
    const hidden = chapter(2, '缺角铜钥匙是作者旁注。')
    setMemoryScope(projectId, 'chapter', hidden, { audience: 'author' })
    const first = '早晨的第一缕光。' + '风吹过桥面。'.repeat(600)
    chapter(3, first)
    const second = '河岸起了一阵雾。'
    commitSceneResult({ projectId, chapterId: chapter(4), prose: second, readerState: reader })
    const chapterId = chapter(5)
    const future = chapter(6)
    commitSceneResult({ projectId, chapterId: future, prose: '缺角铜钥匙的未来用途。', readerState: { ...reader, summary: '未来印象' } })
    sql.run('UPDATE reader_snapshots SET chapter_position=4 WHERE chapter_id=?', future)
    book().chapter(0, '缺角铜钥匙来自另一本书。')
    sql.addMemory(projectId, 'chapter', old, '缺角铜钥匙的旧版本。', '', '', old)
    sql.addMemory(projectId, 'entity', sql.id(), '缺角铜钥匙的人物卡。', '', '', old)
    const candidate = '他拍了拍外衣，从口袋里取出缺角铜钥匙。'
    const { result } = await run({ projectId, chapterId, goal: '作者安排', secretConstraints: ['幕后真相'] }, {
      async *writerStream() { yield { type: 'delta', text: candidate } },
      async blindReader(input) {
        expect(input.acceptedProseHistory).toBe(first + '\n\n' + second)
        expect(input.previousReaderSnapshot).toEqual(reader)
        expect(input.recalledPassages).toEqual(['缺角铜钥匙落进了井里。'])
        expect(JSON.stringify(input)).not.toMatch(/作者安排|幕后真相|大纲摘要|标题里的剧透|未来|计划书|另一本|旁注|旧版本|人物卡/)
        return reader
      },
      async comparator() { return { verdict: 'match', passed: true, summary: '通过', rewriteGuidance: '', exitLevel: 'none' } },
    })
    expect(result.diagnostics?.readerMemory).toEqual({ recentScenes: 2, hasSnapshot: true, recallHits: 1 })
    expect(buildReaderMemory(projectId, 5, '云开月明。').input.recalledPassages).toEqual([])
    sql.run("UPDATE chapters SET content='新稿' WHERE project_id=? AND position=4", projectId)
    expect(buildReaderMemory(projectId, 5, candidate).input.previousReaderSnapshot).toBeNull()
  })

  it('rechecks the live chapter boundary after streaming and fails closed without a target', async () => {
    const { projectId, chapter } = book()
    chapter(1, '章序变更后不再可见。')
    const target = chapter(2)
    for (const chapterId of [target, undefined]) {
      await run({ projectId, chapterId }, {
        async *writerStream() {
          sql.run('UPDATE chapters SET position=0 WHERE id=?', target)
          yield { type: 'delta', text: scene }
        },
        async blindReader(input) {
          expect(input).toMatchObject({ acceptedProseHistory: '', previousReaderSnapshot: null, recalledPassages: [] })
          return reader
        },
        async comparator() { return { verdict: 'match', passed: true, summary: '通过', rewriteGuidance: '', exitLevel: 'none' } },
      })
    }
  })

  it('repairs a localized contradiction from the default arbiter without replanning the whole scene', async () => {
    const { projectId } = book()
    const model = vi.spyOn(ai, 'fastJsonCompletion')
      .mockResolvedValueOnce({ text: JSON.stringify({ arbiterClass: 'true_violation', passed: false,
        verdict: 'goal_conflict', flaggedSentences: ['木门开了。'], rewriteGuidance: '门应当关着。' }), usage: undefined })
      .mockResolvedValueOnce({ text: JSON.stringify({ arbiterClass: 'compatible_addition', verdict: 'match', passed: true }), usage: undefined })
    const { result } = await run({ projectId, strictReader: true, maxRevisions: 1 }, {
      async *writerStream(messages) {
        yield { type: 'delta', text: messages[1].content.includes('ConWriter')
          ? JSON.stringify({ patches: [{ id: 2, text: '木门紧闭。' }] }) : scene }
      },
      async blindReader() { return reader },
    })
    expect(model).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ attempts: 2, exitLevel: 'none', prose: scene.replace('木门开了', '木门紧闭') })
  })

  it('recalls short Chinese names even when the trigram tokenizer cannot match them', () => {
    const { projectId, chapter } = book()
    chapter(0, '张三坐在亭子里。')
    chapter(1, '风。')
    chapter(2, '雨。')
    expect(buildReaderMemory(projectId, 3, '张三。').input.recalledPassages).toEqual(['张三坐在亭子里。'])
  })

  it.each(['character_lie_overturned', 'legitimate_reveal', 'compatible_addition'] as const)(
    'keeps the first impression isolated and accepts %s from the default arbiter', async arbiterClass => {
      const { projectId, chapter } = book()
      const chapterId = chapter(0)
      for (const value of ['真实航向', '错误航向']) {
        const id = sql.id()
        sql.run(`INSERT INTO story_facts (id, project_id, subject, predicate, value, canon_status, created_at, updated_at)
          VALUES(?,?,'船','驶向',?,'canon',?,?)`, id, projectId, value, stamp, stamp)
        if (value === '错误航向') setMemoryScope(projectId, 'fact', id, { audience: 'belief', holderId: '船夫' })
      }
      const model = vi.spyOn(ai, 'fastJsonCompletion')
        .mockResolvedValueOnce({ text: JSON.stringify({ ...reader, naturalReaction: '她还在等船。', highlightedQuotes: ['灯芯', '没写过'] }), usage: undefined })
        .mockResolvedValueOnce({ text: JSON.stringify({ arbiterClass, rationale: '符合正史', passed: true, verdict: 'match' }), usage: undefined })
      const { result } = await run({ projectId, chapterId, strictReader: true, secretConstraints: ['幕后真相'], goal: '揭开船夫谎言', canWrite: ['航线图'] }, {
        async *writerStream() { yield { type: 'delta', text: scene } },
      })
      expect(model.mock.calls[0][0]).toContain('凭直觉')
      expect(model.mock.calls[0][1]).not.toMatch(/航向|船夫|航线图|幕后真相/)
      expect(model.mock.calls[1][1]).toMatch(/幕后真相/)
      expect(model.mock.calls[1][1]).toContain('航线图')
      expect(model.mock.calls[1][1]).toMatch(/activeFacts.*真实航向.*characterBeliefs.*错误航向.*船夫/)
      expect(readerSchema.parse(result.readerState)).toMatchObject({ naturalReaction: '她还在等船。', highlightedQuotes: ['灯芯'] })
      expect(result.comparison).toMatchObject({ arbiterClass, rationale: '符合正史', passed: true, exitLevel: 'none' })
      expect(result.attempts).toBe(1)
    })

  it('applies only flagged sentences, preserves accumulated locks, and forces replan after two failed revisions', async () => {
    const { projectId } = book()
    const prompts: string[] = []
    const { result, events } = await run({
      projectId, strictReader: true, maxRevisions: 5, secretConstraints: ['夜枭暗号'],
      targetReaderEffect: { shouldNotice: ['石头'] },
    }, {
      async *writerStream(messages) {
        prompts.push(messages[1].content)
        yield { type: 'delta', text: prompts.length === 1 ? scene : JSON.stringify({ patches: [
          { id: 1, text: '乱改灯芯。' }, { id: 2, text: '木门开了第' + prompts.length + '次。' }, { id: 3, text: '删去后文。' },
        ] }) }
      },
      async blindReader() { return reader },
      async comparator({ attempt, maxRevisions }) {
        expect(maxRevisions).toBe(2)
        return { verdict: 'clue_too_weak', arbiterClass: 'true_violation', passed: false, summary: '太弱',
          flaggedSentences: [attempt === 1 ? '木门开了。' : '木门开了第' + attempt + '次。'],
          rewriteGuidance: '补动作，不要提夜枭暗号', exitLevel: 'exit_1_rewrite' }
      },
    })
    expect(prompts).toHaveLength(3)
    for (const prompt of prompts.slice(1)) {
      expect(prompt).toContain('锁定线索词：石头、灯芯')
      expect(prompt).not.toContain('夜枭暗号')
    }
    expect(events.filter(e => e.type === 'adoptable')).toHaveLength(0)
    expect(events.filter(e => e.type === 'delta').map(e => e.text).join('')).not.toContain('patches')
    expect(result.prose).toBe(scene.replace('木门开了', '木门开了第3次'))
    expect(result.comparison).toMatchObject({ passed: false, arbiterClass: 'true_violation', exitLevel: 'exit_2_replan' })
    expect(result.comparison?.rewriteGuidance).toContain('作者')
    expect(result.diagnostics?.patches.map(p => p.changed)).toEqual([[2], [2]])
  })

  it('rejects lock removal, malformed patches and unrequested whole-scene edits', () => {
    const patch = planPatch(scene, ['灯芯'], ['灯芯'], '写清楚')
    for (const output of ['{"patches":[{"id":1,"text":"删光了。"}]}', '{"patches":', '完全替换。'])
      expect(patch.apply(output)).toEqual({ prose: scene, changed: [] })
    expect(patch.apply('灯芯亮了。乱改。乱改。').prose).toBe(scene.replace('灯芯轻轻颤了一下', '灯芯亮了'))
  })

  it('never sends a blocked short keyword to a reader, even when retries are exhausted', async () => {
    const { projectId } = book()
    const blindReader = vi.fn()
    const { result } = await run({ projectId, secretConstraints: ['密舱'], maxRevisions: 5 }, {
      async *writerStream() { yield { type: 'delta', text: '密舱。' } }, blindReader,
    })
    expect(blindReader).not.toHaveBeenCalled()
    expect(result).toMatchObject({ attempts: 3, exitLevel: 'exit_2_replan', guard: { passed: false }, comparison: { arbiterClass: 'true_violation' } })
  })
})

it('omits incidental NPC cards from both scouting paths unless the scene calls for them', async () => {
  const { projectId, chapter } = book()
  const chapterId = chapter(0)
  const id = sql.id()
  const summary = '码头的引航员，左手拿着红色旗子。'
  sql.run('INSERT INTO entities VALUES (?,?,?,?,?,?,?,?,?,?,?)', id, projectId, 'character', '王工', summary,
    JSON.stringify({ tierOverride: 'npc', aliases: ['老王'] }), 'canon', 1, null, stamp, stamp)
  sql.addMemory(projectId, 'entity', id, '王工：' + summary, summary, '王工 老王 码头 引航员')
  for (const goal of ['码头的引航员', '老王回到码头']) {
    let prompt = ''
    const { result } = await run({ projectId, chapterId, goal, skipReader: true }, {
      async *writerStream(messages) { prompt = JSON.stringify(messages); yield { type: 'delta', text: scene } },
    })
    if (goal.includes('老王')) {
      expect(prompt).toContain('红色旗子')
      expect(result.scoutReport.directHits + result.scoutReport.multiHopHits).toBeGreaterThan(0)
    } else {
      expect(prompt).not.toContain('红色旗子')
      expect(result.scoutReport).toMatchObject({ directHits: 0, multiHopHits: 0 })
    }
  }
})

it('brings every unpaid clue into the climax and finale, isolates the reader and judges closure', async () => {
  const { projectId, chapter } = book()
  const first = chapter(0)
  const climax = chapter(1)
  chapter(2)
  const last = chapter(3)
  for (let i = 0; i < 8; i++) {
    const id = sql.id()
    sql.run('INSERT INTO foreshadowing VALUES (?,?,?,?,?,?,?,?)', id, projectId, '承诺' + i, first, null, i === 7 ? 'resolved' : 'open', '', stamp)
    sql.run('INSERT INTO foreshadowing_meta (foreshadowing_id,stage,author_truth) VALUES (?,?,?)', id, i === 6 ? 'paid_off' : 'planted', '钥匙的用途' + i)
  }
  const model = vi.spyOn(ai, 'fastJsonCompletion')
    .mockResolvedValueOnce({ text: JSON.stringify({ ...reader, summary: '得到了答案' }), usage: undefined })
    .mockResolvedValueOnce({ text: JSON.stringify({ verdict: 'match', passed: true, rationale: '冲突已解决' }), usage: undefined })
  for (const id of [first, climax, last]) {
    let prompt = ''
    const { result } = await run({ projectId, chapterId: id, goal: '归途', skipReader: id !== last, foreshadowingIds: ['partial'],
      secretConstraints: ['作者仍然保密的私信'] }, {
      async *writerStream(messages) { prompt = JSON.stringify(messages); yield { type: 'delta', text: scene } },
    })
    if (id === first) {
      expect(prompt).not.toContain('终章写作契约')
      expect(prompt).not.toContain('钥匙的用途')
    } else {
      expect(prompt).toContain('【全书大结局 / 终章写作契约】')
      expect(prompt).toContain(id === last ? '留下落幕余韵' : '全书总高潮')
      expect(result.scoutReport.foreshadowingCount).toBe(6)
      for (let i = 0; i < 6; i++) expect(prompt).toContain('钥匙的用途' + i)
      expect(prompt).not.toMatch(/用途[67]|作者仍然保密的私信/)
    }
  }
  const [blind, judge] = model.mock.calls
  expect(blind[0]).toContain('结局收束感与伏笔回收满足度')
  expect(blind[0]).not.toContain('你猜接下来')
  expect(blind[1]).not.toMatch(/钥匙的用途|作者仍然保密的私信|承诺5/)
  expect(judge[0]).toContain('结局收束感与伏笔回收满足度')
  expect(judge[1]).toContain('承诺5')
  expect(judge[1]).not.toContain('承诺6')
})
