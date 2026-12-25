// Both the browser SSE connection and the upstream writer can be interrupted.
export function isTransient(error: unknown) {
  if (!(error instanceof Error) || error.name === 'AbortError') return false
  const { retryable, status } = error as Error & { retryable?: boolean; status?: number }
  if (retryable !== undefined) return retryable
  if (status) return [408, 429, 500, 502, 503, 504].includes(status)
  return error.name === 'TimeoutError' ||
    /HTTP (?:408|429|50[0234])\b|fetch failed|failed to fetch|network(?:error| error)|load failed|terminated|ECONNRESET|timed? ?out|连接中断|生成流意外中断|模型流中断|请求超时/i.test(error.message)
}
