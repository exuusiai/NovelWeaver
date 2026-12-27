import { afterEach, expect, it, vi } from 'vitest'
import { buildProjectExport } from '../../server/io/project-export.ts'
import { sql } from '../../server/core/db.ts'
import { setRuntimeConfig } from '../../server/core/ai.ts'
import { localApi } from './local-api.ts'

// Load the Vite client through Vitest so the NodeNext server build doesn't
// need a JSX compiler or browser module resolution.
const { writeBook } = await vi.importActual<{ writeBook: (run: object) => Promise<void> }>('../../src/full-book.ts')
const { json,request } = localApi()
afterEach(() => { vi.unstubAllGlobals(); setRuntimeConfig({ apiKey: '' }) })
const truth = '来信是船长伪造的'
async function fixture() {
  const { id: projectId } = await json('/api/projects',{ name:'迷途' })
  const root = '/api/projects/' + projectId
  await json(root + '/chapters',{ title:'原点',content:'最后一盏灯灭了。' })
  const chapter = await json(root + '/chapters',{ title:'投递',detailedOutline:'查验邮戳，揭晓' + truth })
  const beat = await json(root + '/beats',{ chapterId:chapter.id,title:'开封',goal:'说明' + truth,
    canWrite:['蓝色邮戳',truth],targetReaderEffect:{ shouldNotice:[truth,'蓝色邮戳'],desiredEmotion:'好奇' } })
  await json(root + '/beats',{ chapterId:chapter.id,title:'猜测',secretConstraints:['封蜡的来历'],
    targetReaderEffect:{ mustNotKnow:[truth],shouldSuspect:['封蜡的来历'] } })
  const next = await json(root + '/chapters',{ title:'回信' })
  const queue = (await json(root + '/chapters?view=outline')).slice(1)
  const url = '/api/v2/projects/' + projectId + '/chapters/' + chapter.id + '/repair-outline'
  const options = { projectId,queue, beats: (await json(root + '/beats')).beats, skipReader:false,
    signal:new AbortController().signal, onStart:vi.fn(),onSaved:vi.fn(),onRepair:vi.fn(),onProgress:vi.fn() }
  return { url,chapter,beat,root,next,options }
}

it('repairs all linked contracts offline, preserves secrecy and restores the plan with history', async () => {
  const { url,chapter,beat,root,options } = await fixture()
  const body = { failureReason:'冲突', rewriteGuidance:'暂缓揭示',userHint:'让邮戳褪色' }
  const fixed = await json(url,body)
  expect(fixed.mode).toBe('offline')
  expect(fixed.detailedOutline).toContain('让邮戳褪色')
  expect(fixed.detailedOutline).not.toContain(truth)
  expect(fixed.beats).toHaveLength(2)
  expect(JSON.parse(fixed.beats[0].can_write)).toEqual(['蓝色邮戳'])
  expect(JSON.parse(fixed.beats[0].target_reader_effect)).toMatchObject({ shouldNotice:['蓝色邮戳'],desiredEmotion:'好奇' })
  expect(JSON.parse(fixed.beats[1].target_reader_effect)).toMatchObject({ mustNotKnow:[truth],shouldSuspect:[] })
  expect(JSON.parse(fixed.beats[1].secret_constraints)).toEqual(['封蜡的来历'])
  expect((await json(root + '/chapters'))[1]).toMatchObject({ content:'',detailed_outline:fixed.detailedOutline })
  const copy = await json('/api/projects/restore',buildProjectExport(options.projectId))
  const copyRoot = '/api/projects/' + copy.id
  const restored = (await json(copyRoot + '/chapters'))[1]
  const history = (await json('/api/chapters/' + restored.id + '/history')).find((h: { repair_summary?: string }) => h.repair_summary)
  await json('/api/chapters/' + restored.id + '/history/' + history.id + '/restore',{})
  expect((await json(copyRoot + '/beats')).beats[0].goal).toBe(beat.goal)
  await json(url,{ ...body,expectedOutline:'outdated' },409)
  await json(url.replace(options.projectId,'other-project'),body,404)
  await json('/api/chapters/' + chapter.id + '/history/' + fixed.historyId + '/restore',{})
  expect((await json(root + '/chapters'))[1].detailed_outline).toBe(chapter.detailed_outline)
  expect(sql.get('SELECT goal,can_write,target_reader_effect FROM story_beats WHERE id=?',beat.id)).toEqual({
    goal:beat.goal,can_write:beat.can_write,target_reader_effect:beat.target_reader_effect,
  })
})

