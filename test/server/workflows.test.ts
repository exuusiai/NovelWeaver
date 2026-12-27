import { createAnalysisJob } from '../../server/routes/analysis-service.ts'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import { app } from '../../server/index.ts'
import { chatCompletionStream, defaultModel, getModelStatus, setRuntimeConfig } from '../../server/core/ai.ts'
import { sseData } from '../../shared/sse.ts'
import type { GenerationResult } from '../../src/types.ts'
import { sql } from '../../server/core/db.ts'
import { estimateTokens } from '../../server/memory/memory.ts'
import { getRun } from '../../server/harness/store.ts'

let server: Server
let base: string
const localFetch = globalThis.fetch
beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterEach(() => {
  vi.unstubAllGlobals()
  setRuntimeConfig({ apiKey: '', model: 'deepseek-flash' })
})
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())))

async function collect<T>(stream: AsyncIterable<T>) {
  const items: T[] = []
  for await (const item of stream) items.push(item)
  return items
}
async function streamEvents<T>(url: string, body: unknown) {
  const response = await localFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return (await collect(sseData(response.body!))).map(line => JSON.parse(line) as T)
}

async function json(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', expected?: number) {
  const response = await localFetch(base + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const data = await response.json() as any
  if (expected) expect(response.status).toBe(expected)
  else expect(response.ok, JSON.stringify(data).slice(0, 500)).toBe(true)
  return data
}
async function project(plannedVolumes?: number, plannedChaptersPerVolume = 1) {
  const budget = plannedVolumes ? { wordGoal: plannedVolumes * plannedChaptersPerVolume * 3000, planningPolicy: { plannedVolumes } } : {}
  const row = await json('/api/projects', { name: '试作', ...budget, premise: '信件从未来寄来。' })
  return { projectId: row.id as string, root: '/api/projects/' + row.id }
}
function mockGateway(reply: (prompt: string, request: { messages: { content: string }[]; response_format: unknown; max_tokens: number }) => unknown) {
  setRuntimeConfig({ apiKey: 'mock', baseUrl: 'https://deepseek.test/v1', model: 'deepseek-flash' })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith(base)) return localFetch(url, init)
    expect(url).toBe('https://deepseek.test/v1/chat/completions')
    const body = JSON.parse(String(init?.body))
    expect(body.model).toBe('deepseek-flash')
    const result = await reply(body.messages[1]?.content ?? '', body)
    if (result instanceof Response) return result
    return Response.json({ choices: [{ message: { content: typeof result === 'string' ? result : JSON.stringify(result) } }] })
  })
}

