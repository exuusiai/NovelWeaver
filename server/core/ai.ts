import 'dotenv/config'
import type { RuntimeModelConfig } from './types.ts'
import { sseData } from '../../shared/sse.ts'
import { protocols, protocolLabels, unconfigured } from '../../shared/gateway.ts'
import { completionRequest, gatewayHeaders, gatewayRoot, headerSchema, readPacket, type CompletionPayload } from './model-protocols.ts'

export function normalizeBaseUrl(value: string) {
  return value.trim().replace(/\/+$/, '').replace(/\/(chat\/completions|responses|messages)$/i, '')
}

export function defaultModel(_baseUrl: string, model?: string) {
  return model?.trim() || ''
}

function environmentConfig(): RuntimeModelConfig {
  const baseUrl = normalizeBaseUrl(process.env.AI_BASE_URL || '')
  const protocol = protocols.find(p => p === (process.env.AI_PROTOCOL || 'openai-chat'))
  if (!protocol) throw new Error('未知的 AI_PROTOCOL，请检查模型协议。')
  let extraHeaders = {}
  try { extraHeaders = headerSchema.parse(JSON.parse(process.env.AI_EXTRA_HEADERS || '{}')) }
  catch { throw new Error('AI_EXTRA_HEADERS 必须是有效的请求头 JSON 对象。') }
  return {
    protocol, baseUrl, extraHeaders,
    apiKey: (process.env.AI_API_KEY || '').trim(),
    keyless: process.env.AI_KEYLESS === '1',
    model: defaultModel(baseUrl, process.env.AI_MODEL),
    strongModel: (process.env.AI_STRONG_MODEL || '').trim(),
  }
}

let runtimeConfig = environmentConfig()
const ready = (config: RuntimeModelConfig) => Boolean(config.baseUrl && config.model && (config.apiKey || config.keyless))
export function getStrongModel() {
  return runtimeConfig.strongModel || runtimeConfig.model
}
let configSource: 'environment' | 'temporary' | 'none' = ready(runtimeConfig) ? (process.env.AI_CONFIG_SOURCE === 'temporary' ? 'temporary' : 'environment') : 'none'
let verifiedAt = ''
let lastProbeError = ''
let lastProbedAt = ''
const unsupported = new Map<string, Set<string>>()

export function getGenerationCredentials() {
  return { ...runtimeConfig }
}

export function getModelStatus() {
  const configured = ready(runtimeConfig)
  return {
    baseUrl: runtimeConfig.baseUrl,
    protocol: runtimeConfig.protocol,
    model: runtimeConfig.model,
    strongModel: runtimeConfig.strongModel,
    keyless: runtimeConfig.keyless,
    hasExtraHeaders: Boolean(Object.keys(runtimeConfig.extraHeaders).length),
    configured,
    mode: configured ? 'remote' : 'local',
    source: configSource,
    persistence: configSource === 'temporary' ? 'process-only' : configSource === 'environment' ? 'environment' : 'none',
    engine: configured ? protocolLabels[runtimeConfig.protocol] : 'local-rules-v1',
    fallbackDescription: configured ? '本地规则与模板，可在清除网关配置后使用。' : unconfigured,
    verifiedAt,
    lastProbeError,
    lastProbedAt,
  }
}

export function setRuntimeConfig(next: Partial<RuntimeModelConfig>) {
  const baseUrl = normalizeBaseUrl(next.baseUrl ?? runtimeConfig.baseUrl)
  const changed = baseUrl !== runtimeConfig.baseUrl || (next.protocol && next.protocol !== runtimeConfig.protocol)
  runtimeConfig = {
    ...runtimeConfig,
    ...(changed ? { apiKey: '', keyless: false, extraHeaders: {}, strongModel: '', model: '' } : {}),
    ...next, baseUrl,
  }
  runtimeConfig.apiKey = runtimeConfig.apiKey.trim()
  runtimeConfig.model = runtimeConfig.model.trim()
  runtimeConfig.strongModel = runtimeConfig.strongModel.trim()
  if (next.apiKey !== undefined && !next.keyless) runtimeConfig.keyless = false
  configSource = ready(runtimeConfig) ? 'temporary' : 'none'
  verifiedAt = lastProbedAt = lastProbeError = ''
  unsupported.clear()
  return getModelStatus()
}

export async function modelCatalog(config: RuntimeModelConfig) {
  const response = await fetch(gatewayRoot(config) + '/models', {
    headers: gatewayHeaders(config), signal: AbortSignal.timeout(8000), redirect: 'error',
  })
  if (!response.ok) throw Object.assign(new Error(`模型列表请求失败（HTTP ${response.status}）`), { status: 502 })
  const result = await response.json() as { data?: { id: string }[]; models?: { name: string; supportedGenerationMethods?: string[] }[] }
  return (config.protocol === 'gemini'
    ? (result.models ?? []).filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent')).map(m => m.name.replace(/^models\//, ''))
    : (result.data ?? []).map(m => m.id)).filter(Boolean).sort()
}

