import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import { once } from 'node:events'
import { app } from '../../server/index.ts'
import { db, sql } from '../../server/core/db.ts'
import { setRuntimeConfig } from '../../server/core/ai.ts'
import { longFormat } from '../../shared/formats.ts'
import { buildDocx } from '../../server/io/exporter.ts'

const localFetch = globalThis.fetch
let server: Server
let base: string
beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  setRuntimeConfig({ apiKey: '' })
})
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())))

async function api(path: string, body?: unknown, method = body ? 'POST' : 'GET', status?: number) {
  const response = await localFetch(base + '/api/' + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const data = await response.json() as any
  if (status) expect(response.status).toBe(status)
  else expect(response.ok, JSON.stringify(data)).toBe(true)
  return data
}

const proposal = {
  title: '海上书局', premise: '送书人要在潮水退去前找到最后一位读者。',
  entities: [
    { type: 'character', name: '钟叔', summary: '海岛送书人。' },
    { type: 'location', name: '长堤', summary: '退潮时浮现的小路。' },
  ],
  plotlines: [{ name: '送书', summary: '找到读者' }, { name: '身世', summary: '追溯钟叔的过去' }],
  beats: ['邮戳', '船票', '沉船'].map((title, i) => ({
    title, beatType: 'choice', plotline: i === 1 ? '身世' : '送书', goal: '辨认邮戳', conflict: '墨迹模糊', turn: '日期错误',
    CAN_WRITE: ['背面字迹'], SECRET_CONSTRAINTS: ['亲笔信'],
    TARGET_READER_EFFECT: { shouldNotice: ['日期'], mustNotKnow: ['寄件人'] },
  })),
  foreshadowing: ['铃铛', '蓝绳'].map(title => ({ title, authorTruth: '旧船遗物', targetReaderEffect: '留意锈迹' })),
}
function mockAI(payload: unknown) {
  setRuntimeConfig({ apiKey: 'mock', baseUrl: 'https://test.invalid/v1', model: 'different' })
  const gateway = vi.fn(async (_url: string, _options: RequestInit) =>
    Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] }))
  vi.stubGlobal('fetch', gateway)
  return gateway
}