describe('interactive generation', () => {
  it.each(['review', 'draft'])('grounds selection %s in the exact saved UTF-16 range', async operation => {
    const { projectId, root } = await project()
    const chapter = await json(root + '/chapters', { title: '来信', content: '海风🌙轻响。' })
    const input = { projectId, chapterId: chapter.id, baseRevision: chapter.revision, operation, goal: '仅处理选区',
      range: { start: 4, end: 6 }, chapterContent: '轻响' }
    mockGateway(prompt => {
      const request = JSON.parse(prompt)
      expect(request.context).toContain('轻响')
      if (request.criteria) return { checks: request.criteria.map((name: string) => ({ name, status: 'pass', detail: '符合', evidenceIds: [] })) }
      expect(request.task.targetScope).toBe('selection')
      return { kind: request.task.artifactType, text: '潮声', findings: [], evidenceIds: [] }
    })
    const response = await json('/api/ai/generate', input)
    expect(response.executionStatus, response.message).toBe('candidate')
    expect(response.citations).toContainEqual(expect.objectContaining({ chapterId: chapter.id, content: '轻响' }))
    const stale = await json('/api/ai/generate', { ...input, chapterContent: '原文已改' })
    expect(stale.executionStatus).toBe('pending')
  })

  it('returns exactly three creative plot directions without citations, grounded in current project context', async () => {
    const { projectId, root } = await project()
    await json(root + '/outlines', { title: '现行', content: '港口的灯塔即将熄灭', status: 'current' })
    const directions = ['点亮信号', '追踪船队', '独自返航'].map(title => ({
      title, advances: '收到回信', cost: '失去信物', relation: '信任动摇', novel: ['新船票'],
    }))
    let calls = 0
    mockGateway(prompt => {
      calls++
      expect(prompt).toContain('港口的灯塔即将熄灭')
      expect(prompt).toContain('信件从未来寄来')
      expect(prompt).toContain('保留悬念')
      return { directions }
    })
    const url = '/api/v2/projects/' + projectId + '/plot-directions'
    expect(await json(url, { instruction: '保留悬念' })).toEqual({ directions })
    expect(calls).toBe(1)
    mockGateway(() => directions.slice(0, 2))
    expect((await json(url, {}, 'POST', 422)).error).toContain('三个完整方向')
    mockGateway(() => ({ directions: directions.map(d => ({ ...d, cost: '午夜列车' })) }))
    expect((await json(url, {}, 'POST', 422)).error).toContain('设定不符')
  })

  it('reports configuration without assuming verification or exposing the credential', async () => {
    expect(defaultModel('https://api.deepseek.com', 'deepseek-chat')).toBe('deepseek-chat')
    expect(defaultModel('http://localhost', '  ')).toBe('')
    expect(defaultModel('https://other.test', 'chosen')).toBe('chosen')
    mockGateway(() => '')
    expect(getModelStatus()).toMatchObject({ model: 'deepseek-flash', configured: true, verifiedAt: '', lastProbeError: '' })
    expect(await json('/api/model')).not.toHaveProperty('apiKey')
  })

  it('generates and verifies a long guided outline, adopts it, applies the plan and streams a chapter', async () => {
    const { projectId, root } = await project(1)
    const outline = '## 第一卷\n' + '时间回环后，林雾收到了来自未来的信。\n'.repeat(160)
    mockGateway(prompt => {
      if (prompt.includes('把大纲拆成')) return {
        plotlines: [{ name: '信', type: 'main', events: [{ title: '收信' }] }],
        volumes: [{ title: '回环', summary: '林雾收到信件' }],
      }
      if (prompt.includes('仅拆分指定卷')) return { chapters: [{ title: '信封', scenes: [{ title: '夜雨' }] }] }
      if (prompt.startsWith('章节标题')) return '林雾拆开了信封。'
      const input = JSON.parse(prompt)
      if (input.criteria) return { checks: input.criteria.map((name: string) => ({ name, status: 'pass', detail: '符合', evidenceIds: [] })) }
      return { kind: input.task.artifactType, text: input.task.artifactType === 'outline' ? outline : '雨落在信封上。'.repeat(20), evidenceIds: [] }
    })
    const result = await json('/api/ai/generate', { projectId, task: 'outline', prompt: '五步构思\n' + '关键事件'.repeat(8100) })
    expect(result.executionStatus, result.message).toBe('candidate')
    expect(result.output).toBe(outline)
    const saved = await json(root + '/outlines', { content: result.output, status: 'current' })
    const { plan } = await json(`/api/outlines/${saved.id}/decompose`, {})
    expect(await json(`/api/outlines/${saved.id}/apply-decomposition`, { plan })).toMatchObject({ chapters: 1, events: 1 })
    const [ch] = await json(root + '/chapters')
    expect(ch.detailed_outline).toContain('夜雨')
    expect((await json(`/api/chapters/${ch.id}/precheck`)).issues).toBeInstanceOf(Array)
    const input = { projectId, task: 'prose', chapterId: ch.id, prompt: '按细纲写作', chapterOutline: ch.detailed_outline }
    const preview = await json('/api/ai/context', input)
    expect(preview.report.estimatedTokens).toBeGreaterThan(0)
    const events = await streamEvents<GenerationResult & { type: string }>(base + '/api/ai/generate/stream', input)
    const done = events.at(-1)!
    expect(done.type).toBe('done')
    expect(done.executionStatus).toBe('candidate')
    expect(done.output).toContain('信封')
    await json(`/api/chapters/${ch.id}`, { content: done.output }, 'PATCH')
    expect((await json(`/api/chapters/${ch.id}/summary/rewrite`, {})).summary).toContain('林雾')
    await json(`/api/chapters/${ch.id}/summary/rewrite`, { baseRevision: ch.revision }, 'POST', 409)
  })

  it.each([80, 330])('regenerates and verifies a bounded book outline for %i chapters', async count => {
    const { id } = await json('/api/projects', { name: '潮汐', wordGoal: 1000000, premise: '寻回失落的航海图' })
    const root = '/api/projects/' + id
    const [first] = await json(root + '/volumes')
    const last = await json(root + '/volumes', { title: '归航卷', summary: '航线重现' })
    await json(root + '/outlines', { content: '旧版大纲' + '旧计划'.repeat(3000), status: 'current' })
    await json(root + '/plotlines', { name: '寻找航标', summary: '灯塔失踪' })
    const stamp = sql.now()
    sql.run(`INSERT INTO entities (id,project_id,name,type,summary,created_at,updated_at)
      VALUES (?,?,'林雾','character','守灯人',?,?)`, sql.id(), id, stamp, stamp)
    const prose = '原文标记' + '海上起风了。'.repeat(510)
    for (let i = 0; i < count; i++) {
      const chapter = sql.id()
      sql.run(`INSERT INTO chapters (id,project_id,title,position,content,summary,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?)`, chapter, id, '航程' + (i + 1), i, prose, '发现灯塔\n' + '航向转变'.repeat(25), stamp, stamp)
      sql.run('INSERT INTO chapter_volume_bindings VALUES (?,?,?)', chapter, i < count / 2 ? first.id : last.id, i)
      // A large discarded fact list used to exhaust the budget in task.context alone.
      sql.run(`INSERT INTO story_facts (id,project_id,subject,predicate,value,created_at,updated_at)
        VALUES (?,?,'航海日志','记载',?,?,?)`, sql.id(), id, '冗余事实'.repeat(650), stamp, stamp)
    }
    expect((await json(root)).metrics.characters).toBeGreaterThan(count === 80 ? 240000 : 1000000)
    const prompts: string[] = []
    mockGateway(prompt => {
      prompts.push(prompt)
      const input = JSON.parse(prompt)
      if (input.criteria) return { checks: input.criteria.map((name: string) => ({ name, status: 'pass', detail: '符合', evidenceIds: [] })) }
      return { kind: 'outline', text: '新版大纲', evidenceIds: [] }
    })
    const result = await json('/api/ai/generate', { projectId: id, task: 'outline', prompt: '重新生成大纲' })
    expect(result.executionStatus, result.message).toBe('candidate')
    expect(result.output).toBe('新版大纲')
    expect(result.verification.status).toBe('pass')
    const run = getRun(result.runId)
    expect(run.stopReason).toBe('artifact_ready')
    expect(run.budget.maxTokens).toBeGreaterThanOrEqual(100000)
    expect(run.steps.some(step => step.observation.error?.code === 'BUDGET_EXHAUSTED')).toBe(false)
    expect(prompts).toHaveLength(2)
    for (const prompt of prompts) {
      expect(estimateTokens(prompt)).toBeLessThanOrEqual(8000)
      expect(prompt).not.toMatch(/原文标记|冗余事实/)
      const { context } = JSON.parse(prompt)
      for (const text of ['旧版大纲', '寻找航标', '守灯人', '1000000', '归航卷', '航线重现', '航程1：发现灯塔', '航程' + count])
        expect(context).toContain(text)
    }
  })

  it('trims optional planning context without fetching prose for a chapter with no summary', async () => {
    const { projectId, root } = await project()
    const content = '原文标记，海上起风了。'.repeat(500)
    const chapter = await json(root + '/chapters', { title: '离港', content })
    await json(root + '/outlines', { content: '远航'.repeat(1000), status: 'current' })
    const input = { projectId, chapterId: chapter.id, chapterContent: content, task: 'chapter_outline',
      prompt: '规划本章离港情节', budget: { contextTokens: 1600, maxOutputTokens: 400 } }
    const preview = await json('/api/ai/context', input)
    expect(preview.report.trimmed).toContainEqual(expect.objectContaining({ id: 'book-outline' }))
    expect(JSON.stringify(preview)).not.toContain('原文标记')
    mockGateway(prompt => {
      const request = JSON.parse(prompt)
      expect(prompt).not.toContain('原文标记')
      expect(request.context).toContain('离港')
      expect(request.context).toContain('wordGoal')
      if (request.criteria) return { checks: request.criteria.map((name: string) => ({ name, status: 'pass', detail: '符合', evidenceIds: [] })) }
      return { kind: 'chapter_outline', text: '乘船离港', evidenceIds: [] }
    })
    const result = await json('/api/ai/generate', input)
    expect(result.executionStatus, result.message).toBe('candidate')
    expect(result.contextReport).toEqual(preview.report)
  })

  it('rejects an outline if a chapter summary used in the digest changes during generation', async () => {
    const { projectId, root } = await project()
    const chapter = await json(root + '/chapters', { title: '归航', summary: '信件丢失' })
    mockGateway(prompt => {
      expect(prompt).toContain('信件丢失')
      sql.run('UPDATE chapters SET summary=? WHERE id=?', '信件找回', chapter.id)
      return { kind: 'outline', text: '继续寻找信件', evidenceIds: [] }
    })
    const result = await json('/api/ai/generate', { projectId, operation: 'outline', goal: '重新生成大纲' })
    expect(result.executionStatus).toBe('pending')
    expect(result.verification.program).toContainEqual(expect.objectContaining({
      name: 'evidence_format_and_version', status: 'fail',
    }))
  })

  it('keeps pending, malformed, empty and unverified results out of the editor', async () => {
    const { projectId } = await project()
    const input = { projectId, task: 'outline', prompt: '五步创作' }
    const offline = await json('/api/ai/generate', input)
    expect(offline.message).toMatch(/配置/)
    mockGateway(() => 'broken')
    expect((await json('/api/ai/generate', input)).executionStatus).toBe('pending')
    mockGateway(prompt => JSON.parse(prompt).criteria ? { checks: [] } : { kind: 'outline', text: '待核验', evidenceIds: [] })
    const pending = await json('/api/ai/generate', input)
    expect(pending.message).toMatch(/检查/)
    const events = await streamEvents<{ type: string }>(base + '/api/ai/generate/stream', input)
    expect(events.map(item => item.type)).toEqual(['done'])
    mockGateway(() => new Promise(() => {}))
    expect((await json('/api/ai/generate', { ...input, budget: { timeoutMs: 20 } })).message).toContain('超时')
  })

  it('rejects empty saves, malformed decomposition and unknown API routes with JSON errors', async () => {
    const { root } = await project()
    await json(root + '/outlines', { content: '  ' }, 'POST', 400)
    const outline = await json(root + '/outlines', { content: '来信' })
    mockGateway(() => ({
      volumes: [{ title: '回环', chapters: [{ title: '来信', scenes: [{ title: '夜雨' }] }] }],
    }))
    expect((await json('/api/outlines/' + outline.id + '/decompose', {}, 'POST', 502)).error).toContain('结构')
    expect(await json(root + '/missing', undefined, 'GET', 404)).toHaveProperty('error')
  })

  it('handles split UTF-8, CRLF, comments, trailing events and early termination', async () => {
    const data = ': ping\r\n\r\ndata:{"choices":[{"delta":{"content":"信"}}]}\r\n\r\ndata: [DONE]'
    const bytes = new TextEncoder().encode(data)
    mockGateway(() => new Response(new ReadableStream({
      start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close() },
    })))
    expect(await collect(chatCompletionStream([]))).toEqual([{ type: 'delta', text: '信' }, { type: 'done', text: '信' }])
    mockGateway(() => new Response(data.split('data: [DONE]')[0]))
    await expect(collect(chatCompletionStream([]))).rejects.toThrow(/中断/)
  })
})

