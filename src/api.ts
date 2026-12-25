import { isTransient } from '../shared/transient'
import { sseData } from '../shared/sse'
import type { GenerationResult } from './types'

const headers = { 'Content-Type': 'application/json' }

// Only normalize error text. Manuscripts, prompts and structured conflict data stay intact.
export function userMessage(error: unknown) {
  const text = error instanceof Error ? error.message : String(error || '')
  if (/evidence_format_and_version|citation_format_and_version/i.test(text))
    return '引用的资料不在本次范围内或版本已变化，请刷新资料后重试。'
  if (/Failed to fetch|NetworkError|Load failed/i.test(text)) return '连接中断，请检查网络后重试。'
  if (/^\s*[\[{]|ZodError|invalid_type|invalid_value/.test(text)) return '内容格式有误，请检查填写的项目后重试。'
  if (/模型连接失败|流式生成失败/.test(text) && /[{}]/.test(text))
    return '模型暂时无法响应，请检查模型配置、额度或稍后重试。'
  return text.replace(/[(（][a-z][\w]*(?:\.[a-z]\w*)+[)）]|[(（][a-z]\w*_\w+[)）]/gi, '')
    .replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gi, '检查未通过').trim() || '操作未完成，请稍后重试。'
}

export function reportError(error: unknown) {
  window.dispatchEvent(new CustomEvent('novelweaver:error', { detail: userMessage(error) }))
}

export async function copyText(text: string) {
  if (!navigator.clipboard) throw new Error('浏览器不支持剪贴板，请手动复制。')
  await navigator.clipboard.writeText(text)
}

async function request(path: string, init: RequestInit, timeoutMs: number) {
  const timeout = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
  const signal = init.signal && timeout ? AbortSignal.any([timeout, init.signal]) : init.signal ?? timeout
  const response = await fetch(path, { ...init, signal })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const message = typeof body?.error === 'string' ? body.error : response.statusText
    throw Object.assign(new Error(), body, {
      status: response.status, message: userMessage(message || `请求失败（HTTP ${response.status}）`),
    })
  }
  return response
}

function requestError(error: unknown) {
  if (error instanceof Error && error.name === 'TimeoutError') return new Error('请求超时，请检查服务状态后重试。')
  if (error instanceof SyntaxError) return new Error('服务返回的数据格式异常，请检查服务地址或重试。')
  if (error instanceof Error && error.name !== 'AbortError' && userMessage(error) !== error.message)
    return Object.assign(new Error(), error, { message: userMessage(error) })
  return error
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  try {
    // A book request may contain many sequential model calls, each with
    // its own server deadline and retries. Leave cancellation to the author.
    const timeout = path.endsWith('/split-volumes') ? 0 : path.endsWith('/split-chapters') ? 500000
      : init.method === 'POST' ? 270000 : 30000
    const response = await request(path, init, timeout)
    if (response.status === 204) return undefined as T
    return await response.json() as T
  } catch (error) { throw requestError(error) }
}

export function post<T>(path: string, body: unknown, signal?: AbortSignal) {
  return api<T>(path, { method: 'POST', headers, body: JSON.stringify(body), signal })
}

// Only use this for read-only work or writes with an atomic receipt.
export async function retryTransient<T>(work: () => Promise<T>, signal?: AbortSignal) {
  try { return await work() }
  catch (error) {
    signal?.throwIfAborted()
    if (!isTransient(error)) throw error
    return work()
  }
}

export function commitProse(body: object) {
  const idempotencyKey = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
  return retryTransient(() => post<{ chapterRevision: number }>('/api/v2/super-agent/commit', { ...body, idempotencyKey }))
}

export async function download(path: string) {
  try {
    const response = await request(path, {}, 120000)
    const disposition = response.headers.get('content-disposition') ?? ''
    const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
    const filename = encoded ? decodeURIComponent(encoded) : disposition.match(/filename="([^"]+)"/i)?.[1]
    if (!filename) throw new Error('导出失败，未收到可下载的文件。')
    const link = document.createElement('a')
    link.download = filename
    link.href = URL.createObjectURL(await response.blob())
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  } catch (error) { throw requestError(error) }
}

export function requireCandidate(result: GenerationResult) {
  if (result?.executionStatus !== 'candidate') {
    throw new Error(userMessage(result?.message || '本次生成尚未通过检查。请检查模型配置、输入范围或任务记录后重试。'))
  }
  if (typeof result.output !== 'string' || !result.output.trim()) throw new Error('未生成有效内容，请重试。')
  return result
}

export async function generateCandidate(body: unknown, signal?: AbortSignal) {
  return requireCandidate(await post<GenerationResult>('/api/ai/generate', body, signal))
}

export async function* streamEvents<T extends { type: string; message?: string; retryable?: boolean }>(
  path: string, body: unknown, signal?: AbortSignal, timeoutMs = 270000,
): AsyncGenerator<T> {
  try {
    const response = await request(path, { method: 'POST', headers, body: JSON.stringify(body), signal }, timeoutMs)
    if (!response.body) throw new Error('生成服务未返回数据流。')
    for await (const payload of sseData(response.body)) {
      if (payload === '[DONE]') break
      const event = JSON.parse(payload) as T
      if (event.type === 'error') throw Object.assign(new Error(event.message || '生成失败，请重试。'), { retryable: event.retryable })
      yield event
      if (event.type === 'done') return
    }
    throw new Error('生成流意外中断，未收到完整结果。请重试。')
  } catch (error) { throw requestError(error) }
}

export function patch<T>(path: string, body: unknown) {
  return api<T>(path, { method: 'PATCH', headers, body: JSON.stringify(body) })
}

export function remove(path: string) {
  return api<void>(path, { method: 'DELETE' })
}

export async function upload<T>(path: string, file: File) {
  const form = new FormData()
  form.append('file', file)
  return api<T>(path, { method: 'POST', body: form })
}
