import { afterEach, expect, it, vi } from 'vitest'
import type { OutlineChapter } from '../src/components/OutlineTree'
import type { StoryBeat } from '../src/types'
import { proseQueue, writeBook } from '../src/full-book'
import { adoptSuggestion, streamDraft } from '../src/plot-drafts'
import { requireCandidate, userMessage } from '../src/api'

afterEach(() => vi.unstubAllGlobals())

const chapter = (id: string, position: number, words = 0): OutlineChapter => ({
  id, title: id, position, revision: 3, updated_at: '', summary: '', volume_id: null, target_words: 2000,
  word_count: words, detailed_outline: id + '细纲',
})
const chapters = [chapter('丙', 2), chapter('甲', 0), chapter('乙', 1, 200)]
const options = () => ({
  projectId: 'book', queue: proseQueue(chapters, 'empty'), skipReader: true, signal: new AbortController().signal,
  beats: ['暗号', '钥匙'].map(secret => ({ chapter_id: '甲', secret_constraints: JSON.stringify([secret]) } as StoryBeat)),
  onStart: vi.fn(), onSaved: vi.fn(),
})
const events = (...items: unknown[]) => new Response(items.map(item => 'data: ' + JSON.stringify(item) + '\n\n').join(''))
const result = { prose: '完成稿', guard: { passed: true }, readerState: null }

it('writes empty chapters sequentially with every linked secret and a revision-checked commit before the next stream', async () => {
  const calls: string[] = []
  const run = options()
  expect(proseQueue(chapters, 'all').map(c => c.id)).toEqual(['甲', '乙', '丙'])
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    calls.push(url.split('/').pop() + body.chapterId)
    if (url.endsWith('commit')) {
      expect(body).toMatchObject({ baseRevision: 3, mode: 'replace', prose: '完成稿' })
      return Response.json({ chapterId: body.chapterId })
    }
    expect(body.skipReader).toBe(true)
    if (body.chapterId === '甲') expect(body.secretConstraints).toEqual(['暗号', '钥匙'])
    return events({ type: 'adoptable', prose: '片段' }, { type: 'done', result })
  })
  await writeBook(run)
  expect(calls).toEqual(['scene-stream甲', 'commit甲', 'scene-stream丙', 'commit丙'])
  expect(run.onSaved).toHaveBeenCalledTimes(2)
})

it('keeps a completed commit on pause and sends the full blind review snapshot', async () => {
  const controller = new AbortController()
  const run = options()
  const readerState = { summary: '怀疑信使' }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('commit')) {
      expect(body.readerState).toEqual(readerState)
      controller.abort()
      return Response.json({})
    }
    expect(body).toMatchObject({ strictReader: true, skipReader: false })
    return events({ type: 'done', result: { ...result, readerState, comparison: { passed: true } } })
  })
  await expect(writeBook({ ...run, skipReader: false, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(run.onSaved).toHaveBeenCalledTimes(1)
  expect(run.onStart).toHaveBeenCalledTimes(1)
})

it.each([true, false])('stops before saving failed or incomplete checks with automatic repair disabled (fast=%s)', async skipReader => {
  const request = vi.fn(async () => events({ type: 'done', result: { ...result, guard: { passed: !skipReader } } }))
  vi.stubGlobal('fetch', request)
  await expect(writeBook({ ...options(), skipReader, autoRepair: false })).rejects.toThrow(/未通过/)
  expect(request).toHaveBeenCalledTimes(1)
})

it('streams a separate draft, discards a truncated attempt, and changes only the adopted field', async () => {
  const guide = { focus: '已有文字', promise: '其他内容' }
  const display = vi.fn()
  vi.stubGlobal('fetch', async () => events({ type: 'delta', text: '旧稿' }, { type: 'reset' },
    { type: 'delta', text: '新' }, { type: 'done', text: '新稿' }))
  const text = await streamDraft('p', '补全', new AbortController().signal, display)
  expect(display.mock.calls.flat()).toEqual(['旧稿', '', '新', '新稿'])
  expect(adoptSuggestion(guide, 'focus', { text, ready: false })).toBe(guide)
  expect(adoptSuggestion(guide, 'focus', { text, ready: true })).toEqual({ focus: '新稿', promise: '其他内容' })
  expect(guide.focus).toBe('已有文字')
})

it('translates internal validator errors for HTTP, stream and candidate users', async () => {
  const message = '候选未通过检查（evidence_format_and_version）：只校验证据存在、提供范围与版本。'
  expect(() => requireCandidate({ executionStatus: 'pending', message, model: '', citations: [], output: '' })).toThrow(/刷新资料/)
  expect(userMessage('检查（target_length）失败')).toBe('检查失败')
  for (const response of [Response.json({ error: message }, { status: 422 }), events({ type: 'error', message })]) {
    vi.stubGlobal('fetch', async () => response)
    await expect(streamDraft('p', '', new AbortController().signal, vi.fn())).rejects.toThrow(/刷新资料/)
  }
})

it('retries only the interrupted chapter once and discards its partial attempt', async () => {
  const run = options()
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    calls.push(url.split('/').pop() + body.chapterId)
    if (url.endsWith('commit')) {
      expect(body.prose).toBe('完成稿')
      return Response.json({})
    }
    expect(body.goal).toContain(body.chapterId + '细纲')
    if (calls.length === 3) return events({ type: 'delta', text: '未完成' })
    return events({ type: 'done', result })
  })
  await writeBook(run)
  expect(calls).toEqual(['scene-stream甲', 'commit甲', 'scene-stream丙', 'scene-stream丙', 'commit丙'])
  expect(run.onSaved).toHaveBeenCalledTimes(2)
})

it.each([400, 409, 503])('limits retries for HTTP %s', async status => {
  const request = vi.fn(async () => Response.json({ error: '请求失败' }, { status }))
  vi.stubGlobal('fetch', request)
  await expect(writeBook(options())).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(status === 503 ? 2 : 1)
})