describe('workflow mutations', () => {
  it('serializes review suggestions, applies decisions and resolves fact conflicts atomically', async () => {
    const { root } = await project()
    for (const title of ['甲', '乙']) await json(root + '/chapters', { title })
    const facts: Array<{ id: string }> = []
    for (const value of ['红色', '黑色']) facts.push(await json(root + '/facts', { subject: '信封', predicate: '颜色', value }))
    await json(root + '/reviews/run', {})
    const issues = await json(root + '/reviews')
    expect(issues.filter((row: any) => row.category === 'pov')).toHaveLength(2)
    const conflict = issues.find((row: any) => row.category === 'fact-conflict')
    mockGateway(() => ({ verdicts: issues.map((row: any) => ({ id: row.id, verdict: 'suggest_ignore' })) }))
    await json(root + '/reviews/self-audit', {})
    expect((await json(root + '/reviews'))[0].ai_suggestion.verdict).toBeTruthy()
    await json(root + '/reviews/apply-suggestions', {})
    await json(`/api/reviews/${conflict.id}/adjudicate`, { chosenId: facts[1].id, outcome: 'adopt' })
    const rows = await json(root + '/facts')
    expect(rows.find((row: any) => row.id === facts[1].id).canon_status).toBe('canon')
    expect(rows.find((row: any) => row.id === facts[0].id).canon_status).toBe('deprecated')
  })

  it('restores the outline chain, beat, graph, memory and review targets into a separate project', async () => {
    const { root } = await project()
    await json(root + '/format', { formatType: 'screenplay' }, 'PATCH')
    const chapter = await json(root + '/chapters', { title: '海港' })
    const line = await json(root + '/plotlines', { name: '来信' })
    const outline = await json(root + '/outlines', { content: '原稿' })
    await json(root + '/outlines', { content: '修订稿', parentId: outline.id })
    await json(root + '/entities', { type: 'character', name: '林雾' })
    const binding = { chapterId: chapter.id, plotlineId: line.id }
    await json(root + '/beats', { ...binding, title: '打开信封' })
    await json(root + '/events', { ...binding, title: '收到信' })
    await json(root + '/reviews/run', {})
    const restored = await json('/api/projects/restore', await json(root + '/export'))
    const copy = await json('/api/projects/' + restored.id + '/export')
    expect(copy.project.format_type).toBe('screenplay')
    expect(copy.outlines[0].parent_id).toBe(copy.outlines[1].id)
    expect(copy.outlines[1].id).not.toBe(outline.id)
    expect(copy.chapters[0].id).not.toBe(chapter.id)
    expect(copy.beats[0].chapter_id).toBe(copy.chapters[0].id)
    expect(copy.events[0].plotline_id).toBe(copy.plotlines[0].id)
    expect(copy.memoryChunks.find((row: any) => row.source_type === 'entity').source_id).toBe(copy.entities[0].id)
    expect(JSON.parse(copy.reviews.find((row: any) => row.category === 'pov').evidence)).toContain(copy.chapters[0].id)
  })

  it('keeps secondary verification independent, and missing model jobs retryable', async () => {
    const { root, projectId } = await project()
    const file = new FormData()
    file.append('file', new Blob(['第一章 海港\n' + '林雾走到了码头。'.repeat(50)]), 'story.txt')
    const preview = await (await localFetch(base + root + '/import/preview', { method: 'POST', body: file })).json() as { id: string }
    const imported = await json(`${root}/import/previews/${preview.id}/commit`, {})
    expect((await json('/api/analysis/jobs/' + imported.analysisJobId)).status).toBe('failed')
    await json('/api/analysis/jobs/' + imported.analysisJobId + '/retry', {}, 'POST', 409)
    mockGateway(() => ({ characters: [], entities: [], events: [], relations: [], plotlines: [] }))
    const job = await json(root + '/analysis/second-pass', {})
    expect(job.replace_candidates).toBe(-1)
    await vi.waitFor(async () => expect((await json('/api/analysis/jobs/' + job.id)).status).toBe('completed'))
    expect((await json(root + '/analysis/quality')).audits).toHaveLength(1)
    expect(sql.get('SELECT id FROM analysis_runs WHERE project_id=?', projectId)).toBeUndefined()
  })

  it('splits identity relations, merges and restores them, and commits a linked beat once per revision', async () => {
    const { root, projectId } = await project()
    const first = await json(root + '/entities', { type: 'character', name: '甲' })
    const split = await json(`/api/entities/${first.id}/split`, { name: '乙', linkAsIdentity: true })
    const merged = await json(root + '/entities/merge', { targetId: first.id, sourceIds: [split.entity.id] })
    await json('/api/entity-edits/' + merged.editId + '/undo', {})
    expect((await json(root + '/graph')).relations[0].canon_status).toBe('canon')
    const ch = await json(root + '/chapters', { title: '来信' })
    const beat = await json(root + '/beats', { title: '触发', chapterId: ch.id })
    const body = { projectId, chapterId: ch.id, beatId: beat.id, prose: '打开信封。', baseRevision: ch.revision }
    await json('/api/v2/super-agent/commit', body)
    await json('/api/v2/super-agent/commit', body, 'POST', 409)
    expect((await json(root + '/beats')).beats[0].status).toBe('done')
    expect((await json(root + '/chapters'))[0].content).toBe('打开信封。')
  })
})

