import { once } from 'node:events'
import type { Server } from 'node:http'
import { afterAll, beforeAll, expect } from 'vitest'
import { app } from '../../server/index.ts'

export function localApi() {
  const transport = globalThis.fetch
  let server: Server, base: string
  beforeAll(async () => {
    server = app.listen(0,'127.0.0.1')
    await once(server,'listening')
    base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  })
  afterAll(() => { server.closeAllConnections(); server.close() })
  const request = (url: string, init?: RequestInit) => transport(base + url,init)
  async function json(url: string, body?: unknown, status?: number) {
    const res = await request(url,body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' }, method: 'POST',body: JSON.stringify(body),
    })
    const data = await res.json() as any
    if (status) expect(res.status).toBe(status)
    else expect(res.ok,JSON.stringify(data).slice(0,300)).toBe(true)
    return data
  }
  return { request,json }
}
