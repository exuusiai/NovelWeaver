import { afterEach, describe, expect, it, vi } from 'vitest'
import { protocols, type ModelProtocol } from '../../shared/gateway.ts'
import {
  chatCompletionStream, fastJsonCompletion, getGenerationCredentials, getModelStatus, getStrongModel,
  harnessCompletion, modelCatalog, probeModel, setRuntimeConfig, structuredCompletion, summarizeWithModel,
} from '../../server/core/ai.ts'

const usage = { input_tokens: 10, output_tokens: 4 }
const packet = (text: string) => ({ type: 'output_text', text })
const examples: Record<ModelProtocol, { endpoint: string; header: string; body: object; events: object[] }> = {
  'openai-chat': {
    endpoint: '/chat/completions', header: 'Authorization',
    body: { choices: [{ message: { content: '{}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4 } },
    events: [{ choices: [{ delta: { content: '海' } }] }, { choices: [{ delta: { content: '岸' }, finish_reason: 'stop' }] }],
  },
  'openai-responses': {
    endpoint: '/responses', header: 'Authorization',
    body: { status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', content: [packet('{}')] }], usage },
    events: [{ type: 'response.reasoning_text.delta', delta: 'hidden' }, { type: 'response.output_text.delta', delta: '海' },
      { type: 'response.output_text.delta', delta: '岸' }, { type: 'response.completed', response: { usage, status: 'completed', output_text: '海岸' } }],
  },
  anthropic: {
    endpoint: '/v1/messages', header: 'x-api-key',
    body: { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: '{}' }], stop_reason: 'end_turn', usage },
    events: [{ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hidden' } },
      ...['海','岸'].map(text => ({ type: 'content_block_delta', delta: { type: 'text_delta', text } })),
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }, { type: 'message_stop' }],
  },
  gemini: {
    endpoint: '/v1beta/models/test:generateContent', header: 'x-goog-api-key',
    body: { candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: '{}' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 } },
    events: [{ candidates: [{ content: { parts: [{ text: '海' }] } }] },
      { candidates: [{ content: { parts: [{ text: '岸' }] }, finishReason: 'STOP' }] }],
  },
}
afterEach(() => {
  vi.unstubAllGlobals()
  setRuntimeConfig({ apiKey: '', baseUrl: '', model: '', protocol: 'openai-chat', extraHeaders: {}, strongModel: '' })
})

it('starts neutral and never contacts an implicit provider', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(getModelStatus()).toMatchObject({ configured: false, source: 'none', mode: 'local', baseUrl: '', model: '' })
  setRuntimeConfig({ apiKey: 'only-a-key' })
  await expect(fastJsonCompletion('s','p')).rejects.toMatchObject({ code: 'MODEL_REQUIRED' })
  expect(fetch).not.toHaveBeenCalled()
})

describe.each(protocols)('%s gateway', protocol => {
  it('dispatches generation, JSON, usage, catalog, probe and streaming through the configured protocol', async () => {
    const example = examples[protocol]
    const baseUrl = 'https://mock.test'
    setRuntimeConfig({ protocol, baseUrl, model: 'test', strongModel: 'editor', apiKey: 'private-key', extraHeaders: { 'x-extra': 'hidden' } })
    const gateway = vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers)
      expect(headers.get(example.header)).toContain('private-key')
      expect(headers.get('x-extra')).toBe('hidden')
      if (protocol === 'anthropic') expect(headers.get('anthropic-version')).toBe('2023-06-01')
      if (url.endsWith('/models')) {
        expect(url).toBe(baseUrl + (protocol === 'gemini' ? '/v1beta' : protocol === 'anthropic' ? '/v1' : '') + '/models')
        return Response.json({ data: [{ id: 'test' }], models: [{ name: 'models/test' }] })
      }
      const body = JSON.parse(String(init.body))
      if (body.stream || url.includes(':streamGenerateContent')) {
        if (protocol === 'gemini') expect(url).toBe(baseUrl + '/v1beta/models/editor:streamGenerateContent?alt=sse')
        else {
          expect(url).toBe(baseUrl + example.endpoint)
          expect(body.model).toBe('editor')
        }
        return new Response(example.events.map(e => 'event: delta\r\ndata: ' + JSON.stringify(e) + '\r\n\r\n').join(''))
      }
      expect(url).toBe(baseUrl + example.endpoint)
      return Response.json(example.body)
    })
    vi.stubGlobal('fetch', gateway)
    const status = JSON.stringify(getModelStatus())
    expect(status).not.toMatch(/private-key|hidden|x-extra/)
    const result = await fastJsonCompletion('system JSON', 'user')
    expect(result).toMatchObject({ text: '{}', usage: { prompt_tokens: 10, completion_tokens: 4 } })
    const body = JSON.parse(String(gateway.mock.calls[0][1].body))
    if (protocol === 'anthropic') {
      expect(body).toMatchObject({ system: 'system JSON', messages: [{ role: 'user', content: 'user' }] })
      expect(body.response_format).toBeUndefined()
    } else if (protocol === 'gemini') {
      expect(body.generationConfig.responseMimeType).toBe('application/json')
      expect(body.systemInstruction.parts[0].text).toBe('system JSON')
      expect(body.contents[0].parts[0].text).toBe('user')
    } else if (protocol === 'openai-responses') {
      expect(body).toMatchObject({ instructions: 'system JSON', input: [{ role: 'user', content: 'user' }], text: { format: { type: 'json_object' } } })
      expect(body.temperature).toBeUndefined()
    } else expect(body.response_format.type).toBe('json_object')
    expect(await structuredCompletion('s', 'p')).toBe('{}')
    expect((await harnessCompletion('s', 'p', { signal: new AbortController().signal, maxOutputTokens: 1024 })).usage)
      .toEqual({ inputTokens: 10, outputTokens: 4 })
    expect(await summarizeWithModel('s', 'p')).toBe('{}')
    expect(await modelCatalog(getGenerationCredentials())).toEqual(['test'])
    expect((await probeModel(true)).ok).toBe(true)
    const events = []
    for await (const event of chatCompletionStream([{ role: 'user', content: 'draft' }], { modelOverride: getStrongModel() })) events.push(event)
    expect(events.map(e => e.text)).toEqual(['海','岸','海岸'])
    if (protocol === 'anthropic') expect(events.at(-1)).toMatchObject({ usage: { prompt_tokens: 10, completion_tokens: 4 } })
  })
})

it('rejects incomplete streams and redacts upstream credential echoes', async () => {
  setRuntimeConfig({ baseUrl: 'https://test.invalid', model: 'test', apiKey: 'private-key', protocol: 'anthropic', extraHeaders: { 'x-custom': 'private-header' } })
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('private-key private-header', { status: 403 }))
    .mockResolvedValueOnce(new Response('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"残稿"}}')))
  await expect(fastJsonCompletion('s', 'p')).rejects.toThrow('[已隐藏] [已隐藏]')
  const stream = chatCompletionStream([])
  expect((await stream.next()).value).toMatchObject({ text: '残稿' })
  await expect(stream.next()).rejects.toThrow('中断')
})