describe('recursive outline planning', () => {
  it('plans volumes first, then upserts chapters, beats and boundaries only in the requested volume', async () => {
    const { root } = await project(2)
    const book = await json(root + '/outlines', { status: 'current', content: '林雾要找到寄信人。' })
    const [initial] = await json(root + '/volumes')
    mockGateway(() => ({ volumes: [{ title: '回环', summary: '收到信件' }, { title: '出海', summary: '出发寻人' }] }))
    await json('/api/outlines/' + book.id + '/split-volumes', {})
    const [first, second] = await json(root + '/volumes')
    expect(first.id).toBe(initial.id)
    expect(await json(root + '/chapters')).toHaveLength(0)
    const chapter = { title: '信封', purpose: '确认日期', exitState: '邮戳来自未来', plotlineNames: ['来信'], scenes: [{ title: '雨夜', obstacle: '黑暗' }],
      canWrite: ['邮戳'], secretConstraints: ['寄信人的身份'], targetReaderEffect: { shouldNotice: ['日期'], mustNotKnow: ['真名'] } }
    const split = (id: string) => '/api/volumes/' + id + '/split-chapters'
    mockGateway(() => ({ chapters: [chapter] }))
    await json(split(first.id), {})
    const [original] = await json(root + '/chapters')
    const [originalBeat] = (await json(root + '/beats')).beats
    await json('/api/volumes/' + second.id, { summary: '海上寻找寄信人' }, 'PATCH')
    mockGateway(prompt => {
      expect(prompt).toContain('海上寻找寄信人')
      expect(prompt).toContain('"previousExit":"邮戳来自未来"')
      expect(prompt).not.toContain(original.id)
      return { chapters: [chapter] }
    })
    expect(await json(split(second.id), {})).toMatchObject({ chapters: 1, beats: 1 })
    const [, next] = await json(root + '/chapters')
    expect(next).toMatchObject({ volume_id: second.id, outline_source: book.id, position: 1 })
    expect(next.detailed_outline).toContain('雨夜')
    expect(next.detailed_outline).not.toContain('寄信人的身份')
    const [, beat] = (await json(root + '/beats')).beats
    expect(beat).toMatchObject({ chapter_id: next.id, volume_id: second.id, plotline_id: originalBeat.plotline_id })
    expect(JSON.parse(beat.target_reader_effect)).toEqual(chapter.targetReaderEffect)
    expect(JSON.parse(beat.secret_constraints)).toEqual(chapter.secretConstraints)
    mockGateway(() => ({ chapters: [{ ...chapter, purpose: '查看邮戳' }] }))
    await json(split(second.id), {})
    const updated = await json(root + '/chapters')
    expect(updated).toHaveLength(2)
    expect(updated[0]).toEqual(original)
    expect(updated[1].id).toBe(next.id)
    expect(updated[1].detailed_outline).toContain('查看邮戳')
    expect((await json(root + '/beats')).beats).toEqual([originalBeat, expect.objectContaining({ id: beat.id, goal: '查看邮戳' })])
    await json('/api/chapters/' + next.id, { detailedOutline: '作者细纲', content: '灯火摇曳。' }, 'PATCH')
    expect(await json(split(second.id), {})).toMatchObject({ skippedChapters: 1 })
    expect((await json(root + '/chapters'))[1]).toMatchObject({ content: '灯火摇曳。', detailed_outline: '作者细纲' })

    await json(root + '/planning-policy', { plannedChaptersPerVolume: 2 }, 'PATCH')
    // A foreign beat ID on a later row must roll back earlier inserts.
    mockGateway(() => ({ chapters: [{ ...chapter, title: '新增章' }, { ...chapter, beatId: originalBeat.id }] }))
    await json(split(second.id), {}, 'POST', 409)
    expect(await json(root + '/chapters')).toHaveLength(2)
    expect((await json(root + '/beats')).beats).toHaveLength(2)
  })

  it('rejects a stale volume plan if an author edits the arc during generation', async () => {
    const { root } = await project(1)
    const [volume] = await json(root + '/volumes')
    mockGateway(async () => {
      await json('/api/volumes/' + volume.id, { summary: '新构思' }, 'PATCH')
      return { chapters: [{ title: '旧构思', scenes: [{ title: '旧场景' }] }] }
    })
    await json('/api/volumes/' + volume.id + '/split-chapters', {}, 'POST', 409)
    expect(await json(root + '/chapters')).toHaveLength(0)
  })
})

it('restarts a truncated writer stream without appending the partial draft or dropping author context', async () => {
  const { projectId, root } = await project()
  const [volume] = await json(root + '/volumes')
  await json('/api/volumes/' + volume.id, { summary: '海上寻找寄信人' }, 'PATCH')
  const chapter = await json(root + '/chapters', { title: '来信', detailedOutline: '查看邮戳' })
  const prompts: string[] = []
  mockGateway(prompt => {
    prompts.push(prompt)
    const choice = prompts.length === 1
      ? 'data: {"choices":[{"delta":{"content":"未完成"}}]}\n\ndata: {"choices":[{"finish_reason":"length"}]}'
      : 'data: {"choices":[{"delta":{"content":"他把信封翻过来。邮戳上的日期比今天晚了整整七年，落款却是他自己的名字。"}}]}'
    return new Response(choice + '\n\ndata: [DONE]\n\n')
  })
  const events = await streamEvents<{ type: string; result?: { prose: string } }>(base + '/api/v2/super-agent/scene-stream',
    { projectId, chapterId: chapter.id, goal: '拆开信', skipReader: true })
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toContain('海上寻找寄信人')
  expect(prompts[1]).toContain('查看邮戳')
  expect(events.map(e => e.type)).toContain('reset')
  expect(events.at(-1)?.result?.prose).toBe('他把信封翻过来。邮戳上的日期比今天晚了整整七年，落款却是他自己的名字。')
})

describe('per-volume full-book planning', () => {
  const volumes = ['回环', '出海', '归航'].map(title => ({ title, summary: title + '的细纲' }))
  it('writes all three volumes with ordered chapters, detailed outlines and associated beats', async () => {
    const { root } = await project(3, 2)
    const book = await json(root + '/outlines', { status: 'current', content: '第一卷\n第二卷\n第三卷' })
    const calls: string[] = []
    mockGateway(prompt => {
      if (prompt.includes('将全书总大纲')) return { volumes }
      const volume = volumes.find(v => prompt.includes(v.summary))!
      calls.push(volume.title)
      const chapters = ['来信', '落款'].map(title => ({ title, scenes: [volume.title + title] }))
      return volume === volumes[1] ? { volumes: [{ ...volume, chapters }] } : { chapters }
    })
    const result = await json('/api/outlines/' + book.id + '/split-volumes', { includeChapters: true })
    expect(result).toMatchObject({ volumes: 3, chapters: 6, beats: 6 })
    expect(calls).toEqual(volumes.map(v => v.title))
    const rows = await json(root + '/chapters')
    expect(rows).toHaveLength(6)
    for (const [index, row] of rows.entries()) {
      const { title } = volumes[Math.floor(index / 2)]
      expect(row).toMatchObject({ position: index, volume_title: title, outline_source: book.id })
      expect(row.detailed_outline).toContain(title + (index % 2 ? '落款' : '来信'))
    }
  })
  it('saves the countdown outline with one book call and four separately scoped chapter calls', async () => {
    const { root } = await project(4)
    const titles = ['第一卷：断裂的链', '第二卷：第七份证词', '第三卷：沉默的代价', '第四卷：合法的真相']
    const content = ['- 卷1末：剩余70天', '- 卷2末：剩余45天', '- 卷3末：剩余20天', '- 卷4-3：最后10天',
      ...titles.map((title, i) => '**' + title + '**\n线索' + i)].join('\n')
    const book = await json(root + '/outlines', { status: 'current', content })
    const calls: string[] = []
    mockGateway(async prompt => {
      if (prompt.includes('将全书总大纲')) {
        calls.push('book')
        return { volumes: titles.map(title => ({ title, summary: title + '的卷末转折' })) }
      }
      const index = titles.findIndex(title => prompt.includes(title))
      expect(prompt).toContain('线索' + index)
      calls.push(titles[index])
      if (index % 2 === 0) await new Promise(resolve => setTimeout(resolve, 10))
      return { chapters: [{ title: '证物' + index, scenes: ['取证' + index] }] }
    })
    const result = await json('/api/outlines/' + book.id + '/split-volumes', { includeChapters: true })
    expect(calls).toEqual(['book', ...titles])
    expect(result).toMatchObject({ volumes: 4, chapters: 4, beats: 4 })
    const saved = await json(root + '/chapters')
    expect(saved).toHaveLength(4)
    for (const [i, chapter] of saved.entries()) {
      expect(chapter).toMatchObject({ position: i, volume_title: titles[i], outline_source: book.id, title: '第' + (i + 1) + '章 · 证物' + i })
      expect(chapter.detailed_outline).toContain('取证' + i)
    }
  })

  it('reuses saved volumes and chapters when the next book response changes title formatting', async () => {
    const { root } = await project(2)
    const book = await json(root + '/outlines', { status: 'current', content: '## **第一卷：断裂的链**\n现场勘查\n__第二卷：第七份证词__\n提审证人' })
    const split = '/api/outlines/' + book.id + '/split-volumes'
    let titles = ['第一卷：断裂的链', '第二卷：第七份证词']
    mockGateway(prompt => {
      if (prompt.includes('将全书总大纲')) return { volumes: titles.map(title => ({ title, summary: '调查' })) }
      const scene = prompt.includes('现场勘查') ? '调查现场' : '询问证人'
      return { chapters: [{ title: scene, scenes: [scene] }] }
    })
    await json(split, { includeChapters: true })
    const ids = async () => (await json(root + '/chapters')).map((c: { id: string; volume_id: string }) => [c.id, c.volume_id])
    const before = await ids()
    titles = ['卷一·断裂的链', '第七份证词']
    await json(split, { includeChapters: true })
    expect(await ids()).toEqual(before)
    expect(await json(root + '/volumes')).toHaveLength(2)
  })

  it('preserves both successful volumes and retries only the failed middle volume', async () => {
    const { root } = await project(3)
    const book = await json(root + '/outlines', { status: 'current', content: '从来信到归航' })
    let failures = 0
    mockGateway(prompt => {
      if (prompt.includes('将全书总大纲')) return { volumes }
      if (prompt.includes('出海的细纲') && failures < 2) { failures++; return { chapters: [] } }
      return { chapters: [{ title: '来信', scenes: ['海风'] }] }
    })
    const result = await json('/api/outlines/' + book.id + '/split-volumes', { includeChapters: true })
    expect(result).toMatchObject({ chapters: 2, beats: 2, failedVolumes: [{ title: '出海' }] })
    expect(failures).toBe(2)
    const rows = await json(root + '/chapters')
    expect(rows.map((c: { title: string }) => c.title)).toEqual(['第1章 · 来信', '第3章 · 来信'])
    await json('/api/volumes/' + result.failedVolumes[0].id + '/split-chapters', {})
    expect(await json(root + '/chapters')).toMatchObject([{ id: rows[0].id }, { title: '第2章 · 来信' }, { id: rows[1].id }])
    expect((await json(root + '/beats')).beats).toHaveLength(3)
  })
})

