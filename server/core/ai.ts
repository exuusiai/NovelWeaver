import 'dotenv/config'
import type { RuntimeModelConfig } from './types.ts'
import { sseData } from '../../shared/sse.ts'


function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((part) => typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '').join('')
  if (value && typeof value === 'object') return JSON.stringify(value)
  return ''
}

export function normalizeBaseUrl(value: string) {
  return value.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '')
}

export function defaultModel(baseUrl: string, model?: string) {
  return /deepseek/i.test(baseUrl) || !model?.trim() ? 'deepseek-flash' : model.trim()
}

const baseUrl = normalizeBaseUrl(process.env.AI_BASE_URL || 'https://api.openai.com/v1')
let runtimeConfig: RuntimeModelConfig = {
  baseUrl,
  apiKey: (process.env.AI_API_KEY || '').trim(),
  model: defaultModel(baseUrl, process.env.AI_MODEL),
}
let strongModel = (process.env.AI_STRONG_MODEL || '').trim()

export function getStrongModel() {
  return strongModel || runtimeConfig.model
}

let configSource: 'environment' | 'temporary' | 'none' = runtimeConfig.apiKey ? (process.env.AI_CONFIG_SOURCE === 'temporary' ? 'temporary' : 'environment') : 'none'
let verifiedAt = ''
let lastProbeError = ''
let lastProbedAt = ''
const unsupported = new Map<string, Set<string>>()

// Function declaration (not arrow) so the embeddings module can import it across
// the ai ↔ memory ↔ embeddings module cycle safely at call time.
export function getGenerationCredentials() {
  return { baseUrl: runtimeConfig.baseUrl, apiKey: runtimeConfig.apiKey }
}

export function getModelStatus() {
  return {
    baseUrl: runtimeConfig.baseUrl,
    model: runtimeConfig.model,
    strongModel: getStrongModel(),
    configured: Boolean(runtimeConfig.apiKey),
    mode: runtimeConfig.apiKey ? 'remote' : 'local',
    source: configSource,
    persistence: configSource === 'temporary' ? 'process-only' : configSource === 'environment' ? 'environment' : 'none',
    engine: runtimeConfig.apiKey ? 'OpenAI-compatible Chat Completions' : 'local-rules-v1',
    fallbackDescription: '本地规则与模板（不是语言模型）',
    verifiedAt,
    lastProbeError,
    lastProbedAt,
  }
}

export function setRuntimeConfig(next: Partial<RuntimeModelConfig>) {
  if (next.baseUrl !== undefined) runtimeConfig.baseUrl = normalizeBaseUrl(next.baseUrl)
  if (next.model !== undefined) runtimeConfig.model = next.model.trim() || 'deepseek-flash'
  else if (next.baseUrl !== undefined && /deepseek/i.test(next.baseUrl)) runtimeConfig.model = 'deepseek-flash'
  if (next.apiKey !== undefined) {
    runtimeConfig.apiKey = next.apiKey.trim()
    configSource = runtimeConfig.apiKey ? 'temporary' : 'none'
  }
  verifiedAt = ''
  lastProbedAt = ''
  lastProbeError = ''
  unsupported.clear()
  return getModelStatus()
}

export interface ModelUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

// A gateway may implement only a subset of the optional request fields.
// Negotiate before consuming any stream data and reuse the original deadline.
async function requestCompletion(credentials: RuntimeModelConfig, signal: AbortSignal,
  payload: Record<string, unknown>, fast: boolean, json = false) {
  const key = JSON.stringify([credentials.baseUrl, credentials.model])
  const excluded = unsupported.get(key) ?? new Set<string>()
  const options: Record<string, unknown> = {}
  if (fast) {
    options.reasoning_effort = 'low'
    options.thinking = { type: 'disabled' }
  }
  if (json) options.response_format = { type: 'json_object' }
  for (const field of excluded) delete options[field]
  const removed: string[] = []
  while (true) {
    const response = await fetch(`${credentials.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credentials.apiKey}` },
      signal,
      body: JSON.stringify({ model: credentials.model, ...payload, ...options }),
    })
    if (response.ok) {
      if (removed.length) unsupported.set(key, new Set([...excluded, ...removed]))
      return { response, rawError: '' }
    }
    const rawError = await response.text()
    if (![400, 422].includes(response.status) || /MODEL_OUTPUT_TRUNCATED/i.test(rawError)) return { response, rawError }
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
  const credentials={...runtimeConfig, model: options.modelOverride || runtimeConfig.model}
  if (!credentials.apiKey) throw Object.assign(new Error('当前未配置模型 API。请先在设置页填写 API Key。'), { code: 'MODEL_REQUIRED' })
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
          : response.status === 404 ? '请检查 Base URL 和模型名称。Base URL 不应包含 /chat/completions。'
            : response.status === 429 ? '额度不足或请求频率受限。'
              : code === 'model_not_found' ? '当前令牌或分组没有该模型的可用渠道，请在服务商控制台检查模型授权、分组和余额。'
                : response.status >= 500 ? '服务商渠道当前不可用，请稍后重试或更换模型。' : ''
      message = message.replaceAll(credentials.apiKey, '[已隐藏]').slice(0, 300)
      throw new Error(`模型连接失败（HTTP ${response.status}）：${message}${hint ? ` ${hint}` : ''}`)
    }
    const data = await response.json().catch((error) => {
      if (error instanceof SyntaxError) throw new Error('模型网关返回的响应不是有效 JSON，请检查服务地址。')
      throw error
    }) as {
      choices?: Array<{
        finish_reason?: string
        text?: string
        message?: { content?: unknown; reasoning_content?: unknown }
      }>
      usage?: ModelUsage
    }
    const choice = data.choices?.[0]
    const content = asText(choice?.message?.content) || asText(choice?.text)
    const usage = data.usage && (data.usage.total_tokens || data.usage.prompt_tokens || data.usage.completion_tokens) ? data.usage : undefined
    const truncated = /length|max[_\s-]?tokens/i.test(choice?.finish_reason || '')
    if (content.trim() && !truncated) return { text: content, usage, truncated }
    if (truncated) {
      if (json && !options.rejectLengthFinish) {
        try { JSON.parse(content); return { text: content, usage, truncated: false } } catch { /* never repair a known partial result */ }
      }
      return { text: '', usage, truncated }
    }
    throw Object.assign(new Error(`模型返回了空内容${choice?.finish_reason ? `（结束原因：${choice.finish_reason}）` : ''}。请重试或更换模型。`), { code: 'MODEL_EMPTY_RESPONSE' })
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

