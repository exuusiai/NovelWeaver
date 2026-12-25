import { afterEach, expect, it, vi } from 'vitest'
import { requireCandidate, streamEvents } from '../src/api'

afterEach(() => vi.unstubAllGlobals())

async function collect<T>(stream: AsyncIterable<T>) {
  const items: T[] = []
  for await (const item of stream) items.push(item)
  return items
}

it('rejects pending and empty candidates before adoption', () => {
  const pending = { executionStatus: 'pending' as const, output: '待核验', model: 'test', citations: [], message: '检查未完成' }
  expect(() => requireCandidate(pending)).toThrow(/检查/)
  expect(() => requireCandidate({ ...pending, executionStatus: 'candidate', output: '  ' })).toThrow()
  expect(requireCandidate({ ...pending, executionStatus: 'candidate', output: '正文' }).output).toBe('正文')
})

it('requires a terminal JSON event, including at EOF', async () => {
  vi.stubGlobal('fetch', async () => new Response('data: {"type":"delta","text":"残稿"}\n\n'))
  await expect(collect(streamEvents('/stream', {}))).rejects.toThrow(/中断/)
  vi.stubGlobal('fetch', async () => new Response(': ping\r\n\r\ndata:{"type":"done","output":"完成"}'))
  expect(await collect(streamEvents('/stream', {}))).toEqual([{ type: 'done', output: '完成' }])
  vi.stubGlobal('fetch', async () => new Response('data: broken\n\n'))
  await expect(collect(streamEvents('/stream', {}))).rejects.toThrow(/格式/)
})