it('retries a length finish even if the partial book is syntactically valid', async () => {
  const { root } = await project(2)
  const book = await json(root + '/outlines', { status: 'current', content: '从第一封信到归航' })
  const volumes = ['海岸', '远洋'].map(title => ({ title, summary: '潮汐' }))
  let calls = 0
  mockGateway(prompt => {
    calls++
    if (calls === 1) return Response.json({ choices: [
      { finish_reason: 'length', message: { content: JSON.stringify({ volumes: volumes.slice(0, 1) }) } },
    ] })
    if (prompt.includes('将全书总大纲')) return { volumes }
    return { chapters: [{ title: '夜航', scenes: ['夜航'] }] }
  })
  const result = await json('/api/outlines/' + book.id + '/split-volumes', { includeChapters: true })
  expect(calls).toBe(4)
  expect(result).toMatchObject({ volumes: 2, chapters: 2 })
})

it('repairs a legacy draft envelope and streams only the validated classic screenplay', async () => {
  const { id } = await json('/api/projects', { name: '雨夜', formatType: 'screenplay' })
  const draft = { projectId: id, operation: 'draft', goal: '写一场雨夜的戏。' }
  let attempts = 0
  mockGateway((prompt, request) => {
    const input = JSON.parse(prompt)
    if (input.criteria) return { checks: input.criteria.map((name: string) => ({ name, status: 'pass', detail: '符合', evidenceIds: [] })) }
    expect(input.writerDirectives.join('')).toContain('场1. 外')
    expect(request.messages[0].content).toContain('firstAppearances')
    expect(request.response_format).toEqual({ type: 'json_object' })
    expect(request.max_tokens).toBeGreaterThanOrEqual(8192)
    if (++attempts === 1) return { kind: 'draft', text: '林雾：你听见了吗？' }
    expect(request.messages[0].content).toContain('未通过校验')
    return { scenes: [{ sceneNumber: 2, intExt: '外', location: '码头', timeOfDay: '夜', blocks: [
      { type: 'action', text: '林雾抹掉眼睛上的水。', firstAppearances: ['林雾'] },
      { type: 'dialogue', character: '林雾', line: '你听见了吗？' },
    ] }] }
  })
  const events = await streamEvents<any>(base + '/api/ai/generate/stream', draft)
  const text = '场2. 外 码头 夜\n\n△林雾抹掉眼睛上的水。\n\n林雾\n你听见了吗？'
  expect(events).toMatchObject([{ type: 'delta', text }, { type: 'done', executionStatus: 'candidate', output: text }])
  expect(attempts).toBe(2)
})

it('never publishes unstructured script gateway responses, even if they look formatted', async () => {
  const { id } = await json('/api/projects', { name: '雨夜', formatType: 'screenplay' })
  let calls = 0
  mockGateway(() => { calls++; return '场1. 外 码头 夜\n\n雨声。' })
  const events = await streamEvents<any>(base + '/api/v2/super-agent/scene-stream', { projectId: id, skipReader: true })
  expect(calls).toBe(2)
  expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('校验失败') })
  expect(events.some(e => ['delta', 'adoptable', 'done'].includes(e.type))).toBe(false)
})