function redact(message: string, config: RuntimeModelConfig) {
  for (const secret of [config.apiKey, ...Object.values(config.extraHeaders)]) if (secret) message = message.replaceAll(secret, '[已隐藏]')
  return message.slice(0, 300)
}

export interface ModelUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

// A gateway may implement only a subset of the optional request fields.
// Negotiate before consuming any stream data and reuse the original deadline.
async function requestCompletion(credentials: RuntimeModelConfig, signal: AbortSignal,
  payload: CompletionPayload, fast: boolean, json = false) {
  const { url, body } = completionRequest(credentials, payload, json)
  const chat = credentials.protocol === 'openai-chat'
  const key = JSON.stringify([credentials.protocol, credentials.baseUrl, credentials.model])
  const excluded = unsupported.get(key) ?? new Set<string>()
  const options: Record<string, unknown> = {}
  if (chat && fast && !/^(gpt-5|o\d)/i.test(credentials.model)) {
    options.reasoning_effort = 'low'
    options.thinking = { type: 'disabled' }
  }
  if (chat && json) options.response_format = { type: 'json_object' }
  for (const field of excluded) delete options[field]
  const removed: string[] = []
  while (true) {
    const response = await fetch(url, {
      method: 'POST',
      headers: gatewayHeaders(credentials), redirect: 'error',
      signal,
      body: JSON.stringify({ ...body, ...options }),
    })
    if (response.ok) {
      if (removed.length) unsupported.set(key, new Set([...excluded, ...removed]))
      return { response, rawError: '' }
    }
    const rawError = await response.text()
    if (!chat || ![400, 422].includes(response.status) || /MODEL_OUTPUT_TRUNCATED/i.test(rawError)) return { response, rawError }
    const field = /response[_\s-]?format|json[_\s-]?object/i.test(rawError) ? 'response_format'
      : /reasoning[_\s-]?effort|\beffort\b/i.test(rawError) && 'reasoning_effort' in options ? 'reasoning_effort'
      : /thinking/i.test(rawError) && 'thinking' in options ? 'thinking'
      : /reasoning/i.test(rawError) ? 'reasoning_effort'
      : 'reasoning_effort' in options ? 'reasoning_effort' : 'thinking'
    if (!(field in options)) return { response, rawError }
    delete options[field]
    removed.push(field)
  }
}

