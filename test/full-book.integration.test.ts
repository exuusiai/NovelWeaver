import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { app } from '../server/index'
import { setRuntimeConfig } from '../server/core/ai'
import { sql } from '../server/core/db'
import { api, post } from '../src/api'
import { proseQueue, writeBook } from '../src/full-book'
import type { OutlineChapter } from '../src/components/OutlineTree'
import type { Chapter, StoryBeat } from '../src/types'

afterEach(() => {
  vi.unstubAllGlobals()
  setRuntimeConfig({ apiKey: '' })
})

it('streams mixed chapters through the real routes and saves once despite a dropped stream and a lost commit receipt', async () => {
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    const localFetch = globalThis.fetch
    const prompts: string[] = []
    const receipts: string[] = []
    setRuntimeConfig({ apiKey: 'mock', baseUrl: 'https://writer.test/v1', model: 'writer' })
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.startsWith('/api/')) {
        const response = await localFetch(base + url, init)
        if (url.endsWith('/commit')) {
          receipts.push(JSON.parse(String(init.body)).idempotencyKey)
          if (receipts.length === 1) {
            await response.json()
            throw new TypeError('Failed to fetch')
          }
        }
        return response
      }
      expect(url).toBe('https://writer.test/v1/chat/completions')
      const prompt = JSON.parse(String(init.body)).messages[1].content
      prompts.push(prompt)
      if (prompts.length === 2) return new Response('data: {"choices":[{"delta":{"content":"残稿"}}]}\n\n')
      return Response.json({ choices: [{ message: { content: '正文' + prompts.length } }] })
    })
    const { id: projectId } = await post<{ id: string }>('/api/projects', { name: '海岸', genre: '奇幻、科幻、恋爱' })
    const root = '/api/projects/' + projectId
    const first = await post<Chapter>(root + '/chapters', { title: '候船', detailedOutline: '在船舷刻上日期' })
    const beat = await post<StoryBeat>(root + '/beats', { chapterId: first.id, title: '报时', goal: '敲响铜钟' })
    await post(root + '/chapters', { title: '渡河', detailedOutline: '收起桨' })
    await post(root + '/chapters', { title: '失约' })
    const queue = proseQueue(await api<OutlineChapter[]>(root + '/chapters?view=outline'), 'empty')
    const saved: string[] = []
    await writeBook({ projectId, queue, beats: [beat], skipReader: true, signal: new AbortController().signal,
      onStart: () => {}, onSaved: chapter => saved.push(chapter.title) })
    expect(saved).toEqual(['候船', '渡河', '失约'])
    expect(prompts).toHaveLength(4)
    expect(prompts[0]).toContain('敲响铜钟')
    expect(prompts[0]).toContain('在船舷刻上日期')
    expect(prompts[2]).toContain('收起桨')
    expect(prompts[2]).toContain('正文1')
    expect(prompts[3]).toContain('失约')
    expect(receipts).toHaveLength(4)
    expect(receipts[0]).toBe(receipts[1])
    expect(new Set(receipts).size).toBe(3)
    const chapters = await api<Chapter[]>(root + '/chapters')
    expect(chapters.map(c => c.content)).toEqual(['正文1', '正文3', '正文4'])
    expect(chapters.map(c => c.revision)).toEqual(queue.map(c => c.revision + 1))
    expect(sql.get('SELECT status FROM story_beats WHERE id=?', beat.id)).toEqual({ status: 'done' })
    expect(sql.get('SELECT COUNT(*) n FROM chapter_history WHERE chapter_id=?', first.id)).toEqual({ n: 2 })
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

it.each(['screenplay', 'game_script'] as const)('saves only rendered %s text in full-book generation', async formatType => {
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    const localFetch = globalThis.fetch
    let attempts = 0
    setRuntimeConfig({ apiKey: 'mock', baseUrl: 'https://writer.test/v1', model: 'writer' })
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.startsWith('/api/')) return localFetch(base + url, init)
      expect(url).toBe('https://writer.test/v1/chat/completions')
      const body = JSON.parse(String(init.body))
      expect(body.response_format).toEqual({ type: 'json_object' })
      const doc = formatType === 'screenplay' ? {
        scenes: [{ sceneNumber: 3, intExt: '外', location: '码头', timeOfDay: '晨',
          blocks: [{ type: 'action', text: '郑航解开缆绳。', firstAppearances: ['郑航'] }] }],
      } : {
        sceneId: 'SCN_Port', sceneName: '码头', prerequisite: '无', charactersPresent: ['郑航'], stageSetup: [],
        sequence: [{ type: 'dialogue', speaker: '郑航', text: '开船吗？' }],
        choices: [{ id: 'A', text: '出发', nextNode: 'SEA', effects: ['Fuel -= 1'] },
          { id: 'B', text: '等一等', nextNode: 'WAIT', effects: [] }],
      }
      const content = ++attempts === 1 ? '{}' : JSON.stringify(doc)
      return Response.json({ choices: [{ message: { content } }] })
    })
    const { id: projectId } = await post<{ id: string }>('/api/projects', { name: '启航', formatType })
    const root = '/api/projects/' + projectId
    await post(root + '/chapters', { title: '候船', detailedOutline: '登船' })
    const queue = await api<OutlineChapter[]>(root + '/chapters?view=outline')
    await writeBook({ projectId, formatType, queue, beats: [], skipReader: true, signal: new AbortController().signal,
      onStart: () => {}, onSaved: () => {} })
    const [chapter] = await api<Chapter[]>(root + '/chapters')
    expect(attempts).toBe(2)
    expect(chapter.revision).toBe(queue[0].revision + 1)
    if (formatType === 'screenplay') expect(chapter.content).toBe('场3. 外 码头 晨\n\n△郑航解开缆绳。')
    else {
      expect(chapter.content).toMatch(/^# 场景ID：SCN_Port\n/)
      expect(chapter.content).toContain('  - 选项 1：“出发”\n    -> 跳转至：SEA\n    -> 变量变动：[Fuel -= 1]')
    }
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
