import { z } from 'zod'
import type { RuntimeModelConfig } from './types.ts'
import type { ModelUsage } from './ai.ts'

export const headerSchema = z.record(
  z.string().regex(/^[a-zA-Z0-9_-]+$/).refine(name => !/^(host|connection|content-length|transfer-encoding|cookie)$/i.test(name)),
  z.string().regex(/^[\t\x20-\x7e]*$/),
)

export function gatewayHeaders({ protocol, apiKey, extraHeaders }: RuntimeModelConfig) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01'
    if (apiKey) headers['x-api-key'] = apiKey
  } else if (apiKey) {
    if (protocol === 'gemini') headers['x-goog-api-key'] = apiKey
    else headers.Authorization = 'Bearer ' + apiKey
  }
  return { ...headers, ...extraHeaders }
}

export function gatewayRoot({ baseUrl, protocol }: Pick<RuntimeModelConfig, 'baseUrl' | 'protocol'>) {
  if (protocol === 'anthropic' && !/\/v1$/i.test(baseUrl)) return baseUrl + '/v1'
  if (protocol === 'gemini' && !/\/v\d+(beta\d*|alpha\d*)?$/i.test(baseUrl)) return baseUrl + '/v1beta'
  return baseUrl
}

type Message = { role: 'system' | 'user'; content: string }
export type CompletionPayload = { messages: Message[]; max_tokens: number; temperature: number; stream?: boolean }

export function completionRequest(config: RuntimeModelConfig, payload: CompletionPayload, json: boolean) {
  const { model, protocol } = config
  const { messages, temperature, max_tokens, stream = false } = payload
  const root = gatewayRoot(config)
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
  const input = messages.filter(m => m.role === 'user')
  switch (protocol) {
    case 'openai-responses':
      return { url: root + '/responses', body: {
        model, input, instructions: system, stream, store: false, max_output_tokens: max_tokens,
        ...(json ? { text: { format: { type: 'json_object' } } } : {}),
      } }
    case 'anthropic':
      return { url: root + '/messages', body: { model, system, messages: input, stream, max_tokens } }
    case 'gemini': {
      const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
      return { url: root + '/models/' + encodeURIComponent(model.replace(/^models\//, '')) + ':' + action, body: {
        systemInstruction: { parts: [{ text: system }] },
        contents: input.map(m => ({ role: 'user', parts: [{ text: m.content }] })),
        generationConfig: { temperature, maxOutputTokens: max_tokens, ...(json ? { responseMimeType: 'application/json' } : {}) },
      } }
    }
    case 'openai-chat':
      return { url: root + '/chat/completions', body: /^(gpt-5|o\d)/i.test(model)
        ? { model, messages, stream, max_completion_tokens: max_tokens } : { model, ...payload } }
  }
}

// Only public text goes to the manuscript. Ignore reasoning, thought and tool blocks.
type Part = { type?: string; text?: string; thought?: boolean }
function textParts(value?: string | Part[]) {
  return typeof value === 'string' ? value : Array.isArray(value)
    ? value.map(p => typeof p === 'string' ? p : !p.thought && (!p.type || ['text','output_text'].includes(p.type)) ? p.text || '' : '').join('') : ''
}
type Usage = ModelUsage & { input_tokens?: number; output_tokens?: number; promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number }
interface Packet {
  type?: string; error?: unknown; status?: string; incomplete_details?: { reason: string }
  usage?: Usage; usageMetadata?: Usage; message?: { usage?: Usage }; response?: Packet
  output_text?: string; output?: { content?: Part[] }[]
  choices?: { delta?: { content?: string | Part[] }; message?: { content?: string | Part[] }; finish_reason?: string; text?: string }[]
  content?: Part[]; content_block?: Part; stop_reason?: string
  delta?: string | { type?: string; text?: string; stop_reason?: string }
  candidates?: { content?: { parts?: Part[] }; finishReason?: string }[]
  promptFeedback?: { blockReason?: string }
}
export function readPacket(protocol: RuntimeModelConfig['protocol'], packet: Packet, streamed = false) {
  const data = packet.response ?? packet
  if (packet.error || data.error || data.status === 'failed' || packet.type === 'response.failed' || packet.promptFeedback?.blockReason)
    throw new Error('模型未成功生成内容，请检查网关或调整输入。')
  let text = '', finish = ''
  switch (protocol) {
    case 'openai-chat': {
      const choice = data.choices?.[0]
      text = textParts(choice?.delta?.content ?? choice?.message?.content ?? choice?.text)
      finish = choice?.finish_reason || ''
      break
    }
    case 'openai-responses':
      if (packet.type === 'response.output_text.delta' && typeof packet.delta === 'string') text = packet.delta
      else if (!streamed) text = data.output_text || data.output?.map(o => textParts(o.content)).join('') || ''
      if (packet.type === 'response.completed' || data.status === 'completed') finish = 'stop'
      if (packet.type === 'response.incomplete' || data.status === 'incomplete') finish = data.incomplete_details?.reason || 'incomplete'
      break
    case 'anthropic': {
      const delta = typeof packet.delta === 'object' ? packet.delta : undefined
      text = delta?.type === 'text_delta' ? delta.text || '' : textParts(data.content || (data.content_block ? [data.content_block] : []))
      finish = delta?.stop_reason || data.stop_reason || (packet.type === 'message_stop' ? 'stop' : '')
      break
    }
    case 'gemini':
      text = textParts(data.candidates?.[0]?.content?.parts)
      finish = data.candidates?.[0]?.finishReason || ''
  }
  const truncated = /length|max[_\s-]?(output[_\s-]?)?tokens/i.test(finish)
  if (finish && !truncated && !/^(stop|end_turn|stop_sequence)$/i.test(finish)) throw new Error('模型未完整生成正文，请检查服务商的输出限制。')
  const raw = data.usageMetadata ?? data.usage ?? data.message?.usage
  const usage: ModelUsage = {}
  if (raw) {
    const input = raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokenCount
    const output = raw.completion_tokens ?? raw.output_tokens ?? raw.candidatesTokenCount
    const total = raw.total_tokens ?? raw.totalTokenCount
    if (input != null) usage.prompt_tokens = input
    if (output != null) usage.completion_tokens = output
    if (total != null) usage.total_tokens = total
  }
  return { text, finish, truncated, usage: Object.keys(usage).length ? usage : undefined }
}
