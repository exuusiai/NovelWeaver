// Decode UTF-8 incrementally, including an unterminated final event. Some
// compatible gateways send consecutive data lines without a blank separator.
export async function* sseData(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let data = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const lines = buffer.split(/\r?\n/)
      buffer = done ? '' : lines.pop()!
      for (const line of lines) {
        if (line.startsWith('data:')) {
          const part = line.slice(5).trimStart()
          if (data && (data === '[DONE]' || /[}\]]\s*$/.test(data))) {
            let complete = data === '[DONE]'
            try { JSON.parse(data); complete = true } catch { /* multiline payload */ }
            if (complete) { yield data; data = '' }
          }
          data += (data ? '\n' : '') + part
          if (data === '[DONE]') { yield data; return }
        } else if (!line.trim() && data) {
          yield data
          data = ''
        }
      }
      if (done) {
        if (data) yield data
        return
      }
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