function gateway(failures: number, leak = false) {
  const writerPrompts: string[] = [], requests: any[] = [], plans: any[] = []
  let comparisons = 0
  setRuntimeConfig({ apiKey:'mock',model:'mock',baseUrl:'https://planner.test/v1' })
  vi.stubGlobal('fetch', async (url: string,init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url.startsWith('/api/')) {
      if (url.endsWith('/scene-stream')) requests.push(body)
      return request(url,init)
    }
    expect(url).toBe('https://planner.test/v1/chat/completions')
    const [system,user] = body.messages.map((m: { content: string }) => m.content)
    let value
    if (system.includes('提纲修复 Planner')) {
      const data = JSON.parse(user)
      plans.push(data)
      value = { detailedOutline:'复核邮戳颜色', summary:'改为辨认颜色，保留悬念', beats: [
        { id:data.beats[0].id,goal:'对照票根',canWrite:['邮戳褪色',truth],shouldNotice:['邮戳褪色',truth] },
      ] }
    } else if (system.includes('首次阅读读者')) {
      value = { summary:'没有看清邮戳', naturalReaction:'颜色有点可疑。',emotions:{ confusion:30 } }
    } else if (system.includes('预期读者效果比对裁判')) {
      value = ++comparisons <= failures ? { verdict:'clue_too_weak',passed:false,summary:'线索过弱',
        rewriteGuidance:'补足颜色细节',arbiterClass:'true_violation',flaggedSentences:['船员取出信件。'] }
        : { verdict:'match',passed:true,summary:'通过',arbiterClass:'compatible_addition' }
    } else {
      writerPrompts.push(user)
      value = leak ? truth : '船员取出信件。' + (plans.length ? '邮戳褪色了。' : '手指拂过纸面。')
    }
    return Response.json({ choices:[{ message:{ content:typeof value === 'string' ? value : JSON.stringify(value) } }] })
  })
  return { writerPrompts,requests,plans }
}

it('runs two ConWriter patches then one planner retry, committing exactly once and continuing', async () => {
  const { options,chapter,root } = await fixture()
  const { writerPrompts,requests,plans } = gateway(3)
  await writeBook(options)
  expect(plans).toHaveLength(1)
  expect(plans[0].previousEnding).toContain('最后一盏灯灭了')
  expect(plans[0].feedback.readerSummary).toContain('颜色有点可疑')
  expect(writerPrompts.filter(p => p.includes('ConWriter'))).toHaveLength(2)
  expect(requests.map(r => r.maxRevisions)).toEqual([2,2,2])
  expect(requests[1].goal).toContain('复核邮戳颜色')
  expect(requests[1].canWrite).toEqual(['邮戳褪色'])
  expect(requests[1].targetReaderEffect.mustNotKnow).toContain(truth)
  expect(options.onProgress).toHaveBeenCalledWith(expect.stringContaining('自动修复'))
  expect(options.onSaved).toHaveBeenCalledTimes(2)
  const chapters = await json(root + '/chapters')
  expect(chapters[1].revision).toBe(chapter.revision+1)
  expect((await json(root + '/beats')).beats.map((b: { status:string }) => b.status)).toEqual(['done','done'])
  expect(chapters[1].content).toContain('邮戳褪色')
  expect(sql.all('SELECT id FROM reader_snapshots WHERE chapter_id=?',chapter.id)).toHaveLength(1)
})