describe('direct chapter prose', () => {
  const scene = '/api/v2/super-agent/scene-stream'
  const commit = '/api/v2/super-agent/commit'
  it('persists an optional project voice across backup/restore and clamps excessive revision requests', async () => {
    const { root, projectId } = await project()
    const styleAnchor = '停顿短，视角跟随人物的手。'
    await json(root, { styleAnchor }, 'PATCH')
    expect((await json(root)).styleAnchor).toBe(styleAnchor)
    const restored = await json('/api/projects/restore', await json(root + '/export'))
    expect((await json('/api/projects/' + restored.id)).styleAnchor).toBe(styleAnchor)
    await json(root, { styleAnchor: '' }, 'PATCH')
    expect((await json(root)).styleAnchor).toBeUndefined()
    mockGateway(() => '窗台上落了一只白鸟。')
    const events = await streamEvents<any>(base + scene, { projectId, skipReader: true, maxRevisions: 5 })
    expect(events.at(-1)).toMatchObject({ type: 'done', result: { diagnostics: { revisionCap: 2 } } })
  })

  it('hydrates a beat, outline, summary or title without manual input and uses the stored format', async () => {
    const { projectId, root } = await project()
    await json(root + '/format', { formatType: 'game_script' }, 'PATCH')
    const prompts: string[] = []
    mockGateway((prompt, request) => {
      prompts.push(prompt)
      expect(request.messages[0].content).toContain('SCN_01_Alley_Night')
      expect(request.response_format).toEqual({ type: 'json_object' })
      expect(request.max_tokens).toBeGreaterThanOrEqual(8192)
      return {
        sceneId: 'SCN_' + prompts.length, sceneName: '渡口', prerequisite: '无', charactersPresent: ['玩家'],
        stageSetup: [], sequence: [{ type: 'narration', text: '风吹开了门。' }],
        choices: [{ id: 'A', text: '进门', nextNode: 'IN', effects: ['Visit += 1'] },
          { id: 'B', text: '离开', nextNode: 'OUT', effects: [] }],
      }
    })
    for (const [title, detailedOutline, summary, goal] of [
      ['登船', '夜里登船', '走到桥头', '夜里登船'],
      ['候船', '  ', '等待渡轮', '等待渡轮'],
      ['返航', '', '', '围绕「返航」撰写本章正文，承接前文并推进剧情'],
      ['失物', '询问船长', '航海日志', '找回船票'],
    ]) {
      const chapter = await json(root + '/chapters', { title, detailedOutline, summary })
      if (title === '失物') await json(root + '/beats', { chapterId: chapter.id, goal, title: '遗落' })
      const events = await streamEvents<any>(base + scene, { projectId, chapterId: chapter.id, goal: '  ', skipReader: true })
      expect(events.at(-1)).toMatchObject({ type: 'done', result: {
        formatType: 'game_script', guard: { passed: true }, prose: expect.stringContaining('[旁白]\n风吹开了门。'),
      } })
      expect(events.filter(e => e.type === 'delta').map(e => e.text).join('')).toBe(events.at(-1).result.prose)
      expect(prompts.at(-1)).toContain('【本场目标】\n' + goal)
      await json(commit, { projectId, chapterId: chapter.id, baseRevision: chapter.revision, prose: events.at(-1).result.prose })
    }
    expect(prompts).toHaveLength(4)
    expect((await json(root + '/chapters')).map((c: { content: string }) => c.content)).toEqual(
      [1, 2, 3, 4].map(n => expect.stringMatching(new RegExp('^# 场景ID：SCN_' + n + '[\\s\\S]*变量变动：无$'))))
  })

  it('does not block classic or task drafts for missing citation tags or optional evidence fields', async () => {
    const { projectId, root } = await project()
    const ch = await json(root + '/chapters', { title: '赶路', detailedOutline: '沿岸步行' })
    sql.run('INSERT INTO foreshadowing VALUES (?,?,?,?,?,?,?,?)', sql.id(), projectId, '渡口的铃铛', ch.id, null, 'open', '铃舌藏着车票', sql.now())
    const body = { projectId, chapterId: ch.id, task: 'prose' }
    mockGateway(prompt => {
      const input = JSON.parse(prompt)
      expect(input.task.goal).toBe('沿岸步行')
      if (input.criteria) return { checks: input.criteria.map((name: string) => ({ name, status: 'pending', detail: '没有 [R1] 标记' })) }
      expect(input.writerDirectives.join('\n')).toContain('【全书大结局 / 终章写作契约】')
      expect(input.writerDirectives.join('\n')).toContain('铃舌藏着车票')
      return { kind: 'draft', text: '路边的铃铛响了。' }
    })
    for (const request of [body, { projectId, chapterId: ch.id, operation: 'continue', goal: '' }]) {
      expect(await json('/api/ai/generate', request)).toMatchObject({
        executionStatus: 'candidate', output: '路边的铃铛响了。', verification: { hints: expect.arrayContaining(['没有 [R1] 标记']) },
      })
    }
    const events = await streamEvents<GenerationResult>(base + '/api/ai/generate/stream', body)
    expect(events.at(-1)?.executionStatus).toBe('candidate')
  })

  it('rebases metadata-only autosaves, rejects changed prose, duplicate writes and incompatible formats', async () => {
    const { projectId, root } = await project()
    const ch = await json(root + '/chapters', { title: '渡口', content: '盐雾。' })
    const body = { projectId, chapterId: ch.id, baseRevision: ch.revision, prose: '灯灭了。' }
    const changed = await json('/api/chapters/' + ch.id, { title: '渡口的灯' }, 'PATCH')
    expect(changed.revision).toBeGreaterThan(ch.revision)
    const events = await streamEvents<any>(base + scene, { ...body, formatType: 'game_script' })
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('体裁') })
    await json(commit, { ...body, formatType: 'game_script' }, 'POST', 409)
    await json(commit, { ...body, formatType: 'webnovel' })
    await json(commit, body, 'POST', 409)
    await json(commit, { ...body, mode: 'replace' }, 'POST', 409)
    expect((await json(root + '/chapters'))[0].content).toBe('盐雾。\n\n灯灭了。')
  })
})

it('blocks a direct leak from a second linked beat in both streaming and task prose', async () => {
  const { projectId, root } = await project()
  const chapter = await json(root + '/chapters', { title: '抵达' })
  const secret = '信使就是失踪的船长'
  for (const [title, secretConstraints] of [['靠岸', []], ['交信', [secret]]])
    await json(root + '/beats', { chapterId: chapter.id, title, secretConstraints })
  const input = { projectId, chapterId: chapter.id }
  mockGateway(prompt => prompt.startsWith('{') ? { kind: 'draft', text: secret } : secret)
  const events = await streamEvents<any>(base + '/api/v2/super-agent/scene-stream', { ...input, maxRevisions: 0, skipReader: true })
  expect(events.some(event => event.type === 'adoptable')).toBe(false)
  expect(events.at(-1).result.guard).toMatchObject({ passed: false, issues: expect.arrayContaining([
    expect.objectContaining({ type: 'secret_leak', severity: 'hard' }),
  ]) })
  const draft = await json('/api/ai/generate', { ...input, task: 'prose' })
  expect(draft.executionStatus).toBe('pending')
  expect(draft.verification.program).toContainEqual(expect.objectContaining({ name: 'secret_leak', status: 'fail' }))
})

describe('planning policy', () => {
  it('persists the selected lifecycle and recalculates chapter counts without changing manuscript data', async () => {
    const created = await json('/api/projects', { name: '长篇', wordGoal: 1000000, planningPolicy: { foreshadowingPreset: 'light' } })
    const root = '/api/projects/' + created.id
    const url = root + '/planning-policy'
    expect(created.planningPolicy.foreshadowingStages).toEqual(['构思', '已埋设', '已回收'])
    expect(await json(url)).toEqual(created.planningPolicy)
    const clue = await json(root + '/foreshadowing', { title: '钥匙' })
    const chapter = await json(root + '/chapters', { title: '开端', content: '夜雾' })
    for (const [foreshadowingPreset, length] of [['standard', 5], ['mystery', 8]] as const) {
      const policy = await json(url, { foreshadowingPreset }, 'PATCH')
      expect(policy.foreshadowingStages).toHaveLength(length)
      expect((await json(root + '/foreshadowing-v2')).stages).toEqual(policy.foreshadowingStages)
    }
    const stages = ['预兆', '重现', '惊醒', '破案']
    const next = await json(url, { foreshadowingPreset: 'custom', foreshadowingStages: stages,
      wordGoal: 900000, targetWordsPerChapter: 2500, plannedVolumes: 6, foreshadowingDensity: 'low' }, 'PATCH')
    expect(next.plannedChaptersPerVolume).toBe(60)
    expect((await json(root)).planningPolicy).toEqual(next)
    expect((await json(root)).word_goal).toBe(900000)
    const restored = await json('/api/projects/restore', await json(root + '/export'))
    expect(await json('/api/projects/' + restored.id + '/planning-policy')).toEqual(next)
    await json('/api/foreshadowing/' + clue.id + '/meta', { stage: '破案' }, 'PATCH')
    expect((await json(root + '/foreshadowing-v2')).items[0]).toMatchObject({ stage: '破案', status: 'resolved' })
    await json(url, { foreshadowingStages: ['重复', '重复'] }, 'PATCH', 400)
    expect(await json(url)).toEqual(next)
    expect((await json(root + '/chapters'))[0]).toEqual(chapter)
    await json(root, { wordGoal: 1200000 }, 'PATCH')
    expect((await json(url)).plannedChaptersPerVolume).toBe(80)
  })
})