async function chatCompletion(messages: Array<{ role: 'system' | 'user'; content: string }>, temperature = 0.2, json = false, options: { rejectLengthFinish?: boolean; maxTokens?: number; retryLimit?: number; disableThinking?: boolean; timeoutMs?: number; signal?: AbortSignal; modelOverride?: string } = {}): Promise<{ text: string; usage?: ModelUsage }> {
  const credentials = { ...runtimeConfig, model: options.modelOverride || runtimeConfig.model }
  if (!ready(credentials)) throw Object.assign(new Error(unconfigured), { code: 'MODEL_REQUIRED' })
  const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 120000), ...(options.signal ? [options.signal] : [])])
  const limit = options.maxTokens ?? 16000
  const complete = (maxTokens: number, concise = false) => requestCompletion(credentials, signal, {
    temperature, max_tokens: maxTokens,
    messages: concise ? messages.map(m => m.role === 'system'
      ? { ...m, content: m.content + (json
        ? '\n上次输出被截断。只返回精简且完整的 JSON，保留必填字段，缩短说明，不输出推理或 Markdown。'
        : '\n上次输出被截断，请精简并一次完成。') }
      : m) : messages,
  }, options.disableThinking ?? true, json)
  const first = await readCompletion(await complete(limit))
  if (!first.truncated) return { text: first.text, usage: first.usage }
  // Retry only before publishing an artifact. Both attempts share cancellation and deadline.
  if (json || limit >= 8192) {
    const retryLimit = Math.min(options.retryLimit ?? Infinity, Math.max(16000, limit * 2))
    if (retryLimit > limit) {
      const retry = await readCompletion(await complete(retryLimit, true))
      if (!retry.truncated) {
        if (!first.usage) return { text: retry.text, usage: retry.usage }
        const usage: ModelUsage = {}
        for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens'] as const)
          usage[key] = (first.usage[key] ?? 0) + (retry.usage?.[key] ?? 0)
        return { text: retry.text, usage }
      }
    }
  }
  throw Object.assign(new Error('模型输出达到长度上限，请缩小生成范围后重试。'), { code: 'MODEL_OUTPUT_TRUNCATED' })

  async function readCompletion({ response, rawError }: { response: Response; rawError: string }) {
    if (!response.ok) {
      let message = rawError
      let code = ''
      try {
        const parsed = JSON.parse(rawError) as { error?: { message?: string; code?: string } }
        message = parsed.error?.message || rawError
        code = parsed.error?.code || ''
      } catch { /* keep provider text */ }
      if (code === 'MODEL_OUTPUT_TRUNCATED') return { text: '', truncated: true }
      const hint = response.status === 401 ? 'API Key 无效或已过期。'
        : response.status === 403 ? 'API Key 没有调用该模型的权限。'
          : response.status === 404 ? '请检查 Base URL 和模型名称。'
            : response.status === 429 ? '额度不足或请求频率受限。'
              : code === 'model_not_found' ? '当前令牌或分组没有该模型的可用渠道，请在服务商控制台检查模型授权、分组和余额。'
                : response.status >= 500 ? '服务商渠道当前不可用，请稍后重试或更换模型。' : ''
      message = redact(message, credentials)
      throw new Error(`模型连接失败（HTTP ${response.status}）：${message}${hint ? ` ${hint}` : ''}`)
    }
    const data = await response.json().catch((error) => {
      if (error instanceof SyntaxError) throw new Error('模型网关返回的响应不是有效 JSON，请检查服务地址。')
      throw error
    })
    const { text: content, usage, truncated, finish } = readPacket(credentials.protocol, data as Parameters<typeof readPacket>[1])
    if (content.trim() && !truncated) return { text: content, usage, truncated }
    if (truncated) {
      if (json && !options.rejectLengthFinish) {
        try { JSON.parse(content); return { text: content, usage, truncated: false } } catch { /* never repair a known partial result */ }
      }
      return { text: '', usage, truncated }
    }
    throw Object.assign(new Error(`模型返回了空内容${finish ? `（结束原因：${finish}）` : ''}。请重试或更换模型。`), { code: 'MODEL_EMPTY_RESPONSE' })
  }
}

export async function structuredCompletion(system: string, prompt: string, options: { rejectLengthFinish?: boolean; signal?: AbortSignal; maxTokens?: number; timeoutMs?: number } = {}) {
  return (await chatCompletion([{ role: 'system', content: system }, { role: 'user', content: prompt }], 0.1, true, options)).text
}

export async function fastJsonCompletion(
  system: string,
  prompt: string,
  options: { maxTokens?: number; timeoutMs?: number; signal?: AbortSignal; modelOverride?: string; retryLimit?: number; rejectLengthFinish?: boolean } = {},
) {
  return chatCompletion(
    [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    0.15,
    true,
    { ...options, maxTokens: options.maxTokens ?? 12000, timeoutMs: options.timeoutMs ?? 120000, disableThinking: true },
  )
}

// All transports publish the same stream contract, including retry resets.
export async function* chatCompletionStream(
  messages: Array<{ role: 'system' | 'user'; content: string }>,
  options: { disableThinking?: boolean; temperature?: number; maxTokens?: number; modelOverride?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): AsyncGenerator<{ type: 'delta' | 'reset'; text: string } | { type: 'done'; text: string; usage?: ModelUsage }> {
  const credentials = { ...runtimeConfig, model: options.modelOverride || runtimeConfig.model }
  if (!ready(credentials)) throw Object.assign(new Error(unconfigured), { code: 'MODEL_REQUIRED' })
  const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 120000), ...(options.signal ? [options.signal] : [])])
  const limit = options.maxTokens ?? 12000
  attempts: for (const retry of [false, true]) {
    const { response, rawError: raw } = await requestCompletion(credentials, signal, {
      temperature: options.temperature ?? 0.65, max_tokens: retry ? Math.max(16000, limit * 2) : limit,
      stream: true, messages: retry ? messages.map(m => m.role === 'system'
        ? { ...m, content: m.content + '\n上次输出被截断。请精简叙述，重新输出一次完整正文。' } : m) : messages,
    }, options.disableThinking ?? true)
    if (!response.ok || !response.body) {
      throw new Error(`流式生成失败（HTTP ${response.status}）：${redact(raw, credentials)}`)
    }
    let fullText = ''
    let usage: ModelUsage | undefined
    let complete = false
    const single = response.headers.get('content-type')?.includes('application/json')
    const payloads = single ? [await response.text()] : sseData(response.body)
    for await (const payload of payloads) {
      if (payload === '[DONE]') { complete = true; break }
      const packet = readPacket(credentials.protocol, JSON.parse(payload), !single)
      if (packet.usage) usage = { ...usage, ...packet.usage }
      if (packet.truncated) {
        if (retry) throw Object.assign(new Error('正文仍超出长度上限，请分段生成。'), { code: 'MODEL_OUTPUT_TRUNCATED' })
        // Explicitly discard partial text before sending a fresh draft.
        if (fullText) yield { type: 'reset', text: '' }
        continue attempts
      }
      if (single || packet.finish) complete = true
      const chunk = packet.text
      if (chunk) {
        fullText += chunk
        yield { type: 'delta', text: chunk }
      }
    }
    if (!complete || !fullText.trim()) throw new Error('模型流中断或返回了空正文，请重试。')
    yield { type: 'done', text: fullText, usage }
    return
  }
}