describe('long-form creation', () => {
  it('persists the plan for blank workspaces and uses it without overriding the author title', async () => {
    const name = '潮汐书简'
    await api('projects', { name, plannedParts: 4 }, 'POST', 400)
    await api('projects', { name, plannedParts: 4, unitsPerPart: -1 }, 'POST', 400)
    const { id } = await api('projects', { name, wordGoal: 300000, plannedParts: 4, unitsPerPart: 20 })
    const root = 'projects/' + id
    expect(await api(root)).toMatchObject({ planned_parts: 4, units_per_part: 20, word_goal: 300000 })
    expect(await api(root + '/chapters')).toEqual([])
    expect(await api(root + '/outlines')).toEqual([])
    const gateway = mockAI(proposal)
    await api('v2/' + root + '/one-click-bootstrap', { suggestTitle: false })
    const request = JSON.parse(gateway.mock.calls[0][1].body as string)
    const scale = JSON.parse(request.messages[1].content).plannedStructure
    expect(scale).toContain('预计 4 卷，每卷 20 章，共 80 章，每章约 3750 字')
    expect((await api(root)).name).toBe(name)
    expect((await api(root + '/chapters'))[0].target_words).toBe(3750)
    const [outline] = await api(root + '/outlines')
    expect(outline.content).toContain(scale)
    expect(outline.content).toContain('身世')
    expect(outline.content).not.toContain('亲笔信')
  })

  it('lists only long formats, accepts legacy values and switches to game scripts', async () => {
    const { formats } = await api('v2/formats')
    expect(formats.map((p: { id: string }) => p.id)).toEqual(['novel', 'screenplay', 'game_script'])
    expect(formats[2].hierarchyLabels).toEqual({ group: '主线章', unit: '任务节点', beat: '分支对话' })
    for (const legacy of ['short_drama', 'webnovel']) {
      const project = await api('projects', { name: '旧作', format_type: legacy })
      expect(longFormat(project.format_type)).toBe(legacy === 'webnovel' ? 'novel' : 'screenplay')
      await api(`projects/${project.id}/format`, { formatType: 'game_script' }, 'PATCH')
      expect((await api('projects/' + project.id)).format_type).toBe('game_script')
    }
    await api('projects', { name: '非法格式', formatType: 'song' }, 'POST', 400)
  })

  it('keeps the first five of 20 model beats without retrying', async () => {
    const { id } = await api('projects', { name: '海上书局', formatType: 'novel' })
    const gateway = mockAI({
      beats: Array.from({ length: 20 }, (_, i) => ({ ...proposal.beats[0], plotline: '主线', title: '邮戳' + i })),
    })
    await api(`v2/projects/${id}/one-click-beats`, {})
    expect(gateway).toHaveBeenCalledTimes(1)
    const { beats } = await api(`projects/${id}/beats`)
    expect(beats.map((beat: { title: string }) => beat.title)).toEqual(['邮戳0', '邮戳1', '邮戳2', '邮戳3', '邮戳4'])
  })

  it('generates once, links the full starter, supports edits, and appends beats without replacing the world', async () => {
    const { id } = await api('projects', { name: '待定', formatType: 'game_script', genre: 'RPG' })
    const gateway = mockAI(proposal)
    const root = 'projects/' + id
    const path = 'v2/' + root + '/one-click-'
    const result = await api(path + 'bootstrap', { prompt: '海岛', reference: '群岛来信', suggestTitle: true })
    expect(result.source).toBe('deepseek-flash')
    expect(gateway).toHaveBeenCalledTimes(1)
    const request = JSON.parse(gateway.mock.calls[0][1].body as string)
    expect(request.model).toBe('deepseek-flash')
    expect(request.messages[0].content).toContain('好感')
    expect(request.messages[1].content).toContain('群岛来信')
    expect(await api(root)).toMatchObject({ name: proposal.title, premise: proposal.premise })
    const { beats } = await api(root + '/beats')
    expect(beats).toHaveLength(3)
    expect(beats[1].plotline_id).toBe(result.plotlines[1])
    expect(beats[0].chapter_id).toBe((await api(root + '/chapters'))[0].id)
    expect(JSON.parse(beats[0].can_write)).toEqual(['背面字迹'])
    expect(JSON.parse(beats[0].secret_constraints)).toEqual(['亲笔信'])
    expect(JSON.parse(beats[0].target_reader_effect)).toEqual(proposal.beats[0].TARGET_READER_EFFECT)
    expect(await api(root + '/entities?starter=1')).toHaveLength(2)
    expect((await api(root + '/entities'))[0].canon_status).toBe('candidate')
    expect((await api(root + '/foreshadowing-v2')).items).toHaveLength(2)
    await api('foreshadowing/' + result.foreshadowing[0] + '/meta', { title: '铜铃', authorTruth: '真相' }, 'PATCH')
    await api('plotlines/' + result.plotlines[0], { name: '送书', summary: '新摘要' }, 'PATCH')
    await api('beats/' + beats[0].id, { goal: '新目标' }, 'PATCH')
    await api(path + 'bootstrap', {}, 'POST', 409)
    const more = await api(path + 'beats', {})
    expect(more.entities).toEqual([])
    expect(more.plotlines).toEqual([])
    expect(gateway).toHaveBeenCalledTimes(2)
    const all = (await api(root + '/beats')).beats
    expect(all[0].goal).toBe('新目标')
    expect(all[5].order_index).toBe(5)
    const planned = await api(root + '/chapters')
    expect(planned).toHaveLength(6)
    planned.forEach((row: Record<string, unknown>, i: number) => {
      expect(row).toMatchObject({
        position: i, volume_order_index: i, volume_id: planned[0].volume_id, content: '', status: 'planned',
        title: '任务0' + (i + 1) + ' · ' + all[i].title, id: all[i].chapter_id,
      })
      expect(row.volume_id).toBeTruthy()
      expect(row.detailed_outline).toContain('目标：辨认邮戳')
      expect(row.detailed_outline).toContain('冲突：墨迹模糊')
      expect(row.detailed_outline).toContain('转折：日期错误')
      expect(row.detailed_outline).not.toContain('亲笔信')
    })
    expect((await api(root + '/plot')).plotlines[0].summary).toBe('新摘要')
    expect((await api(root + '/foreshadowing-v2')).items).toContainEqual(expect.objectContaining({ title: '铜铃', author_truth: '真相' }))
  })

  it('keeps offline generation local, rejects missing projects and scopes world generation', async () => {
    const gateway = mockAI(proposal)
    vi.stubEnv('NOVELWEAVER_OFFLINE', '1')
    await api('v2/projects/absent/one-click-bootstrap', {}, 'POST', 404)
    const { id } = await api('projects', { name: '迷航', premise: '原有命题' })
    const result = await api(`v2/projects/${id}/one-click-world`, {})
    expect(result.source).toBe('offline')
    expect(result.entities.length).toBeGreaterThan(1)
    expect(await api('projects/' + id)).toMatchObject({ premise: '原有命题', metrics: { chapters: 0, open_foreshadowing: 0 } })
    await api(`projects/${id}/entities`, { name: '苏叶', type: 'character' })
    const extra = await api(`v2/projects/${id}/one-click-beats`, {})
    expect(extra.beats).toHaveLength(3)
    const { beats } = await api(`projects/${id}/beats`)
    expect(beats[0].goal).toContain('苏叶')
    expect(beats[0].goal).toContain('原有命题')
    expect(gateway).not.toHaveBeenCalled()
  })

  it('reuses matched chapters in outline order, splits legacy bindings and keeps repeated titles distinct', async () => {
    const { id } = await api('projects', { name: '拆分', formatType: 'screenplay' })
    const root = 'projects/' + id
    await api('v2/' + root + '/one-click-bootstrap', {})
    const { beats } = await api(root + '/beats')
    const before = await api(root + '/chapters')
    expect(before[1].title).toBe('第2场 · ' + beats[1].title)
    const other = await api('projects', { name: '独立项目' })
    await api('projects/' + other.id + '/beats', { title: '错误绑定', chapterId: before[0].id }, 'POST', 400)
    const legacy = await api(root + '/beats', { title: '相遇', chapterId: before[0].id })
    const unbound = await api(root + '/beats', { title: '相遇' })
    const outline = await api(root + '/outlines', { content: '新的场次顺序' })
    const split = (title: string, beatId?: string) => ({ title, beatId, scenes: [{ title: '夜幕降临', objective: '找到证人' }] })
    const plan = { plotlines: [], volumes: [
      { title: '序幕', chapters: [split(beats[1].title), split('改写开场', beats[0].id)] },
      { title: '第二幕', chapters: [split('相遇'), split('相遇'), split(beats[2].title), split(beats[3].title)] },
    ] }
    for (let i = 0; i < 2; i++) {
      await api('outlines/' + outline.id + '/apply-decomposition', { plan })
      const rows = await api(root + '/chapters')
      const linked = (await api(root + '/beats')).beats
      expect(rows).toHaveLength(6)
      expect(rows[0].id).toBe(before[1].id)
      expect(rows[1].id).toBe(before[0].id)
      expect(rows[2].title).toBe('第3场 · 相遇')
      expect(rows[3].title).toBe('第4场 · 相遇')
      const order = [beats[1], beats[0], legacy, unbound, beats[2], beats[3]]
      for (const [index, row] of rows.entries()) {
        expect(row.position).toBe(index)
        expect(row.volume_title).toBe(index < 2 ? '序幕' : '第二幕')
        expect(row.detailed_outline).toContain('找到证人')
        expect(linked.find((b: { id: string }) => b.id === order[index].id).chapter_id).toBe(row.id)
      }
    }
    await api('chapters/' + before[1].id + '/outline', { content: '手动补入的线索' }, 'PATCH')
    await api('outlines/' + outline.id + '/apply-decomposition', { plan })
    expect((await api(root + '/chapters'))[0].detailed_outline).toBe('手动补入的线索')
  })

  it('binds unassigned beats once and atomically adopts to a new chapter with revision checks', async () => {
    const { id } = await api('projects', { name: '分章' })
    const root = 'projects/' + id
    const beat = await api(root + '/beats', { title: '回音', goal: '求援' })
    const bind = root + '/beats/' + beat.id + '/chapter'
    const result = await api(bind, {})
    expect(await api(bind, {})).toEqual(result)
    const [first] = await api(root + '/chapters')
    expect(first.title).toBe('第1章 · 回音')
    const adopt = { sourceId: first.id, baseRevision: first.revision, number: 2, formatType: 'novel', beatId: beat.id, prose: '听到回答。' }
    await api(root + '/chapters', { adopt: { ...adopt, baseRevision: 99 } }, 'POST', 409)
    expect(await api(root + '/chapters')).toHaveLength(1)
    const next = await api(root + '/chapters', { adopt })
    expect(next).toMatchObject({ title: '第2章 · 回音', content: adopt.prose, position: 1 })
    expect((await api(root + '/beats')).beats[0]).toMatchObject({ chapter_id: next.id, status: 'done' })
    expect((await api(root + '/chapters'))[0].content).toBe('')
    expect(await api('chapters/' + next.id + '/history')).toHaveLength(1)
    await api(root + '/chapters', { adopt }, 'POST', 409)
    expect(await api(root + '/chapters')).toHaveLength(2)
  })

  it('repairs once and returns 502 with no changes if the response is still invalid', async () => {
    const { id } = await api('projects', { name: '新作', premise: '原始想法' })
    const gateway = mockAI({ ...proposal, beats: [{}] })
    const result = await api(`v2/projects/${id}/one-click-bootstrap`, {}, 'POST', 502)
    expect(result.error).toContain('beats.0.title')
    expect(gateway).toHaveBeenCalledTimes(2)
    expect(gateway.mock.calls[1][1].body).toContain('beats.0.title')
    expect(await api('projects/' + id)).toMatchObject({ premise: '原始想法', metrics: { chapters: 0, entities: 0, open_foreshadowing: 0 } })
    expect((await api('projects/' + id + '/beats')).beats).toEqual([])
  })

  it('persists the game format across create, list, detail and bootstrap, and repairs drift', async () => {
    const input = { name: '新作', formatType: 'game_script', genre: '末世生存 · 恋爱养成 · 道德抉择' }
    await api('projects', { ...input, format_type: 'screenplay' }, 'POST', 400)
    const project = await api('projects', input)
    expect(project.format_type).toBe('game_script')
    const { id } = project
    const gateway = mockAI({ ...proposal, premise: '午夜列车的规则怪谈' })
    const corrected = { ...proposal, premise: '末世中玩家选择分配净水，影响同伴好感。', foreshadowing: proposal.foreshadowing.slice(0, 1),
      beats: proposal.beats.slice(0, 2).map(({ CAN_WRITE, SECRET_CONSTRAINTS, TARGET_READER_EFFECT, ...rest }) =>
        ({ ...rest, canWrite: CAN_WRITE[0], secretConstraints: SECRET_CONSTRAINTS, targetReaderEffect: TARGET_READER_EFFECT })) }
    gateway.mockImplementationOnce(async () => Response.json({ choices: [{ message: { content: JSON.stringify({ ...proposal, premise: '午夜列车的规则怪谈' }) } }] }))
      .mockImplementationOnce(async () => Response.json({ choices: [{ message: { content: '```json\n' + JSON.stringify(corrected) + '\n```' } }] }))
    const result = await api(`v2/projects/${id}/one-click-bootstrap`, {})
    expect(result.beats).toHaveLength(2)
    expect(result.foreshadowing).toHaveLength(1)
    const retry = JSON.parse(gateway.mock.calls[1][1].body as string)
    expect(retry).toMatchObject({ max_tokens: 16000, reasoning_effort: 'low', thinking: { type: 'disabled' } })
    expect(retry.messages[1].content).toContain('午夜列车')
    expect((await api('projects')).find((p: { id: string }) => p.id === id)).toMatchObject({ format_type: 'game_script', genre: input.genre })
    expect(await api('projects/' + id)).toMatchObject({ format_type: 'game_script', premise: corrected.premise })
    expect(await api('v2/genre-check', { projectId: id, contentText: 'SCREENPLAY · INT. 车站 - 夜' })).toMatchObject({ passed: false })
    expect(await api('harness/tools')).toContainEqual(expect.objectContaining({ name: 'genre.check', effect: 'read' }))
  })

  it('builds an offline game from user tags and idea without leaked example content', async () => {
    const { id } = await api('projects', { name: '远行', format_type: 'game_script', genre: '末世生存 · 恋爱养成 · 道德抉择' })
    await api(`v2/projects/${id}/one-click-bootstrap`, { prompt: '守卫山谷' })
    const { premise } = await api('projects/' + id)
    expect(premise).toContain('守卫山谷')
    expect(premise).toContain('恋爱养成')
    const text = JSON.stringify((await api('projects/' + id + '/beats')).beats)
    expect(text).toContain('玩家选项')
    expect(text + premise).not.toMatch(/林遥|午夜列车|折返站/)
  })

  it('undoes only untouched generated additions and leaves references and edits intact', async () => {
    const { id } = await api('projects', { name: '撤销试验' })
    const path = `v2/projects/${id}/one-click-`
    const world = await api(path + 'world', {})
    await api(path + 'undo', world)
    expect(await api(`projects/${id}/entities`)).toEqual([])
    expect(sql.get('SELECT id FROM memory_chunks WHERE project_id=?', id)).toBeUndefined()
    const first = await api(path + 'beats', {})
    const second = await api(path + 'beats', {})
    await api(path + 'undo', second)
    expect(await api('projects/' + id + '/chapters')).toHaveLength(first.beats.length)
    await api('beats/' + first.beats[1], { goal: '新目标' }, 'PATCH')
    await api(path + 'undo', first, 'POST', 409)
    expect((await api(`projects/${id}/beats`)).beats.map((b: { id: string }) => b.id)).toEqual(first.beats)
  })

  it('returns a readable error after repeated provider failure without creating a placeholder', async () => {
    const { id } = await api('projects', { name: '不能回退' })
    const gateway = mockAI(proposal)
    gateway.mockImplementation(async () => new Response('provider unavailable', { status: 503 }))
    const result = await api(`v2/projects/${id}/one-click-bootstrap`, {}, 'POST', 502)
    expect(result.error).toContain('HTTP 503')
    expect(gateway).toHaveBeenCalledTimes(2)
    expect((await api('projects/' + id)).metrics.entities).toBe(0)
  })

  it('rolls back the entire starter on a late database error', async () => {
    const { id } = await api('projects', { name: '故障恢复' })
    db.exec("CREATE TEMP TRIGGER fail_beats BEFORE INSERT ON story_beats BEGIN SELECT RAISE(ABORT,'test'); END")
    try {
      await api(`v2/projects/${id}/one-click-bootstrap`, {}, 'POST', 500)
      for (const table of ['plotlines', 'entities', 'chapters', 'memory_chunks', 'foreshadowing', 'story_beats'])
        expect(sql.get(`SELECT id FROM ${table} WHERE project_id=?`, id)).toBeUndefined()
      expect((await api('projects/' + id)).premise).toBe('')
    } finally { db.exec('DROP TRIGGER fail_beats') }
  })
})