it('supersedes paused and orphaned jobs, queues behind a live analysis and runs two batches in parallel', async () => {
  const { root, projectId } = await project()
  for (const name of ['甲', '乙', '丙'])
    await json(root + '/chapters', { title: name, content: name.repeat(13000) })
  const old = ['paused', 'queued', 'running'].map(status => {
    const id = createAnalysisJob(projectId, { status: 'failed' })
    sql.run('UPDATE analysis_jobs SET status=? WHERE id=?', status, id)
    return id
  })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let active = 0, peak = 0
  mockGateway(async prompt => {
    if (prompt.includes('分析以下文稿')) {
      active++
      peak = Math.max(peak, active)
      await gate
      active--
    }
    return { characters: [], entities: [], events: [], relations: [], plotlines: [] }
  })
  const first = await json(root + '/analysis/jobs', {}, 'POST', 202)
  const job = (id: string) => json('/api/analysis/jobs/' + id)
  for (const id of old) expect((await job(id)).status).toBe('canceled')
  await vi.waitFor(() => expect(active).toBe(2))
  const second = await json(root + '/analysis/second-pass', {}, 'POST', 202)
  expect((await job(first.id)).status).toBe('running')
  expect((await job(second.id)).status).toBe('queued')
  release()
  await vi.waitFor(async () => expect((await job(second.id)).status).toBe('completed'))
  expect((await job(first.id)).status).toBe('completed')
  expect(peak).toBe(2)
})

it('persists a complete million-character outline from the full-book route', async () => {
  const { id } = await json('/api/projects', { name: '远航', wordGoal: 1000000 })
  const root = '/api/projects/' + id
  const book = await json(root + '/outlines', { status: 'current', content: '一次远航' })
  mockGateway(prompt => {
    const { planningPolicy } = JSON.parse(prompt.split('\n')[0])
    if (prompt.includes('将全书总大纲')) return {
      volumes: Array.from({ length: planningPolicy.plannedVolumes }, (_, i) => ({ title: '卷' + (i + 1), summary: '航程' + i })),
    }
    const [, start, end] = prompt.match(/本卷第 (\d+) 至第 (\d+) 章/)!
    return { chapters: Array.from({ length: Number(end) - Number(start) + 1 }, (_, i) =>
      ({ title: '航标' + (i + Number(start)), scenes: ['航船前进'] })) }
  })
  const result = await json('/api/outlines/' + book.id + '/split-volumes', { includeChapters: true })
  expect(result).toMatchObject({ volumes: 7, chapters: 336, beats: 336 })
  const rows = await json(root + '/chapters?view=outline')
  expect(rows.map((ch: { position: number }) => ch.position)).toEqual(Array.from({ length: 336 }, (_, i) => i))
  expect(rows.reduce((sum: number, ch: { target_words: number }) => sum + ch.target_words, 0)).toBe(1008000)
})

it('incrementally extracts new and changed prose, preserves other candidates and skips unchanged text', async () => {
  const { root } = await project()
  const start = () => json(root + '/analysis/jobs', { incremental: true, replaceCandidates: true })
  const run = async (count: number) => {
    const job = await start()
    expect(job).toMatchObject({ incremental: 1, replace_candidates: 0 })
    await vi.waitFor(async () => expect(await json('/api/analysis/jobs/' + job.id)).toMatchObject({
      status: 'completed', result: { totalChapters: count, facts: count },
    }))
  }
  const prompts: string[] = []
  mockGateway(prompt => {
    if (!prompt.includes('分析以下文稿')) return { characters: [], plotlines: [] }
    prompts.push(prompt)
    const titles = Array.from(prompt.matchAll(/<<<章节：(.+?)>>>/g), m => m[1])
    return {
      entities: titles.map(name => ({ name, type: 'location',
        summary: name === '西岸' && prompt.includes('改稿') ? '西岸已停风' : name + '港口' })),
      events: titles.map(chapterTitle => ({ title: chapterTitle + '抵达', chapterTitle,
        summary: chapterTitle === '西岸' && prompt.includes('改稿') ? '风停了' : '起风了' })),
    }
  })
  await json(root + '/chapters', { title: '空章', content: '   ' })
  expect(await start()).toMatchObject({ upToDate: true })
  const first = await json(root + '/chapters', { title: '西岸', content: '第一天，船靠岸。' })
  await json(root + '/chapters', { title: '东岸', content: '第二天，船离港。' })
  await run(2)
  const unchanged = (await json(root + '/facts')).find((f: { subject: string }) => f.subject === '东岸抵达')
  expect(await start()).toMatchObject({ upToDate: true })
  await json('/api/chapters/' + first.id, { content: '改稿，船靠岸时风停了。' }, 'PATCH')
  await json(root + '/chapters', { title: '北岸', content: '第三天，船抵达。' })
  await run(2)
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toContain('改稿')
  expect(prompts[1]).toContain('第三天')
  expect(prompts[1]).not.toContain('第二天')
  expect(prompts[1]).not.toContain('空章')
  const facts = await json(root + '/facts')
  expect(facts).toHaveLength(3)
  expect(facts).toContainEqual(unchanged)
  expect(facts).toContainEqual(expect.objectContaining({ subject: '西岸抵达', value: '风停了' }))
  expect((await json(root + '/plot')).events).toHaveLength(3)
  const entities = await json(root + '/entities')
  expect(entities).toHaveLength(3)
  const west = entities.find((e: { name: string }) => e.name === '西岸')
  expect(sql.all('SELECT summary FROM memory_chunks WHERE source_id=?', west.id)).toEqual([{ summary: '西岸已停风' }])
  expect(await start()).toMatchObject({ upToDate: true })
})

