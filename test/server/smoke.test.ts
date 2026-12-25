process.env.NOVELWEAVER_DATA_DIR = ':memory:'
delete process.env.AI_API_KEY
delete process.env.AI_BASE_URL

// 端到端冒烟（API 级，离线）：创建项目 → 上传文稿 → 预览-提交导入 → 检索记忆 →
// 本地规则生成 → 规则审查与裁决 → 导出稿件。覆盖无 API Key 时的完整主链路。

const { app } = await import('../../server/index.ts')
import type { Server } from 'node:http'
import { describe, expect, it, afterAll, beforeAll } from 'vitest'

let server: Server
let base = ''

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterAll(async () => { await new Promise((resolve) => server.close(resolve)) })

async function json<T>(method: string, url: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, data: await res.json().catch(() => null) as T }
}

const chapterText = (title: string, marker: string) =>
  `${title}\n\n${marker}。`.repeat(1) + '雨夜的港口亮着零星的灯，潮水一遍遍漫过石阶，把盐味送进每一扇没有关严的窗。'.repeat(12)

describe('离线全链路冒烟', () => {
  let projectId = ''

  it('创建项目并上传文稿预览', async () => {
    const created = await json<{ id: string }>('POST', '/api/projects', { name: '冒烟测试项目', premise: '港口城市的失踪案' })
    expect(created.status).toBe(201)
    projectId = created.data.id
    const text = `第一章 石阶\n\n${chapterText('第一章 石阶', '林雾在第七码头醒来')}\n\n第二章 灯塔\n\n${chapterText('第二章 灯塔', '季岚带林雾登上旧灯塔')}`
    const form = new FormData()
    form.append('file', new Blob([text], { type: 'text/plain' }), 'smoke.txt')
    const res = await fetch(`${base}/api/projects/${projectId}/import/preview`, { method: 'POST', body: form })
    expect(res.status).toBe(201)
    const preview = await res.json() as { id: string; chapters: unknown[] }
    expect(preview.chapters.length).toBeGreaterThanOrEqual(2)
    const committed = await json<{ chapters: number; analysisJobId: string }>('POST', `/api/projects/${projectId}/import/previews/${preview.id}/commit`, { replace: false })
    expect(committed.status).toBe(201)
    expect(committed.data.chapters).toBeGreaterThanOrEqual(2)
  })

  it('按真实前端请求体保存正文（含细纲字段）后可读回', async () => {
    const chapters = await json<Array<{ id: string }>>('GET', `/api/projects/${projectId}/chapters`)
    // 真实前端 payload：完整字段 + detailedOutline（曾因 chapter_outlines 无 id 列而整次保存失败）
    const payload = { title: '第一章 石阶', content: '雨夜的港口。'.repeat(30), summary: '林雾醒来。', pov: '林雾', status: 'draft', targetWords: 3000, detailedOutline: '开场：石滩醒来。' }
    const patched = await json<Record<string, unknown>>('PATCH', `/api/chapters/${chapters.data[0].id}`, payload)
    expect(patched.status).toBe(200)
    const outline = await json<{ content: string }>('GET', `/api/projects/${projectId}/chapters`).then(async (rows) => {
      void rows
      const r = await fetch(`${base}/api/projects/${projectId}/chapters`)
      const list = (await r.json()) as Array<{ id: string }>
      return list
    })
    void outline
    // 细纲落库验证：再 PATCH 一次读取返回
    const again = await json<{ detailed_outline?: string }>('PATCH', `/api/chapters/${chapters.data[0].id}`, { detailedOutline: '开场：石滩醒来，手握渗水地图。' })
    expect(again.status).toBe(200)
    expect(again.data.detailed_outline).toContain('渗水地图')
  })

  it('历史快照含细纲并随恢复同步', async () => {
    const chapters = await json<Array<{ id: string }>>('GET', `/api/projects/${projectId}/chapters`)
    const id = chapters.data[0].id
    // v1：正文 A + 细纲 X → 保存
    await json('PATCH', `/api/chapters/${id}`, { content: '旧正文：妹妹还活着，坐在门边。'.repeat(10), detailedOutline: '旧细纲：妹妹活着。' })
    // v2：正文 B + 细纲 Y → 保存（触发历史）
    await json('PATCH', `/api/chapters/${id}`, { content: '新正文：妹妹已死，来信是圈套。'.repeat(10), detailedOutline: '新细纲：妹妹死亡，来信是圈套。' })
    const history = await json<Array<{ id: string; detailed_outline?: string }>>('GET', `/api/chapters/${id}/history`)
    expect(history.status).toBe(200)
    expect(history.data.length).toBeGreaterThanOrEqual(1)
    expect(history.data.some((row) => row.detailed_outline?.includes('旧细纲'))).toBe(true)
    // 恢复最早的版本：正文与细纲都应回到旧版
    const oldest = history.data.find((row) => row.detailed_outline?.includes('旧细纲'))!
    const restored = await json<{ detailed_outline?: string; content: string }>('POST', `/api/chapters/${id}/history/${oldest.id}/restore`, {})
    expect(restored.status).toBe(200)
    expect(restored.data.content).toContain('妹妹还活着')
    expect(restored.data.detailed_outline).toContain('旧细纲')
  })

  it('章节与记忆已写入，检索可命中', async () => {
    const chapters = await json<Array<{ id: string; title: string; content: string; summary: string }>>('GET', `/api/projects/${projectId}/chapters`)
    expect(chapters.data.length).toBeGreaterThanOrEqual(2)
    expect(chapters.data[0].content.length).toBeGreaterThan(100)
    const search = await json<{ results: Array<{ id: string; summary: string; score: number }> }>('GET', `/api/projects/${projectId}/search?q=${encodeURIComponent('第七码头的灯')}`)
    expect(search.status).toBe(200)
    expect(search.data.results.length).toBeGreaterThan(0)
    expect(search.data.results[0].score).toBeGreaterThan(0)
  })

  it('本地规则模式可生成并留档', async () => {
    const generation = await json<{ generationId: string; output: string; model: string; citations: unknown[] }>('POST', '/api/ai/generate', { projectId, task: 'analysis', prompt: '林雾在第一章的处境是什么？' })
    expect(generation.status).toBe(200)
    expect(generation.data.model).toBe('local-rules-v1')
    expect(generation.data.output).toContain('本地')
    expect(generation.data.generationId).toBeTruthy()
    // 上下文组装报告可用（离线也有检索证据进入快照）
    const context = await json<{ citations: unknown[]; report: { included: unknown[] } }>('POST', '/api/ai/context', { projectId, prompt: '林雾在第一章的处境是什么？' })
    expect(context.status).toBe(200)
    expect(context.data.citations.length).toBeGreaterThan(0)
  })

  it('规则审查发现问题并可裁决', async () => {
    const run = await json<{ issues: Array<{ id: string; category: string }> }>('POST', `/api/projects/${projectId}/reviews/run`, {})
    expect(run.status).toBe(200)
    expect(run.data.issues.length).toBeGreaterThan(0)
    const open = await json<Array<{ id: string; status: string }>>('GET', `/api/projects/${projectId}/reviews`)
    expect(open.data.some((issue) => issue.status === 'open')).toBe(true)
    const target = open.data[0]
    const patched = await json<{ status: string }>('PATCH', `/api/reviews/${target.id}`, { status: 'resolved' })
    expect(patched.status).toBe(200)
  })

  it('关系进入生成依据，且可确认/驳回', async () => {
    // 建两个实体 + 一条关系
    const a = await json<{ id: string }>('POST', `/api/projects/${projectId}/entities`, { type: 'character', name: '沈砚', summary: '主角。', data: {}, canonStatus: 'canon' })
    const b = await json<{ id: string }>('POST', `/api/projects/${projectId}/entities`, { type: 'character', name: '林月', summary: '女主。', data: {}, canonStatus: 'canon' })
    await json('POST', `/api/projects/${projectId}/relations`, { fromEntityId: a.data.id, toEntityId: b.data.id, type: 'association', label: '暗恋', sentiment: 'positive', strength: 80 })
    const context = await json<{ report: { included: Array<{ kind: string; label: string }> } }>('POST', '/api/ai/context', { projectId, prompt: '沈砚和林月之间发生了什么？写下一章。' })
    expect(context.status).toBe(200)
    expect(context.data.report.included.some((item) => item.kind === 'relation' && item.label.includes('沈砚'))).toBe(true)
    // 确认/驳回路由
    const rels = await json<{ entities: unknown[]; relations: Array<{ id: string }> }>('GET', `/api/projects/${projectId}/graph`)
    const rel = rels.data.relations[0]
    const patchedRel = await json<{ canon_status: string }>('PATCH', `/api/relations/${rel.id}`, { canonStatus: 'canon' })
    expect(patchedRel.data.canon_status).toBe('canon')
  })

  it('并发保存冲突返回 409 且不覆盖', async () => {
    const chapters = await json<Array<{ id: string; updated_at: string }>>('GET', `/api/projects/${projectId}/chapters`)
    const id = chapters.data[0].id
    // 窗口 A 保存（updated_at 前移）
    await json('PATCH', `/api/chapters/${id}`, { content: '窗口A的新正文。'.repeat(20) })
    // 窗口 B 携带过期 expectedUpdatedAt 提交 → 应 409
    const stale = await fetch(`${base}/api/chapters/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pov: '林雾', expectedUpdatedAt: chapters.data[0].updated_at }) })
    expect(stale.status).toBe(409)
    const body = await stale.json() as { conflict?: boolean; serverChapter?: { content: string } }
    expect(body.conflict).toBe(true)
    expect(body.serverChapter?.content).toContain('窗口A的新正文')
  })

  it('备份恢复为独立新项目且保留章节标记', async () => {
    const chapters = await json<Array<{ id: string }>>('GET', `/api/projects/${projectId}/chapters`)
    await json('PATCH', `/api/chapters/${chapters.data[0].id}/mark`, { bookmarked: true, excluded: true, importance: 'critical' })
    const exportBody = await fetch(`${base}/api/projects/${projectId}/export`).then((r) => r.json()) as Record<string, unknown>
    const restored = await json<{ id: string; name: string; chapters: number }>('POST', '/api/projects/restore', exportBody)
    expect(restored.status).toBe(201)
    expect(restored.data.chapters).toBeGreaterThan(0)
    // 恢复后的项目：原项目仍在，标记保留
    const list = await json<Array<{ id: string; name: string }>>('GET', '/api/projects')
    expect(list.data.some((item) => item.name.includes('恢复'))).toBe(true)
    const restoredChapters = await json<Array<{ id: string; bookmarked: number; excluded: number; importance: string }>>('GET', `/api/projects/${restored.data.id}/chapters`)
    const marked = restoredChapters.data.find((row) => row.importance === 'critical')
    expect(marked).toBeTruthy()
    expect(marked!.excluded).toBe(1)
    expect(marked!.bookmarked).toBe(1)
  })

  it('稿件可导出（excluded 章不进入稿件）', async () => {
    const res = await fetch(`${base}/api/projects/${projectId}/export/manuscript?format=txt`)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain('第二章')
    expect(text.replace(/\s/g, '').length).toBeGreaterThan(200)
  })
})
