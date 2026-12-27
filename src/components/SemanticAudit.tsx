import { useEffect, useState } from 'react'
import { tierLabels, type CharacterTier } from '../../shared/characters'
import { api, post, userMessage } from '../api'
import { mergeSelection } from '../lib/merge-selection'
import { Button, LoadingState, Modal } from './ui'

type Suggestion = { id: string; reason: string; confidence: number }
type Report = {
  version: string
  reclassify: (Suggestion & { name: string; from: string; to: string; owner?: { name: string; type: string } })[]
  merges: (Suggestion & { members: { id: string; name: string }[]; sharedAliases: string[] })[]
  tierAdjustments: (Suggestion & { name: string; from: CharacterTier; to: CharacterTier; chapterCount: number; volumeDispersion: number; salience: number })[]
}
const tabs = { reclassify: '跨类归位', merges: '重复合并', tierAdjustments: '角色层级校准' }
const linkLabels: Record<string,string> = { member: '成员', located_at: '所在地点', owns: '持有', associated_with: '关联' }
const pct = (n: number) => Math.round(n * 100) + '%'

function highConfidence(report: Report) {
  const high = (item: Suggestion) => item.confidence >= .9
  const { all } = mergeSelection(report.merges.filter(high))
  return new Set([...report.reclassify.filter(high), ...all, ...report.tierAdjustments.filter(high)].map(x => x.id))
}