it.each(['retry','continue','studio'])('pauses with full diagnostics and supports %s without replaying the automatic round', async action => {
  const { options,root } = await fixture()
  const { plans,requests } = gateway(6)
  const { recovery } = await writeBook(options).catch(e => e)
  expect(recovery.reports.at(-1)).toMatchObject({ attempts:3,comparison:{ verdict:'clue_too_weak',arbiterClass:'true_violation',
    summary:'线索过弱',rewriteGuidance:expect.stringContaining('补足颜色') },readerState:{ naturalReaction:'颜色有点可疑。' } })
  expect(recovery.best.prose).toContain('邮戳褪色')
  expect(recovery.repairs).toEqual(['改为辨认颜色，保留悬念'])
  expect(options.onSaved).not.toHaveBeenCalled()
  expect(requests).toHaveLength(2)
  expect((await json(root + '/chapters'))[1].content).toBe('')
  const beats = (await json(root + '/beats')).beats
  await writeBook({ ...options,beats,resume:{ action,recovery,userHint:'特写票根' } })
  const chapters = await json(root + '/chapters')
  expect(chapters[1].content).toContain('邮戳褪色')
  expect(Boolean(chapters[2].content)).toBe(action !== 'studio')
  expect(plans.length).toBe(action === 'retry' ? 2 : 1)
  if (action === 'retry') expect(plans[1].feedback.userHint).toBe('特写票根')
  else {
    expect(chapters[1].status).toBe('needs_review')
    expect(sql.all('SELECT id FROM reader_snapshots WHERE chapter_id=?',chapters[1].id)).toHaveLength(0)
    expect((await json(root + '/beats')).beats.every((b: { status: string }) => b.status === 'conflict')).toBe(true)
  }
})

it.each([true,false])('preserves hard guard failures in fast mode with autoRepair=%s',async autoRepair => {
  const { options } = await fixture()
  const { plans } = gateway(0,true)
  const { recovery } = await writeBook({ ...options,skipReader:true,autoRepair }).catch(e => e)
  expect(recovery.best.guard.issues).toContainEqual(expect.objectContaining({ severity:'hard',excerpt:truth }))
  expect(plans).toHaveLength(autoRepair ? 1 : 0)
  expect(options.onSaved).not.toHaveBeenCalled()
})

it('does not overwrite author changes that arrive while the planner is running', async () => {
  const { url,beat,chapter } = await fixture()
  setRuntimeConfig({ apiKey:'mock',model:'mock',baseUrl:'https://planner.test/v1' })
  vi.stubGlobal('fetch',async () => {
    sql.run('UPDATE story_beats SET goal=? WHERE id=?','改为离场',beat.id)
    return Response.json({ choices:[{ message:{ content:JSON.stringify({
      detailedOutline:'新细纲',summary:'更改顺序',beats:[],
    }) } }] })
  })
  await json(url,{ failureReason:'目标冲突' },409)
  expect(sql.get('SELECT goal FROM story_beats WHERE id=?',beat.id)).toEqual({ goal:'改为离场' })
  expect(sql.get('SELECT content FROM chapter_outlines WHERE chapter_id=?',chapter.id)).toEqual({ content:chapter.detailed_outline })
})

it('repairs even an incomplete strict review and retains the draft if planner transport fails', async () => {
  const { options } = await fixture()
  const calls: string[] = []
  vi.stubGlobal('fetch',async (url: string) => {
    calls.push(url)
    if (url.endsWith('/repair-outline')) return Response.json({ error:'规划服务离线' },{ status:503 })
    const result = { guard:{ passed:true },prose:'可恢复的初稿',readerState:null,comparison:null }
    return new Response('data: ' + JSON.stringify({ type:'done',result }) + '\n\n')
  })
  const { recovery } = await writeBook(options).catch(e => e)
  expect(calls).toHaveLength(2)
  expect(recovery.error).toContain('规划服务离线')
  expect(recovery.best.prose).toBe('可恢复的初稿')
  expect(options.onSaved).not.toHaveBeenCalled()
})

it('rejects a stale full-chapter save when a second beat changes after review', async () => {
  const { options,chapter,root } = await fixture()
  const beatVersions = Object.fromEntries(options.beats.map((b: { id: string; updated_at: string }) => [b.id,b.updated_at]))
  sql.run('UPDATE story_beats SET updated_at=?,secret_constraints=? WHERE id=?',
    'newer',JSON.stringify(['临时增加的保密线索']),options.beats[1].id)
  await json('/api/v2/super-agent/commit',{
    projectId:options.projectId,chapterId:chapter.id,baseRevision:chapter.revision,beatId:options.beats[0].id,
    prose:'过期正文',mode:'replace',beatVersions,
  },409)
  expect((await json(root + '/chapters'))[1].content).toBe('')
  expect((await json(root + '/beats')).beats.map((b: { status: string }) => b.status)).toEqual(['planned','planned'])
})