// True Token-by-Token SSE streaming for OpenAI-compatible endpoints (DeepSeek, OpenAI, etc.)
export async function* chatCompletionStream(
  messages: Array<{ role: 'system' | 'user'; content: string }>,
  options: { disableThinking?: boolean; temperature?: number; maxTokens?: number; modelOverride?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): AsyncGenerator<{ type: 'delta' | 'reset'; text: string } | { type: 'done'; text: string; usage?: ModelUsage }> {
  const credentials = { ...runtimeConfig, model: options.modelOverride || runtimeConfig.model }
  if (!credentials.apiKey) {
    throw Object.assign(new Error('当前未配置模型 API。请先在设置页填写 API Key 或配置本地 .env。'), { code: 'MODEL_REQUIRED' })
  }
  const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 120000), ...(options.signal ? [options.signal] : [])])
  const limit = options.maxTokens ?? 12000
  attempts: for (const retry of [false, true]) {
    const { response, rawError: raw } = await requestCompletion(credentials, signal, {
      temperature: options.temperature ?? 0.65, max_tokens: retry ? Math.max(16000, limit * 2) : limit,
      stream: true, messages: retry ? messages.map(m => m.role === 'system'
        ? { ...m, content: m.content + '\n上次输出被截断。请精简叙述，重新输出一次完整正文。' } : m) : messages,
    }, options.disableThinking ?? true)
    if (!response.ok || !response.body) {
      throw new Error(`流式生成失败（HTTP ${response.status}）：${raw.replaceAll(credentials.apiKey, '[已隐藏]').slice(0, 300)}`)
    }
    let fullText = ''
    let usage: ModelUsage | undefined
    let complete = false
    const single = response.headers.get('content-type')?.includes('application/json')
    const payloads = single ? [await response.text()] : sseData(response.body)
    for await (const payload of payloads) {
      if (payload === '[DONE]') { complete = true; break }
      const parsed = JSON.parse(payload) as {
        choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown }; finish_reason?: string }>
        usage?: ModelUsage
        error?: { message?: string }
      }
      if (parsed.error) throw new Error('模型在流式生成期间返回错误，请重试。')
      if (parsed.usage) usage = parsed.usage
      const choice = parsed.choices?.[0]
      if (/length|max[_\s-]?tokens/i.test(choice?.finish_reason || '')) {
        if (retry) throw Object.assign(new Error('正文仍超出长度上限，请分段生成。'), { code: 'MODEL_OUTPUT_TRUNCATED' })
        // Explicitly discard partial text before sending a fresh draft.
        if (fullText) yield { type: 'reset', text: '' }
        continue attempts
      }
      if (choice?.finish_reason && choice.finish_reason !== 'stop') throw new Error('模型未完整生成正文，请缩小生成范围后重试。')
      if (single || choice?.finish_reason === 'stop') complete = true
      const chunk = asText(choice?.delta?.content ?? choice?.message?.content)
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

export async function probeModel() {
  if (!runtimeConfig.apiKey) throw Object.assign(new Error('请先配置模型 API Key。'), { status: 409 })
  const started = Date.now()
  lastProbedAt = new Date().toISOString()
  try {
    const transport = await fetch(`${runtimeConfig.baseUrl.replace(/\/$/, '')}/models`, {
      headers: { Authorization: `Bearer ${runtimeConfig.apiKey}` },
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
    ], 0, false, { maxTokens: 2, disableThinking: true, timeoutMs: 10000 })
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