export function SemanticAudit({ projectId, close, refresh, labelType }: {
  projectId: string; close: () => void; refresh: () => Promise<void>; labelType: (v: string) => string
}) {
  const url = '/api/projects/' + projectId + '/entities/semantic-audit'
  const [report,setReport] = useState<Report>()
  const [tab,setTab] = useState<keyof typeof tabs>('reclassify')
  const [picked,setPicked] = useState(() => new Set<string>())
  const [links,setLinks] = useState<string[]>([])
  const [busy,setBusy] = useState(false)
  const [message,setMessage] = useState('')
  const [error,setError] = useState('')
  const [edit,setEdit] = useState('')
  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await fn() } catch (e) { setError(userMessage(e)) } finally { setBusy(false) }
  }
  const load = async () => {
    const r = await api<Report>(url)
    setReport(r)
    setPicked(highConfidence(r))
    setLinks([])
  }
  useEffect(() => { void run(load) }, [url])
  const apply = () => run(async () => {
    if (!report) return
    const chosen = (list: Suggestion[]) => list.filter(x => picked.has(x.id)).map(x => x.id)
    const result = await post<{ editId: string; count: number }>(url + '/apply', {
      version: report.version, reclassify: chosen(report.reclassify), merges: chosen(report.merges),
      tierAdjustments: chosen(report.tierAdjustments), ownerLinks: links,
    })
    setEdit(result.editId)
    setMessage('已整理 ' + result.count + ' 项，可在实体纠错历史中撤销。')
    await Promise.all([refresh(),load()])
  })
  const undo = () => run(async () => {
    await post('/api/entity-edits/' + edit + '/undo',{})
    setEdit('')
    setMessage('已撤销本次整理。')
    await Promise.all([refresh(),load()])
  })
  const merges = mergeSelection(report?.merges ?? [], group => picked.has(group.id))
  const page = report?.[tab] ?? []
  const pageCount = page.filter(x => picked.has(x.id)).length
  const selectable = tab === 'merges' ? [...merges.all] : page
  const pageFull = pageCount > 0 && pageCount === selectable.length
  const all = report ? [...report.reclassify, ...merges.all, ...report.tierAdjustments] : []
  const replaceSelection = (next: Set<string>) => {
    setPicked(next)
    // Optional links need explicit consent, including after clearing and reselecting.
    setLinks(current => current.filter(id => next.has(id)))
  }
  const setChecked = (items: Suggestion[], checked: boolean) => {
    const next = new Set(picked)
    for (const item of items) {
      if (checked) next.add(item.id)
      else next.delete(item.id)
    }
    replaceSelection(next)
  }
  const check = (item: Suggestion, title: string, blocked = false) => <label>
    <input type="checkbox" checked={picked.has(item.id)} disabled={busy || blocked} onChange={e => setChecked([item], e.target.checked)}/>
    <strong>{title}</strong><span>{pct(item.confidence)}</span>
  </label>
  return <Modal title="一键语义整理" onClose={() => !busy && close()} footer={<>
    {edit && <Button variant="secondary" disabled={busy} onClick={undo}>撤销本次整理</Button>}
    <Button variant="ghost" disabled={busy} onClick={close}>完成</Button>
    <Button disabled={busy || !picked.size} onClick={apply}>应用已选整理（{picked.size} 项）</Button>
  </>}>
    <section className="semantic-audit">
      <p>默认勾选置信度 ≥ 90% 的建议。所属关系需单独确认，手动指定的人物层级保持不变。</p>
      {error && <div role="alert" className="form-error">{error}<Button variant="ghost" onClick={() => run(load)}>重新扫描</Button></div>}
      {message && <div className="creation-notice" role="status">{message}</div>}
      {!report && busy && <LoadingState label="正在核对档案与出场记录…" />}
      {report && <>
        <div className="audit-controls">
          <nav className="outline-tabs">{(Object.keys(tabs) as (keyof typeof tabs)[]).map(t =>
            <button key={t} aria-pressed={t === tab} onClick={e => {
              setTab(t)
              e.currentTarget.closest('.modal-body')?.scrollTo(0, 0)
            }}>{tabs[t]}（{report[t].length}）</button>)}</nav>
          <div className="entity-selection-bar" role="group" aria-label="选择整理建议">
            <Button variant="secondary" disabled={busy || !page.length} onClick={() => setChecked(selectable, !pageFull)}>
              {pageFull ? '取消当前页全选' : '全选当前页'}
            </Button>
            <span aria-live="polite">已选 {pageCount} / {page.length}</span>
            <Button variant="secondary" disabled={busy || !all.length} onClick={() => replaceSelection(highConfidence(report))}
              title="仅保留所有页中置信度达到 90% 的建议">全选高置信 (≥90%)</Button>
            <Button variant="ghost" disabled={busy || picked.size === all.length} onClick={() => setChecked(all, true)}>全部全选</Button>
            <Button variant="ghost" disabled={busy || !picked.size} onClick={() => replaceSelection(new Set())}>清空全部</Button>
          </div>
        </div>
        {!page.length && <p>此项没有待处理的建议。</p>}
        {tab === 'reclassify' && report.reclassify.map(x => <article key={x.id}>
          {check(x,x.name + '　' + labelType(x.from) + ' → ' + labelType(x.to))}
          <p>{x.reason}</p>
          {x.owner && <label className="audit-link"><input type="checkbox" disabled={busy || !picked.has(x.id)}
            checked={links.includes(x.id)} onChange={e => setLinks(e.target.checked ? [...links,x.id] : links.filter(id => id !== x.id))}/>
            添加候选关系　{x.owner.name} → {x.name}（{linkLabels[x.owner.type]}）</label>}
        </article>)}
        {tab === 'merges' && report.merges.map(x => <article key={x.id}>
          {check(x,x.members.slice(1).map(m => m.name).join('、') + ' → 保留 ' + x.members[0].name, merges.blocked.has(x))}
          <p>{x.reason} · {x.sharedAliases.join('、')}{merges.blocked.has(x) && ' · 有档案已在其他组选中'}</p>
        </article>)}
        {tab === 'tierAdjustments' && report.tierAdjustments.map(x => <article key={x.id}>
          {check(x,x.name + '　' + tierLabels[x.from] + ' → ' + tierLabels[x.to])}
          <p>{x.reason} · 显著性 {x.salience.toFixed(3)} · 出场 {x.chapterCount} 章 · 分卷或叙事段覆盖 {pct(x.volumeDispersion)}</p>
        </article>)}
      </>}
    </section>
  </Modal>
}
