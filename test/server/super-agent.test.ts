import { describe, expect, it } from 'vitest'
import { oneClick } from '../../server/planning/one-click.ts'
import { sql } from '../../server/core/db.ts'
import {
  attachReaderSnapshot,
  commitSceneResult,
  runDeterministicGuard,
  runSuperAgentSceneStream,
  type BlindReaderInput,
  type SceneRunResult,
  type SuperAgentEvent,
} from '../../server/super-agent/writer-reader.ts'
import { getFormatProfile } from '../../server/formats/formats.ts'

describe('V2 Super Agent & Writer-Reader Dual-Perspective Harness', () => {
  it('blocks direct secret leaks and warns on screenplay internal monologue', () => {
    const leak = runDeterministicGuard(
      '管理员按住口袋里那把缺角铜钥匙——它能打开藏着真实火灾记录的暗柜。',
      ['它能打开藏着真实火灾记录的暗柜'],
      getFormatProfile('novel'),
    )
    expect(leak.passed).toBe(false)
    expect(leak.issues.some((i) => i.type === 'secret_leak')).toBe(true)

    const script = runDeterministicGuard(
      '第1场 内景 档案室 夜\n他心里想这事不妙。她心里想一定有隐情。',
      [],
      getFormatProfile('screenplay'),
    )
    expect(script.issues.some((i) => i.type === 'format_violation')).toBe(true)
  })

  it('runs Exit-1 rewrite on secret leak, enforces physical Blind Reader isolation, and commits atomically', async () => {
    const project = sql.get<{ id: string }>('SELECT id FROM projects LIMIT 1')!
    const chapter = sql.get<{ id: string; position: number }>(
      'SELECT id, position FROM chapters WHERE project_id = ? ORDER BY position ASC LIMIT 1',
      project.id,
    )!
    const stamp = sql.now()
    const clueId = sql.id()
    sql.run(
      'INSERT INTO foreshadowing (id, project_id, title, setup_chapter_id, payoff_chapter_id, status, notes, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)',
      clueId,
      project.id,
      '缺角铜钥匙',
      chapter.id,
      'open',
      '第2章首次植入',
      stamp,
    )
    sql.run(
      'INSERT INTO foreshadowing_meta (foreshadowing_id, stage, author_truth, target_reader_effect, updated_at) VALUES (?, ?, ?, ?, ?)',
      clueId,
      'scheduled',
      '缺角铜钥匙能打开藏有原始火灾记录的暗柜',
      '读者注意到管理员紧张，但不猜出暗柜用途',
      stamp,
    )
    const beatId = sql.id()
    sql.run(
      `INSERT INTO story_beats (id, project_id, chapter_id, title, goal, can_write, secret_constraints, target_reader_effect, created_at, updated_at)
       VALUES (?, ?, ?, '钟楼试探', '林雾询问火灾记录，管理员露出破绽', ?, ?, ?, ?, ?)`,
      beatId,
      project.id,
      chapter.id,
      JSON.stringify(['林雾询问火灾记录', '管理员下意识按住口袋']),
      JSON.stringify(['缺角铜钥匙能打开藏有原始火灾记录的暗柜']),
      JSON.stringify({ shouldNotice: ['管理员按住口袋'], shouldSuspect: ['管理员隐瞒火灾记录'], mustNotKnow: ['钥匙用途'] }),
      stamp,
      stamp,
    )

    let writerCalls = 0
    let capturedReaderInput: BlindReaderInput | null = null
    const events: SuperAgentEvent[] = []

    for await (const ev of runSuperAgentSceneStream(
      {
        projectId: project.id,
        chapterId: chapter.id,
        beatId,
        goal: '林雾询问火灾记录，管理员露出破绽',
        foreshadowingIds: [clueId],
        maxRevisions: 2,
      },
      {
        adapters: {
          async *writerStream() {
            writerCalls += 1
            // Attempt 1 leaks the secret verbatim -> triggers deterministic guard -> Exit 1 rewrite
            const text =
              writerCalls === 1
                ? '“记录还在吗？”林雾问。管理员按住口袋，心里想着缺角铜钥匙能打开藏有原始火灾记录的暗柜。'
                : '“那场火之后，记录还在吗？”林雾问。管理员没有立刻回答，他的右手隔着外套按住口袋，里面有个硬物轻轻碰了一下扣子。'
            yield { type: 'delta', text }
            yield { type: 'done', text }
          },
          async blindReader(input) {
            capturedReaderInput = input
            return {
              knownFacts: ['林雾询问火灾记录', '管理员听到问题后按住口袋'],
              suspicions: ['管理员可能隐瞒了火灾相关事情'],
              misconceptions: [],
              rememberedClues: ['口袋里有硬物碰到扣子'],
              openQuestions: ['口袋里是什么硬物'],
              emotions: { curiosity: 78, tension: 62, surprise: 25, confusion: 15 },
              summary: '管理员听见火灾记录后异常紧张并护住口袋硬物。',
            }
          },
          async comparator() {
            return {
              verdict: 'match',
              passed: true,
              summary: '读者注意到了紧张与硬物线索，且未猜破暗柜真相。',
              rewriteGuidance: '',
              exitLevel: 'none',
            }
          },
        },
      },
    )) {
      events.push(ev)
    }

    const doneEv = events.find((e) => e.type === 'done') as { type: 'done'; result: SceneRunResult } | undefined
    expect(doneEv).toBeDefined()
    expect(writerCalls).toBe(2)
    expect(events.filter(e => e.type === 'adoptable')).toMatchObject([{ attempt: 2 }])
    expect(events.findIndex(e => e.type === 'adoptable')).toBeLessThan(events.findIndex(e => e.type === 'reader'))
    expect(doneEv!.result.exitLevel).toBe('none')
    expect(doneEv!.result.comparison?.passed).toBe(true)

    // Physical isolation assertion: Blind Reader never received the secret
    expect(capturedReaderInput).not.toBeNull()
    expect(JSON.stringify(capturedReaderInput)).not.toContain('暗柜')

    // Atomic commit updates chapter, reader_snapshots, foreshadowing_meta, and beat status
    const receipt = commitSceneResult({
      projectId: project.id,
      chapterId: chapter.id,
      beatId,
      prose: doneEv!.result.prose,
      mode: 'append',
      readerState: doneEv!.result.readerState,
      foreshadowingUpdates: [{ id: clueId, nextStage: 'noticed', quote: '右手隔着外套按住口袋', salience: 'medium' }],
    })
    expect(receipt.ok).toBe(true)

    const snap = sql.get<{ summary: string }>('SELECT summary FROM reader_snapshots WHERE project_id = ? AND beat_id = ?', project.id, beatId)
    expect(snap?.summary).toContain('硬物')

    const meta = sql.get<{ stage: string; evidence_refs: string }>('SELECT stage, evidence_refs FROM foreshadowing_meta WHERE foreshadowing_id = ?', clueId)
    expect(meta?.stage).toBe('noticed')
    expect(meta?.evidence_refs).toContain('按住口袋')

    const beatAfter = sql.get<{ status: string }>('SELECT status FROM story_beats WHERE id = ?', beatId)
    expect(beatAfter?.status).toBe('done')
  })

  it('writes each generated beat only to its own planned chapter', async () => {
    const projectId = sql.id()
    const stamp = sql.now()
    sql.run('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)', projectId, '分章写作', stamp, stamp)
    await oneClick(projectId, 'bootstrap', { prompt: '抉择', reference: '', suggestTitle: false })
    const beats = sql.all<{ id: string; chapter_id: string }>(
      'SELECT id,chapter_id FROM story_beats WHERE project_id=? ORDER BY order_index', projectId)
    expect(beats.length).toBeGreaterThan(1)
    expect(new Set(beats.map(b => b.chapter_id)).size).toBe(beats.length)
    expect(() => commitSceneResult({ projectId, chapterId: beats[0].chapter_id, beatId: beats[1].id, prose: '错章' })).toThrow('节拍')
    beats.forEach((b, i) => commitSceneResult({ projectId, beatId: b.id, chapterId: b.chapter_id, prose: '第' + i + '段' }))
    expect(sql.all('SELECT content FROM chapters WHERE project_id=? ORDER BY position', projectId))
      .toEqual(beats.map((_, i) => ({ content: '第' + i + '段' })))
  })

  it('only saves a late blind review once for the same unchanged chapter revision', () => {
    const chapter = sql.get<{ id: string; project_id: string }>('SELECT id,project_id FROM chapters LIMIT 1')!
    const scene = { projectId: chapter.project_id, chapterId: chapter.id, prose: '听得见风。' }
    const { chapterRevision } = commitSceneResult(scene)
    const review = { ...scene, chapterRevision, readerState: {
      knownFacts: [], suspicions: [], misconceptions: [], rememberedClues: [], openQuestions: [],
      emotions: { curiosity: 1, tension: 2, surprise: 3, confusion: 4 }, summary: '风声',
    } }
    expect(attachReaderSnapshot({ ...review, prose: '听不见风。' })).toBe(false)
    expect(attachReaderSnapshot(review)).toBe(true)
    expect(attachReaderSnapshot(review)).toBe(false)
    const next = commitSceneResult(scene)
    commitSceneResult(scene)
    expect(attachReaderSnapshot({ ...review, chapterRevision: next.chapterRevision })).toBe(false)
  })

  it.each([false, true])('only rewrites reader feedback when strictReader=%s', async strictReader => {
    const project = sql.get<{ id: string }>('SELECT id FROM projects LIMIT 1')!
    const events: SuperAgentEvent[] = []
    for await (const ev of runSuperAgentSceneStream({
      projectId: project.id, goal: '推开铁门', strictReader, maxRevisions: 1,
    }, { adapters: {
      async *writerStream() {
        yield { type: 'delta', text: '林雾在雾气中走过旧钟楼，管理员低着头锁上了铁门，没有多说一句话。' }
      },
      async blindReader() {
        return { knownFacts: [], suspicions: [], misconceptions: [], rememberedClues: [], openQuestions: [],
          emotions: { curiosity: 40, tension: 30, surprise: 10, confusion: 75 }, summary: '不太明白' }
      },
      async comparator({ attempt }) {
        return { verdict: attempt === 1 ? 'confused' : 'match', passed: attempt === 2,
          summary: '反馈', rewriteGuidance: '写清楚', exitLevel: attempt === 1 ? 'exit_1_rewrite' : 'none' }
      },
    } })) events.push(ev)
    expect(events.filter(e => e.type === 'adoptable')).toHaveLength(strictReader ? 0 : 1)
    expect(events.at(-1)).toMatchObject({ type: 'done', result: { attempts: strictReader ? 2 : 1 } })
  })

  it('escalates to Exit-2 replan when comparator detects persistent goal conflict', async () => {
    const project = sql.get<{ id: string }>('SELECT id FROM projects LIMIT 1')!
    const events: SuperAgentEvent[] = []
    for await (const ev of runSuperAgentSceneStream(
      {
        projectId: project.id,
        goal: '同时彻底揭晓凶手又让读者完全不怀疑凶手',
        maxRevisions: 1,
      },
      {
        adapters: {
          async *writerStream() {
            const text = '林雾在雾气中走过旧钟楼，管理员低着头锁上了铁门，没有多说一句话。'
            yield { type: 'delta', text }
            yield { type: 'done', text }
          },
          async blindReader() {
            return {
              knownFacts: ['管理员锁上铁门'],
              suspicions: [],
              misconceptions: [],
              rememberedClues: [],
              openQuestions: [],
              emotions: { curiosity: 40, tension: 30, surprise: 10, confusion: 75 },
              summary: '场景目标冲突导致读者困惑。',
            }
          },
          async comparator() {
            return {
              verdict: 'goal_conflict',
              passed: false,
              summary: '要求同一场既揭晓又保密，目标本身冲突。',
              rewriteGuidance: '请拆分到两个不同章节。',
              exitLevel: 'exit_2_replan',
            }
          },
        },
      },
    )) {
      events.push(ev)
    }
    const doneEv = events.find((e) => e.type === 'done') as { type: 'done'; result: SceneRunResult } | undefined
    expect(doneEv?.result.exitLevel).toBe('exit_2_replan')
  })
})