describe('long-book corrections and context', () => {
  it.each([true, false])('rejects overlapping/stale batches atomically and undoes cross-group links (newest first: %s)', async newestFirst => {
    const { root, projectId } = await project()
    const create = (name: string, aliases: string[] | string = []) => json(root + '/entities', { name, type: 'character', data: { aliases } })
    const rain = await create('周雨桐')
    const mother = await create('周雨桐母亲', ['周雨桐'])
    const a = await create('林雾', ['小雾'])
    const b = await create('小雾', '阿雾、雾妹妹')
    const c = await create('雾儿', ['小雾'])
    const d = await create('秦川')
    const e = await create('秦川先生')
    const url = root + '/entities/duplicate-suggestions'
    const groups = await json(url)
    expect(groups).toHaveLength(2)
    expect(groups.some((g: { members: unknown[] }) => g.members.length === 3)).toBe(true)
    expect(JSON.stringify(groups)).not.toContain('周雨桐')
    const single = await json(root + '/entities/merge', { targetId: rain.id, sourceIds: [mother.id] })
    expect(single.entity.data.aliases).toEqual(['周雨桐母亲'])
    await json('/api/entity-edits/' + single.editId + '/undo', {})
    const batch = [{ targetId: a.id, sourceIds: [b.id,c.id] }, { targetId: e.id, sourceIds: [d.id] }]
    const batchURL = root + '/entities/merge-batch'
    await json(batchURL, { groups: [batch[0], { ...batch[1], sourceIds: [b.id] }] }, 'POST', 400)
    await json(batchURL, { groups: [batch[0], { ...batch[1], versions: { [e.id]: 'stale' } }] }, 'POST', 409)
    await json(root + '/entities/merge', { targetId: a.id, sourceIds: [a.id] }, 'POST', 400)
    expect(await json(root + '/entity-edits')).toHaveLength(1)
    expect(await json(root + '/entities')).toHaveLength(7)
    const relation = (from: string, to: string) => {
      const id = sql.id()
      sql.run('INSERT INTO relations(id, project_id, from_entity_id, to_entity_id, type, created_at) VALUES (?,?,?,?,?,?)',
        id, projectId, from, to, 'friend', sql.now())
      return id
    }
    const between = relation(b.id, d.id)
    const inside = relation(b.id, c.id)
    sql.run('INSERT INTO relation_temporal VALUES (?,?,?,?)', inside, 1, 3, '')
    const participants = [b.id, d.id, c.id, a.id]
    const beat = await json(root + '/beats', { title: '走访', povEntityId: b.id, participants })
    const { results } = await json(batchURL, { groups: batch })
    expect(results).toHaveLength(2)
    expect(results[0].entity.data.aliases).toEqual(expect.arrayContaining(['小雾', '阿雾', '雾妹妹', '雾儿']))
    expect(sql.get('SELECT from_entity_id,to_entity_id FROM relations WHERE id=?', between)).toEqual({ from_entity_id: a.id, to_entity_id: e.id })
    expect(sql.get('SELECT id FROM relations WHERE id=?', inside)).toBeUndefined()
    expect(sql.get('SELECT pov_entity_id FROM story_beats WHERE id=?', beat.id)).toEqual({ pov_entity_id: a.id })
    expect(sql.get('SELECT id FROM memory_chunks WHERE source_id=?', b.id)).toBeUndefined()
    await json('/api/entities/' + a.id, { summary: '合并后另行编辑' }, 'PATCH')
    for (const { editId } of newestFirst ? [...results].reverse() : results) await json('/api/entity-edits/' + editId + '/undo', {})
    expect(sql.get('SELECT participants FROM story_beats WHERE id=?', beat.id)).toEqual({ participants: JSON.stringify(participants) })
    expect(sql.get('SELECT from_entity_id,to_entity_id FROM relations WHERE id=?', between)).toEqual({ from_entity_id: b.id, to_entity_id: d.id })
    expect(sql.get('SELECT valid_from_tick FROM relation_temporal WHERE relation_id=?', inside)).toEqual({ valid_from_tick: 1 })
    expect(sql.get('SELECT summary FROM entities WHERE id=?', a.id)).toEqual({ summary: '合并后另行编辑' })
    expect(sql.get('SELECT pov_entity_id FROM story_beats WHERE id=?', beat.id)).toEqual({ pov_entity_id: b.id })
    expect(sql.get('SELECT COUNT(*) n FROM memory_chunks WHERE source_id=?', b.id)).toEqual({ n: 1 })
    await json(url + '/dismiss', { ids: [d.id, e.id] })
    expect(await json(url)).toHaveLength(1)
    expect(JSON.stringify(await json(url))).not.toContain('秦川')
  })

  it('handles legacy cards with null metadata and normalized text aliases in manual merges', async () => {
    const { root } = await project()
    const target = await json(root + '/entities', { type: 'character', name: '甲' })
    const source = await json(root + '/entities', { type: 'character', name: '乙', data: { aliases: '二、阿乙' } })
    sql.run("UPDATE entities SET data='null' WHERE id=?", target.id)
    const merged = await json(root + '/entities/merge', { targetId: target.id, sourceIds: [source.id] })
    expect(merged.entity.data.aliases).toEqual(['乙', '二','阿乙'])
    await json('/api/entity-edits/' + merged.editId + '/undo', {})
    expect(await json(root + '/entities')).toHaveLength(2)
  })

  it('uses live chapter frequency, plotlines and POV, filters NPCs and honors tier overrides', async () => {
    const { root, projectId } = await project()
    const create = (name: string, aliases: string[] = []) => json(root + '/entities', { name, type: 'character', data: { aliases } })
    const main = await create('林东')
    const extra = await create('秦青', ['小秦'])
    const support = await create('阿南')
    const other = await create('石林')
    const first = await json(root + '/chapters', { title: '问路', content: '阿南问秦青，林东也在场。' })
    const second = await json(root + '/chapters', { title: '过河', content: '阿南上船。' })
    sql.run('UPDATE chapters SET pov=? WHERE id=?', '林东', first.id)
    sql.run("INSERT INTO plotlines(id,project_id,name,type,summary,created_at) VALUES (?,?,?,'main',?,?)", sql.id(), projectId, '远行', '石林寻找遗物', sql.now())
    const tiers = async () => Object.fromEntries((await json(root + '/entities')).map((e: { id: string; tier: string }) => [e.id,e.tier]))
    expect(await tiers()).toEqual({ [main.id]: 'main', [extra.id]: 'npc', [support.id]: 'supporting', [other.id]: 'main' })
    const { selectSettings, packPlanningContext } = await import('../../server/memory/context-selection.ts')
    const settings = async (goal: string, chapterId?: string) => (await selectSettings(projectId, goal, { chapterId })).items.filter(i => i.kind === 'entity')
    const general = await settings('继续写作')
    expect(general.some(i => i.id === extra.id)).toBe(false)
    expect(general.find(i => i.id === main.id)!.priority).toBeGreaterThan(general.find(i => i.id === support.id)!.priority)
    const scene = await settings('继续写作', second.id)
    expect(scene.find(i => i.id === support.id)!.priority).toBeGreaterThan(scene.find(i => i.id === main.id)!.priority)
    expect(scene.some(i => i.id === extra.id)).toBe(false)
    expect((await settings('小秦再次登场', second.id)).some(i => i.id === extra.id)).toBe(true)
    expect((await settings('问路', first.id)).some(i => i.id === extra.id)).toBe(true)
    expect(packPlanningContext(projectId, { audience: 'author' }, { items: [], hits: [], evidence: [], excluded: [], diagnostics: [] }, 2000).text).not.toContain('秦青')
    await json('/api/entities/' + extra.id, { tier: 'main' }, 'PATCH')
    expect((await tiers())[extra.id]).toBe('main')
    await json('/api/entities/' + main.id, { tier: 'npc' }, 'PATCH')
    expect((await tiers())[main.id]).toBe('npc')
    await json('/api/entities/' + main.id, { tier: null }, 'PATCH')
    expect((await tiers())[main.id]).toBe('main')
  })

  it('keeps extracted one-offs short and respects manual promotion during incremental and full scans', async () => {
    const { root, projectId } = await project()
    const first = await json(root + '/chapters', { title: '问路', content: '小纪为我指路。' })
    mockGateway(() => ({
      characters: [{ name: '小纪' }], events: [], relations: [], plotlines: [],
      entities: [{ type: 'character', tier: 'npc', name: '小纪', summary: '码头指路的学徒。额外描述。', data: { arc: '弧光', secret: '秘密', tierOverride: 'main' } }],
    }))
    const { analyzeProjectData } = await import('../../server/routes/analysis-service.ts')
    await analyzeProjectData(projectId)
    const [card] = await json(root + '/entities')
    expect(card).toMatchObject({ tier: 'npc', summary: '码头指路的学徒。' })
    expect(card.data).not.toHaveProperty('secret')
    expect(card.data).not.toHaveProperty('arc')
    await json('/api/entities/' + card.id, { tier: 'main' }, 'PATCH')
    await analyzeProjectData(projectId, false, undefined, [first.id])
    await analyzeProjectData(projectId, true)
    expect(await json(root + '/entities')).toMatchObject([{ id: card.id, tier: 'main', data: { tierOverride: 'main' } }])
  })

  it('keeps saved headers and credentials private across catalog requests and gateway changes', async () => {
    const gateway = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ data: [{ id: 'chat' }] }))
    vi.stubGlobal('fetch', gateway)
    const config = { protocol: 'openai-chat', baseUrl: 'https://alpha.test/v1', apiKey: 'secret-key', extraHeaders: { 'x-access': 'secret-header' }, model: 'chat', strongModel: 'editor' }
    const status = await json('/api/model', config)
    expect(JSON.stringify(status)).not.toContain('secret-')
    await json('/api/model/catalog', { baseUrl: 'https://beta.test/v1' })
    expect(JSON.stringify(gateway.mock.calls[0])).not.toContain('secret-')
    await json('/api/model', { baseUrl: 'https://beta.test/v1', model: 'chat' }, 'POST', 400)
    expect((await json('/api/model', { baseUrl: 'http://localhost:11434/v1', keyless: true, model: 'local' })).configured).toBe(true)
    expect((await json('/api/model', { clearKey: true })).configured).toBe(false)
  })
})