export async function harnessCompletion(system: string, prompt: string, options: { signal: AbortSignal; maxOutputTokens: number; retryLimit?: number }) {
  const result = await chatCompletion([{ role: 'system', content: system }, { role: 'user', content: prompt }], 0.1, true, { signal: options.signal, maxTokens: options.maxOutputTokens, retryLimit: options.retryLimit })
  return { text: result.text, usage: result.usage ? { inputTokens: result.usage.prompt_tokens ?? 0, outputTokens: result.usage.completion_tokens ?? 0 } : undefined }
}

// One-shot chapter summary rewrite. Pure model call — the caller owns all database updates.
export async function summarizeWithModel(title: string, content: string, signal?: AbortSignal) {
  const { text: output } = await chatCompletion([
    { role: 'system', content: '你是严谨的中文小说编辑。为章节写一段摘要：一两句话（不超过 90 字），必须包含本章的信息增量与人物/局势的状态变化，只陈述正文中明确发生的事，不评价、不剧透后文、不使用形容词堆砌。只输出摘要文本本身。' },
    { role: 'user', content: `章节标题：${title}\n\n章节正文：\n${content.slice(0, 12000)}` },
  ], 0.3, false, { signal, disableThinking: true, maxTokens: 8192 })
  const summary = output.trim().replace(/^["“]|["”]$/g, '').split('\n').filter(Boolean).pop() || output.trim()
  return summary.slice(0, 200)
}

export async function probeModel(generate = false) {
  if (!ready(runtimeConfig)) throw Object.assign(new Error(unconfigured), { status: 409 })
  const started = Date.now()
  lastProbedAt = new Date().toISOString()
  try {
    const transport = generate ? null : await fetch(gatewayRoot(runtimeConfig) + '/models', {
      headers: gatewayHeaders(runtimeConfig), redirect: 'error',
      signal: AbortSignal.timeout(6000),
    }).catch(() => null)
    if (transport?.ok) {
      const networkLatencyMs = Date.now() - started
      await transport.body?.cancel()
      verifiedAt = new Date().toISOString(); lastProbeError = ''
      return { ...getModelStatus(), ok: true, latencyMs: networkLatencyMs, networkLatencyMs, probeType: 'gateway', response: 'gateway-ok' }
    }
    if (transport && [401, 403].includes(transport.status)) throw new Error(`模型连接失败（HTTP ${transport.status}）：API Key 无效、已过期或没有访问权限。`)
    const probe = await chatCompletion([
      { role: 'system', content: 'Return only the word OK.' },
      { role: 'user', content: 'Connection test.' },
    ], 0, false, { maxTokens: 128, disableThinking: true, timeoutMs: 10000 })
    verifiedAt = new Date().toISOString(); lastProbeError = ''
    return { ...getModelStatus(), ok: Boolean(probe.text.trim()), latencyMs: Date.now() - started, probeType: 'minimal-generation', response: probe.text.trim().slice(0, 20) }
  } catch (error) {
    verifiedAt = ''
    lastProbeError = (error as Error).message
    throw Object.assign(error as Error, { status: 502 })
  }
}

// Both HTTP modes execute the same task profile. SSE publishes only validated artifacts.
export async function generate(request: import('../tasks/contracts.ts').TaskInput, signal?: AbortSignal) {
  const { runGenerationTask } = await import('../tasks/service.ts')
  return runGenerationTask(request, signal)
}
export type GenerateStreamEvent =
  | { type: 'delta'; text: string }
  | ({ type: 'done' } & Awaited<ReturnType<typeof generate>>)
  | { type: 'error'; message: string }
export async function* generateStream(request: import('../tasks/contracts.ts').TaskInput, signal?: AbortSignal): AsyncGenerator<GenerateStreamEvent> {
  try {
    const result = await generate(request, signal)
    if (result.executionStatus === 'candidate') yield { type: 'delta', text: result.output }
    yield { type: 'done', ...result }
  } catch (error) {
    yield { type: 'error', message: (error as Error).message }
  }
}