it('extracts and bounds references without importing a manuscript', async () => {
  const upload = async (filename: string, content: Uint8Array | string) => {
    const body = new FormData()
    body.append('file', new Blob([typeof content === 'string' ? content : Uint8Array.from(content)]), filename)
    return localFetch(base + '/api/v2/reference', { method: 'POST', body })
  }
  const docx = await buildDocx('参考', [{ title: '序', chapters: [{ title: '潮汐', content: '岛上有一座钟楼' }] }])
  expect(await (await upload('story.docx', docx)).text()).toContain('岛上有一座钟楼')
  expect(await (await upload('notes.md', '参考')).json()).toEqual({ reference: '参考', truncated: false })
  expect(await (await upload('notes.txt', 'a'.repeat(13000))).json()).toEqual({ reference: 'a'.repeat(12000), truncated: true })
  expect((await upload('notes.pdf', 'x')).status).toBe(400)
  expect((await upload('notes.docx', '坏文档')).status).toBe(400)
})

it('bounds long references and retries a truncated beat batch exactly once before writing', async () => {
  const { id } = await api('projects', { name: '远山' })
  const gateway = mockAI({ beats: proposal.beats })
  const partial = () => Response.json({ choices: [{ finish_reason: 'length', message: { content: '{"beats":[' } }] })
  gateway.mockImplementationOnce(async () => partial())
  const path = `v2/projects/${id}/one-click-beats`
  const result = await api(path, { reference: '序章' + '山'.repeat(40000) + '终章', prompt: '雨'.repeat(15000) })
  expect(result.beats).toHaveLength(3)
  expect(gateway).toHaveBeenCalledTimes(2)
  const [first, retry] = gateway.mock.calls.map(c => JSON.parse(String(c[1].body)))
  expect(first.max_tokens).toBeGreaterThanOrEqual(8192)
  expect(retry.max_tokens).toBeGreaterThan(first.max_tokens)
  const context = JSON.parse(first.messages[1].content)
  expect(context.reference.length).toBeLessThanOrEqual(3000)
  expect(context.reference).toMatch(/^序章[\s\S]*终章$/)
  expect(context.prompt.length).toBeLessThanOrEqual(6000)
  gateway.mockImplementation(async () => partial())
  await api(path, {}, 'POST', 502)
  expect(gateway).toHaveBeenCalledTimes(4)
  expect((await api('projects/' + id + '/beats')).beats).toHaveLength(3)
})

it('gives world generation space for reasoning and creates the batch once', async () => {
  const { id } = await api('projects', { name: '邮局' })
  const gateway = mockAI({ entities: proposal.entities })
  await api(`v2/projects/${id}/one-click-world`, {})
  expect(gateway).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(gateway.mock.calls[0][1].body)).max_tokens).toBeGreaterThanOrEqual(8192)
})
