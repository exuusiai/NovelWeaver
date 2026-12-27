import { afterEach, describe, expect, it, vi } from 'vitest'
import { fastJsonCompletion, probeModel, setRuntimeConfig, structuredCompletion } from '../../server/core/ai.ts'

describe('structuredCompletion compatibility', () => {
  afterEach(() => {
    setRuntimeConfig({ apiKey: '' })
    vi.unstubAllGlobals()
  })

  it('increases the output allowance once, accounts for discarded reasoning and keeps gateway negotiation', async () => {
    setRuntimeConfig({ baseUrl: 'https://deepseek.test/v1', model: 'deepseek-flash', apiKey: 'mock' })
    const gateway = vi.fn()
      .mockResolvedValueOnce(new Response('unsupported effort', { status: 422 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: '...' } }],
        usage: { prompt_tokens: 100, completion_tokens: 12000, total_tokens: 12100 } }))
      .mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"beats":[]}' } }],
        usage: { prompt_tokens: 120, completion_tokens: 400, total_tokens: 520 } }))
    vi.stubGlobal('fetch', gateway)
    expect(await fastJsonCompletion('系统', '节拍')).toEqual({
      text: '{"beats":[]}', usage: { prompt_tokens: 220, completion_tokens: 12400, total_tokens: 12620 },
    })
    const [, first, retry] = gateway.mock.calls.map(call => JSON.parse(call[1].body))
    expect(first.max_tokens).toBeGreaterThanOrEqual(8192)
    expect(retry.max_tokens).toBeGreaterThan(first.max_tokens)
    expect(retry.reasoning_effort).toBeUndefined()
    expect(retry.thinking.type).toBe('disabled')
    expect(retry.messages[0].content).toContain('精简且完整的 JSON')
    expect(retry.messages[1]).toEqual(first.messages[1])
    expect(gateway.mock.calls[2][1].signal).toBe(gateway.mock.calls[1][1].signal)
  })

  it('rejects a second partial outline without repairing or issuing another request', async () => {
    setRuntimeConfig({ baseUrl: 'https://example.test/v1', model: 'test-model', apiKey: 'mock' })
    const gateway = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      choices: [{ finish_reason: 'length', message: { content: '{"volumes":[' } }],
    }))
    vi.stubGlobal('fetch', gateway)
    await expect(structuredCompletion('s', 'p')).rejects.toMatchObject({ code: 'MODEL_OUTPUT_TRUNCATED' })
    expect(gateway).toHaveBeenCalledTimes(2)
    const limits = gateway.mock.calls.map(call => JSON.parse(String(call[1].body)).max_tokens)
    expect(limits[0]).toBeGreaterThanOrEqual(16000)
    expect(limits[1]).toBeGreaterThan(limits[0])
  })

  it('uses complete content even when the provider reports a length finish reason', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ finish_reason: 'length', message: { content: '{"entities":[]}' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    setRuntimeConfig({ baseUrl: 'https://example.test/v1', apiKey: 'test-key', model: 'test-model' })

    await expect(structuredCompletion('system', 'prompt')).resolves.toBe('{"entities":[]}')
  })

  it('retries without thinking controls when a compatible gateway rejects them', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'unknown parameter: thinking' } }), { status: 400, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{}' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    setRuntimeConfig({ baseUrl: 'https://example.test/v1', apiKey: 'test-key', model: 'test-model' })

    await expect(structuredCompletion('system', 'prompt')).resolves.toBe('{}')
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    expect(firstBody.thinking).toEqual({ type: 'disabled' })
    expect(secondBody.thinking).toBeUndefined()
  })

  it('uses the lightweight models endpoint for connection probes', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    setRuntimeConfig({ baseUrl: 'https://example.test/v1', apiKey: 'test-key', model: 'test-model' })

    const result = await probeModel()

    expect(result.ok).toBe(true)
    expect(result.probeType).toBe('gateway')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://example.test/v1/models')
  })
})

it('retries without reasoning_effort, retaining supported controls and streaming deltas', async () => {
  const { fastJsonCompletion, chatCompletionStream } = await import('../../server/core/ai.ts')
  const gateway = vi.fn()
    .mockResolvedValueOnce(new Response('unsupported reasoning_effort', { status: 400 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{}' } }] }))
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"一"}}]}\n\ndata: {"choices":[{"delta":{"content":"二"}}]}\n\ndata: [DONE]\n\n'))
  vi.stubGlobal('fetch', gateway)
  setRuntimeConfig({ baseUrl: 'https://test.invalid', model: 'mock-model', apiKey: 'mock' })
  try {
    await fastJsonCompletion('s', 'p')
    const events = []
    for await (const ev of chatCompletionStream([])) events.push(ev)
    expect(events.map(e => e.text)).toEqual(['一', '二', '一二'])
    const bodies = gateway.mock.calls.map(call => JSON.parse(call[1].body))
    expect(bodies[0].reasoning_effort).toBe('low')
    expect(bodies[1].reasoning_effort).toBeUndefined()
    expect(bodies[1].thinking).toEqual({ type: 'disabled' })
    expect(bodies[2].reasoning_effort).toBeUndefined()
  } finally {
    setRuntimeConfig({ apiKey: '' })
    vi.unstubAllGlobals()
  }
})
